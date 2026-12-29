from __future__ import annotations

import json
import math
import re
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable
from uuid import uuid4

try:
    from api._auth import (
        COHERE_TRANSCRIPTIONS_URL,
        GROQ_TRANSCRIPTIONS_URL,
        USER_AGENT,
        get_cohere_api_key,
        get_cohere_asr_model,
        get_groq_api_key,
        get_header,
        get_whisper_model,
        parse_content_length,
        parse_multipart_form_data,
        read_request_body,
        redact_secrets,
        require_auth,
        send_json,
    )
    from api._llm import parse_retry_after
except ImportError:
    from _auth import (
        COHERE_TRANSCRIPTIONS_URL,
        GROQ_TRANSCRIPTIONS_URL,
        USER_AGENT,
        get_cohere_api_key,
        get_cohere_asr_model,
        get_groq_api_key,
        get_header,
        get_whisper_model,
        parse_content_length,
        parse_multipart_form_data,
        read_request_body,
        redact_secrets,
        require_auth,
        send_json,
    )
    from _llm import parse_retry_after

MAX_CHUNK_UPLOAD_BYTES = 4_200_000
ASR_TIMEOUT_SECONDS = 55.0
WHISPER_TIMEOUT_SECONDS = ASR_TIMEOUT_SECONDS
VALID_ASR_PROVIDERS = {"cohere", "groq"}

# Deterministic word -> segment grouping parameters for Cohere Transcribe 2.0
SEGMENT_PAUSE_SPLIT_SECONDS = 0.55
SEGMENT_MAX_WORDS = 11
SEGMENT_MAX_DURATION_SECONDS = 5.5
_SENTENCE_END_RE = re.compile(r"[.؟!،?؛…]+$")
_LANG_RE = re.compile(r"^[a-zA-Z]{2,5}$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SAFE_CHUNK_ID_RE = re.compile(r"[^A-Za-z0-9._:-]+")
_SAFE_MIME_RE = re.compile(r"^[A-Za-z0-9.+_-]+/[A-Za-z0-9.+_-]+$")
_ALLOWED_AUDIO_MIME_PREFIXES = ("audio/", "video/mp4", "video/webm", "application/ogg", "application/octet-stream")

_MONTHLY_QUOTA_PATTERNS = (
    "monthly",
    "1,000",
    "1000",
    "trial api",
    "trial limit",
    "trial key",
    "credit",
    "credits",
    "quota",
    "billing",
    "usage limit",
    "exhausted",
    "exceeded your current",
    "calls per month",
    "requests per month",
)
_PER_MINUTE_PATTERNS = (
    "per minute",
    "requests/min",
    "req/min",
    "rpm",
    "20 requests",
    "rate limit exceeded",
)
_RATE_LIMIT_HEADER_KEYS = (
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
    "x-ratelimit-limit-requests",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-reset-requests",
    "x-trial-endpoint-call-limit",
    "x-trial-endpoint-call-remaining",
    "x-endpoint-monthly-call-limit",
    "retry-after",
)


def _sanitize_audio_filename(raw_name: str, *, default_ext: str = "wav") -> str:
    cleaned = _SAFE_FILENAME_RE.sub("_", (raw_name or "").strip()).strip("._")
    if not cleaned:
        return f"chunk.{default_ext}"
    if "." not in cleaned:
        return f"{cleaned}.{default_ext}"
    return cleaned[:80]


def _sanitize_audio_mime(raw_mime: str, *, default_mime: str = "audio/wav") -> str:
    cand = (raw_mime or "").split(";", 1)[0].strip().lower()
    if not cand or not _SAFE_MIME_RE.fullmatch(cand):
        return default_mime
    if not any(cand == p or (p.endswith("/") and cand.startswith(p)) for p in _ALLOWED_AUDIO_MIME_PREFIXES):
        return default_mime
    return cand


def _extract_rate_limit_headers(headers: Any) -> dict[str, Any]:
    """Extracts any rate-limit / quota headers returned by upstream ASR APIs."""
    if headers is None:
        return {}
    out: dict[str, Any] = {}
    items: list[tuple[str, str]] = []
    if hasattr(headers, "items"):
        items = [(str(k), str(v)) for k, v in headers.items()]
    for raw_k, raw_v in items:
        lk = raw_k.strip().lower()
        if lk in _RATE_LIMIT_HEADER_KEYS or lk.startswith("x-ratelimit-") or lk.startswith("x-trial-"):
            val = raw_v.strip()
            if not val:
                continue
            if re.fullmatch(r"\d+", val):
                out[lk] = int(val)
            else:
                try:
                    out[lk] = float(val)
                except ValueError:
                    out[lk] = val
    return out


def _is_cohere_monthly_quota_exhausted(detail: str, rate_limit: dict[str, Any]) -> bool:
    """
    Distinguishes Cohere's 1,000 req/month Trial quota exhaustion from temporary 20 req/min
    or short-window burst limits.
    IMPORTANT: Never trust generic/short-window headers like `x-ratelimit-remaining` or
    `x-trial-endpoint-call-remaining` (which reflect burst/bucket caps like 19 or 99) as
    monthly exhaustion; rely strictly on explicit monthly quota error messages.
    """
    _ = rate_limit  # RPM/burst telemetry only — never used to declare monthly exhaustion
    low = (detail or "").lower()
    has_monthly_signal = any(pat in low for pat in _MONTHLY_QUOTA_PATTERNS)
    has_per_min_signal = any(pat in low for pat in _PER_MINUTE_PATTERNS)

    if has_monthly_signal and not has_per_min_signal:
        return True
    # Explicit monthly keywords override generic "rate limit" wording
    if any(k in low for k in ("monthly", "per month", "1,000", "1000", "trial key", "credit", "billing")):
        return True
    return False


def _normalize_word_list(raw_words: Any) -> list[dict[str, Any]]:
    words: list[dict[str, Any]] = []
    if not isinstance(raw_words, list):
        return words
    for w in raw_words:
        if not isinstance(w, dict):
            continue
        word_text = str(w.get("word") if w.get("word") is not None else (w.get("text") or "")).strip()
        if not word_text:
            continue
        try:
            raw_start = float(w.get("start") or 0.0)
            raw_end = float(w.get("end") or raw_start)
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(raw_start) and math.isfinite(raw_end)):
            continue
        start = max(0.0, round(raw_start, 3))
        end = max(start + 0.01, round(raw_end, 3))
        words.append(
            {
                "word": word_text,
                "start": start,
                "end": end,
            }
        )
    words.sort(key=lambda item: (item["start"], item["end"]))
    return words


def build_segments_from_words(
    words: list[dict[str, Any]],
    fallback_text: str = "",
    duration: float = 0.0,
    *,
    pause_threshold: float = SEGMENT_PAUSE_SPLIT_SECONDS,
    max_words: int = SEGMENT_MAX_WORDS,
    max_duration: float = SEGMENT_MAX_DURATION_SECONDS,
) -> list[dict[str, Any]]:
    """
    Deterministically groups word-level timestamps into natural phrases/segments.
    Required for Cohere Transcribe 2.0 (`verbose_json` + `timestamp_granularities[]=word`),
    which returns `segments: []` and places all timing data in `words`.
    Splits on:
      - Pause >= 0.55s between consecutive words
      - Sentence/clause punctuation (. ؟ ! ، ? ؛ …)
      - Max ~11 words or ~5.5s per segment
    Every emitted segment retains its own `words: [{word, start, end}]` array.
    """
    clean_words = _normalize_word_list(words)
    if not clean_words:
        text = str(fallback_text or "").strip()
        if not text:
            return []
        end_ts = max(0.02, round(float(duration or 0.0), 3))
        return [
            {
                "id": "seg-000001",
                "start": 0.0,
                "end": end_ts,
                "text": text,
                "words": [],
            }
        ]

    groups: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []

    for w in clean_words:
        if current:
            prev = current[-1]
            gap = w["start"] - prev["end"]
            projected_dur = w["end"] - current[0]["start"]
            should_split_before = (
                gap >= pause_threshold
                or len(current) >= max_words
                or projected_dur > max_duration
            )
            if should_split_before:
                groups.append(current)
                current = []

        current.append(w)

        if _SENTENCE_END_RE.search(w["word"]):
            groups.append(current)
            current = []

    if current:
        groups.append(current)

    segments: list[dict[str, Any]] = []
    for idx, group in enumerate(groups, start=1):
        seg_text = " ".join(item["word"] for item in group).strip()
        if not seg_text:
            continue
        seg_start = round(max(0.0, float(group[0]["start"])), 3)
        seg_end = round(max(seg_start + 0.02, float(group[-1]["end"])), 3)
        segments.append(
            {
                "id": f"seg-{idx:06d}",
                "start": seg_start,
                "end": seg_end,
                "text": seg_text,
                "words": [
                    {"word": item["word"], "start": item["start"], "end": item["end"]}
                    for item in group
                ],
            }
        )
    return segments


def _build_multipart_body(
    fields: list[tuple[str, str]],
    *,
    audio_bytes: bytes,
    filename: str,
    mime_type: str,
    default_ext: str,
) -> tuple[bytes, str]:
    boundary = f"clipflow-web-{uuid4().hex}"
    parts: list[bytes] = []
    for name, value in fields:
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                f"{value}\r\n"
            ).encode("utf-8")
        )

    safe_fn = _sanitize_audio_filename(filename, default_ext=default_ext)
    default_mime = "audio/wav" if default_ext == "wav" else "audio/mp4"
    safe_mime = _sanitize_audio_mime(mime_type, default_mime=default_mime)
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{safe_fn}"\r\n'
            f"Content-Type: {safe_mime}\r\n\r\n"
        ).encode("utf-8")
    )
    parts.append(audio_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("ascii"))
    return b"".join(parts), boundary


def _build_cohere_multipart_request(
    *,
    api_key: str,
    model: str,
    audio_bytes: bytes,
    filename: str,
    mime_type: str,
    language: str,
) -> urllib.request.Request:
    # Cohere Transcribe 2.0 v2 spec:
    # - `language` is MANDATORY (ISO-639-1 or "auto")
    # - `timestamp_granularities[]` supports ONLY "word" (NOT "segment")
    # - `transcript_mode="verbatim"` for literal transcription
    resolved_lang = language if (language and (language == "auto" or _LANG_RE.fullmatch(language))) else "auto"
    fields = [
        ("model", model),
        ("language", resolved_lang),
        ("response_format", "verbose_json"),
        ("timestamp_granularities[]", "word"),
        ("transcript_mode", "verbatim"),
        ("temperature", "0"),
    ]
    body, boundary = _build_multipart_body(
        fields,
        audio_bytes=audio_bytes,
        filename=filename or "chunk.wav",
        mime_type=mime_type or "audio/wav",
        default_ext="wav",
    )
    return urllib.request.Request(
        COHERE_TRANSCRIPTIONS_URL,
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )


def _build_groq_multipart_request(
    *,
    api_key: str,
    model: str,
    audio_bytes: bytes,
    filename: str,
    mime_type: str,
    language: str | None,
) -> urllib.request.Request:
    fields = [
        ("model", model),
        ("response_format", "verbose_json"),
        ("timestamp_granularities[]", "segment"),
        ("timestamp_granularities[]", "word"),
        ("temperature", "0"),
    ]
    if language:
        fields.append(("language", language))

    body, boundary = _build_multipart_body(
        fields,
        audio_bytes=audio_bytes,
        filename=filename or "chunk.m4a",
        mime_type=mime_type or "audio/mp4",
        default_ext="m4a",
    )
    return urllib.request.Request(
        GROQ_TRANSCRIPTIONS_URL,
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )


def _attach_words_to_segments(segments: list[dict[str, Any]], words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not segments:
        return segments
    for seg in segments:
        if isinstance(seg.get("words"), list) and seg["words"]:
            continue
        s0 = float(seg.get("start") or 0.0)
        s1 = float(seg.get("end") or s0)
        seg["words"] = [
            {"word": w["word"], "start": w["start"], "end": w["end"]}
            for w in words
            if (s0 - 0.08) <= ((w["start"] + w["end"]) / 2.0) <= (s1 + 0.08)
        ]
    return segments


def _normalize_cohere_response(
    raw_bytes: bytes,
    fallback_language: str,
    *,
    model: str,
    rate_limit: dict[str, Any],
) -> dict[str, Any]:
    parsed = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("Risposta Cohere Transcribe non valida.")

    words = _normalize_word_list(parsed.get("words"))
    fallback_text = str(parsed.get("text") or "").strip()

    max_end = max((w["end"] for w in words), default=0.0)
    duration_raw = parsed.get("duration")
    try:
        duration = round(max(max_end, float(duration_raw)), 3) if duration_raw is not None else round(max_end, 3)
    except (TypeError, ValueError):
        duration = round(max_end, 3)

    # Cohere v2 returns segments=[] with verbose_json + word timestamps; reconstruct deterministically!
    raw_segments = parsed.get("segments")
    segments: list[dict[str, Any]] = []
    if isinstance(raw_segments, list) and len(raw_segments) > 0:
        for idx, seg in enumerate(raw_segments, start=1):
            if not isinstance(seg, dict):
                continue
            seg_text = str(seg.get("text") or "").strip()
            if not seg_text:
                continue
            s_start = max(0.0, round(float(seg.get("start") or 0.0), 3))
            s_end = max(s_start + 0.02, round(float(seg.get("end") or s_start), 3))
            if s_end > max_end:
                max_end = s_end
            seg_words = _normalize_word_list(seg.get("words"))
            segments.append(
                {
                    "id": f"seg-{idx:06d}",
                    "start": s_start,
                    "end": s_end,
                    "text": seg_text,
                    "words": seg_words,
                }
            )
        if segments:
            _attach_words_to_segments(segments, words)

    if not segments:
        segments = build_segments_from_words(words, fallback_text=fallback_text, duration=duration)

    if segments:
        max_end = max(max_end, max(s["end"] for s in segments))
        duration = round(max(duration, max_end), 3)

    text = fallback_text or " ".join(s["text"] for s in segments).strip()
    language = str(parsed.get("language") or fallback_language or "ar").strip()
    return {
        "provider": "cohere",
        "model": model,
        "text": text,
        "language": language,
        "duration": duration,
        "segments": segments,
        "words": words,
        "rate_limit": rate_limit,
    }


def _normalize_whisper_response(
    raw_bytes: bytes,
    fallback_language: str,
    *,
    model: str = "",
    rate_limit: dict[str, Any] | None = None,
) -> dict[str, Any]:
    parsed = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("Risposta Groq Whisper non valida.")
    raw_segments = parsed.get("segments")
    if not isinstance(raw_segments, list):
        raise ValueError("La risposta Groq non contiene i segmenti.")

    segments: list[dict[str, Any]] = []
    nested_words: list[dict[str, Any]] = []
    max_end = 0.0

    for idx, seg in enumerate(raw_segments):
        if not isinstance(seg, dict):
            continue
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        start = max(0.0, round(float(seg.get("start") or 0.0), 3))
        end = max(start + 0.02, round(float(seg.get("end") or start), 3))
        if end > max_end:
            max_end = end
        seg_words_raw = seg.get("words")
        seg_words = _normalize_word_list(seg_words_raw)
        if isinstance(seg_words_raw, list):
            for w in seg_words_raw:
                if isinstance(w, dict):
                    nested_words.append(w)
        segments.append(
            {
                "id": f"seg-{idx + 1:06d}",
                "start": start,
                "end": end,
                "text": text,
                "words": seg_words,
            }
        )

    raw_words = parsed.get("words")
    word_source = raw_words if isinstance(raw_words, list) and raw_words else nested_words
    words = _normalize_word_list(word_source)
    for w in words:
        if w["end"] > max_end:
            max_end = w["end"]
    _attach_words_to_segments(segments, words)

    duration_raw = parsed.get("duration")
    try:
        duration = round(max(max_end, float(duration_raw)), 3) if duration_raw is not None else round(max_end, 3)
    except (TypeError, ValueError):
        duration = round(max_end, 3)

    text = str(parsed.get("text") or "").strip() or " ".join(s["text"] for s in segments)
    language = str(parsed.get("language") or fallback_language or "ar").strip()
    return {
        "provider": "groq",
        "model": model or get_whisper_model(),
        "text": text,
        "language": language,
        "duration": duration,
        "segments": segments,
        "words": words,
        "rate_limit": rate_limit or {},
    }


def _extract_http_error_detail(exc: urllib.error.HTTPError) -> str:
    detail = ""
    try:
        err_text = exc.read().decode("utf-8", errors="replace").strip()
        if err_text:
            try:
                parsed_err = json.loads(err_text)
                if isinstance(parsed_err, dict):
                    if isinstance(parsed_err.get("message"), str) and parsed_err["message"].strip():
                        detail = parsed_err["message"]
                    else:
                        err_obj = parsed_err.get("error")
                        if isinstance(err_obj, dict) and isinstance(err_obj.get("message"), str):
                            detail = err_obj["message"]
                        elif isinstance(err_obj, str):
                            detail = err_obj
                        else:
                            detail = err_text
                else:
                    detail = err_text
            except json.JSONDecodeError:
                detail = err_text
    except Exception:
        detail = ""
    finally:
        try:
            exc.close()
        except Exception:
            pass
    return redact_secrets(" ".join(detail.split()))[:260]


def _utc_month_key(now: int | None = None) -> str:
    dt = datetime.fromtimestamp(int(now), tz=timezone.utc) if now is not None else datetime.now(timezone.utc)
    return dt.strftime("%Y-%m")


def _transcribe_with_cohere(
    *,
    audio_file: dict[str, Any],
    language: str,
    sender: Callable[..., Any],
    chunk_id: str = "",
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    """
    Calls ONLY Cohere Transcribe 2.0 v2 (`POST https://api.cohere.com/v2/audio/transcriptions`).
    STRICT ANTI-GROQ RULE: NEVER falls back to Groq on ANY error (429, 5xx, timeout, missing key, parse error).
    """
    api_key = get_cohere_api_key()
    model = get_cohere_asr_model()
    if not api_key:
        return (
            503,
            {
                "detail": "COHERE_API_KEY non configurata nelle variabili ambiente di Vercel.",
                "code": "cohere_not_configured",
                "provider": "cohere",
                "model": model,
            },
            [],
        )

    req = _build_cohere_multipart_request(
        api_key=api_key,
        model=model,
        audio_bytes=audio_file["data"],
        filename=audio_file.get("filename") or "chunk.wav",
        mime_type=audio_file.get("content_type") or "audio/wav",
        language=language,
    )

    try:
        with sender(req, timeout=ASR_TIMEOUT_SECONDS) as resp:
            raw_resp = resp.read()
            rate_limit = _extract_rate_limit_headers(getattr(resp, "headers", None))
    except urllib.error.HTTPError as exc:
        status = int(getattr(exc, "code", 502) or 502)
        err_headers = getattr(exc, "headers", None)
        rate_limit = _extract_rate_limit_headers(err_headers)
        retry_after = parse_retry_after(err_headers) if status == 429 else None
        detail = _extract_http_error_detail(exc)
        if status == 429:
            quota_exhausted = _is_cohere_monthly_quota_exhausted(detail, rate_limit)
            wait_sec = retry_after or 15
            msg = (
                "Quota mensile Cohere esaurita (1.000 richieste/mese). Passa manualmente a Groq Backup se desideri continuare."
                if quota_exhausted
                else "Limite temporaneo Cohere (20 req/min) raggiunto. Attendi pochi secondi."
            )
            if detail:
                msg = f"{msg} ({detail})"
            return (
                429,
                {
                    "detail": msg,
                    "provider": "cohere",
                    "model": model,
                    "retry_after": wait_sec,
                    "retry_after_seconds": wait_sec,
                    "quota_exhausted": quota_exhausted,
                    "rate_limit": rate_limit,
                },
                [("Retry-After", str(wait_sec))],
            )
        if status in (401, 403):
            return (
                502,
                {
                    "detail": f"Cohere ha rifiutato la chiave API (HTTP {status}).",
                    "provider": "cohere",
                    "model": model,
                },
                [],
            )
        return (
            502,
            {
                "detail": f"Errore Cohere Transcribe 2.0 (HTTP {status})" + (f": {detail}" if detail else "."),
                "provider": "cohere",
                "model": model,
            },
            [],
        )
    except (urllib.error.URLError, TimeoutError, OSError):
        return (
            504,
            {
                "detail": "Timeout o errore di rete verso Cohere Transcribe 2.0.",
                "provider": "cohere",
                "model": model,
            },
            [],
        )

    try:
        normalized = _normalize_cohere_response(
            raw_resp,
            language if language != "auto" else "ar",
            model=model,
            rate_limit=rate_limit,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        return (
            502,
            {
                "detail": f"Risposta Cohere Transcribe non valida: {exc}",
                "provider": "cohere",
                "model": model,
            },
            [],
        )

    safe_call_id = _SAFE_CHUNK_ID_RE.sub("", (chunk_id or "").strip())[:96] or f"cohere-{uuid4().hex}"
    normalized["cohere_calls_used"] = 1
    normalized["cohere_month"] = _utc_month_key(now)
    normalized["cohere_call_id"] = safe_call_id
    return (200, normalized, [])


def _transcribe_with_groq(
    *,
    audio_file: dict[str, Any],
    language: str | None,
    sender: Callable[..., Any],
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    """Manual backup ASR path using Groq Whisper (`whisper-large-v3` default)."""
    api_key = get_groq_api_key()
    model = get_whisper_model()
    if not api_key:
        return (
            503,
            {
                "detail": "GROQ_API_KEY non configurata nelle variabili ambiente di Vercel.",
                "code": "groq_not_configured",
                "provider": "groq",
                "model": model,
            },
            [],
        )

    req = _build_groq_multipart_request(
        api_key=api_key,
        model=model,
        audio_bytes=audio_file["data"],
        filename=audio_file.get("filename") or "chunk.m4a",
        mime_type=audio_file.get("content_type") or "audio/mp4",
        language=language,
    )

    try:
        with sender(req, timeout=ASR_TIMEOUT_SECONDS) as resp:
            raw_resp = resp.read()
            rate_limit = _extract_rate_limit_headers(getattr(resp, "headers", None))
    except urllib.error.HTTPError as exc:
        status = int(getattr(exc, "code", 502) or 502)
        err_headers = getattr(exc, "headers", None)
        rate_limit = _extract_rate_limit_headers(err_headers)
        retry_after = parse_retry_after(err_headers) if status == 429 else None
        detail = _extract_http_error_detail(exc)
        if status == 429:
            wait_sec = retry_after or 15
            return (
                429,
                {
                    "detail": "Limite Groq Whisper raggiunto temporaneamente. Riprova tra pochi secondi.",
                    "provider": "groq",
                    "model": model,
                    "retry_after": wait_sec,
                    "retry_after_seconds": wait_sec,
                    "quota_exhausted": False,
                    "rate_limit": rate_limit,
                },
                [("Retry-After", str(wait_sec))],
            )
        if status in (401, 403):
            return (
                502,
                {
                    "detail": f"Groq ha rifiutato la chiave API (HTTP {status}).",
                    "provider": "groq",
                    "model": model,
                },
                [],
            )
        return (
            502,
            {
                "detail": f"Errore Groq Whisper (HTTP {status})" + (f": {detail}" if detail else "."),
                "provider": "groq",
                "model": model,
            },
            [],
        )
    except (urllib.error.URLError, TimeoutError, OSError):
        return (
            504,
            {
                "detail": "Timeout o errore di rete verso Groq Whisper.",
                "provider": "groq",
                "model": model,
            },
            [],
        )

    try:
        normalized = _normalize_whisper_response(
            raw_resp,
            language or "ar",
            model=model,
            rate_limit=rate_limit,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        return (
            502,
            {
                "detail": f"Risposta Groq Whisper non valida: {exc}",
                "provider": "groq",
                "model": model,
            },
            [],
        )

    return (200, normalized, [])


def handle_transcribe_chunk(
    headers: Any,
    body: bytes,
    *,
    request_sender: Callable[..., Any] | None = None,
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    ok, auth_status, auth_payload = require_auth(headers, now=now)
    if not ok:
        return (auth_status, auth_payload, [])

    content_length = parse_content_length(headers)
    if (content_length is not None and content_length > MAX_CHUNK_UPLOAD_BYTES) or len(body) > MAX_CHUNK_UPLOAD_BYTES:
        return (
            413,
            {"detail": "Chunk audio troppo grande (massimo 4,2 MB)."},
            [],
        )

    content_type = get_header(headers, "Content-Type", "")
    try:
        fields, files = parse_multipart_form_data(body, content_type)
    except ValueError as exc:
        return (400, {"detail": str(exc)}, [])

    audio_file = files.get("file")
    if not audio_file or not audio_file.get("data"):
        return (400, {"detail": "Campo multipart 'file' mancante o vuoto."}, [])

    raw_provider = fields.get("provider", "").strip().lower()
    if raw_provider:
        if raw_provider not in VALID_ASR_PROVIDERS:
            return (
                400,
                {"detail": f"Provider trascrizione non valido: '{raw_provider}'. Valori ammessi: cohere, groq."},
                [],
            )
        provider = raw_provider
    else:
        # Default to Cohere when COHERE_API_KEY is configured; otherwise Groq only if COHERE_API_KEY is absent
        provider = "cohere" if get_cohere_api_key() else "groq"

    raw_lang = fields.get("language", "ar").strip().lower()
    if raw_lang in ("", "auto"):
        cohere_lang = "auto"
        groq_lang = None
    elif _LANG_RE.fullmatch(raw_lang):
        cohere_lang = raw_lang
        groq_lang = raw_lang
    else:
        cohere_lang = "ar"
        groq_lang = "ar"

    sender = request_sender or urllib.request.urlopen
    chunk_id = fields.get("chunk_id", "").strip()[:96]

    # Strict explicit provider dispatch — ZERO silent fallback between Cohere and Groq!
    if provider == "cohere":
        return _transcribe_with_cohere(
            audio_file=audio_file,
            language=cohere_lang,
            sender=sender,
            chunk_id=chunk_id,
            now=now,
        )
    return _transcribe_with_groq(
        audio_file=audio_file,
        language=groq_lang,
        sender=sender,
    )


class handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        ok, auth_status, auth_payload = require_auth(self.headers)
        if not ok:
            send_json(self, auth_status, auth_payload)
            return
        body, err_status, err_payload = read_request_body(self, max_bytes=MAX_CHUNK_UPLOAD_BYTES)
        if err_status is not None or body is None:
            send_json(self, err_status or 413, err_payload or {"detail": "Payload troppo grande."})
            return
        status, payload, extra = handle_transcribe_chunk(self.headers, body)
        send_json(self, status, payload, extra)

    def log_message(self, format: str, *args: Any) -> None:
        return
