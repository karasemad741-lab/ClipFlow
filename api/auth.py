from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler
from typing import Any

try:
    from api._auth import (
        build_logout_cookie,
        build_session_cookie,
        create_session_token,
        get_session_secret,
        is_auth_configured,
        read_request_body,
        require_auth,
        send_json,
        verify_pin,
    )
except ImportError:
    from _auth import (
        build_logout_cookie,
        build_session_cookie,
        create_session_token,
        get_session_secret,
        is_auth_configured,
        read_request_body,
        require_auth,
        send_json,
        verify_pin,
    )

MAX_AUTH_BODY_BYTES = 16_384


def handle_auth_get(
    headers: Any,
    *,
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    ok, status, payload = require_auth(headers, now=now)
    if not ok:
        return (status, payload, [])
    return (
        200,
        {
            "authenticated": True,
            "pin_required": False,
        },
        [],
    )


def handle_auth_post(
    body: bytes,
    *,
    headers: Any = None,
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    ok, status, payload = require_auth(headers, now=now)
    if not ok:
        return (status, payload, [])
    try:
        data = json.loads(body.decode("utf-8")) if body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        return (400, {"authenticated": True, "pin_required": False, "detail": "Corpo JSON non valido."}, [])
    if not isinstance(data, dict):
        return (400, {"authenticated": True, "pin_required": False, "detail": "Corpo JSON non valido."}, [])

    action = str(data.get("action") or "").strip().lower()
    extra = [("Set-Cookie", build_logout_cookie())] if action == "logout" else []
    return (
        200,
        {"authenticated": True, "pin_required": False},
        extra,
    )


class handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        status, payload, extra = handle_auth_get(self.headers)
        send_json(self, status, payload, extra)

    def do_POST(self) -> None:
        body, err_status, err_payload = read_request_body(self, max_bytes=MAX_AUTH_BODY_BYTES)
        if err_status is not None or body is None:
            send_json(self, err_status or 400, err_payload or {"detail": "Richiesta non valida."})
            return
        status, payload, extra = handle_auth_post(body, headers=self.headers)
        send_json(self, status, payload, extra)

    def log_message(self, format: str, *args: Any) -> None:
        return
