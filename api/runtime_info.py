from __future__ import annotations

from http.server import BaseHTTPRequestHandler
from typing import Any

try:
    from api._auth import (
        get_cohere_api_key,
        get_cohere_asr_model,
        get_groq_api_key,
        get_whisper_model,
        send_json,
    )
except ImportError:
    from _auth import (
        get_cohere_api_key,
        get_cohere_asr_model,
        get_groq_api_key,
        get_whisper_model,
        send_json,
    )


def handle_runtime_info() -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    has_cohere = bool(get_cohere_api_key())
    has_groq = bool(get_groq_api_key())
    default_asr_provider = "cohere" if has_cohere else ("groq" if has_groq else "cohere")
    return (
        200,
        {
            "mode": "web-vercel",
            "features": {
                "youtube": False,
                "server_render": False,
                "open_folder": False,
                "login_auth": True,
            },
            "has_cohere": has_cohere,
            "has_groq": has_groq,
            "default_asr_provider": default_asr_provider,
            "cohere_model": get_cohere_asr_model(),
            "groq_model": get_whisper_model(),
        },
        [],
    )


class handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        status, payload, extra = handle_runtime_info()
        send_json(self, status, payload, extra)

    def log_message(self, format: str, *args: Any) -> None:
        return
