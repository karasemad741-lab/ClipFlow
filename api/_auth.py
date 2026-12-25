from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler
from typing import Any
from urllib.parse import urlparse

COOKIE_NAME = "clipflow_session"
SESSION_TTL_SECONDS = 30 * 24 * 60 * 60  # 30 days
DEFAULT_COHERE_ASR_MODEL = "cohere-transcribe-2.0"
DEFAULT_WHISPER_MODEL = "whisper-large-v3"
DEFAULT_LLM_CHAIN = (
    "groq:openai/gpt-oss-120b,"
    "groq:qwen/qwen3.8-27b,"
    "groq:openai/gpt-oss-20b,"
    "openrouter:openrouter/free"
)
COHERE_TRANSCRIPTIONS_URL = "https://api.cohere.com/v2/audio/transcriptions"
GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions"
OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"
USER_AGENT = "ClipFlow/1.0"

_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$")
_BOUNDARY_RE = re.compile(r'boundary=(?:"([^"]+)"|([^;\s]+))', re.IGNORECASE)
_DISP_PARAM_RE = re.compile(r'([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^;\s]*))')


def get_username() -> str:
    return os.environ.get("CLIPFLOW_USERNAME", "").strip()


def get_password() -> str:
    return os.environ.get("CLIPFLOW_PASSWORD", "").strip()


def get_session_secret() -> str:
    return os.environ.get("SESSION_SECRET", "").strip()


def get_cohere_api_key() -> str:
    return os.environ.get("COHERE_API_KEY", "").strip()


def get_cohere_asr_model() -> str:
    return os.environ.get("COHERE_ASR_MODEL", "").strip() or DEFAULT_COHERE_ASR_MODEL


def get_groq_api_key() -> str:
    return os.environ.get("GROQ_API_KEY", "").strip()


def get_openrouter_api_key() -> str:
    return os.environ.get("OPENROUTER_API_KEY", "").strip()


def get_whisper_model() -> str:
    return os.environ.get("GROQ_MODEL", "").strip() or DEFAULT_WHISPER_MODEL


def allow_insecure_cookie() -> bool:
    return os.environ.get("CLIPFLOW_ALLOW_INSECURE_COOKIE", "").strip() == "1"


def is_auth_configured() -> bool:
    return bool(get_username() and get_password() and get_session_secret())


def get_llm_chain() -> list[tuple[str, str]]:
    raw = os.environ.get("LLM_TRANSLATION_CHAIN", "").strip() or DEFAULT_LLM_CHAIN
    targets: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for part in raw.split(","):
        item = part.strip()
        if not item or ":" not in item:
            continue
        provider, _, model = item.partition(":")
        provider = provider.strip().lower()
        model = model.strip()
        if provider not in {"groq", "openrouter"} or not _MODEL_ID_RE.fullmatch(model):
            continue
        pair = (provider, model)
        if pair not in seen:
            seen.add(pair)
            targets.append(pair)
    if not targets:
        return [
            ("groq", "openai/gpt-oss-120b"),
            ("groq", "qwen/qwen3.8-27b"),
            ("groq", "openai/gpt-oss-20b"),
            ("openrouter", "openrouter/free"),
        ]
    return targets


def verify_credentials(username: Any, password: Any) -> tuple[bool, str | None, int]:
    expected_user = get_username()
    expected_pass = get_password()
    session_secret = get_session_secret()
    if not expected_user or not expected_pass or not session_secret:
        return (
            False,
            "Configurazione server incompleta: imposta CLIPFLOW_USERNAME, CLIPFLOW_PASSWORD e SESSION_SECRET su Vercel.",
            503,
        )
    if not isinstance(username, str) or not username.strip() or not isinstance(password, str) or not password:
        return (False, "Inserisci username e password.", 400)
    user_ok = hmac.compare_digest(username.strip().encode("utf-8"), expected_user.encode("utf-8"))
    pass_ok = hmac.compare_digest(password.encode("utf-8"), expected_pass.encode("utf-8"))
    if not (user_ok and pass_ok):
        return (False, "Username o password non corretti.", 401)
    return (True, None, 200)


def create_session_token(
    secret: str,
    *,
    now: int | None = None,
    ttl_seconds: int = SESSION_TTL_SECONDS,
) -> str:
    if not secret:
        raise ValueError("SESSION_SECRET mancante.")
    issued = int(time.time()) if now is None else int(now)
    exp = issued + max(60, int(ttl_seconds))
    nonce = secrets.token_hex(16)
    payload = f"v1.{exp}.{nonce}"
    sig = hmac.new(
        secret.encode("utf-8"),
        payload.encode("ascii"),
        hashlib.sha256,
    ).hexdigest()
    return f"{payload}.{sig}"


def verify_session_token(
    token: str | None,
    secret: str,
    *,
    now: int | None = None,
) -> bool:
    if not token or not secret or not isinstance(token, str):
        return False
    parts = token.strip().split(".")
    if len(parts) != 4:
        return False
    version, exp_str, nonce, provided_sig = parts
    if version != "v1" or not exp_str.isdigit() or not nonce or len(provided_sig) != 64:
        return False
    current_ts = int(time.time()) if now is None else int(now)
    if int(exp_str) <= current_ts:
        return False
    payload = f"{version}.{exp_str}.{nonce}"
    expected_sig = hmac.new(
        secret.encode("utf-8"),
        payload.encode("ascii"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(provided_sig, expected_sig)


def build_session_cookie(token: str, *, max_age: int = SESSION_TTL_SECONDS) -> str:
    parts = [
        f"{COOKIE_NAME}={token}",
        f"Max-Age={max(0, int(max_age))}",
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
    ]
    if not allow_insecure_cookie():
        parts.append("Secure")
    return "; ".join(parts)


def build_logout_cookie() -> str:
    parts = [
        f"{COOKIE_NAME}=",
        "Max-Age=0",
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
    ]
    if not allow_insecure_cookie():
        parts.append("Secure")
    return "; ".join(parts)


def get_header(headers: Any, name: str, default: str = "") -> str:
    if headers is None:
        return default
    if hasattr(headers, "get"):
        val = headers.get(name)
        if val is not None:
            return str(val)
    target = name.lower()
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if str(k).lower() == target:
                return str(v)
    return default


def extract_cookie_token(headers: Any) -> str | None:
    raw_cookie = get_header(headers, "Cookie", "").strip()
    if not raw_cookie:
        return None
    cookie = SimpleCookie()
    try:
        cookie.load(raw_cookie)
        morsel = cookie.get(COOKIE_NAME)
        if morsel is not None and morsel.value:
            return morsel.value.strip()
    except Exception:
        pass
    for chunk in raw_cookie.split(";"):
        k, sep, v = chunk.strip().partition("=")
        if sep and k.strip() == COOKIE_NAME:
            return v.strip().strip('"')
    return None


def _normalize_host(raw: str) -> str:
    return (raw or "").split(",", 1)[0].strip().lower()


def _extract_allowed_hosts(headers: Any) -> set[str]:
    hosts: set[str] = set()
    for name in ("Host", "X-Forwarded-Host"):
        val = _normalize_host(get_header(headers, name, ""))
        if val:
            hosts.add(val)
    return hosts


def is_same_origin_request(headers: Any) -> tuple[bool, str | None]:
    """Lightweight same-origin guard: validates Origin/Referer against Host when present."""
    origin = get_header(headers, "Origin", "").strip()
    referer = get_header(headers, "Referer", "").strip()
    if not origin and not referer:
        return (True, None)

    allowed_hosts = _extract_allowed_hosts(headers)
    if not allowed_hosts:
        # Local unit tests invoking handlers without Host header
        return (True, None)

    # Also allow localhost <-> 127.0.0.1 equivalence for local dev servers
    expanded = set(allowed_hosts)
    for h in list(allowed_hosts):
        if h.startswith("localhost:"):
            expanded.add("127.0.0.1:" + h.split(":", 1)[1])
        elif h.startswith("127.0.0.1:"):
            expanded.add("localhost:" + h.split(":", 1)[1])
        elif h == "localhost":
            expanded.add("127.0.0.1")
        elif h == "127.0.0.1":
            expanded.add("localhost")

    if origin:
        if origin.lower() == "null":
            return (False, "Richiesta cross-origin non consentita (Origin null).")
        parsed = urlparse(origin)
        netloc = (parsed.netloc or "").strip().lower()
        if not netloc or netloc not in expanded:
            return (False, "Richiesta cross-origin non consentita.")
        return (True, None)

    if referer:
        parsed = urlparse(referer)
        netloc = (parsed.netloc or "").strip().lower()
        if not netloc or netloc not in expanded:
            return (False, "Richiesta cross-origin non consentita.")
    return (True, None)


def require_auth(
    headers: Any,
    *,
    now: int | None = None,
) -> tuple[bool, int, dict[str, Any]]:
    """Enforces Same-Origin check (403) + valid 30-day HMAC session cookie (401)."""
    same_ok, err_msg = is_same_origin_request(headers)
    if not same_ok:
        return (
            False,
            403,
            {
                "authenticated": False,
                "auth_required": True,
                "detail": err_msg or "Richiesta cross-origin non consentita.",
            },
        )
    session_secret = get_session_secret()
    token = extract_cookie_token(headers)
    if not is_auth_configured() or not verify_session_token(token, session_secret, now=now):
        return (
            False,
            401,
            {
                "authenticated": False,
                "auth_required": True,
                "detail": "Accesso richiesto. Effettua il login.",
            },
        )
    return (
        True,
        200,
        {
            "authenticated": True,
            "auth_required": True,
            "username": get_username(),
        },
    )


def parse_content_length(headers: Any) -> int | None:
    raw = get_header(headers, "Content-Length", "").strip()
    if not raw:
        return None
    try:
        val = int(raw)
        return val if val >= 0 else None
    except ValueError:
        return None


def read_request_body(
    handler: BaseHTTPRequestHandler,
    *,
    max_bytes: int,
) -> tuple[bytes | None, int | None, dict[str, Any] | None]:
    content_length = parse_content_length(handler.headers)
    if content_length is not None and content_length > max_bytes:
        return (
            None,
            413,
            {"detail": f"Payload troppo grande (limite massimo {max_bytes} byte)."},
        )
    if content_length is not None:
        raw = handler.rfile.read(content_length)
    else:
        raw = handler.rfile.read(max_bytes + 1)
    if len(raw) > max_bytes:
        return (
            None,
            413,
            {"detail": f"Payload troppo grande (limite massimo {max_bytes} byte)."},
        )
    return (raw, None, None)


def send_json(
    handler: BaseHTTPRequestHandler,
    status_code: int,
    payload: dict[str, Any],
    extra_headers: list[tuple[str, str]] | None = None,
) -> None:
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(int(status_code))
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("X-Content-Type-Options", "nosniff")
    handler.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
    handler.send_header("Content-Length", str(len(encoded)))
    if extra_headers:
        for k, v in extra_headers:
            handler.send_header(k, v)
    handler.end_headers()
    handler.wfile.write(encoded)


def parse_multipart_form_data(
    body: bytes,
    content_type: str,
) -> tuple[dict[str, str], dict[str, dict[str, Any]]]:
    """Pure stdlib in-memory multipart/form-data parser (zero temp files on disk)."""
    if not content_type or "multipart/form-data" not in content_type.lower():
        raise ValueError("Content-Type deve essere multipart/form-data.")
    match = _BOUNDARY_RE.search(content_type)
    if not match:
        raise ValueError("Boundary multipart mancante nell'header Content-Type.")
    boundary_str = (match.group(1) or match.group(2) or "").strip()
    if not boundary_str:
        raise ValueError("Boundary multipart vuoto.")

    delimiter = b"--" + boundary_str.encode("latin-1")
    parts = body.split(delimiter)
    fields: dict[str, str] = {}
    files: dict[str, dict[str, Any]] = {}

    for part in parts[1:]:
        if part.startswith(b"--"):
            break
        if part.startswith(b"\r\n"):
            part = part[2:]
        elif part.startswith(b"\n"):
            part = part[1:]
        if part.endswith(b"\r\n"):
            part = part[:-2]
        elif part.endswith(b"\n"):
            part = part[:-1]

        sep_idx = part.find(b"\r\n\r\n")
        sep_len = 4
        if sep_idx == -1:
            sep_idx = part.find(b"\n\n")
            sep_len = 2
        if sep_idx == -1:
            continue

        header_bytes = part[:sep_idx]
        data_bytes = part[sep_idx + sep_len :]
        part_headers: dict[str, str] = {}
        for line in header_bytes.decode("latin-1", errors="replace").splitlines():
            if ":" not in line:
                continue
            hk, hv = line.split(":", 1)
            part_headers[hk.strip().lower()] = hv.strip()

        disposition = part_headers.get("content-disposition", "")
        params: dict[str, str] = {}
        for pm in _DISP_PARAM_RE.finditer(disposition):
            pk = pm.group(1).lower()
            pv = pm.group(2) if pm.group(2) is not None else (pm.group(3) or "")
            params[pk] = pv

        field_name = params.get("name", "").strip()
        if not field_name:
            continue

        if "filename" in params:
            files[field_name] = {
                "filename": os.path.basename(params["filename"].strip()) or "chunk.m4a",
                "content_type": part_headers.get("content-type", "application/octet-stream"),
                "data": data_bytes,
            }
        else:
            fields[field_name] = data_bytes.decode("utf-8", errors="replace").strip()

    return fields, files
