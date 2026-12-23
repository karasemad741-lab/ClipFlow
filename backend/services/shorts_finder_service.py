from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from uuid import UUID, uuid4

from pydantic import ValidationError

from config import Settings, load_settings
from backend.models import ShortClipCandidate, ShortsFinderJob, compute_job_timing
from backend.project_manager import ProjectDataError, ProjectManager
from backend.services.groq_service import (
    GroqTranscriptionService,
    SourceMediaNotFoundError,
    TranscriptNotReadyError,
)

GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions"
OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"
REQUEST_TIMEOUT_SECONDS = 45.0
CONNECT_TIMEOUT_SECONDS = 10.0
MAX_PROMPT_CHARS = 12_000
BLOCK_TARGET_SECONDS = 18.0
MAX_OVERLAP_RATIO = 0.15
YOUTUBE_TAGS_MAX_CHARS = 500
_AR_CHAR_RE = re.compile(r"[\u0600-\u06FF]")
_LATIN_CHAR_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿ]")
DEFAULT_AR_HASHTAGS = ["#شورتس", "#رييلز", "#مقتطفات"]
DEFAULT_IT_HASHTAGS = ["#shorts", "#reels", "#video"]
DEFAULT_AR_YT_TAGS = ["شورتس", "رييلز", "مقتطفات", "فيديو قصير"]
DEFAULT_IT_YT_TAGS = ["shorts", "reels", "video breve", "italiano"]
ACTIVE_SHORT_JOB_STATES = {"queued", "loading", "analyzing", "validating"}
LOGGER = logging.getLogger(__name__)


class ShortsFinderError(Exception):
    pass


class NoAvailableShortWindowError(ShortsFinderError):
    pass


class ShortClipNotFoundError(ShortsFinderError):
    pass


class ShortsJobNotFoundError(ShortsFinderError):
    pass


class ShortsJobAlreadyRunningError(ShortsFinderError):
    pass


def normalize_youtube_tags(raw_tags: Any, max_chars: int = YOUTUBE_TAGS_MAX_CHARS) -> str:
    """Normalize tags into a comma-separated YouTube Studio tag string (no '#', <= 500 chars)."""
    items: list[str] = []
    if isinstance(raw_tags, str):
        items = [part.strip() for part in re.split(r"[,\n;]+", raw_tags)]
    elif isinstance(raw_tags, list):
        for entry in raw_tags:
            if isinstance(entry, str):
                items.extend(part.strip() for part in re.split(r"[,\n;]+", entry))
    seen: set[str] = set()
    cleaned: list[str] = []
    for item in items:
        tag = item.lstrip("#").strip()
        tag = " ".join(tag.split())
        if not tag:
            continue
        key = tag.casefold()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(tag)

    result_parts: list[str] = []
    current_len = 0
    for tag in cleaned:
        addition = len(tag) if not result_parts else len(tag) + 2
        if current_len + addition > max_chars:
            continue
        result_parts.append(tag)
        current_len += addition
    return ", ".join(result_parts)


def normalize_hashtags(raw_hashtags: Any) -> list[str]:
    items: list[str] = []
    if isinstance(raw_hashtags, str):
        items = [part.strip() for part in re.split(r"[\s,;]+", raw_hashtags)]
    elif isinstance(raw_hashtags, list):
        for entry in raw_hashtags:
            if isinstance(entry, str):
                items.extend(part.strip() for part in re.split(r"[\s,;]+", entry))
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        token = re.sub(r"[^\w\u0600-\u06FF]+", "", item.lstrip("#"))
        if not token:
            continue
        key = token.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(f"#{token}")
        if len(result) >= 15:
            break
    return result


def compute_overlap_ratio(start_a: float, end_a: float, start_b: float, end_b: float) -> float:
    overlap = max(0.0, min(end_a, end_b) - max(start_a, start_b))
    if overlap <= 0.0:
        return 0.0
    len_a = max(1e-6, end_a - start_a)
    len_b = max(1e-6, end_b - start_b)
    return overlap / min(len_a, len_b)


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        raise ValueError("Nessun oggetto JSON trovato nella risposta LLM.")
    parsed = json.loads(text[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("La risposta JSON dell'LLM non è un oggetto.")
    return parsed


def _extract_choice_text(data: dict[str, Any]) -> str:
    """Extract JSON/content cleanly even if a reasoning model leaves content empty."""
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        return ""
    message = choices[0].get("message") or {}
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str) and content.strip():
        return content.strip()
    # Some reasoning models on OpenRouter return JSON inside reasoning/reasoning_content
    for fallback_key in ("reasoning", "reasoning_content"):
        reasoning = message.get(fallback_key)
        if isinstance(reasoning, str) and "{" in reasoning and "}" in reasoning:
            try:
                _extract_json_object(reasoning)
                return reasoning.strip()
            except ValueError:
                continue
    return ""


class _OpenAIChainClient:
    """Standalone OpenAI-compatible client reusing config.py Groq/OpenRouter chain with hard deadlines."""

    DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 60.0
    MIN_RATE_LIMIT_COOLDOWN_SECONDS = 5.0
    MAX_RATE_LIMIT_COOLDOWN_SECONDS = 120.0
    MAX_ALL_COOLDOWN_WAIT_SECONDS = 15.0

    def __init__(
        self,
        settings_loader: Callable[[], Settings] = load_settings,
        request_sender: Callable[..., Any] = urllib.request.urlopen,
        timeout_seconds: float = REQUEST_TIMEOUT_SECONDS,
        sleep_fn: Callable[[float], None] = time.sleep,
        monotonic_fn: Callable[[], float] = time.monotonic,
        default_cooldown_seconds: float = DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
        max_all_cooldown_wait_seconds: float = MAX_ALL_COOLDOWN_WAIT_SECONDS,
    ) -> None:
        self._settings_loader = settings_loader
        self._request_sender = request_sender
        self.timeout_seconds = max(1.0, float(timeout_seconds))
        self._sleep = sleep_fn
        self._monotonic = monotonic_fn
        self.default_cooldown_seconds = float(default_cooldown_seconds)
        self.max_all_cooldown_wait_seconds = float(max_all_cooldown_wait_seconds)
        self._state_lock = threading.Lock()
        self._cooldowns: dict[str, float] = {}
        self._sticky_label: str | None = None

    @classmethod
    def _parse_retry_after(cls, headers: Any, default_seconds: float) -> float:
        raw_value: Any = None
        if headers is not None:
            try:
                raw_value = headers.get("Retry-After")
            except Exception:
                raw_value = None
        if raw_value is None:
            return default_seconds
        try:
            parsed = float(str(raw_value).strip())
            if parsed > 0:
                return min(
                    cls.MAX_RATE_LIMIT_COOLDOWN_SECONDS,
                    max(cls.MIN_RATE_LIMIT_COOLDOWN_SECONDS, parsed),
                )
        except (TypeError, ValueError):
            pass
        return default_seconds

    def _ordered_targets(self, targets: list[tuple[str, str]]) -> list[tuple[str, str]]:
        now = self._monotonic()
        with self._state_lock:
            sticky = self._sticky_label
            active: list[tuple[str, str]] = []
            cooling: list[tuple[float, tuple[str, str]]] = []
            for target in targets:
                label = f"{target[0]}:{target[1]}"
                expiry = self._cooldowns.get(label, 0.0)
                if expiry > now:
                    cooling.append((expiry, target))
                else:
                    self._cooldowns.pop(label, None)
                    active.append(target)
        if active:
            if sticky:
                active.sort(key=lambda item: (0 if f"{item[0]}:{item[1]}" == sticky else 1))
            return active
        cooling.sort(key=lambda item: item[0])
        soonest_expiry, soonest_target = cooling[0]
        wait_seconds = min(
            self.max_all_cooldown_wait_seconds,
            max(0.0, soonest_expiry - now),
        )
        if wait_seconds > 0:
            remaining = wait_seconds
            while remaining > 0:
                chunk = min(0.25, remaining)
                self._sleep(chunk)
                remaining -= chunk
        soonest_label = f"{soonest_target[0]}:{soonest_target[1]}"
        with self._state_lock:
            self._cooldowns.pop(soonest_label, None)
        return [target for _, target in cooling]

    def _parse_chain(self, settings: Settings) -> list[tuple[str, str]]:
        chain: list[tuple[str, str]] = []
        for entry in settings.llm_translation_chain.split(","):
            item = entry.strip()
            if ":" not in item:
                continue
            provider, model = item.split(":", 1)
            provider = provider.strip().lower()
            model = model.strip()
            if provider in {"groq", "openrouter"} and model:
                chain.append((provider, model))
        return chain

    def _read_with_deadline(self, response: Any, deadline: float) -> bytes:
        """Read HTTP body in chunks enforcing an absolute wall-clock deadline (beats SSE keepalives)."""
        chunks: list[bytes] = []
        total_bytes = 0
        max_bytes = 2 * 1024 * 1024
        while True:
            if time.monotonic() > deadline:
                raise TimeoutError(f"Superato il timeout totale di {self.timeout_seconds:g}s.")
            chunk = response.read(8192)
            if not chunk:
                break
            if isinstance(chunk, str):
                chunk = chunk.encode("utf-8")
            chunks.append(chunk)
            total_bytes += len(chunk)
            if total_bytes > max_bytes:
                raise ShortsFinderError("Risposta LLM troppo grande.")
        return b"".join(chunks)

    def complete(
        self,
        system_prompt: str,
        user_prompt: str,
        on_model_attempt: Callable[[int, int, str], None] | None = None,
    ) -> str:
        settings = self._settings_loader()
        targets = [
            (provider, model)
            for provider, model in self._parse_chain(settings)
            if (settings.groq_api_key if provider == "groq" else settings.openrouter_api_key)
        ]
        if not targets:
            raise ShortsFinderError(
                "Nessun provider LLM configurato (GROQ_API_KEY / OPENROUTER_API_KEY)."
            )

        ordered_targets = self._ordered_targets(targets)
        last_error: str | None = None
        total = len(ordered_targets)
        for index, (provider, model) in enumerate(ordered_targets, start=1):
            label = f"{provider}:{model}"
            if on_model_attempt is not None:
                on_model_attempt(index, total, label)
            api_key = settings.groq_api_key if provider == "groq" else settings.openrouter_api_key
            url = GROQ_CHAT_URL if provider == "groq" else OPENROUTER_CHAT_URL
            headers = {
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "User-Agent": "ClipFlow/1.0",
            }
            if provider == "openrouter":
                headers["HTTP-Referer"] = "http://127.0.0.1:8765"
                headers["X-Title"] = "ClipFlow"
            payload = {
                "model": model,
                "temperature": 0.35,
                "stream": False,
                "max_tokens": 900,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            }
            req = urllib.request.Request(
                url,
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers=headers,
                method="POST",
            )
            deadline = time.monotonic() + self.timeout_seconds
            socket_timeout = min(self.timeout_seconds, max(CONNECT_TIMEOUT_SECONDS, 20.0))
            try:
                with self._request_sender(req, timeout=socket_timeout) as resp:
                    raw_bytes = self._read_with_deadline(resp, deadline)
                data = json.loads(raw_bytes.decode("utf-8", errors="replace"))
                content = _extract_choice_text(data)
                if content:
                    with self._state_lock:
                        self._cooldowns.pop(label, None)
                        self._sticky_label = label
                    return content
                with self._state_lock:
                    if self._sticky_label == label:
                        self._sticky_label = None
                last_error = f"Risposta vuota da {label}"
                LOGGER.warning("ShortsFinder: risposta vuota da %s, passo al modello successivo.", label)
            except urllib.error.HTTPError as exc:
                status_code = exc.code
                if status_code == 429:
                    cooldown = self._parse_retry_after(
                        getattr(exc, "headers", None),
                        self.default_cooldown_seconds,
                    )
                    with self._state_lock:
                        self._cooldowns[label] = self._monotonic() + cooldown
                        if self._sticky_label == label:
                            self._sticky_label = None
                else:
                    with self._state_lock:
                        if self._sticky_label == label:
                            self._sticky_label = None
                try:
                    exc.close()
                except Exception:
                    pass
                last_error = f"HTTP {status_code} da {label}"
                LOGGER.warning("ShortsFinder fallback dopo HTTP %s su %s", status_code, label)
                continue
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError, KeyError, IndexError) as exc:
                with self._state_lock:
                    if self._sticky_label == label:
                        self._sticky_label = None
                last_error = f"Errore provider {label}: {exc}"
                LOGGER.warning("ShortsFinder fallback dopo errore su %s: %s", label, exc)
                continue
        raise ShortsFinderError(
            last_error or "Nessun modello LLM ha restituito una risposta valida."
        )


class ShortsFinderService:
    def __init__(
        self,
        project_manager: ProjectManager,
        transcription_service: GroqTranscriptionService,
        llm_caller: Callable[..., str] | None = None,
        timeout_seconds: float = REQUEST_TIMEOUT_SECONDS,
    ) -> None:
        self.project_manager = project_manager
        self.transcription_service = transcription_service
        self._default_client = _OpenAIChainClient(timeout_seconds=timeout_seconds)
        self._custom_llm_caller = llm_caller
        self._lock = threading.Lock()
        self._jobs: dict[str, ShortsFinderJob] = {}
        self._threads: dict[str, threading.Thread] = {}

    def _invoke_llm(
        self,
        system_prompt: str,
        user_prompt: str,
        on_model_attempt: Callable[[int, int, str], None] | None = None,
    ) -> str:
        if self._custom_llm_caller is not None:
            if on_model_attempt is not None:
                on_model_attempt(1, 1, "custom")
            return self._custom_llm_caller(system_prompt, user_prompt)
        return self._default_client.complete(
            system_prompt,
            user_prompt,
            on_model_attempt=on_model_attempt,
        )

    def list_shorts(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str | None = None,
    ) -> list[ShortClipCandidate]:
        project = self.project_manager.open_project(project_id)
        with self._lock:
            clips = self._load_history(project.id)
        if source_media_id is not None:
            target_id = UUID(str(source_media_id))
            clips = [clip for clip in clips if clip.source_media_id == target_id]
        clips.sort(key=lambda item: item.created_at, reverse=True)
        return clips

    def delete_short(self, project_id: UUID | str, clip_id: UUID | str) -> None:
        project = self.project_manager.open_project(project_id)
        target_clip_id = UUID(str(clip_id))
        with self._lock:
            clips = self._load_history(project.id)
            remaining = [clip for clip in clips if clip.id != target_clip_id]
            if len(remaining) == len(clips):
                raise ShortClipNotFoundError("Clip Short non trovata nello storico del progetto.")
            self._save_history(project.id, remaining)

    def start_find_short_job(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        target_duration_seconds: int = 60,
        topic_hint: str | None = None,
    ) -> ShortsFinderJob:
        project = self.project_manager.open_project(project_id)
        try:
            media_id = UUID(str(source_media_id))
        except ValueError as exc:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.") from exc
        if not any(item.id == media_id for item in project.source_media):
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.")
        # Verify transcript exists upfront (raises TranscriptNotReadyError -> HTTP 409)
        self.transcription_service.get_transcript(project.id, media_id)

        now = datetime.now(timezone.utc)
        job = ShortsFinderJob(
            id=uuid4(),
            project_id=project.id,
            source_media_id=media_id,
            status="queued",
            progress=5,
            message="Avvio ricerca Short…",
            created_at=now,
            updated_at=now,
        )
        job_key = str(job.id)
        with self._lock:
            for existing in self._jobs.values():
                if (
                    existing.project_id == project.id
                    and existing.source_media_id == media_id
                    and existing.status in ACTIVE_SHORT_JOB_STATES
                ):
                    raise ShortsJobAlreadyRunningError(
                        "Una ricerca Short è già in corso per questo video."
                    )
            self._jobs[job_key] = job
            thread = threading.Thread(
                target=self._run_find_short_job,
                args=(job_key, project.id, media_id, target_duration_seconds, topic_hint),
                name=f"shorts-finder-{job_key}",
                daemon=True,
            )
            self._threads[job_key] = thread
            thread.start()
        return job.model_copy()

    def get_job(self, project_id: UUID | str, job_id: UUID | str) -> ShortsFinderJob:
        try:
            project_key = str(UUID(str(project_id)))
            job_key = str(UUID(str(job_id)))
        except ValueError as exc:
            raise ShortsJobNotFoundError("Job ricerca Short non trovato.") from exc
        with self._lock:
            job = self._jobs.get(job_key)
            if job is None or str(job.project_id) != project_key:
                raise ShortsJobNotFoundError("Job ricerca Short non trovato.")
            return job.model_copy()

    def _update_job(self, job_key: str, **updates: object) -> None:
        with self._lock:
            current = self._jobs.get(job_key)
            if current is None:
                return
            now = datetime.now(timezone.utc)
            next_status = str(updates.get("status", current.status))
            next_progress = float(updates.get("progress", current.progress))
            elapsed_seconds, eta_seconds = compute_job_timing(current.created_at, next_progress, now)
            if next_status in {"completed", "failed"}:
                eta_seconds = None
            self._jobs[job_key] = current.model_copy(
                update={
                    **updates,
                    "elapsed_seconds": elapsed_seconds,
                    "eta_seconds": eta_seconds,
                    "updated_at": now,
                }
            )

    def _run_find_short_job(
        self,
        job_key: str,
        project_id: UUID,
        source_media_id: UUID,
        target_duration_seconds: int,
        topic_hint: str | None,
    ) -> None:
        def on_progress(
            status: str,
            progress: float,
            message: str,
            active_provider: str | None = None,
            active_model: str | None = None,
        ) -> None:
            extra: dict[str, object] = {}
            if active_provider is not None:
                extra["active_provider"] = active_provider
            if active_model is not None:
                extra["active_model"] = active_model
            self._update_job(
                job_key,
                status=status,
                progress=min(100.0, max(0.0, float(progress))),
                message=message,
                **extra,
            )

        try:
            clip = self._find_short_impl(
                project_id,
                source_media_id,
                target_duration_seconds=target_duration_seconds,
                topic_hint=topic_hint,
                on_progress=on_progress,
            )
            self._update_job(
                job_key,
                status="completed",
                progress=100,
                message="Short pronto!",
                error=None,
                error_code=None,
                clip=clip,
            )
        except (NoAvailableShortWindowError, TranscriptNotReadyError) as exc:
            self._update_job(
                job_key,
                status="failed",
                progress=100,
                message=str(exc),
                error=str(exc),
                error_code=409,
            )
        except Exception as exc:
            LOGGER.warning("ShortsFinder job %s fallito: %s", job_key, exc)
            self._update_job(
                job_key,
                status="failed",
                progress=100,
                message="Ricerca Short non riuscita.",
                error=str(exc),
                error_code=503,
            )
        finally:
            with self._lock:
                self._threads.pop(job_key, None)

    def find_short(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        target_duration_seconds: int = 60,
        topic_hint: str | None = None,
    ) -> ShortClipCandidate:
        return self._find_short_impl(
            project_id,
            source_media_id,
            target_duration_seconds=target_duration_seconds,
            topic_hint=topic_hint,
            on_progress=None,
        )

    @classmethod
    def build_compact_prompt_blocks(
        cls,
        segments: list[Any],
        used_clips: list[ShortClipCandidate],
        translated_by_id: dict[str, str],
        best_fallback_window: tuple[int, int],
        *,
        max_chars: int = MAX_PROMPT_CHARS,
        block_target_seconds: float = BLOCK_TARGET_SECONDS,
    ) -> list[str]:
        """Group free (non-overlapping) segments into ~15-20s blocks capped to max_chars."""
        free_indices: list[int] = []
        for idx, seg in enumerate(segments):
            if cls._is_non_overlapping(float(seg.start), float(seg.end), used_clips):
                free_indices.append(idx)
        if not free_indices:
            free_indices = list(range(best_fallback_window[0], best_fallback_window[1] + 1))

        # Group contiguous free segments into ~18s readable blocks
        blocks: list[tuple[int, int, float, float, str]] = []
        cur_start_idx: int | None = None
        cur_end_idx: int | None = None
        cur_start_s = 0.0
        cur_end_s = 0.0
        cur_texts: list[str] = []

        def flush_block() -> None:
            nonlocal cur_start_idx, cur_end_idx, cur_texts
            if cur_start_idx is None or cur_end_idx is None:
                return
            joined = " ".join(cur_texts)
            joined = " ".join(joined.split())[:220]
            blocks.append((cur_start_idx, cur_end_idx, cur_start_s, cur_end_s, joined))
            cur_start_idx = None
            cur_end_idx = None
            cur_texts = []

        for idx in free_indices:
            seg = segments[idx]
            text = (translated_by_id.get(seg.id) or seg.text or "").strip()
            if cur_start_idx is None:
                cur_start_idx = idx
                cur_end_idx = idx
                cur_start_s = float(seg.start)
                cur_end_s = float(seg.end)
                if text:
                    cur_texts.append(text)
                continue
            contiguous = idx == (cur_end_idx + 1)
            new_dur = float(seg.end) - cur_start_s
            if not contiguous or new_dur > block_target_seconds:
                flush_block()
                cur_start_idx = idx
                cur_end_idx = idx
                cur_start_s = float(seg.start)
                cur_end_s = float(seg.end)
                if text:
                    cur_texts.append(text)
            else:
                cur_end_idx = idx
                cur_end_s = float(seg.end)
                if text:
                    cur_texts.append(text)
        flush_block()

        formatted = [
            f"[seg {s_idx}..{e_idx} | {s_t:.1f}s-{e_t:.1f}s]: {snippet}"
            for s_idx, e_idx, s_t, e_t, snippet in blocks
        ]
        # Reserve headroom for instructions & forbidden list
        budget = max(1200, max_chars - 1800)
        total_len = sum(len(line) + 1 for line in formatted)
        if total_len <= budget:
            return formatted

        # Evenly sample blocks across the free timeline to stay strictly under budget
        avg_line = max(40, total_len // max(1, len(formatted)))
        max_lines = max(8, budget // avg_line)
        step = max(1, len(formatted) // max_lines)
        sampled_indices: list[int] = list(range(0, len(formatted), step))
        # Ensure at least one block intersecting best_fallback_window is included
        fb_start, fb_end = best_fallback_window
        for b_idx, (s_idx, e_idx, *_rest) in enumerate(blocks):
            if e_idx >= fb_start and s_idx <= fb_end and b_idx not in sampled_indices:
                sampled_indices.append(b_idx)
                break
        sampled_indices = sorted(set(sampled_indices))

        result: list[str] = []
        used_chars = 0
        for b_idx in sampled_indices:
            line = formatted[b_idx]
            if used_chars + len(line) + 1 > budget:
                break
            result.append(line)
            used_chars += len(line) + 1
        return result

    def _find_short_impl(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        *,
        target_duration_seconds: int = 60,
        topic_hint: str | None = None,
        on_progress: Callable[..., None] | None = None,
    ) -> ShortClipCandidate:
        def report(
            status: str,
            pct: float,
            msg: str,
            *,
            active_provider: str | None = None,
            active_model: str | None = None,
        ) -> None:
            if on_progress is not None:
                on_progress(
                    status,
                    pct,
                    msg,
                    active_provider=active_provider,
                    active_model=active_model,
                )

        report("loading", 15, "Caricamento trascrizione e storico clip già usate…")
        project = self.project_manager.open_project(project_id)
        media_id = UUID(str(source_media_id))
        transcript = self.transcription_service.get_transcript(project.id, media_id)
        segments = transcript.segments
        if not segments:
            raise ShortsFinderError("La trascrizione non contiene segmenti da analizzare.")

        translated_by_id = self._read_optional_translation_map(project.id, media_id)
        with self._lock:
            all_history = self._load_history(project.id)
        used_clips = [c for c in all_history if c.source_media_id == media_id]

        report("loading", 30, "Calcolo finestre libere anti-duplicati…")
        valid_windows = self._find_free_windows(
            segments,
            used_clips,
            target_duration_seconds,
            transcript.duration_seconds,
        )
        if not valid_windows:
            raise NoAvailableShortWindowError(
                "Nessun altro intervallo libero disponibile per questa durata."
            )

        best_fallback_window = valid_windows[0]
        chosen_range: tuple[int, int] | None = None
        parsed_meta: dict[str, Any] = {}

        system_prompt = (
            "Sei un editor video esperto di Reels, TikTok e YouTube Shorts. "
            "Rispondi SOLO con un oggetto JSON valido (nessun markdown, nessun testo extra). "
            "Scegli un singolo estratto completo e coinvolgente dai blocchi liberi forniti, "
            "usando gli indici originali start_segment_index e end_segment_index (mai a metà frase), "
            "con durata vicina a target_duration_seconds e ZERO sovrapposizioni con gli intervalli già usati."
        )
        compact_blocks = self.build_compact_prompt_blocks(
            segments,
            used_clips,
            translated_by_id,
            best_fallback_window,
            max_chars=MAX_PROMPT_CHARS,
        )
        forbidden_lines = [
            f"- {c.start_seconds:.1f}s–{c.end_seconds:.1f}s"
            for c in used_clips[:20]
        ]
        forbidden_block = (
            "\n".join(forbidden_lines)
            if forbidden_lines
            else "Nessun intervallo già usato."
        )
        hint_line = f"\nTema preferito: {topic_hint}" if topic_hint else ""
        base_user_prompt = (
            f"Durata obiettivo: ~{target_duration_seconds}s.{hint_line}\n"
            f"INTERVALLI GIÀ USATI (VIETATO sovrapporsi):\n{forbidden_block}\n\n"
            f"BLOCCHI LIBERI (indici originali seg start..end):\n"
            + "\n".join(compact_blocks)
            + "\n\nRestituisci ESCLUSIVAMENTE questo JSON (genera sempre hashtags e youtube_tags bilingui con tag sia in Arabo sia in Italiano insieme, bilanciati tra le due lingue, max 500 caratteri totali per youtube_tags):\n"
            '{"start_segment_index": 0, "end_segment_index": 3, '
            '"title_hook": "Titolo breve max 70 caratteri", '
            '"social_title": "Titolo per Reels/YouTube", '
            '"social_description": "Descrizione breve in italiano", '
            '"hashtags": ["#شورتس", "#رييلز", "#shorts", "#reels"], '
            '"youtube_tags": "شورتس, مقتطفات, shorts, reels, tag italiano", '
            '"reason": "Breve motivazione"}'
        )[:MAX_PROMPT_CHARS]

        # Up to 2 LLM attempts (initial + 1 retry if overlapping or invalid range)
        for attempt in range(2):
            prompt = base_user_prompt
            if attempt == 1:
                prompt = (
                    base_user_prompt[: MAX_PROMPT_CHARS - 240]
                    + "\nATTENZIONE: la scelta precedente si sovrapponeva a una clip già usata o aveva indici non validi. "
                    f"Scegli un intervallo completamente libero (es. seg {best_fallback_window[0]}..{best_fallback_window[1]})."
                )
            attempt_base = 45.0 if attempt == 0 else 62.0
            attempt_span = 17.0 if attempt == 0 else 13.0

            def _model_cb(idx: int, total: int, label: str) -> None:
                frac = (idx - 1) / max(1, total)
                pct = attempt_base + frac * attempt_span
                provider, _, model = label.partition(":")
                report(
                    "analyzing",
                    pct,
                    f"Analisi AI (modello {idx}/{total}: {label})…",
                    active_provider=provider or None,
                    active_model=model or label,
                )

            report("analyzing", attempt_base, "Analisi AI dei momenti migliori…")
            try:
                raw_reply = self._invoke_llm(system_prompt, prompt, on_model_attempt=_model_cb)
                candidate_json = _extract_json_object(raw_reply)
                parsed_meta = candidate_json
                start_idx = int(candidate_json["start_segment_index"])
                end_idx = int(candidate_json["end_segment_index"])
                if 0 <= start_idx <= end_idx < len(segments):
                    cand_start = float(segments[start_idx].start)
                    cand_end = float(segments[end_idx].end)
                    if cand_end > cand_start + 1.0 and self._is_non_overlapping(
                        cand_start, cand_end, used_clips
                    ):
                        chosen_range = (start_idx, end_idx)
                        break
            except Exception as exc:
                LOGGER.warning("ShortsFinder tentativo %s non valido: %s", attempt + 1, exc)
                # If all providers failed outright on attempt 0, don't waste another full chain pass
                if attempt == 0 and isinstance(exc, ShortsFinderError):
                    break
                continue

        report("validating", 85, "Verifica anti-duplicati e taglio pulito sui confini frase…")
        if chosen_range is None:
            chosen_range = best_fallback_window

        start_idx, end_idx = chosen_range
        start_sec = round(float(segments[start_idx].start), 2)
        end_sec = round(float(segments[end_idx].end), 2)
        duration_sec = round(max(0.5, end_sec - start_sec), 2)

        excerpt_texts = [
            translated_by_id.get(segments[i].id) or segments[i].text
            for i in range(start_idx, end_idx + 1)
        ]
        excerpt_joined = " ".join(t.strip() for t in excerpt_texts if t.strip())
        fallback_hook = (
            (excerpt_joined[:68].rstrip(" ,.;:") + "…")
            if len(excerpt_joined) > 70
            else (excerpt_joined or "Clip in evidenza")
        )

        title_hook = str(parsed_meta.get("title_hook") or "").strip()[:160] or fallback_hook[:160]
        social_title = str(parsed_meta.get("social_title") or "").strip()[:200] or title_hook
        social_description = (
            str(parsed_meta.get("social_description") or "").strip()[:2000]
            or excerpt_joined[:400]
        )
        hashtags = normalize_hashtags(parsed_meta.get("hashtags")) or (DEFAULT_AR_HASHTAGS + DEFAULT_IT_HASHTAGS)
        if not any(_AR_CHAR_RE.search(h) for h in hashtags):
            hashtags = normalize_hashtags(hashtags + DEFAULT_AR_HASHTAGS)
        if not any(_LATIN_CHAR_RE.search(h) for h in hashtags):
            hashtags = normalize_hashtags(hashtags + DEFAULT_IT_HASHTAGS)
        raw_yt = normalize_youtube_tags(
            parsed_meta.get("youtube_tags") or [h.lstrip("#") for h in hashtags]
        )
        yt_parts = [p.strip() for p in raw_yt.split(",") if p.strip()]
        ar_parts = [t for t in yt_parts if _AR_CHAR_RE.search(t)] or list(DEFAULT_AR_YT_TAGS)
        it_parts = [t for t in yt_parts if _LATIN_CHAR_RE.search(t) and not _AR_CHAR_RE.search(t)] or list(DEFAULT_IT_YT_TAGS)
        bilingual_yt: list[str] = []
        for i in range(max(len(ar_parts), len(it_parts))):
            if i < len(ar_parts):
                bilingual_yt.append(ar_parts[i])
            if i < len(it_parts):
                bilingual_yt.append(it_parts[i])
        youtube_tags = normalize_youtube_tags(bilingual_yt)
        reason = (
            str(parsed_meta.get("reason") or "").strip()[:500]
            or f"Estratto coerente di {round(duration_sec)}s senza sovrapposizioni."
        )

        report("validating", 95, "Salvataggio Short, Titolo Hook e YouTube Tags…")
        clip = ShortClipCandidate(
            id=uuid4(),
            source_media_id=media_id,
            start_seconds=start_sec,
            end_seconds=end_sec,
            duration_seconds=duration_sec,
            title_hook=title_hook,
            social_title=social_title,
            social_description=social_description,
            hashtags=hashtags,
            youtube_tags=youtube_tags,
            reason=reason,
            created_at=datetime.now(timezone.utc),
        )
        with self._lock:
            current = self._load_history(project.id)
            same_media = [c for c in current if c.source_media_id == media_id]
            if not self._is_non_overlapping(clip.start_seconds, clip.end_seconds, same_media):
                raise NoAvailableShortWindowError(
                    "Nessun altro intervallo libero disponibile per questa durata."
                )
            current.append(clip)
            self._save_history(project.id, current)
        return clip

    @staticmethod
    def _is_non_overlapping(
        start_s: float,
        end_s: float,
        used_clips: list[ShortClipCandidate],
    ) -> bool:
        for existing in used_clips:
            if (
                compute_overlap_ratio(start_s, end_s, existing.start_seconds, existing.end_seconds)
                > MAX_OVERLAP_RATIO
            ):
                return False
        return True

    @classmethod
    def _find_free_windows(
        cls,
        segments: list[Any],
        used_clips: list[ShortClipCandidate],
        target_duration: int,
        total_duration: float,
    ) -> list[tuple[int, int]]:
        n = len(segments)
        min_dur = min(
            float(target_duration) * 0.45,
            max(4.0, float(total_duration) * 0.4),
        )
        max_dur = max(float(target_duration) * 1.6, min_dur + 5.0)
        scored: list[tuple[float, int, int]] = []
        for i in range(n):
            start_s = float(segments[i].start)
            for j in range(i, n):
                end_s = float(segments[j].end)
                dur = end_s - start_s
                if dur < min_dur:
                    continue
                if dur > max_dur and j > i:
                    break
                if cls._is_non_overlapping(start_s, end_s, used_clips):
                    score = abs(dur - float(target_duration))
                    scored.append((score, i, j))
        scored.sort(key=lambda item: (item[0], item[1]))
        return [(i, j) for _, i, j in scored]

    def _history_path(self, project_id: UUID | str) -> Path:
        meta_dir = self.project_manager.get_project_meta_dir(project_id)
        path = meta_dir / "shorts_history.json"
        if path.is_symlink() or path.resolve().parent != meta_dir.resolve():
            raise ProjectDataError("Il percorso di shorts_history.json non è valido.")
        return path

    def _load_history(self, project_id: UUID | str) -> list[ShortClipCandidate]:
        path = self._history_path(project_id)
        if not path.is_file():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ProjectDataError("shorts_history.json non è leggibile.") from exc
        if not isinstance(raw, list):
            return []
        clips: list[ShortClipCandidate] = []
        for item in raw:
            try:
                clips.append(ShortClipCandidate.model_validate(item))
            except ValidationError:
                continue
        return clips

    def _save_history(self, project_id: UUID | str, clips: list[ShortClipCandidate]) -> None:
        path = self._history_path(project_id)
        payload = json.dumps(
            [clip.model_dump(mode="json") for clip in clips],
            ensure_ascii=False,
            indent=2,
        )
        fd, temp_name = tempfile.mkstemp(
            prefix=".shorts-history-",
            suffix=".tmp",
            dir=path.parent,
        )
        temp_path = Path(temp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_path, path)
        except Exception:
            if temp_path.exists():
                try:
                    temp_path.unlink()
                except OSError:
                    pass
            raise

    def _read_optional_translation_map(
        self,
        project_id: UUID | str,
        source_media_id: UUID,
    ) -> dict[str, str]:
        transcripts_dir = self.project_manager.get_project_transcripts_dir(project_id)
        translated_path = transcripts_dir / str(source_media_id) / "translated.json"
        if translated_path.is_symlink() or not translated_path.is_file():
            return {}
        try:
            doc = json.loads(translated_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return {}
        segments = doc.get("segments", []) if isinstance(doc, dict) else []
        result: dict[str, str] = {}
        for seg in segments:
            if isinstance(seg, dict) and isinstance(seg.get("id"), str) and isinstance(seg.get("it"), str):
                result[seg["id"]] = seg["it"]
        return result
