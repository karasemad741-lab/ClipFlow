from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler
from typing import Any

try:
    from api._auth import (
        MAX_LOGIN_ATTEMPTS,
        build_logout_cookie,
        build_session_cookie,
        clear_login_failures,
        create_session_token,
        extract_cookie_token,
        get_login_rate_limit_status,
        get_session_secret,
        get_username,
        is_auth_configured,
        is_same_origin_request,
        read_request_body,
        record_login_failure,
        send_json,
        verify_credentials,
        verify_session_token,
    )
except ImportError:
    from _auth import (
        MAX_LOGIN_ATTEMPTS,
        build_logout_cookie,
        build_session_cookie,
        clear_login_failures,
        create_session_token,
        extract_cookie_token,
        get_login_rate_limit_status,
        get_session_secret,
        get_username,
        is_auth_configured,
        is_same_origin_request,
        read_request_body,
        record_login_failure,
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
        "max_attempts": MAX_LOGIN_ATTEMPTS,
    }
    if authed:
        payload["username"] = get_username()
    else:
        rl = get_login_rate_limit_status(headers, now=now)
        payload["locked"] = rl["locked"]
        payload["failed_attempts"] = rl["failed_attempts"]
        payload["remaining_attempts"] = rl["remaining_attempts"]
        payload["retry_after_seconds"] = rl["retry_after_seconds"]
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

    # Strict 20-attempt lockout enforcement BEFORE verifying credentials
    rl_now = get_login_rate_limit_status(headers, now=now)
    if rl_now["locked"]:
        retry_after = max(1, int(rl_now["retry_after_seconds"]))
        wait_mins = max(1, (retry_after + 59) // 60)
        return (
            429,
            {
                "authenticated": False,
                "auth_required": True,
                "locked": True,
                "failed_attempts": MAX_LOGIN_ATTEMPTS,
                "remaining_attempts": 0,
                "max_attempts": MAX_LOGIN_ATTEMPTS,
                "retry_after_seconds": retry_after,
                "detail": f"Troppi tentativi errati ({MAX_LOGIN_ATTEMPTS}/{MAX_LOGIN_ATTEMPTS}). Accesso bloccato per {wait_mins} minuti.",
            },
            [("Retry-After", str(retry_after))],
        )

    ok, detail, status = verify_credentials(data.get("username"), data.get("password"))
    if not ok:
        if status == 401:
            rl_after, rl_cookie = record_login_failure(headers, now=now)
            extra_headers: list[tuple[str, str]] = []
            if rl_cookie:
                extra_headers.append(("Set-Cookie", rl_cookie))
            if rl_after["locked"]:
                retry_after = max(1, int(rl_after["retry_after_seconds"]))
                wait_mins = max(1, (retry_after + 59) // 60)
                extra_headers.append(("Retry-After", str(retry_after)))
                return (
                    429,
                    {
                        "authenticated": False,
                        "auth_required": True,
                        "locked": True,
                        "failed_attempts": rl_after["failed_attempts"],
                        "remaining_attempts": 0,
                        "max_attempts": MAX_LOGIN_ATTEMPTS,
                        "retry_after_seconds": retry_after,
                        "detail": f"Troppi tentativi errati ({MAX_LOGIN_ATTEMPTS}/{MAX_LOGIN_ATTEMPTS}). Accesso bloccato per {wait_mins} minuti.",
                    },
                    extra_headers,
                )
            rem = rl_after["remaining_attempts"]
            return (
                401,
                {
                    "authenticated": False,
                    "auth_required": True,
                    "locked": False,
                    "failed_attempts": rl_after["failed_attempts"],
                    "remaining_attempts": rem,
                    "max_attempts": MAX_LOGIN_ATTEMPTS,
                    "retry_after_seconds": 0,
                    "detail": f"Username o password non corretti — {rem} tentativi rimasti su {MAX_LOGIN_ATTEMPTS}.",
                },
                extra_headers,
            )
        return (
            status,
            {"authenticated": False, "auth_required": True, "detail": detail or "Credenziali non valide."},
            [],
        )

    clear_rl_cookie = clear_login_failures(headers)
    token = create_session_token(get_session_secret(), now=now)
    # Keep clipflow_session last so simple header dicts see the session cookie while HTTP clients receive both
    return (
        200,
        {
            "authenticated": True,
            "auth_required": True,
            "username": get_username(),
            "failed_attempts": 0,
            "remaining_attempts": MAX_LOGIN_ATTEMPTS,
            "max_attempts": MAX_LOGIN_ATTEMPTS,
        },
        [
            ("Set-Cookie", clear_rl_cookie),
            ("Set-Cookie", build_session_cookie(token)),
        ],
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
