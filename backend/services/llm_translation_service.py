from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from uuid import UUID, uuid4

from pydantic import ValidationError

from config import Settings, load_settings
from backend.models import (
    EditableTranslationSegment,
    RenderReadiness,
    TranslationApprovals,
    TranslationDocument,
    TranslationJob,
    TranslationMetadata,
    TranslationSegment,
    compute_job_timing,
)
from backend.project_manager import ProjectDataError, ProjectManager, ProjectNotFoundError
from backend.services.groq_service import (
    GroqTranscriptionService,
    SourceMediaNotFoundError,
    TranscriptDataError,
    TranscriptNotReadyError,
)

logger = logging.getLogger(__name__)

_MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$")


class LLMTranslationError(Exception):
    pass


class LLMConfigurationError(LLMTranslationError):
    pass


class LLMRequestError(LLMTranslationError):
    def __init__(
        self,
        message: str,
        status_code: int | None = None,
        retryable: bool = False,
        retry_after_seconds: float | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.retryable = retryable
        self.retry_after_seconds = retry_after_seconds


class LLMTimeoutError(LLMRequestError):
    pass


class LLMResponseValidationError(LLMTranslationError):
    pass


class TranslationDataError(LLMTranslationError):
    pass


class TranslationStaleSourceError(TranslationDataError):
    pass


class TranslationNotReadyError(LLMTranslationError):
    pass


class TranslationAlreadyRunningError(LLMTranslationError):
    pass


class TranslationNotFoundError(LLMTranslationError):
    pass


class TranslationApprovalError(LLMTranslationError):
    pass


@dataclass(frozen=True)
class ProviderModel:
    provider: str
    model: str

    @property
    def label(self) -> str:
        return f"{self.provider}:{self.model}"


@dataclass(frozen=True)
class LLMCompletion:
    text: str
    provider: str
    model: str


class OpenAICompatibleClient:
    ENDPOINTS = {
        "groq": "https://api.groq.com/openai/v1/chat/completions",
        "openrouter": "https://openrouter.ai/api/v1/chat/completions",
    }
    USER_AGENT = "ClipFlow/1.0"
    REQUEST_TIMEOUT_SECONDS = 30
    DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 60.0
    MIN_RATE_LIMIT_COOLDOWN_SECONDS = 5.0
    MAX_RATE_LIMIT_COOLDOWN_SECONDS = 120.0
    MAX_ALL_COOLDOWN_WAIT_SECONDS = 15.0
    supports_concurrent_requests = True

    def __init__(
        self,
        settings: Settings,
        request_sender: Callable[..., Any] = urllib.request.urlopen,
        timeout: float = REQUEST_TIMEOUT_SECONDS,
        sleep_fn: Callable[[float], None] = time.sleep,
        monotonic_fn: Callable[[], float] = time.monotonic,
        default_cooldown_seconds: float = DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
        max_all_cooldown_wait_seconds: float = MAX_ALL_COOLDOWN_WAIT_SECONDS,
    ) -> None:
        self.settings = settings
        self.request_sender = request_sender
        self.timeout = timeout
        self._sleep = sleep_fn
        self._monotonic = monotonic_fn
        self.default_cooldown_seconds = float(default_cooldown_seconds)
        self.max_all_cooldown_wait_seconds = float(max_all_cooldown_wait_seconds)
        self._state_lock = threading.Lock()
        self._cooldowns: dict[str, float] = {}
        self._sticky_label: str | None = None
        self.chain = self.parse_chain(settings.llm_translation_chain)
        self.api_keys = {
            "groq": settings.groq_api_key,
            "openrouter": settings.openrouter_api_key,
        }

    @staticmethod
    def parse_chain(value: str) -> list[ProviderModel]:
        targets = []
        for item in value.split(","):
            provider, separator, model = item.strip().partition(":")
            model = model.strip()
            if (
                not separator
                or provider not in OpenAICompatibleClient.ENDPOINTS
                or not _MODEL_ID.fullmatch(model)
            ):
                raise LLMConfigurationError(
                    "LLM_TRANSLATION_CHAIN contiene un provider o modello non valido."
                )
            target = ProviderModel(provider, model)
            if target not in targets:
                targets.append(target)
        if not targets:
            raise LLMConfigurationError("LLM_TRANSLATION_CHAIN non contiene modelli.")
        return targets

    def available_targets(self) -> list[ProviderModel]:
        return [target for target in self.chain if self.api_keys.get(target.provider)]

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

    def _ordered_targets_for_call(self, targets: list[ProviderModel]) -> list[ProviderModel]:
        now = self._monotonic()
        with self._state_lock:
            sticky = self._sticky_label
            active: list[ProviderModel] = []
            cooling: list[tuple[float, ProviderModel]] = []
            for target in targets:
                expiry = self._cooldowns.get(target.label, 0.0)
                if expiry > now:
                    cooling.append((expiry, target))
                else:
                    self._cooldowns.pop(target.label, None)
                    active.append(target)

        if active:
            if sticky:
                active.sort(key=lambda item: (0 if item.label == sticky else 1))
            return active

        # Edge case: every target is currently in cooldown. Wait briefly for the soonest one.
        cooling.sort(key=lambda item: item[0])
        soonest_expiry, soonest_target = cooling[0]
        wait_seconds = min(
            self.max_all_cooldown_wait_seconds,
            max(0.0, soonest_expiry - now),
        )
        if wait_seconds > 0:
            logger.warning(
                "Traduzione: tutti i modelli sono in cooldown 429; attendo %.1fs prima di riprovare %s.",
                wait_seconds,
                soonest_target.label,
            )
            remaining = wait_seconds
            while remaining > 0:
                chunk = min(0.25, remaining)
                self._sleep(chunk)
                remaining -= chunk
        with self._state_lock:
            self._cooldowns.pop(soonest_target.label, None)
        return [target for _, target in cooling]

    def _mark_target_success(self, target: ProviderModel) -> None:
        with self._state_lock:
            self._cooldowns.pop(target.label, None)
            self._sticky_label = target.label

    def _mark_target_rate_limited(
        self,
        target: ProviderModel,
        retry_after_seconds: float | None,
    ) -> float:
        cooldown = (
            retry_after_seconds
            if retry_after_seconds is not None
            else self.default_cooldown_seconds
        )
        with self._state_lock:
            self._cooldowns[target.label] = self._monotonic() + cooldown
            if self._sticky_label == target.label:
                self._sticky_label = None
        return cooldown

    def _clear_sticky_if(self, target: ProviderModel) -> None:
        with self._state_lock:
            if self._sticky_label == target.label:
                self._sticky_label = None

    def complete_json(self, prompt: str) -> LLMCompletion:
        targets = self.available_targets()
        if not targets:
            raise LLMConfigurationError(
                "Configura GROQ_API_KEY o OPENROUTER_API_KEY per tradurre."
            )
        ordered_targets = self._ordered_targets_for_call(targets)
        last_error: LLMTranslationError | None = None
        for idx, target in enumerate(ordered_targets):
            # Re-check live cooldown in case a sibling parallel worker just got HTTP 429 on this target
            if idx > 0 or len(ordered_targets) > 1:
                now = self._monotonic()
                with self._state_lock:
                    expiry = self._cooldowns.get(target.label, 0.0)
                if expiry > now and idx < len(ordered_targets) - 1:
                    continue
            text = ""
            try:
                text = self._complete_with_target(target, prompt)
                LLMTranslationService._parse_object(text)
                self._mark_target_success(target)
                return LLMCompletion(text, target.provider, target.model)
            except LLMResponseValidationError as exc:
                self._clear_sticky_if(target)
                last_error = exc
                logger.warning(
                    "Traduzione: risposta JSON non valida da %s modello %s, passo al modello successivo. Anteprima: %r",
                    target.provider,
                    target.model,
                    text[:200],
                )
            except LLMRequestError as exc:
                if not exc.retryable:
                    raise
                if exc.status_code == 429:
                    cooldown = self._mark_target_rate_limited(target, exc.retry_after_seconds)
                    logger.warning(
                        "Traduzione: HTTP 429 su %s modello %s; cooldown %.0fs e passo al modello successivo.",
                        target.provider,
                        target.model,
                        cooldown,
                    )
                else:
                    self._clear_sticky_if(target)
                    logger.warning(
                        "Traduzione: fallback dopo errore temporaneo del provider %s modello %s (%s).",
                        target.provider,
                        target.model,
                        exc.status_code or "rete/timeout",
                    )
                last_error = exc
        raise last_error or LLMRequestError("Nessun provider LLM ha completato la richiesta.")

    def _complete_with_target(self, target: ProviderModel, prompt: str) -> str:
        if not _MODEL_ID.fullmatch(target.model):
            raise LLMConfigurationError("L'identificativo del modello LLM non è valido.")
        key = self.api_keys[target.provider]
        payload = {
            "model": target.model,
            "messages": [
                {
                    "role": "system",
                    "content": "Restituisci esclusivamente un singolo oggetto JSON valido, senza markdown, commenti o testo extra.",
                },
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.1,
            "stream": False,
        }
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": self.USER_AGENT,
        }
        if target.provider == "openrouter":
            headers["HTTP-Referer"] = "http://127.0.0.1:8765"
            headers["X-Title"] = "ClipFlow"
        request = urllib.request.Request(
            self.ENDPOINTS[target.provider],
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with self.request_sender(request, timeout=self.timeout) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            status_code = exc.code
            retry_after_seconds = (
                self._parse_retry_after(getattr(exc, "headers", None), self.default_cooldown_seconds)
                if status_code == 429
                else None
            )
            detail = ""
            try:
                body = exc.read().decode("utf-8", errors="replace").strip()
                if body:
                    try:
                        parsed = json.loads(body)
                        err_obj = parsed.get("error") if isinstance(parsed, dict) else None
                        if isinstance(err_obj, dict) and isinstance(err_obj.get("message"), str):
                            detail = err_obj["message"]
                        elif isinstance(err_obj, str):
                            detail = err_obj
                        else:
                            detail = body
                    except json.JSONDecodeError:
                        detail = body
            except Exception:
                detail = ""
            finally:
                exc.close()
            detail = " ".join(detail.split())[:220]
            retryable = status_code in {400, 404, 429, 500, 502, 503, 504}
            suffix = f" ({detail})" if detail else ""
            raise LLMRequestError(
                f"{target.provider} modello {target.model}: HTTP {status_code}{suffix}.",
                status_code=status_code,
                retryable=retryable,
                retry_after_seconds=retry_after_seconds,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if isinstance(exc, TimeoutError) or (
                isinstance(exc, urllib.error.URLError)
                and isinstance(exc.reason, TimeoutError)
            ):
                raise LLMTimeoutError(
                    f"{target.provider} modello {target.model}: timeout dopo {self.timeout:g} s.",
                    retryable=True,
                ) from exc
            raise LLMRequestError(
                f"{target.provider} modello {target.model}: errore di rete.",
                retryable=True,
            ) from exc
        try:
            result = json.loads(raw.decode("utf-8"))
            content = result["choices"][0]["message"]["content"]
            if isinstance(content, list):
                content = "".join(
                    part.get("text", "")
                    for part in content
                    if isinstance(part, dict) and isinstance(part.get("text"), str)
                )
            if not isinstance(content, str) or not content.strip():
                raise ValueError("contenuto vuoto")
        except (UnicodeDecodeError, json.JSONDecodeError, KeyError, IndexError, TypeError, ValueError) as exc:
            raise LLMRequestError(
                f"{target.provider} modello {target.model}: risposta JSON OpenAI-compatibile non valida.",
                retryable=True,
            ) from exc
        return content.strip()


class LLMTranslationService:
    BATCH_SIZE = 16
    SPLIT_FALLBACK_BATCH_SIZE = 8
    MAX_PARALLEL_WORKERS = 3
    PASSTHROUGH_MODEL = "passthrough-original"
    TRIM_MARGIN_SECONDS = 2.0

    def __init__(
        self,
        project_manager: ProjectManager,
        transcript_service: GroqTranscriptionService,
        settings_provider: Callable[[], Settings] = load_settings,
        client_factory: Callable[..., OpenAICompatibleClient] = OpenAICompatibleClient,
    ) -> None:
        self.project_manager = project_manager
        self.transcript_service = transcript_service
        self.settings_provider = settings_provider
        self.client_factory = client_factory
        self._jobs: dict[str, TranslationJob] = {}
        self._job_projects: dict[str, str] = {}
        self._active_sources: dict[str, str] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._lock = threading.Lock()

    @staticmethod
    def _configured_targets(settings: Settings) -> list[ProviderModel]:
        targets = OpenAICompatibleClient.parse_chain(settings.llm_translation_chain)
        api_keys = {
            "groq": settings.groq_api_key,
            "openrouter": settings.openrouter_api_key,
        }
        available = [target for target in targets if api_keys[target.provider]]
        if not available:
            raise LLMConfigurationError(
                "Configura GROQ_API_KEY o OPENROUTER_API_KEY per tradurre."
            )
        return available

    def start_translation(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        *,
        trim_start_seconds: float | None = None,
        trim_end_seconds: float | None = None,
    ) -> TranslationJob:
        project = self.project_manager.open_project(project_id)
        try:
            media_uuid = UUID(str(source_media_id))
        except ValueError as exc:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.") from exc
        media = next((item for item in project.source_media if item.id == media_uuid), None)
        if media is None:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.")

        settings = self.settings_provider()
        self._configured_targets(settings)

        project_uuid = project.id
        active_key = f"{project_uuid}:{media_uuid}"
        now = datetime.now(timezone.utc)
        job = TranslationJob(
            id=uuid4(),
            source_media_id=media_uuid,
            status="queued",
            progress=0,
            message="Traduzione bilingue in coda.",
            created_at=now,
            updated_at=now,
        )
        job_key = str(job.id)
        with self._lock:
            previous_key = self._active_sources.get(active_key)
            if previous_key is not None:
                previous = self._jobs[previous_key]
                if previous.status in {"completed", "failed"}:
                    self._active_sources.pop(active_key, None)
                else:
                    raise TranslationAlreadyRunningError(
                        "Una traduzione di questo video è già in corso."
                    )
            self._jobs[job_key] = job
            self._job_projects[job_key] = str(project_uuid)
            self._active_sources[active_key] = job_key
            thread = threading.Thread(
                target=self._run_translation,
                args=(
                    job_key,
                    active_key,
                    project_uuid,
                    media.id,
                    settings,
                    trim_start_seconds,
                    trim_end_seconds,
                ),
                name=f"llm-translation-{job_key}",
                daemon=True,
            )
            self._threads[job_key] = thread
            thread.start()
        return job.model_copy()

    def get_active_job(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> TranslationJob | None:
        try:
            active_key = f"{UUID(str(project_id))}:{UUID(str(source_media_id))}"
        except ValueError:
            return None
        with self._lock:
            job_key = self._active_sources.get(active_key)
            if job_key is None:
                return None
            job = self._jobs.get(job_key)
            if job is None or job.status in {"completed", "failed"}:
                return None
            return job.model_copy()

    def skip_translation(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> TranslationDocument:
        """Prepare an immediately approved passthrough translated.json with zero LLM calls."""
        project = self.project_manager.open_project(project_id)
        transcript = self.transcript_service.get_transcript(project.id, source_media_id)
        if not transcript.segments:
            raise TranslationNotReadyError("La trascrizione non contiene segmenti.")
        path = self._translation_path(project.id, transcript.source_media_id)
        fingerprint = self._fingerprint(transcript.segments)

        # If a valid complete LLM translation already exists, approve it without overwriting user work.
        if path.is_file():
            try:
                existing = self._read_translation(path, transcript.source_media_id)
                if (
                    existing.source_fingerprint == fingerprint
                    and existing.model != self.PASSTHROUGH_MODEL
                    and not existing.failed_segment_ids
                    and len(existing.segments) == len(transcript.segments)
                    and existing.metadata is not None
                ):
                    self._validate_translation_against_source(existing, transcript.segments)
                    approved_existing = existing.model_copy(
                        update={
                            "approvals": TranslationApprovals(
                                transcript="approved",
                                translation="approved",
                                metadata="approved",
                            ),
                            "updated_at": datetime.now(timezone.utc),
                        }
                    )
                    self._write_translation(path, approved_existing)
                    return approved_existing
            except TranslationDataError:
                pass

        summary_text = " ".join(segment.text for segment in transcript.segments).strip()
        title_text = (project.name or "Video").strip()[:200] or "Video"
        description_text = (summary_text[:500] if summary_text else title_text)[:2000]
        segments = [
            TranslationSegment(
                id=segment.id,
                start=segment.start,
                end=segment.end,
                it=segment.text,
                ar=segment.text,
            )
            for segment in transcript.segments
        ]
        document = TranslationDocument(
            source_media_id=transcript.source_media_id,
            source_fingerprint=fingerprint,
            model=self.PASSTHROUGH_MODEL,
            provider=None,
            models_used=[],
            metadata=TranslationMetadata(
                title=title_text,
                description=description_text,
                tags=["video"],
            ),
            segments=segments,
            failed_segment_ids=[],
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            updated_at=datetime.now(timezone.utc),
        )
        self._write_translation(path, document)
        return document

    def get_job(
        self,
        project_id: UUID | str,
        job_id: UUID | str,
    ) -> TranslationJob:
        try:
            job_key = str(UUID(str(job_id)))
            project_key = str(UUID(str(project_id)))
        except ValueError as exc:
            raise TranslationNotFoundError("Traduzione non trovata.") from exc
        with self._lock:
            job = self._jobs.get(job_key)
            if job is None or self._job_projects.get(job_key) != project_key:
                raise TranslationNotFoundError("Traduzione non trovata.")
            return job.model_copy()

    def get_translation(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> TranslationDocument:
        transcript = self.transcript_service.get_transcript(project_id, source_media_id)
        path = self._translation_path(project_id, transcript.source_media_id)
        if not path.is_file():
            raise TranslationNotReadyError("La traduzione non è ancora disponibile.")
        document = self._read_translation(path, transcript.source_media_id)
        fingerprint = self._fingerprint(transcript.segments)
        if document.source_fingerprint != fingerprint:
            raise TranslationStaleSourceError(
                "La trascrizione originale è cambiata; translated.json è stato conservato."
            )
        self._validate_translation_against_source(document, transcript.segments)
        return document

    def save_translation(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        segments: list[EditableTranslationSegment],
        metadata: TranslationMetadata,
    ) -> TranslationDocument:
        transcript = self.transcript_service.get_transcript(project_id, source_media_id)
        path = self._translation_path(project_id, transcript.source_media_id)
        document = self._read_current_translation(
            path,
            transcript.source_media_id,
            transcript.segments,
        )
        if document.failed_segment_ids:
            raise TranslationNotReadyError(
                "Completa o riprendi tutti i segmenti prima di modificare la traduzione."
            )
        expected_ids = [segment.id for segment in transcript.segments]
        supplied_ids = [segment.id for segment in segments]
        if len(set(supplied_ids)) != len(supplied_ids) or set(supplied_ids) != set(expected_ids):
            raise TranslationDataError(
                "La modifica deve contenere una sola traduzione per ogni ID originale."
            )
        original_by_id = {segment.id: segment for segment in transcript.segments}
        translated_by_id = {segment.id: segment for segment in document.segments}
        changes_translation = False
        updated_segments = []
        for item in segments:
            previous = translated_by_id.get(item.id)
            if previous is None:
                raise TranslationDataError(
                    "Un segmento non tradotto non può essere modificato manualmente."
                )
            changes_translation = changes_translation or (
                previous.it != item.it or previous.ar != item.ar
            )
            source = original_by_id[item.id]
            updated_segments.append(
                TranslationSegment(
                    id=source.id,
                    start=source.start,
                    end=source.end,
                    it=item.it,
                    ar=item.ar,
                )
            )
        changes_metadata = document.metadata != metadata
        approval_updates = {}
        if changes_translation:
            approval_updates["translation"] = "draft"
        if changes_metadata:
            approval_updates["metadata"] = "draft"
        approvals = document.approvals.model_copy(update=approval_updates)
        updated = document.model_copy(
            update={
                "segments": updated_segments,
                "metadata": metadata,
                "approvals": approvals,
                "updated_at": datetime.now(timezone.utc),
            }
        )
        self._write_translation(path, updated)
        return updated

    def sync_arabic_segment(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        segment_id: str,
        italian_text: str,
    ) -> TranslationDocument:
        settings = self.settings_provider()
        self._configured_targets(settings)

        italian_text = italian_text.strip()
        if not italian_text or len(italian_text) > 5000:
            raise TranslationDataError("Il testo italiano deve contenere da 1 a 5000 caratteri.")

        transcript = self.transcript_service.get_transcript(project_id, source_media_id)
        path = self._translation_path(project_id, transcript.source_media_id)
        document = self._read_current_translation(
            path,
            transcript.source_media_id,
            transcript.segments,
        )
        if document.failed_segment_ids or len(document.segments) != len(transcript.segments):
            raise TranslationNotReadyError(
                "Completa tutte le traduzioni prima di sincronizzare l'arabo."
            )
        source_by_id = {segment.id: segment for segment in transcript.segments}
        translated_by_id = {segment.id: segment for segment in document.segments}
        if segment_id not in source_by_id or segment_id not in translated_by_id:
            raise TranslationDataError("Il segmento richiesto non è presente nella traduzione.")

        client = self.client_factory(
            settings,
            timeout=OpenAICompatibleClient.REQUEST_TIMEOUT_SECONDS,
        )
        arabic_text, completion = self._generate_egyptian_arabic(client, italian_text)
        current = translated_by_id[segment_id]
        changed = current.it != italian_text or current.ar != arabic_text
        source = source_by_id[segment_id]
        updated_segment = TranslationSegment(
            id=source.id,
            start=source.start,
            end=source.end,
            it=italian_text,
            ar=arabic_text,
        )
        updated_segments = [
            updated_segment if segment.id == segment_id else segment
            for segment in document.segments
        ]
        approvals = document.approvals.model_copy(
            update={"translation": "draft"} if changed else {}
        )
        updated = document.model_copy(
            update={
                "segments": updated_segments,
                "approvals": approvals,
                "updated_at": datetime.now(timezone.utc),
                **self._model_updates(document, completion),
            }
        )
        self._write_translation(path, updated)
        return updated

    def set_approval(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        item: str,
        target_status: str,
    ) -> TranslationDocument:
        transcript = self.transcript_service.get_transcript(project_id, source_media_id)
        path = self._translation_path(project_id, transcript.source_media_id)
        document = self._read_current_translation(
            path,
            transcript.source_media_id,
            transcript.segments,
        )
        if document.failed_segment_ids or len(document.segments) != len(transcript.segments):
            raise TranslationNotReadyError(
                "Completa tutte le traduzioni prima di revisionarle o approvarle."
            )
        if document.metadata is None:
            raise TranslationNotReadyError(
                "I metadati non sono disponibili per la revisione."
            )
        if item not in {"transcript", "translation", "metadata"}:
            raise TranslationApprovalError("Elemento di approvazione non valido.")
        if target_status not in {"reviewed", "approved"}:
            raise TranslationApprovalError("Stato di approvazione non valido.")
        current_status = getattr(document.approvals, item)
        if target_status == "approved" and current_status != "reviewed":
            raise TranslationApprovalError(
                "Prima di approvare, contrassegna il contenuto come revisionato."
            )
        updated_approvals = document.approvals.model_copy(
            update={item: target_status}
        )
        updated = document.model_copy(
            update={
                "approvals": updated_approvals,
                "updated_at": datetime.now(timezone.utc),
            }
        )
        self._write_translation(path, updated)
        return updated

    def render_readiness(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> RenderReadiness:
        document = self.get_translation(project_id, source_media_id)
        missing = [
            item
            for item in ("transcript", "translation", "metadata")
            if getattr(document.approvals, item) != "approved"
        ]
        return RenderReadiness(ready=not missing, missing_approvals=missing)

    def require_render_approvals(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> None:
        readiness = self.render_readiness(project_id, source_media_id)
        if not readiness.ready:
            labels = {
                "transcript": "trascrizione originale",
                "translation": "traduzione",
                "metadata": "metadati",
            }
            missing = ", ".join(labels[item] for item in readiness.missing_approvals)
            raise TranslationApprovalError(
                f"Operazione bloccata: approva prima {missing}."
            )

    def _read_current_translation(
        self,
        path: Path,
        source_media_id: UUID,
        original_segments: list[Any],
    ) -> TranslationDocument:
        if not path.is_file():
            raise TranslationNotReadyError("La traduzione non è ancora disponibile.")
        document = self._read_translation(path, source_media_id)
        if document.source_fingerprint != self._fingerprint(original_segments):
            raise TranslationStaleSourceError(
                "La trascrizione originale è cambiata; la traduzione esistente è stata conservata."
            )
        self._validate_translation_against_source(document, original_segments)
        return document

    def _run_translation(
        self,
        job_key: str,
        active_key: str,
        project_id: UUID,
        source_media_id: UUID,
        settings: Settings,
        trim_start_seconds: float | None = None,
        trim_end_seconds: float | None = None,
    ) -> None:
        document: TranslationDocument | None = None
        path: Path | None = None
        try:
            transcript = self.transcript_service.get_transcript(project_id, source_media_id)
            if not transcript.segments:
                raise TranslationNotReadyError("La trascrizione non contiene segmenti da tradurre.")
            path = self._translation_path(project_id, source_media_id)
            fingerprint = self._fingerprint(transcript.segments)
            source_by_id = {segment.id: segment for segment in transcript.segments}

            client = self.client_factory(settings)
            available_models = client.available_targets()
            if not available_models:
                raise LLMConfigurationError(
                    "Configura GROQ_API_KEY o OPENROUTER_API_KEY per tradurre."
                )

            if path.is_file():
                document = self._read_translation(path, source_media_id)
                if document.source_fingerprint != fingerprint:
                    raise TranslationDataError(
                        "La trascrizione originale è cambiata; translated.json è stato conservato."
                    )
                self._validate_translation_against_source(document, transcript.segments)
                # If previous file was created via skip-translation passthrough, replace with real LLM draft
                if document.model == self.PASSTHROUGH_MODEL:
                    document = TranslationDocument(
                        source_media_id=source_media_id,
                        source_fingerprint=fingerprint,
                        model=available_models[0].model,
                        provider=None,
                        metadata=None,
                        segments=[],
                        failed_segment_ids=[segment.id for segment in transcript.segments],
                        updated_at=datetime.now(timezone.utc),
                    )
                    self._write_translation(path, document)
            else:
                document = TranslationDocument(
                    source_media_id=source_media_id,
                    source_fingerprint=fingerprint,
                    model=available_models[0].model,
                    provider=None,
                    metadata=None,
                    segments=[],
                    failed_segment_ids=[segment.id for segment in transcript.segments],
                    updated_at=datetime.now(timezone.utc),
                )
                self._write_translation(path, document)

            translations = {segment.id: segment for segment in document.segments}
            total_segments = len(transcript.segments)
            failed_ids = set(document.failed_segment_ids)

            # Determine active trim window (optional fast-path for Shorts / trimmed clips)
            has_trim_window = trim_start_seconds is not None or trim_end_seconds is not None
            if has_trim_window:
                lo = max(0.0, (trim_start_seconds or 0.0) - self.TRIM_MARGIN_SECONDS)
                hi = (
                    trim_end_seconds + self.TRIM_MARGIN_SECONDS
                    if trim_end_seconds is not None
                    else float("inf")
                )
                window_ids = {
                    segment.id
                    for segment in transcript.segments
                    if segment.end >= lo and segment.start <= hi
                }
                if not window_ids:
                    window_ids = {segment.id for segment in transcript.segments}
            else:
                window_ids = {segment.id for segment in transcript.segments}
                # If a prior trim fast-path left untouched Arabic passthrough segments outside the trim,
                # translate them now when full-video translation is requested.
                for seg_id, existing_seg in list(translations.items()):
                    orig = source_by_id.get(seg_id)
                    if (
                        orig is not None
                        and existing_seg.it == orig.text
                        and existing_seg.ar == orig.text
                        and any("\u0600" <= ch <= "\u06FF" for ch in orig.text)
                    ):
                        translations.pop(seg_id, None)

            # Populate passthrough entries for segments outside the active trim window
            if has_trim_window:
                for segment in transcript.segments:
                    if segment.id not in window_ids and segment.id not in translations:
                        translations[segment.id] = TranslationSegment(
                            id=segment.id,
                            start=segment.start,
                            end=segment.end,
                            it=segment.text,
                            ar=segment.text,
                        )

            pending = [
                segment
                for segment in transcript.segments
                if segment.id in window_ids
                and (segment.id in failed_ids or segment.id not in translations)
            ]
            batch_size = max(1, int(self.BATCH_SIZE))
            batches = [
                pending[index : index + batch_size]
                for index in range(0, len(pending), batch_size)
            ]
            total_batches = max(1, len(batches))
            self._update_job(
                job_key,
                status="translating",
                progress=5,
                message="Catena Groq / OpenRouter pronta.",
                segment_count=total_segments,
                translated_count=len(translations),
                active_provider=available_models[0].provider,
                active_model=available_models[0].model,
            )

            persist_lock = threading.Lock()
            metadata_source_segments = (
                [segment for segment in transcript.segments if segment.id in window_ids]
                if has_trim_window
                else transcript.segments
            )
            metadata_source_text = " ".join(segment.text for segment in metadata_source_segments)

            def persist_metadata(
                metadata: TranslationMetadata,
                completion: LLMCompletion,
            ) -> None:
                nonlocal document
                with persist_lock:
                    document = document.model_copy(
                        update={
                            "metadata": metadata,
                            "updated_at": datetime.now(timezone.utc),
                            **self._model_updates(document, completion),
                        }
                    )
                    self._write_translation(path, document)

            def persist_batch(
                result: list[dict[str, str]],
                completion: LLMCompletion,
            ) -> None:
                nonlocal document
                with persist_lock:
                    for item in result:
                        source = source_by_id[item["id"]]
                        translations[item["id"]] = TranslationSegment(
                            id=source.id,
                            start=source.start,
                            end=source.end,
                            it=item["it"],
                            ar=item["ar"],
                        )
                    remaining = [
                        segment.id
                        for segment in transcript.segments
                        if segment.id not in translations
                    ]
                    document = document.model_copy(
                        update={
                            "segments": [
                                translations[segment.id]
                                for segment in transcript.segments
                                if segment.id in translations
                            ],
                            "failed_segment_ids": remaining,
                            "updated_at": datetime.now(timezone.utc),
                            **self._model_updates(document, completion),
                        }
                    )
                    self._write_translation(path, document)
                    translated_count = len(translations)
                    progress = min(95, 10 + round(85 * translated_count / total_segments))
                    self._update_job(
                        job_key,
                        status="translating",
                        progress=progress,
                        message=f"Tradotti {translated_count} segmenti su {total_segments}.",
                        segment_count=total_segments,
                        translated_count=translated_count,
                        active_provider=completion.provider,
                        active_model=completion.model,
                    )

            supports_parallel = bool(getattr(client, "supports_concurrent_requests", False))
            need_metadata = document.metadata is None
            total_tasks = (1 if need_metadata else 0) + len(batches)

            if supports_parallel and total_tasks >= 2:
                max_workers = max(2, min(int(self.MAX_PARALLEL_WORKERS), total_tasks))
                self._update_job(
                    job_key,
                    status="translating",
                    progress=8,
                    message=(
                        "Generazione metadati e traduzione parallela dei segmenti."
                        if need_metadata
                        else f"Traduzione parallela di {total_batches} batch con LLM."
                    ),
                    segment_count=total_segments,
                    translated_count=len(translations),
                )
                errors: list[Exception] = []
                with ThreadPoolExecutor(
                    max_workers=max_workers,
                    thread_name_prefix="llm-parallel",
                ) as pool:
                    future_kinds: dict[Any, str] = {}
                    if need_metadata:
                        metadata_future = pool.submit(
                            self._generate_metadata,
                            client,
                            metadata_source_text,
                        )
                        future_kinds[metadata_future] = "metadata"
                    for batch in batches:
                        payload = [{"id": segment.id, "text": segment.text} for segment in batch]
                        batch_future = pool.submit(
                            self._generate_translations_with_split,
                            client,
                            payload,
                        )
                        future_kinds[batch_future] = "batch"

                    for future in as_completed(future_kinds):
                        kind = future_kinds[future]
                        try:
                            result = future.result()
                            if kind == "metadata":
                                metadata, completion = result
                                persist_metadata(metadata, completion)
                                with persist_lock:
                                    translated_count = len(translations)
                                    progress = min(
                                        95,
                                        max(8, 10 + round(85 * translated_count / total_segments)),
                                    )
                                self._update_job(
                                    job_key,
                                    status="translating",
                                    progress=progress,
                                    message="Metadati pronti; traduzione segmenti in corso.",
                                    segment_count=total_segments,
                                    translated_count=translated_count,
                                    active_provider=completion.provider,
                                    active_model=completion.model,
                                )
                            else:
                                translated, completion = result
                                persist_batch(translated, completion)
                        except Exception as exc:
                            errors.append(exc)
                if errors:
                    raise errors[0]
            else:
                if need_metadata:
                    self._update_job(
                        job_key,
                        status="translating",
                        progress=8,
                        message="Generazione titolo, descrizione e tag con LLM.",
                        segment_count=total_segments,
                        translated_count=len(translations),
                    )
                    metadata, completion = self._generate_metadata(
                        client,
                        metadata_source_text,
                    )
                    persist_metadata(metadata, completion)

                for batch_index, batch in enumerate(batches):
                    self._update_job(
                        job_key,
                        status="translating",
                        progress=min(95, 10 + round(85 * len(translations) / total_segments)),
                        message=f"Traduzione batch {batch_index + 1}/{total_batches} con LLM.",
                        segment_count=total_segments,
                        translated_count=len(translations),
                    )
                    translated, completion = self._generate_translations_with_split(
                        client,
                        [{"id": segment.id, "text": segment.text} for segment in batch],
                    )
                    persist_batch(translated, completion)

            # Ensure passthrough segments outside trim window are persisted if pending was empty
            if has_trim_window and len(document.segments) != total_segments:
                with persist_lock:
                    remaining = [
                        segment.id
                        for segment in transcript.segments
                        if segment.id not in translations
                    ]
                    document = document.model_copy(
                        update={
                            "segments": [
                                translations[segment.id]
                                for segment in transcript.segments
                                if segment.id in translations
                            ],
                            "failed_segment_ids": remaining,
                            "updated_at": datetime.now(timezone.utc),
                        }
                    )
                    self._write_translation(path, document)

            if document.failed_segment_ids:
                raise LLMResponseValidationError(
                    "Alcuni segmenti non hanno una traduzione valida; puoi riprovare."
                )
            self._update_job(
                job_key,
                status="completed",
                progress=100,
                message="Traduzione completata e salvata in translated.json come bozza IA.",
                segment_count=total_segments,
                translated_count=len(translations),
            )
        except (LLMTranslationError, SourceMediaNotFoundError, TranscriptDataError,
                TranscriptNotReadyError, ProjectNotFoundError, ProjectDataError) as exc:
            save_error = self._save_failed_translation(path, document)
            self._update_job(
                job_key,
                status="failed",
                message="Traduzione non completata.",
                error=f"{exc} {save_error or ''}".strip(),
                segment_count=len(document.segments) if document else 0,
                translated_count=len(document.segments) if document else 0,
            )
        except Exception as exc:
            logger.exception("Errore imprevisto nella traduzione LLM")
            message = "Errore imprevisto durante la traduzione; original.json non è stato modificato."
            save_error = self._save_failed_translation(path, document)
            self._update_job(
                job_key,
                status="failed",
                message="Traduzione non completata.",
                error=f"{message} {save_error or ''}".strip(),
                segment_count=len(document.segments) if document else 0,
                translated_count=len(document.segments) if document else 0,
            )
        finally:
            with self._lock:
                if self._active_sources.get(active_key) == job_key:
                    self._active_sources.pop(active_key, None)

    def _generate_metadata(
        self,
        client: OpenAICompatibleClient,
        source_text: str,
    ) -> tuple[TranslationMetadata, LLMCompletion]:
        base_prompt = (
            "Genera metadati in italiano per questo video. Restituisci solo un oggetto JSON "
            "valido con title, description e tags. Non aggiungere fatti assenti dal testo.\n"
            f"Testo originale:\n{source_text}"
        )
        last_error: LLMResponseValidationError | None = None
        prompt = base_prompt
        for attempt in range(2):
            try:
                completion = client.complete_json(prompt)
                payload = self._parse_object(completion.text)
                if (
                    set(payload) != {"title", "description", "tags"}
                    or not isinstance(payload.get("title"), str)
                    or not isinstance(payload.get("description"), str)
                    or not isinstance(payload.get("tags"), list)
                    or any(not isinstance(tag, str) for tag in payload.get("tags", []))
                ):
                    raise LLMResponseValidationError(
                        "I metadati devono contenere solo title, description e tags validi."
                    )
                return TranslationMetadata.model_validate(payload), completion
            except (LLMResponseValidationError, ValidationError) as exc:
                last_error = LLMResponseValidationError(
                    "Metadati LLM non validi: titolo, descrizione o tag non rispettano lo schema."
                )
                if attempt == 0:
                    prompt = (
                        f"{base_prompt}\nLa risposta precedente non era valida ({exc}). "
                        "Correggila e restituisci soltanto JSON conforme allo schema."
                    )
        raise last_error or LLMResponseValidationError("Metadati LLM non validi.")

    def _generate_translations_with_split(
        self,
        client: OpenAICompatibleClient,
        source_segments: list[dict[str, str]],
    ) -> tuple[list[dict[str, str]], LLMCompletion]:
        try:
            return self._generate_translations(client, source_segments)
        except LLMResponseValidationError:
            split_size = max(1, int(self.SPLIT_FALLBACK_BATCH_SIZE))
            if len(source_segments) <= split_size:
                raise
            logger.warning(
                "Traduzione: batch da %d segmenti non valido/troncato; eseguo split automatico in sotto-batch da %d.",
                len(source_segments),
                split_size,
            )
            combined: list[dict[str, str]] = []
            last_completion: LLMCompletion | None = None
            for offset in range(0, len(source_segments), split_size):
                sub_batch = source_segments[offset : offset + split_size]
                items, completion = self._generate_translations(client, sub_batch)
                combined.extend(items)
                last_completion = completion
            assert last_completion is not None
            return combined, last_completion

    def _generate_translations(
        self,
        client: OpenAICompatibleClient,
        source_segments: list[dict[str, str]],
    ) -> tuple[list[dict[str, str]], LLMCompletion]:
        expected_ids = [segment["id"] for segment in source_segments]
        base_prompt = (
            "Per ogni segmento, il campo it deve essere una traduzione naturale e fedele "
            "in italiano del parlato. Il campo ar NON deve essere una traduzione in arabo "
            "standard o classico (Fusha/MSA): deve essere esclusivamente la pulizia e "
            "correzione ortografica e della punteggiatura della trascrizione originale "
            "in arabo egiziano (العامية المصرية). Mantieni fedelmente le parole e il "
            "dialetto egiziano del parlante; correggi solo refusi di trascrizione Whisper "
            "e punteggiatura, senza riformulare né normalizzare in Fusha. "
            "Restituisci solo un oggetto JSON valido (con virgolette doppie escapate correttamente) "
            "con l'array segments; ogni elemento deve contenere esattamente id, it e ar. Usa ogni ID "
            "ricevuto una sola volta. Non creare, rimuovere o modificare ID. Non aggiungere "
            "timestamp o altri campi.\n"
            f"Segmenti originali:\n{json.dumps(source_segments, ensure_ascii=False)}"
        )
        prompt = base_prompt
        last_error: LLMResponseValidationError | None = None
        for attempt in range(2):
            try:
                completion = client.complete_json(prompt)
                payload = self._parse_object(completion.text)
                if set(payload) != {"segments"} or not isinstance(payload["segments"], list):
                    raise LLMResponseValidationError("La risposta deve contenere solo segments.")
                items = payload["segments"]
                if any(
                    not isinstance(item, dict) or set(item) != {"id", "it", "ar"}
                    or any(not isinstance(item.get(key), str) for key in ("id", "it", "ar"))
                    for item in items
                ):
                    raise LLMResponseValidationError(
                        "Ogni risultato deve contenere solo id, it e ar in formato testo."
                    )
                returned_ids = [item["id"] for item in items]
                if Counter(returned_ids) != Counter(expected_ids):
                    raise LLMResponseValidationError(
                        "Gli ID mancanti, duplicati o non richiesti non sono approvabili."
                    )
                for item in items:
                    item["id"] = item["id"].strip()
                    item["it"] = item["it"].strip()
                    item["ar"] = item["ar"].strip()
                    if (
                        not item["id"]
                        or not item["it"]
                        or not item["ar"]
                        or len(item["it"]) > 5000
                        or len(item["ar"]) > 5000
                    ):
                        raise LLMResponseValidationError(
                            "Le traduzioni devono avere ID e testi validi."
                        )
                return items, completion
            except (LLMResponseValidationError, ValidationError, json.JSONDecodeError) as exc:
                last_error = LLMResponseValidationError(str(exc))
                if attempt == 0:
                    prompt = (
                        f"{base_prompt}\nCorrezione controllata: la risposta precedente non "
                        f"rispettava il contratto ({exc}). Restituisci esattamente una voce "
                        f"per ciascuno di questi ID, senza altri ID: {json.dumps(expected_ids)}."
                    )
        raise last_error or LLMResponseValidationError("Risposta di traduzione non valida.")

    def _generate_egyptian_arabic(
        self,
        client: OpenAICompatibleClient,
        italian_text: str,
    ) -> tuple[str, LLMCompletion]:
        prompt = (
            "Il testo italiano seguente corrisponde a un segmento parlato in arabo "
            "egiziano. Restituisci un oggetto JSON con la sola chiave ar. Scrivi in "
            "arabo egiziano colloquiale (العامية المصرية), non in arabo standard/classico "
            "(Fusha/MSA), mantenendo il significato e una formulazione naturale da parlato.\n"
            f"Testo italiano del segmento:\n{italian_text}"
        )
        completion = client.complete_json(prompt)
        payload = self._parse_object(completion.text)
        arabic_text = payload.get("ar")
        if (
            set(payload) != {"ar"}
            or not isinstance(arabic_text, str)
            or not arabic_text.strip()
            or len(arabic_text.strip()) > 5000
        ):
            raise LLMResponseValidationError(
                "LLM deve restituire solo un testo arabo egiziano valido."
            )
        return arabic_text.strip(), completion

    @staticmethod
    def _parse_object(raw: str) -> dict[str, Any]:
        cleaned = re.sub(r"<think>.*?</think>", "", raw, flags=re.DOTALL | re.IGNORECASE).strip()
        if cleaned.startswith("```"):
            cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
            cleaned = re.sub(r"\s*```$", "", cleaned).strip()
        try:
            payload = json.loads(cleaned, strict=False)
        except json.JSONDecodeError:
            start = cleaned.find("{")
            end = cleaned.rfind("}")
            if start == -1 or end == -1 or end <= start:
                raise LLMResponseValidationError("La risposta LLM non è JSON valido.")
            try:
                payload = json.loads(cleaned[start : end + 1], strict=False)
            except json.JSONDecodeError as exc:
                raise LLMResponseValidationError("La risposta LLM non è JSON valido.") from exc
        if not isinstance(payload, dict):
            raise LLMResponseValidationError("La risposta LLM deve essere un oggetto JSON.")
        return payload

    def _save_failed_translation(
        self,
        path: Path | None,
        document: TranslationDocument | None,
    ) -> str | None:
        if path is None or document is None:
            return None
        try:
            failed = document.model_copy(
                update={
                    "failed_segment_ids": list(dict.fromkeys(document.failed_segment_ids)),
                    "updated_at": datetime.now(timezone.utc),
                }
            )
            self._write_translation(path, failed)
        except TranslationDataError as save_error:
            return str(save_error)
        return None

    @staticmethod
    def _model_updates(
        document: TranslationDocument,
        completion: LLMCompletion,
    ) -> dict[str, Any]:
        label = f"{completion.provider}:{completion.model}"
        models_used = list(document.models_used)
        if label not in models_used:
            models_used.append(label)
        return {
            "provider": completion.provider,
            "model": completion.model,
            "models_used": models_used,
        }

    def _translation_path(self, project_id: UUID | str, source_media_id: UUID) -> Path:
        transcripts_directory = self.project_manager.get_project_transcripts_dir(project_id)
        media_directory = transcripts_directory / str(source_media_id)
        if (
            media_directory.is_symlink()
            or media_directory.resolve().parent != transcripts_directory.resolve()
        ):
            raise ProjectDataError("Il percorso della traduzione non è valido.")
        media_directory.mkdir(exist_ok=True)
        return media_directory / "translated.json"

    @staticmethod
    def _read_translation(path: Path, source_media_id: UUID) -> TranslationDocument:
        if path.is_symlink():
            raise TranslationDataError("translated.json non può essere un collegamento simbolico.")
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            document = TranslationDocument.model_validate(raw)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValidationError) as exc:
            raise TranslationDataError(
                "translated.json non è valido; il file esistente è stato conservato."
            ) from exc
        if document.source_media_id != source_media_id:
            raise TranslationDataError(
                "L'ID sorgente in translated.json non corrisponde; il file è stato conservato."
            )
        ids = [segment.id for segment in document.segments]
        if len(set(ids)) != len(ids) or len(set(document.failed_segment_ids)) != len(
            document.failed_segment_ids
        ):
            raise TranslationDataError(
                "translated.json contiene ID duplicati; il file esistente è stato conservato."
            )
        if set(ids).intersection(document.failed_segment_ids):
            raise TranslationDataError(
                "translated.json marca come falliti segmenti già tradotti; il file è stato conservato."
            )
        return document

    @staticmethod
    def _validate_translation_against_source(
        document: TranslationDocument,
        original_segments: list[Any],
    ) -> None:
        source_by_id = {segment.id: segment for segment in original_segments}
        if any(segment.id not in source_by_id for segment in document.segments):
            raise TranslationDataError(
                "translated.json contiene ID non presenti nell'originale; file conservato."
            )
        if any(segment_id not in source_by_id for segment_id in document.failed_segment_ids):
            raise TranslationDataError(
                "translated.json contiene ID falliti non presenti nell'originale; file conservato."
            )
        for translated in document.segments:
            source = source_by_id[translated.id]
            if translated.start != source.start or translated.end != source.end:
                raise TranslationDataError(
                    "I timestamp in translated.json differiscono dall'originale; file conservato."
                )

    @staticmethod
    def _fingerprint(original_segments: list[Any]) -> str:
        source = [
            {"id": segment.id, "start": segment.start, "end": segment.end, "text": segment.text}
            for segment in original_segments
        ]
        encoded = json.dumps(source, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

    @staticmethod
    def _write_translation(path: Path, document: TranslationDocument) -> None:
        if path.is_symlink():
            raise TranslationDataError("translated.json non può essere un collegamento simbolico.")
        temporary_path: Path | None = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                newline="\n",
                dir=path.parent,
                prefix=".translated.",
                suffix=".tmp",
                delete=False,
            ) as output:
                temporary_path = Path(output.name)
                json.dump(
                    document.model_dump(mode="json"),
                    output,
                    ensure_ascii=False,
                    indent=2,
                    allow_nan=False,
                )
                output.write("\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary_path, path)
        except (OSError, TypeError, ValueError) as exc:
            raise TranslationDataError(
                "Impossibile salvare atomicamente translated.json."
            ) from exc
        finally:
            if temporary_path is not None and temporary_path.exists():
                temporary_path.unlink()

    def _update_job(self, job_id: str, **updates: object) -> None:
        with self._lock:
            job = self._jobs[job_id]
            now = datetime.now(timezone.utc)
            next_status = str(updates.get("status", job.status))
            next_progress = float(updates.get("progress", job.progress))
            elapsed_seconds, eta_seconds = compute_job_timing(job.created_at, next_progress, now)
            if next_status in {"completed", "failed"}:
                eta_seconds = None
            self._jobs[job_id] = job.model_copy(
                update={
                    **updates,
                    "elapsed_seconds": elapsed_seconds,
                    "eta_seconds": eta_seconds,
                    "updated_at": now,
                }
            )
