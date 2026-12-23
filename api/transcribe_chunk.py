from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable
from uuid import uuid4

try:
    from api._auth import (
        GROQ_TRANSCRIPTIONS_URL,
        USER_AGENT,
        get_groq_api_key,
        get_header,
        get_whisper_model,
        parse_content_length,
        parse_multipart_form_data,
        read_request_body,
        require_auth,
        send_json,
    )
    from api._llm import parse_retry_after
except ImportError:
    from _auth import (
        GROQ_TRANSCRIPTIONS_URL,
        USER_AGENT,
        get_groq_api_key,
        get_header,
        get_whisper_model,
        parse_content_length,
        parse_multipart_form_data,
        read_request_body,
        require_auth,
        send_json,
    )
    from _llm import parse_retry_after

MAX_CHUNK_UPLOAD_BYTES = 4_200_000
WHISPER_TIMEOUT_SECONDS = 55.0
_LANG_RE = re.compile(r"^[a-zA-Z]{2,5}$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _sanitize_audio_filename(raw_name: str) -> str:
    cleaned = _SAFE_FILENAME_RE.sub("_", (raw_name or "").strip()).strip("._")
    if not cleaned:
        return "chunk.m4a"
    if "." not in cleaned:
        return f"{cleaned}.m4a"
    return cleaned[:80]


def _build_groq_multipart_request(
    *,
    api_key: str,
    model: str,
    audio_bytes: bytes,
    filename: str,
    mime_type: str,
    language: str | None,
) -> urllib.request.Request:
    boundary = f"clipflow-web-{uuid4().hex}"
    fields = [
        ("model", model),
        ("response_format", "verbose_json"),
        ("timestamp_granularities[]", "segment"),
        ("timestamp_granularities[]", "word"),
        ("temperature", "0"),
    ]
    if language:
        fields.append(("language", language))

    parts: list[bytes] = []
    for name, value in fields:
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                f"{value}\r\n"
            ).encode("utf-8")
        )

    safe_fn = _sanitize_audio_filename(filename)
    safe_mime = (mime_type or "audio/mp4").split(";")[0].strip() or "audio/mp4"
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{safe_fn}"\r\n'
            f"Content-Type: {safe_mime}\r\n\r\n"
        ).encode("utf-8")
    )
    parts.append(audio_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("ascii"))
    body = b"".join(parts)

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


def _normalize_whisper_response(raw_bytes: bytes, fallback_language: str) -> dict[str, Any]:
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
        segments.append(
            {
                "id": f"seg-{idx + 1:06d}",
                "start": start,
                "end": end,
                "text": text,
            }
        )
        seg_words = seg.get("words")
        if isinstance(seg_words, list):
            for w in seg_words:
                if isinstance(w, dict):
                    nested_words.append(w)

    raw_words = parsed.get("words")
    word_source = raw_words if isinstance(raw_words, list) and raw_words else nested_words
    words: list[dict[str, Any]] = []
    for w in word_source:
        if not isinstance(w, dict):
            continue
        word_text = str(w.get("word") if w.get("word") is not None else (w.get("text") or "")).strip()
        if not word_text:
            continue
        w_start = max(0.0, round(float(w.get("start") or 0.0), 3))
        w_end = max(w_start + 0.01, round(float(w.get("end") or w_start), 3))
        if w_end > max_end:
            max_end = w_end
        words.append(
            {
                "start": w_start,
                "end": w_end,
                "word": word_text,
            }
        )

    duration_raw = parsed.get("duration")
    try:
        duration = round(max(max_end, float(duration_raw)), 3) if duration_raw is not None else round(max_end, 3)
    except (TypeError, ValueError):
        duration = round(max_end, 3)

    text = str(parsed.get("text") or "").strip() or " ".join(s["text"] for s in segments)
    language = str(parsed.get("language") or fallback_language or "ar").strip()
    return {
        "text": text,
        "language": language,
        "duration": duration,
        "segments": segments,
        "words": words,
    }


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

    api_key = get_groq_api_key()
    if not api_key:
        return (
            503,
            {"detail": "GROQ_API_KEY non configurata nelle variabili ambiente di Vercel."},
            [],
        )

    raw_lang = fields.get("language", "ar").strip().lower()
    if raw_lang in ("", "auto"):
        language = None
    elif _LANG_RE.fullmatch(raw_lang):
        language = raw_lang
    else:
        language = "ar"

    req = _build_groq_multipart_request(
        api_key=api_key,
        model=get_whisper_model(),
        audio_bytes=audio_file["data"],
        filename=audio_file.get("filename") or "chunk.m4a",
        mime_type=audio_file.get("content_type") or "audio/mp4",
        language=language,
    )
    sender = request_sender or urllib.request.urlopen

    try:
        with sender(req, timeout=WHISPER_TIMEOUT_SECONDS) as resp:
            raw_resp = resp.read()
    except urllib.error.HTTPError as exc:
        status = int(getattr(exc, "code", 502) or 502)
        retry_after = parse_retry_after(getattr(exc, "headers", None)) if status == 429 else None
        detail = ""
        try:
            err_text = exc.read().decode("utf-8", errors="replace").strip()
            if err_text:
                try:
                    parsed_err = json.loads(err_text)
                    err_obj = parsed_err.get("error") if isinstance(parsed_err, dict) else None
                    if isinstance(err_obj, dict) and isinstance(err_obj.get("message"), str):
                        detail = err_obj["message"]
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
        detail = " ".join(detail.split())[:220]
        if status == 429:
            return (
                429,
                {
                    "detail": "Limite Groq Whisper raggiunto temporaneamente. Riprova tra pochi secondi.",
                    "retry_after_seconds": retry_after or 15,
                },
                [("Retry-After", str(retry_after or 15))],
            )
        if status in (401, 403):
            return (502, {"detail": f"Groq ha rifiutato la chiave API (HTTP {status})."}, [])
        return (
            502,
            {"detail": f"Errore Groq Whisper (HTTP {status})" + (f": {detail}" if detail else ".")},
            [],
        )
    except (urllib.error.URLError, TimeoutError, OSError):
        return (504, {"detail": "Timeout o errore di rete verso Groq Whisper."}, [])

    try:
        normalized = _normalize_whisper_response(raw_resp, language or "ar")
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        return (502, {"detail": f"Risposta Groq Whisper non valida: {exc}"}, [])

    return (200, normalized, [])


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
