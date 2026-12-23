from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler
from typing import Any

try:
    from api._auth import (
        build_logout_cookie,
        build_session_cookie,
        create_session_token,
        extract_cookie_token,
        get_session_secret,
        get_username,
        is_auth_configured,
        is_same_origin_request,
        read_request_body,
        send_json,
        verify_credentials,
        verify_session_token,
    )
except ImportError:
    from _auth import (
        build_logout_cookie,
        build_session_cookie,
        create_session_token,
        extract_cookie_token,
        get_session_secret,
        get_username,
        is_auth_configured,
        is_same_origin_request,
        read_request_body,
        send_json,
        verify_credentials,
        verify_session_token,
    )

MAX_AUTH_BODY_BYTES = 16_384


def handle_auth_get(
    headers: Any,
    *,
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    same_ok, err_msg = is_same_origin_request(headers)
    if not same_ok:
        return (
            403,
            {
                "authenticated": False,
                "auth_required": True,
                "detail": err_msg or "Richiesta cross-origin non consentita.",
            },
            [],
        )
    token = extract_cookie_token(headers)
    secret = get_session_secret()
    authed = is_auth_configured() and verify_session_token(token, secret, now=now)
    payload: dict[str, Any] = {
        "authenticated": bool(authed),
        "auth_required": True,
    }
    if authed:
        payload["username"] = get_username()
    return (200, payload, [])


def handle_auth_post(
    body: bytes,
    *,
    headers: Any = None,
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    same_ok, err_msg = is_same_origin_request(headers)
    if not same_ok:
        return (
            403,
            {
                "authenticated": False,
                "auth_required": True,
                "detail": err_msg or "Richiesta cross-origin non consentita.",
            },
            [],
        )
    try:
        data = json.loads(body.decode("utf-8")) if body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        return (400, {"authenticated": False, "auth_required": True, "detail": "Corpo JSON non valido."}, [])
    if not isinstance(data, dict):
        return (400, {"authenticated": False, "auth_required": True, "detail": "Corpo JSON non valido."}, [])

    action = str(data.get("action") or "").strip().lower()
    if action == "logout":
        return (
            200,
            {"authenticated": False, "auth_required": True},
            [("Set-Cookie", build_logout_cookie())],
        )

    ok, detail, status = verify_credentials(data.get("username"), data.get("password"))
    if not ok:
        return (
            status,
            {"authenticated": False, "auth_required": True, "detail": detail or "Credenziali non valide."},
            [],
        )

    token = create_session_token(get_session_secret(), now=now)
    return (
        200,
        {
            "authenticated": True,
            "auth_required": True,
            "username": get_username(),
        },
        [("Set-Cookie", build_session_cookie(token))],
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
