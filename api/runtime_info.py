from __future__ import annotations

from http.server import BaseHTTPRequestHandler
from typing import Any

try:
    from api._auth import send_json
except ImportError:
    from _auth import send_json


def handle_runtime_info() -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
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
        },
        [],
    )


class handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        status, payload, extra = handle_runtime_info()
        send_json(self, status, payload, extra)

    def log_message(self, format: str, *args: Any) -> None:
        return
