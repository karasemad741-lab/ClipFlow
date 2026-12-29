from __future__ import annotations

import io
import json
import os
import tempfile
import time
import unittest
import urllib.error
from email.message import Message
from pathlib import Path
from typing import Any
from unittest import mock

import api._auth as vercel_auth
import api.auth as auth_endpoint
import api.find_short as find_short_endpoint
import api.runtime_info as runtime_info_endpoint
import api.transcribe_chunk as transcribe_endpoint
import api.translate_batch as translate_endpoint
from scripts.build_vercel_public import build_vercel_public

ROOT_DIR = Path(__file__).resolve().parent.parent


class _FakeHTTPResponse:
    def __init__(self, body: bytes, status: int = 200, headers: dict[str, str] | None = None) -> None:
        self._body = body
        self.status = status
        self.headers = headers or {}

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> _FakeHTTPResponse:
        return self

    def __exit__(self, *args: Any) -> None:
        return None


def _make_http_error(
    url: str,
    code: int,
    body_obj: dict[str, Any] | str,
    headers: dict[str, str] | None = None,
) -> urllib.error.HTTPError:
    msg = Message()
    for k, v in (headers or {}).items():
        msg[k] = v
    raw = (
        json.dumps(body_obj).encode("utf-8")
        if isinstance(body_obj, dict)
        else str(body_obj).encode("utf-8")
    )
    return urllib.error.HTTPError(url, code, f"HTTP {code}", msg, io.BytesIO(raw))


def _build_multipart_body(
    boundary: str,
    fields: dict[str, str],
    files: dict[str, tuple[str, str, bytes]],
) -> tuple[bytes, str]:
    chunks: list[bytes] = []
    for name, val in fields.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{val}\r\n'.encode("utf-8")
        )
    for name, (filename, ctype, data) in files.items():
        chunks.append(
            (
                f'--{boundary}\r\n'
                f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
                f"Content-Type: {ctype}\r\n\r\n"
            ).encode("utf-8")
        )
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("ascii"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def _invoke_base_handler(
    handler_cls: type,
    method: str,
    headers: dict[str, str] | None = None,
    body: bytes = b"",
) -> tuple[int, dict[str, str], dict[str, Any]]:
    inst = handler_cls.__new__(handler_cls)
    inst.headers = Message()
    for k, v in (headers or {}).items():
        inst.headers[k] = v
    if body and "Content-Length" not in inst.headers:
        inst.headers["Content-Length"] = str(len(body))
    inst.rfile = io.BytesIO(body)
    out = io.BytesIO()
    inst.wfile = out
    status_holder: list[int] = []
    resp_headers: dict[str, str] = {}

    def _send_response(code: int, message: str | None = None) -> None:
        status_holder.append(int(code))

    def _send_header(key: str, val: str) -> None:
        resp_headers[key] = val

    def _end_headers() -> None:
        return None

    inst.send_response = _send_response
    inst.send_header = _send_header
    inst.end_headers = _end_headers

    getattr(inst, f"do_{method}")()
    return status_holder[0], resp_headers, json.loads(out.getvalue().decode("utf-8"))


class VercelAuthAndRuntimeTests(unittest.TestCase):
    def setUp(self) -> None:
        vercel_auth.reset_login_rate_limit_state()
        self.env = {
            "CLIPFLOW_USERNAME": "mamma_admin",
            "CLIPFLOW_PASSWORD": "S3cret-Password!2026",
            "SESSION_SECRET": "super-long-hmac-secret-key-for-tests-0123456789",
            "GROQ_API_KEY": "gsk_test_fake_key",
            "OPENROUTER_API_KEY": "sk-or-test-fake-key",
        }
        self.now = 1_750_000_000

    def test_runtime_info_public_and_secret_free(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"COHERE_API_KEY": "cohere-secret-do-not-leak", "GROQ_API_KEY": "gsk_secret_do_not_leak"},
            clear=True,
        ):
            status, headers, payload = _invoke_base_handler(runtime_info_endpoint.handler, "GET")
        self.assertEqual(status, 200)
        self.assertEqual(payload["mode"], "web-vercel")
        self.assertEqual(
            payload["features"],
            {
                "youtube": False,
                "server_render": False,
                "open_folder": False,
                "login_auth": True,
            },
        )
        self.assertTrue(payload["has_cohere"])
        self.assertTrue(payload["has_groq"])
        self.assertEqual(payload["default_asr_provider"], "cohere")
        self.assertEqual(payload["cohere_model"], "cohere-transcribe-2.0")
        self.assertEqual(payload["groq_model"], "whisper-large-v3")
        raw_dump = json.dumps(payload)
        self.assertNotIn("cohere-secret-do-not-leak", raw_dump)
        self.assertNotIn("gsk_secret_do_not_leak", raw_dump)
        self.assertEqual(headers.get("Cache-Control"), "no-store")

        # When only GROQ_API_KEY is configured, default_asr_provider reports "groq"
        with mock.patch.dict(os.environ, {"GROQ_API_KEY": "gsk_only"}, clear=True):
            st2, _, p2 = _invoke_base_handler(runtime_info_endpoint.handler, "GET")
        self.assertEqual(st2, 200)
        self.assertFalse(p2["has_cohere"])
        self.assertTrue(p2["has_groq"])
        self.assertEqual(p2["default_asr_provider"], "groq")

    def test_username_password_login_30_day_cookie_and_logout(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            # Unauthenticated GET /api/auth -> authenticated=False, auth_required=True
            st, payload, _ = auth_endpoint.handle_auth_get({}, now=self.now)
            self.assertEqual(st, 200)
            self.assertFalse(payload["authenticated"])
            self.assertTrue(payload["auth_required"])
            self.assertNotIn("username", payload)

            # require_auth rejects missing cookie with 401
            ok, auth_st, auth_payload = vercel_auth.require_auth({}, now=self.now)
            self.assertFalse(ok)
            self.assertEqual(auth_st, 401)
            self.assertTrue(auth_payload["auth_required"])

            # Empty credentials -> 400
            st_empty, _, _ = auth_endpoint.handle_auth_post(
                json.dumps({"username": "", "password": ""}).encode("utf-8"),
                now=self.now,
            )
            self.assertEqual(st_empty, 400)

            # Wrong username or wrong password -> 401
            st_bad_u, _, _ = auth_endpoint.handle_auth_post(
                json.dumps({"username": "wrong", "password": self.env["CLIPFLOW_PASSWORD"]}).encode("utf-8"),
                now=self.now,
            )
            self.assertEqual(st_bad_u, 401)
            st_bad_p, _, _ = auth_endpoint.handle_auth_post(
                json.dumps({"username": self.env["CLIPFLOW_USERNAME"], "password": "wrong"}).encode("utf-8"),
                now=self.now,
            )
            self.assertEqual(st_bad_p, 401)

            # Valid login -> 200 + 30-day HMAC HttpOnly Secure SameSite=Lax cookie
            st_ok, p_ok, extra = auth_endpoint.handle_auth_post(
                json.dumps(
                    {
                        "username": self.env["CLIPFLOW_USERNAME"],
                        "password": self.env["CLIPFLOW_PASSWORD"],
                    }
                ).encode("utf-8"),
                now=self.now,
            )
            self.assertEqual(st_ok, 200)
            self.assertTrue(p_ok["authenticated"])
            self.assertTrue(p_ok["auth_required"])
            self.assertEqual(p_ok["username"], "mamma_admin")

            cookie_header = dict(extra).get("Set-Cookie", "")
            self.assertIn("clipflow_session=v1.", cookie_header)
            self.assertIn(f"Max-Age={30 * 24 * 60 * 60}", cookie_header)
            self.assertIn("HttpOnly", cookie_header)
            self.assertIn("SameSite=Lax", cookie_header)
            self.assertIn("Secure", cookie_header)
            self.assertIn("Path=/", cookie_header)

            cookie_pair = cookie_header.split(";", 1)[0]

            # Valid cookie passes GET /api/auth and require_auth
            st_me, p_me, _ = auth_endpoint.handle_auth_get({"Cookie": cookie_pair}, now=self.now + 100)
            self.assertEqual(st_me, 200)
            self.assertTrue(p_me["authenticated"])
            self.assertEqual(p_me["username"], "mamma_admin")

            ok_auth, st_req, _ = vercel_auth.require_auth({"Cookie": cookie_pair}, now=self.now + 100)
            self.assertTrue(ok_auth)
            self.assertEqual(st_req, 200)

            # Still valid at 29 days, expired after 30 days + 10s
            ok_29d, _, _ = vercel_auth.require_auth(
                {"Cookie": cookie_pair},
                now=self.now + (29 * 24 * 60 * 60),
            )
            self.assertTrue(ok_29d)
            ok_exp, st_exp, _ = vercel_auth.require_auth(
                {"Cookie": cookie_pair},
                now=self.now + (30 * 24 * 60 * 60) + 10,
            )
            self.assertFalse(ok_exp)
            self.assertEqual(st_exp, 401)

            # Tampered cookie rejected with 401
            tampered = cookie_pair[:-2] + ("ff" if not cookie_pair.endswith("ff") else "00")
            ok_tamp, st_tamp, _ = vercel_auth.require_auth({"Cookie": tampered}, now=self.now + 10)
            self.assertFalse(ok_tamp)
            self.assertEqual(st_tamp, 401)

            # Logout clears cookie with Max-Age=0
            st_out, p_out, extra_out = auth_endpoint.handle_auth_post(
                json.dumps({"action": "logout"}).encode("utf-8"),
                now=self.now,
            )
            self.assertEqual(st_out, 200)
            self.assertFalse(p_out["authenticated"])
            self.assertIn("Max-Age=0", dict(extra_out).get("Set-Cookie", ""))

    def test_missing_env_vars_returns_503_and_insecure_cookie_flag(self) -> None:
        # Missing any of CLIPFLOW_USERNAME, CLIPFLOW_PASSWORD, SESSION_SECRET -> 503
        for missing_key in ("CLIPFLOW_USERNAME", "CLIPFLOW_PASSWORD", "SESSION_SECRET"):
            partial = {k: v for k, v in self.env.items() if k != missing_key}
            with mock.patch.dict(os.environ, partial, clear=True):
                st, payload, _ = auth_endpoint.handle_auth_post(
                    json.dumps({"username": "u", "password": "p"}).encode("utf-8"),
                    now=self.now,
                )
                self.assertEqual(st, 503, f"Missing {missing_key} must return 503.")
                self.assertIn(missing_key, payload["detail"])

        # CLIPFLOW_ALLOW_INSECURE_COOKIE=1 omits Secure flag for local HTTP tests
        with mock.patch.dict(os.environ, {**self.env, "CLIPFLOW_ALLOW_INSECURE_COOKIE": "1"}, clear=True):
            st, _, extra = auth_endpoint.handle_auth_post(
                json.dumps(
                    {"username": self.env["CLIPFLOW_USERNAME"], "password": self.env["CLIPFLOW_PASSWORD"]}
                ).encode("utf-8"),
                now=self.now,
            )
            self.assertEqual(st, 200)
            self.assertNotIn("Secure", dict(extra).get("Set-Cookie", ""))

    def test_same_origin_guard_allows_matching_and_blocks_cross_origin(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            token = vercel_auth.create_session_token(self.env["SESSION_SECRET"], now=self.now)
            cookie = f"{vercel_auth.COOKIE_NAME}={token}"

            # Matching Origin and Host + valid cookie -> allowed
            ok, st, _ = vercel_auth.require_auth(
                {"Host": "clipflow.vercel.app", "Origin": "https://clipflow.vercel.app", "Cookie": cookie},
                now=self.now,
            )
            self.assertTrue(ok)
            self.assertEqual(st, 200)

            # Matching Origin and X-Forwarded-Host -> allowed
            ok, st, _ = vercel_auth.require_auth(
                {"X-Forwarded-Host": "clipflow.vercel.app", "Origin": "https://clipflow.vercel.app", "Cookie": cookie},
                now=self.now,
            )
            self.assertTrue(ok)
            self.assertEqual(st, 200)

            # Localhost <-> 127.0.0.1 equivalence -> allowed
            ok, st, _ = vercel_auth.require_auth(
                {"Host": "localhost:8000", "Origin": "http://127.0.0.1:8000", "Cookie": cookie},
                now=self.now,
            )
            self.assertTrue(ok)
            self.assertEqual(st, 200)

            # Cross-origin Origin -> 403 (even with valid cookie!)
            ok, st, payload = vercel_auth.require_auth(
                {"Host": "clipflow.vercel.app", "Origin": "https://evil.example.com", "Cookie": cookie},
                now=self.now,
            )
            self.assertFalse(ok)
            self.assertEqual(st, 403)
            self.assertIn("cross-origin", payload["detail"].lower())

            # Origin: null -> 403
            ok, st, _ = vercel_auth.require_auth(
                {"Host": "clipflow.vercel.app", "Origin": "null", "Cookie": cookie},
                now=self.now,
            )
            self.assertFalse(ok)
            self.assertEqual(st, 403)

            # Cross-origin Referer -> 403
            ok, st, _ = vercel_auth.require_auth(
                {"Host": "clipflow.vercel.app", "Referer": "https://evil.example.com/page", "Cookie": cookie},
                now=self.now,
            )
            self.assertFalse(ok)
            self.assertEqual(st, 403)

            # HTTP handler rejects cross-origin on /api/auth
            st_http, _, _ = _invoke_base_handler(
                auth_endpoint.handler,
                "GET",
                headers={"Host": "clipflow.vercel.app", "Origin": "https://evil.example.com"},
            )
            self.assertEqual(st_http, 403)

    def test_login_rate_limit_blocks_after_20_failed_attempts_and_resets_on_success(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            client_ip = "203.0.113.42"
            cookie_val = ""
            # Attempts 1..19 return 401 with accurate remaining_attempts countdown & signed HttpOnly cookie
            for attempt in range(1, vercel_auth.MAX_LOGIN_ATTEMPTS):
                hdrs = {"X-Forwarded-For": client_ip}
                if cookie_val:
                    hdrs["Cookie"] = cookie_val
                st, payload, extra = auth_endpoint.handle_auth_post(
                    json.dumps({"username": self.env["CLIPFLOW_USERNAME"], "password": f"wrong-{attempt}"}).encode("utf-8"),
                    headers=hdrs,
                    now=self.now + attempt,
                )
                self.assertEqual(st, 401, f"Attempt {attempt} must return 401.")
                self.assertFalse(payload["locked"])
                self.assertEqual(payload["failed_attempts"], attempt)
                self.assertEqual(payload["remaining_attempts"], vercel_auth.MAX_LOGIN_ATTEMPTS - attempt)
                self.assertEqual(payload["max_attempts"], 20)
                set_cookie = dict(extra).get("Set-Cookie", "")
                self.assertIn(f"{vercel_auth.LOGIN_RL_COOKIE_NAME}=v1.", set_cookie)
                self.assertIn("HttpOnly", set_cookie)
                cookie_val = set_cookie.split(";", 1)[0]

            # 20th wrong attempt triggers strict HTTP 429 lockout + Retry-After header
            st20, p20, extra20 = auth_endpoint.handle_auth_post(
                json.dumps({"username": self.env["CLIPFLOW_USERNAME"], "password": "wrong-20"}).encode("utf-8"),
                headers={"X-Forwarded-For": client_ip, "Cookie": cookie_val},
                now=self.now + 20,
            )
            self.assertEqual(st20, 429)
            self.assertTrue(p20["locked"])
            self.assertEqual(p20["failed_attempts"], 20)
            self.assertEqual(p20["remaining_attempts"], 0)
            self.assertGreaterEqual(p20["retry_after_seconds"], 600)
            extra20_dict = dict(extra20)
            self.assertEqual(extra20_dict.get("Retry-After"), str(p20["retry_after_seconds"]))
            lock_cookie = extra20_dict.get("Set-Cookie", "").split(";", 1)[0]
            self.assertTrue(lock_cookie.startswith(f"{vercel_auth.LOGIN_RL_COOKIE_NAME}=v1."))

            # Even with the CORRECT password during lockout, request is rejected with HTTP 429
            st_blocked, p_blocked, _ = auth_endpoint.handle_auth_post(
                json.dumps({"username": self.env["CLIPFLOW_USERNAME"], "password": self.env["CLIPFLOW_PASSWORD"]}).encode("utf-8"),
                headers={"X-Forwarded-For": client_ip, "Cookie": lock_cookie},
                now=self.now + 30,
            )
            self.assertEqual(st_blocked, 429)
            self.assertTrue(p_blocked["locked"])

            # Simulate Vercel cold start (in-memory IP map cleared) -> signed HttpOnly cookie STILL enforces 429!
            vercel_auth.reset_login_rate_limit_state()
            st_cold, p_cold, _ = auth_endpoint.handle_auth_post(
                json.dumps({"username": self.env["CLIPFLOW_USERNAME"], "password": self.env["CLIPFLOW_PASSWORD"]}).encode("utf-8"),
                headers={"Cookie": lock_cookie},
                now=self.now + 40,
            )
            self.assertEqual(st_cold, 429)
            self.assertTrue(p_cold["locked"])

            # GET /api/auth also reports lockout status & countdown so page refresh preserves lock UI
            st_get, p_get, _ = auth_endpoint.handle_auth_get({"Cookie": lock_cookie}, now=self.now + 40)
            self.assertEqual(st_get, 200)
            self.assertTrue(p_get["locked"])
            self.assertGreater(p_get["retry_after_seconds"], 0)

            # After cooldown expires, valid login succeeds (200), clears clipflow_login_rl & sets clipflow_session
            after_cooldown = self.now + 20 + vercel_auth.LOGIN_LOCKOUT_SECONDS + 5
            st_ok, p_ok, extra_ok = auth_endpoint.handle_auth_post(
                json.dumps({"username": self.env["CLIPFLOW_USERNAME"], "password": self.env["CLIPFLOW_PASSWORD"]}).encode("utf-8"),
                headers={"X-Forwarded-For": client_ip, "Cookie": lock_cookie},
                now=after_cooldown,
            )
            self.assertEqual(st_ok, 200)
            self.assertTrue(p_ok["authenticated"])
            self.assertEqual(p_ok["failed_attempts"], 0)
            self.assertEqual(p_ok["remaining_attempts"], 20)
            cookies_emitted = [v for k, v in extra_ok if k == "Set-Cookie"]
            self.assertTrue(any(f"{vercel_auth.LOGIN_RL_COOKIE_NAME}=" in c and "Max-Age=0" in c for c in cookies_emitted))
            self.assertTrue(any(f"{vercel_auth.COOKIE_NAME}=v1." in c for c in cookies_emitted))


class VercelTranscribeChunkTests(unittest.TestCase):
    def setUp(self) -> None:
        vercel_auth.reset_login_rate_limit_state()
        self.env = {
            "CLIPFLOW_USERNAME": "mamma_admin",
            "CLIPFLOW_PASSWORD": "S3cret-Password!2026",
            "SESSION_SECRET": "super-long-hmac-secret-key-for-tests-0123456789",
            "GROQ_API_KEY": "gsk_test_fake_key",
        }
        self.now = int(time.time())
        token = vercel_auth.create_session_token(self.env["SESSION_SECRET"], now=self.now)
        self.same_origin_headers = {
            "Host": "clipflow.vercel.app",
            "Origin": "https://clipflow.vercel.app",
            "Cookie": f"{vercel_auth.COOKIE_NAME}={token}",
        }

    def test_requires_auth_cookie_with_401(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = transcribe_endpoint.handle_transcribe_chunk(
                {"Host": "clipflow.vercel.app", "Origin": "https://clipflow.vercel.app"},
                b"",
                now=self.now,
            )
            self.assertEqual(st, 401)

    def test_blocks_cross_origin_with_403(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = transcribe_endpoint.handle_transcribe_chunk(
                {"Host": "clipflow.vercel.app", "Origin": "https://attacker.example"},
                b"",
            )
            self.assertEqual(st, 403)
            self.assertIn("cross-origin", payload["detail"].lower())

    def test_rejects_payload_over_4_2_mb_with_413(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = transcribe_endpoint.handle_transcribe_chunk(
                {
                    **self.same_origin_headers,
                    "Content-Length": str(transcribe_endpoint.MAX_CHUNK_UPLOAD_BYTES + 1),
                    "Content-Type": "multipart/form-data; boundary=abc",
                },
                b"tiny",
                now=self.now,
            )
            self.assertEqual(st, 413)

            # Also verified via actual body size when Content-Length omitted
            oversized = b"x" * (transcribe_endpoint.MAX_CHUNK_UPLOAD_BYTES + 10)
            st2, _, _ = transcribe_endpoint.handle_transcribe_chunk(
                {
                    **self.same_origin_headers,
                    "Content-Type": "multipart/form-data; boundary=abc",
                },
                oversized,
                now=self.now,
            )
            self.assertEqual(st2, 413)

    def test_forwards_multipart_to_groq_whisper_and_normalizes(self) -> None:
        captured: dict[str, Any] = {}

        def fake_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            captured["url"] = req.full_url
            captured["auth"] = req.get_header("Authorization")
            captured["content_type"] = req.get_header("Content-type")
            captured["body"] = req.data
            captured["timeout"] = timeout
            groq_json = {
                "text": "أهلاً بكم النهاردة",
                "language": "ar",
                "duration": 3.4,
                "segments": [
                    {"id": 0, "start": 0.0, "end": 3.4, "text": " أهلاً بكم النهاردة "},
                ],
                "words": [
                    {"word": "أهلاً", "start": 0.0, "end": 0.8},
                    {"word": "بكم", "start": 0.9, "end": 1.6},
                    {"word": "النهاردة", "start": 1.7, "end": 3.4},
                ],
            }
            return _FakeHTTPResponse(json.dumps(groq_json).encode("utf-8"))

        body, ctype = _build_multipart_body(
            "test-boundary-123",
            {"language": "ar", "provider": "groq"},
            {"file": ("chunk-000.m4a", "audio/mp4", b"\x00\x00\x00\x18ftypM4A ")},
        )
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": ctype},
                body,
                request_sender=fake_sender,
                now=self.now,
            )

        self.assertEqual(st, 200)
        self.assertEqual(captured["url"], vercel_auth.GROQ_TRANSCRIPTIONS_URL)
        self.assertEqual(captured["auth"], "Bearer gsk_test_fake_key")
        self.assertIn(b"whisper-large-v3", captured["body"])
        self.assertNotIn(b"whisper-large-v3-turbo", captured["body"])
        self.assertIn(b"timestamp_granularities[]", captured["body"])
        self.assertIn(b"verbose_json", captured["body"])
        self.assertEqual(payload["provider"], "groq")
        self.assertEqual(payload["model"], "whisper-large-v3")
        self.assertEqual(payload["language"], "ar")
        self.assertEqual(len(payload["segments"]), 1)
        self.assertEqual(payload["segments"][0]["text"], "أهلاً بكم النهاردة")
        self.assertEqual(len(payload["segments"][0]["words"]), 3)
        self.assertEqual(len(payload["words"]), 3)
        self.assertEqual(payload["words"][2]["word"], "النهاردة")

    def test_propagates_groq_429_with_retry_after(self) -> None:
        def fake_429(req: Any, timeout: float = 0) -> Any:
            raise _make_http_error(req.full_url, 429, {"error": {"message": "rate limit"}}, {"Retry-After": "12"})

        body, ctype = _build_multipart_body(
            "b429",
            {"language": "ar", "provider": "groq"},
            {"file": ("chunk-000.m4a", "audio/mp4", b"FAKEAUDIO")},
        )
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, extra = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": ctype},
                body,
                request_sender=fake_429,
                now=self.now,
            )
        self.assertEqual(st, 429)
        self.assertEqual(dict(extra).get("Retry-After"), "12")
        self.assertEqual(payload["retry_after_seconds"], 12)
        self.assertEqual(payload["retry_after"], 12)
        self.assertEqual(payload["provider"], "groq")

    def test_cohere_v2_multipart_and_word_to_segment_reconstruction(self) -> None:
        captured: dict[str, Any] = {}
        env_both = {**self.env, "COHERE_API_KEY": "cohere_test_key_xyz"}

        def fake_cohere_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            captured["url"] = req.full_url
            captured["auth"] = req.get_header("Authorization")
            captured["body"] = req.data
            # Real Cohere Transcribe 2.0 v2 response: segments=[] and all timings in words[]
            cohere_json = {
                "duration": 6.2,
                "language": "ar",
                "text": "أهلاً بكم النهاردة. إزيكم عاملين إيه؟ بخير الحمد لله",
                "segments": [],
                "words": [
                    {"word": "أهلاً", "start": 0.10, "end": 0.45},
                    {"word": "بكم", "start": 0.48, "end": 0.80},
                    {"word": "النهاردة.", "start": 0.85, "end": 1.40},
                    {"word": "إزيكم", "start": 1.60, "end": 2.05},
                    {"word": "عاملين", "start": 2.10, "end": 2.55},
                    {"word": "إيه؟", "start": 2.60, "end": 3.00},
                    {"word": "بخير", "start": 3.85, "end": 4.30},
                    {"word": "الحمد", "start": 4.35, "end": 4.90},
                    {"word": "لله", "start": 4.95, "end": 5.50},
                ],
            }
            return _FakeHTTPResponse(
                json.dumps(cohere_json).encode("utf-8"),
                headers={"X-RateLimit-Remaining": "18", "X-RateLimit-Limit": "20"},
            )

        # Omit provider -> MUST default to Cohere when COHERE_API_KEY is present
        body, ctype = _build_multipart_body(
            "cohere-b1",
            {"language": "ar", "chunk_id": "proj1:media1:c0:0"},
            {"file": ("chunk-000.wav", "audio/wav", b"RIFF\x24\x00\x00\x00WAVEfmt ")},
        )
        with mock.patch.dict(os.environ, env_both, clear=True):
            st, payload, _ = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": ctype},
                body,
                request_sender=fake_cohere_sender,
                now=self.now,
            )

        self.assertEqual(st, 200)
        self.assertEqual(payload.get("cohere_calls_used"), 1)
        self.assertRegex(str(payload.get("cohere_month") or ""), r"^\d{4}-\d{2}$")
        self.assertEqual(payload.get("cohere_call_id"), "proj1:media1:c0:0")
        self.assertEqual(captured["url"], vercel_auth.COHERE_TRANSCRIPTIONS_URL)
        self.assertEqual(captured["auth"], "Bearer cohere_test_key_xyz")
        self.assertIn(b'name="model"\r\n\r\ncohere-transcribe-2.0', captured["body"])
        self.assertIn(b'name="language"\r\n\r\nar', captured["body"])
        self.assertIn(b'name="response_format"\r\n\r\nverbose_json', captured["body"])
        self.assertIn(b'name="timestamp_granularities[]"\r\n\r\nword', captured["body"])
        self.assertNotIn(b'name="timestamp_granularities[]"\r\n\r\nsegment', captured["body"])
        self.assertIn(b'name="transcript_mode"\r\n\r\nverbatim', captured["body"])
        self.assertIn(b'name="temperature"\r\n\r\n0', captured["body"])
        self.assertIn(b"Content-Type: audio/wav", captured["body"])

        self.assertEqual(payload["provider"], "cohere")
        self.assertEqual(payload["model"], "cohere-transcribe-2.0")
        self.assertEqual(payload["rate_limit"].get("x-ratelimit-remaining"), 18)
        self.assertEqual(payload["rate_limit"].get("x-ratelimit-limit"), 20)
        self.assertEqual(len(payload["segments"]), 3)
        self.assertEqual(payload["segments"][0]["text"], "أهلاً بكم النهاردة.")
        self.assertEqual(len(payload["segments"][0]["words"]), 3)
        self.assertEqual(payload["segments"][0]["words"][0]["start"], 0.10)
        self.assertEqual(payload["segments"][1]["text"], "إزيكم عاملين إيه؟")
        self.assertEqual(payload["segments"][2]["text"], "بخير الحمد لله")
        self.assertEqual(len(payload["words"]), 9)

        # Deterministic pause >= 0.55s and max words split check
        pause_words = [
            {"word": "واحد", "start": 0.0, "end": 0.3},
            {"word": "اتنين", "start": 0.35, "end": 0.7},
            {"word": "تلاتة", "start": 1.35, "end": 1.7},  # 0.65s pause -> new segment!
            {"word": "أربعة", "start": 1.75, "end": 2.1},
        ]
        rebuilt = transcribe_endpoint.build_segments_from_words(pause_words)
        self.assertEqual(len(rebuilt), 2)
        self.assertEqual(rebuilt[0]["text"], "واحد اتنين")
        self.assertEqual(rebuilt[1]["text"], "تلاتة أربعة")
        self.assertEqual(len(rebuilt[1]["words"]), 2)

    def test_strict_anti_groq_lock_never_falls_back_on_cohere_errors(self) -> None:
        """STRICT ANTI-GROQ RULE: When provider='cohere', Groq MUST NEVER be invoked on any error."""
        env_both = {**self.env, "COHERE_API_KEY": "cohere_test_key_xyz"}
        body, ctype = _build_multipart_body(
            "anti-groq",
            {"language": "ar", "provider": "cohere"},
            {"file": ("chunk-000.wav", "audio/wav", b"RIFFDATA")},
        )

        # 1) Missing COHERE_API_KEY with GROQ_API_KEY present -> explicit 503 cohere_not_configured, 0 network calls
        calls_missing: list[str] = []

        def spy_sender(req: Any, timeout: float = 0) -> Any:
            calls_missing.append(req.full_url)
            raise AssertionError("Must not call any remote API when COHERE_API_KEY is missing!")

        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": ctype},
                body,
                request_sender=spy_sender,
                now=self.now,
            )
        self.assertEqual(st, 503)
        self.assertEqual(payload.get("code"), "cohere_not_configured")
        self.assertEqual(payload.get("provider"), "cohere")
        self.assertEqual(len(calls_missing), 0)

        # 2) Cohere HTTP 429, 500, 503, and TimeoutError -> Groq call_count MUST be 0 every time!
        failures: list[tuple[Exception, int]] = [
            (_make_http_error(vercel_auth.COHERE_TRANSCRIPTIONS_URL, 429, {"message": "20 requests per minute limit"}, {"Retry-After": "18"}), 429),
            (_make_http_error(vercel_auth.COHERE_TRANSCRIPTIONS_URL, 429, {"message": "You have exceeded your monthly trial quota of 1,000 calls"}), 429),
            (_make_http_error(vercel_auth.COHERE_TRANSCRIPTIONS_URL, 500, {"message": "internal error"}), 502),
            (TimeoutError("cohere timed out"), 504),
        ]
        for exc_to_raise, expected_status in failures:
            called_urls: list[str] = []

            def failing_sender(req: Any, timeout: float = 0, _exc: Exception = exc_to_raise) -> Any:
                called_urls.append(req.full_url)
                raise _exc

            with mock.patch.dict(os.environ, env_both, clear=True):
                st, payload, _ = transcribe_endpoint.handle_transcribe_chunk(
                    {**self.same_origin_headers, "Content-Type": ctype},
                    body,
                    request_sender=failing_sender,
                    now=self.now,
                )
            self.assertEqual(st, expected_status)
            self.assertEqual(payload.get("provider"), "cohere")
            self.assertEqual(len(called_urls), 1)
            self.assertEqual(called_urls[0], vercel_auth.COHERE_TRANSCRIPTIONS_URL)
            groq_calls = [u for u in called_urls if "groq.com" in u]
            self.assertEqual(len(groq_calls), 0, "Groq MUST NEVER be called when provider='cohere' fails!")

    def test_cohere_429_distinguishes_monthly_quota_exhausted_from_rpm(self) -> None:
        env_both = {**self.env, "COHERE_API_KEY": "cohere_test_key_xyz"}
        body, ctype = _build_multipart_body(
            "cohere-429",
            {"language": "ar", "provider": "cohere"},
            {"file": ("chunk-000.wav", "audio/wav", b"RIFFDATA")},
        )

        def rpm_429(req: Any, timeout: float = 0) -> Any:
            raise _make_http_error(
                req.full_url,
                429,
                {"message": "You have exceeded the rate limit of 20 requests per minute."},
                {
                    "Retry-After": "14",
                    "X-RateLimit-Remaining": "0",
                    "X-Trial-Endpoint-Call-Remaining": "0",
                    "X-Endpoint-Monthly-Call-Limit": "1000",
                },
            )

        with mock.patch.dict(os.environ, env_both, clear=True):
            st1, p1, extra1 = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": ctype},
                body,
                request_sender=rpm_429,
                now=self.now,
            )
        self.assertEqual(st1, 429)
        self.assertFalse(p1["quota_exhausted"])
        self.assertEqual(p1["retry_after"], 14)
        self.assertEqual(p1["retry_after_seconds"], 14)
        self.assertEqual(dict(extra1).get("Retry-After"), "14")

        def monthly_429(req: Any, timeout: float = 0) -> Any:
            raise _make_http_error(
                req.full_url,
                429,
                {"message": "Trial key monthly quota of 1,000 requests exceeded."},
            )

        with mock.patch.dict(os.environ, env_both, clear=True):
            st2, p2, _ = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": ctype},
                body,
                request_sender=monthly_429,
                now=self.now,
            )
        self.assertEqual(st2, 429)
        self.assertTrue(p2["quota_exhausted"])
        self.assertEqual(p2["provider"], "cohere")

        # Unknown provider rejected cleanly with 400
        bad_body, bad_ctype = _build_multipart_body(
            "bad-prov",
            {"language": "ar", "provider": "openai"},
            {"file": ("chunk.wav", "audio/wav", b"RIFFDATA")},
        )
        with mock.patch.dict(os.environ, env_both, clear=True):
            st3, _, _ = transcribe_endpoint.handle_transcribe_chunk(
                {**self.same_origin_headers, "Content-Type": bad_ctype},
                bad_body,
                now=self.now,
            )
        self.assertEqual(st3, 400)


class VercelTranslateBatchTests(unittest.TestCase):
    def setUp(self) -> None:
        vercel_auth.reset_login_rate_limit_state()
        self.env = {
            "CLIPFLOW_USERNAME": "mamma_admin",
            "CLIPFLOW_PASSWORD": "S3cret-Password!2026",
            "SESSION_SECRET": "super-long-hmac-secret-key-for-tests-0123456789",
            "GROQ_API_KEY": "gsk_test_fake_key",
            "OPENROUTER_API_KEY": "sk-or-test-fake-key",
            "LLM_TRANSLATION_CHAIN": "groq:openai/gpt-oss-120b,openrouter:openrouter/free",
        }
        self.now = int(time.time())
        token = vercel_auth.create_session_token(self.env["SESSION_SECRET"], now=self.now)
        self.same_origin_headers = {
            "Host": "clipflow.vercel.app",
            "Origin": "https://clipflow.vercel.app",
            "Cookie": f"{vercel_auth.COOKIE_NAME}={token}",
        }

    def test_requires_auth_cookie_with_401(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = translate_endpoint.handle_translate_batch(
                {"Host": "clipflow.vercel.app", "Origin": "https://clipflow.vercel.app"},
                b"{}",
                now=self.now,
            )
            self.assertEqual(st, 401)

    def test_blocks_cross_origin_with_403(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = translate_endpoint.handle_translate_batch(
                {"Host": "clipflow.vercel.app", "Origin": "https://evil.example"},
                b"{}",
            )
            self.assertEqual(st, 403)

    def test_rejects_more_than_25_segments(self) -> None:
        segs = [{"id": f"seg-{i}", "text": "أهلاً"} for i in range(26)]
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps({"segments": segs}).encode("utf-8"),
                now=self.now,
            )
        self.assertEqual(st, 400)
        self.assertIn("25", payload["detail"])

    def test_batch_uses_egyptian_arabic_prompt_and_no_response_format(self) -> None:
        sent_payloads: list[dict[str, Any]] = []

        def fake_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            body = json.loads(req.data.decode("utf-8"))
            sent_payloads.append(body)
            reply = {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "segments": [
                                        {"id": "seg-1", "it": "Ciao a tutti oggi", "ar": "أهلاً بيكم النهاردة"},
                                    ]
                                },
                                ensure_ascii=False,
                            )
                        }
                    }
                ]
            }
            return _FakeHTTPResponse(json.dumps(reply).encode("utf-8"))

        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps({"segments": [{"id": "seg-1", "text": "اهلا بيكم النهارده"}]}).encode("utf-8"),
                request_sender=fake_sender,
                now=self.now,
            )

        self.assertEqual(st, 200)
        self.assertEqual(len(sent_payloads), 1)
        self.assertNotIn("response_format", sent_payloads[0])
        user_msg = sent_payloads[0]["messages"][1]["content"]
        self.assertIn("العامية المصرية", user_msg)
        self.assertIn("Fusha/MSA", user_msg)
        self.assertEqual(payload["provider"], "groq")
        self.assertEqual(payload["segments"][0]["it"], "Ciao a tutti oggi")
        self.assertEqual(payload["segments"][0]["ar"], "أهلاً بيكم النهاردة")

    def test_metadata_mode_guarantees_bilingual_arabic_and_italian_tags_within_500_chars(self) -> None:
        def fake_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            # Simulate LLM returning only Italian tags -> validator must still ensure bilingual AR + IT tags
            reply = {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "title": "Riflessione spirituale di oggi",
                                    "description": "Un messaggio breve e profondo per tutti.",
                                    "tags": ["riflessione", "fede", "parola di vita", "shorts"],
                                },
                                ensure_ascii=False,
                            )
                        }
                    }
                ]
            }
            return _FakeHTTPResponse(json.dumps(reply).encode("utf-8"))

        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps(
                    {
                        "mode": "metadata",
                        "segments": [{"id": "seg-1", "it": "Oggi parliamo di speranza", "ar": "النهاردة بنتكلم عن الرجاء"}],
                    }
                ).encode("utf-8"),
                request_sender=fake_sender,
                now=self.now,
            )

        self.assertEqual(st, 200)
        tags = payload["metadata"]["tags"]
        joined = ", ".join(tags)
        self.assertLessEqual(len(joined), 500)
        self.assertTrue(any(any("\u0600" <= ch <= "\u06FF" for ch in t) for t in tags), f"Expected Arabic tag in {tags}")
        self.assertTrue(any(any("a" <= ch.lower() <= "z" for ch in t) for t in tags), f"Expected Italian tag in {tags}")

    def test_single_segment_one_way_ar_to_it_with_context_and_blocks_reverse_sync_ar(self) -> None:
        sent_urls: list[str] = []
        sent_payloads: list[dict[str, Any]] = []

        def fake_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            sent_urls.append(req.full_url)
            body = json.loads(req.data.decode("utf-8"))
            sent_payloads.append(body)
            reply = {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {"it": "Come stai oggi amico mio?"},
                                ensure_ascii=False,
                            )
                        }
                    }
                ]
            }
            return _FakeHTTPResponse(json.dumps(reply).encode("utf-8"))

        with mock.patch.dict(os.environ, {**self.env, "COHERE_API_KEY": "cohere_unused_for_tl"}, clear=True):
            st, payload, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps(
                    {
                        "mode": "single_segment",
                        "text": "إزيك يا صاحبي النهاردة؟",
                        "prev_ar": "أهلاً بيكم جميعاً",
                        "next_ar": "تعالوا نبدأ مع بعض",
                    }
                ).encode("utf-8"),
                request_sender=fake_sender,
                now=self.now,
            )

        self.assertEqual(st, 200)
        self.assertEqual(len(sent_urls), 1)
        self.assertIn("groq.com", sent_urls[0])
        self.assertNotIn("cohere.com", sent_urls[0])
        self.assertNotIn("response_format", sent_payloads[0])
        prompt_text = sent_payloads[0]["messages"][1]["content"]
        self.assertIn("إزيك يا صاحبي النهاردة؟", prompt_text)
        self.assertIn("أهلاً بيكم جميعاً", prompt_text)
        self.assertIn("تعالوا نبدأ مع بعض", prompt_text)
        self.assertIn("SOLO contesto di lettura", prompt_text)
        self.assertEqual(payload["it"], "Come stai oggi amico mio?")
        self.assertNotIn("ar", payload)
        self.assertEqual(payload["provider"], "groq")

        # STRICT ONE-WAY RULE: reverse IT -> AR mode ("sync_ar") MUST be rejected with HTTP 400!
        with mock.patch.dict(os.environ, self.env, clear=True):
            st_rev, payload_rev, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps({"mode": "sync_ar", "italian_text": "Ciao amico"}).encode("utf-8"),
                request_sender=fake_sender,
                now=self.now,
            )
        self.assertEqual(st_rev, 400)
        self.assertIn("single_segment", payload_rev["detail"])

    def test_falls_back_on_429_and_propagates_429_when_all_exhausted(self) -> None:
        calls: list[str] = []

        def fake_fallback(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            calls.append(req.full_url)
            if "groq.com" in req.full_url:
                raise _make_http_error(req.full_url, 429, {"error": {"message": "busy"}}, {"Retry-After": "9"})
            reply = {"choices": [{"message": {"content": json.dumps({"it": "Come stai amico?"})}}]}
            return _FakeHTTPResponse(json.dumps(reply).encode("utf-8"))

        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps({"mode": "single_segment", "text": "إزيك يا صاحبي؟"}).encode("utf-8"),
                request_sender=fake_fallback,
                now=self.now,
            )
        self.assertEqual(st, 200)
        self.assertEqual(payload["provider"], "openrouter")
        self.assertEqual(payload["it"], "Come stai amico?")
        self.assertEqual(len(calls), 2)

        # Now all targets return 429 -> propagate 429 + Retry-After
        def fake_all_429(req: Any, timeout: float = 0) -> Any:
            raise _make_http_error(req.full_url, 429, {"error": {"message": "quota"}}, {"Retry-After": "7"})

        with mock.patch.dict(os.environ, self.env, clear=True):
            st2, payload2, extra2 = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps({"segments": [{"id": "seg-1", "text": "أهلاً"}]}).encode("utf-8"),
                request_sender=fake_all_429,
                now=self.now,
            )
        self.assertEqual(st2, 429)
        self.assertEqual(dict(extra2).get("Retry-After"), "7")
        self.assertEqual(payload2["retry_after_seconds"], 7)

    def test_translation_tight_timeouts_max_tokens_redaction_and_metadata_fallback(self) -> None:
        timeouts_seen: list[float] = []
        payloads_seen: list[dict[str, Any]] = []

        def fake_fast_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            timeouts_seen.append(timeout)
            payloads_seen.append(json.loads(req.data.decode("utf-8")))
            reply = {
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {"segments": [{"id": "seg-1", "it": "Buongiorno", "ar": "صباح الخير"}]},
                                ensure_ascii=False,
                            )
                        }
                    }
                ]
            }
            return _FakeHTTPResponse(json.dumps(reply).encode("utf-8"))

        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps({"segments": [{"id": "seg-1", "text": "صباح الخير"}]}).encode("utf-8"),
                request_sender=fake_fast_sender,
                now=self.now,
            )
        self.assertEqual(st, 200)
        self.assertTrue(timeouts_seen and timeouts_seen[0] <= 15.0, f"Per-call timeout must stay tight (<=15s), got {timeouts_seen}")
        self.assertIn("max_tokens", payloads_seen[0])
        self.assertGreaterEqual(payloads_seen[0]["max_tokens"], 500)

        # Metadata mode returns clean deterministic bilingual JSON fallback on upstream TimeoutError (never hangs/504!)
        def fake_timeout(req: Any, timeout: float = 0) -> Any:
            raise TimeoutError("simulated upstream slow response with gsk_secret_leak_123456")

        with mock.patch.dict(os.environ, self.env, clear=True):
            st_meta, p_meta, _ = translate_endpoint.handle_translate_batch(
                self.same_origin_headers,
                json.dumps(
                    {
                        "mode": "metadata",
                        "source_text": "النهاردة بنتكلم عن الرجاء والسلام في حياتنا اليومية",
                    }
                ).encode("utf-8"),
                request_sender=fake_timeout,
                now=self.now,
            )
        self.assertEqual(st_meta, 200)
        self.assertTrue(p_meta.get("fallback"))
        self.assertLessEqual(len(", ".join(p_meta["metadata"]["tags"])), 500)
        self.assertNotIn("gsk_secret_leak_123456", json.dumps(p_meta))

        # Secret redaction scrubs API keys from upstream error messages
        with mock.patch.dict(os.environ, self.env, clear=True):
            scrubbed = vercel_auth.redact_secrets("Upstream rejected Bearer gsk_test_fake_key and sk-or-test-fake-key")
        self.assertNotIn("gsk_test_fake_key", scrubbed)
        self.assertNotIn("sk-or-test-fake-key", scrubbed)
        self.assertIn("[REDACTED]", scrubbed)


class VercelFindShortTests(unittest.TestCase):
    def setUp(self) -> None:
        vercel_auth.reset_login_rate_limit_state()
        self.env = {
            "CLIPFLOW_USERNAME": "mamma_admin",
            "CLIPFLOW_PASSWORD": "S3cret-Password!2026",
            "SESSION_SECRET": "super-long-hmac-secret-key-for-tests-0123456789",
            "GROQ_API_KEY": "gsk_test_fake_key",
            "LLM_TRANSLATION_CHAIN": "groq:openai/gpt-oss-120b",
        }
        self.now = int(time.time())
        token = vercel_auth.create_session_token(self.env["SESSION_SECRET"], now=self.now)
        self.same_origin_headers = {
            "Host": "clipflow.vercel.app",
            "Origin": "https://clipflow.vercel.app",
            "Cookie": f"{vercel_auth.COOKIE_NAME}={token}",
        }
        self.segments = [
            {"id": f"seg-{i}", "start": float(i * 15), "end": float((i + 1) * 15), "text": f"Frase interessante numero {i}"}
            for i in range(8)
        ]

    def test_requires_auth_cookie_with_401(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = find_short_endpoint.handle_find_short(
                {"Host": "clipflow.vercel.app", "Origin": "https://clipflow.vercel.app"},
                b"{}",
                now=self.now,
            )
            self.assertEqual(st, 401)

    def test_blocks_cross_origin_with_403(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = find_short_endpoint.handle_find_short(
                {"Host": "clipflow.vercel.app", "Origin": "https://evil.example"},
                b"{}",
            )
            self.assertEqual(st, 403)

    def test_validates_short_output_and_normalizes_bilingual_youtube_tags(self) -> None:
        sent: list[dict[str, Any]] = []

        def fake_sender(req: Any, timeout: float = 0) -> _FakeHTTPResponse:
            sent.append(json.loads(req.data.decode("utf-8")))
            llm_out = {
                "start_segment_index": 4,
                "end_segment_index": 7,
                "title_hook": "Il segreto che cambia tutto",
                "social_title": "Il segreto che cambia tutto oggi",
                "social_description": "Scopri questo momento chiave del video.",
                "hashtags": ["#Shorts", "Reels", "#shorts", "#Cucina Italiana!"],
                "youtube_tags": "#shorts, cucina italiana, cucina italiana, ricetta facile, " + ", ".join(f"taglungo{i}" for i in range(80)),
                "reason": "Passaggio ad alto impatto.",
            }
            return _FakeHTTPResponse(
                json.dumps({"choices": [{"message": {"content": json.dumps(llm_out)}}]}).encode("utf-8")
            )

        with mock.patch.dict(os.environ, self.env, clear=True):
            st, payload, _ = find_short_endpoint.handle_find_short(
                self.same_origin_headers,
                json.dumps(
                    {
                        "segments": self.segments,
                        "used_clips": [{"start_seconds": 0.0, "end_seconds": 60.0}],
                        "target_duration_seconds": 60,
                        "total_duration_seconds": 120.0,
                    }
                ).encode("utf-8"),
                request_sender=fake_sender,
                now=self.now,
            )

        self.assertEqual(st, 200)
        self.assertNotIn("response_format", sent[0])
        self.assertEqual(payload["start_seconds"], 60.0)
        self.assertEqual(payload["end_seconds"], 120.0)
        self.assertEqual(payload["duration_seconds"], 60.0)
        self.assertEqual(payload["title_hook"], "Il segreto che cambia tutto")
        self.assertNotIn("#", payload["youtube_tags"])
        self.assertLessEqual(len(payload["youtube_tags"]), 500)
        # Bilingual Arabic + Italian guaranteed in both hashtags and youtube_tags
        self.assertTrue(
            any(any("\u0600" <= ch <= "\u06FF" for ch in h) for h in payload["hashtags"]),
            f"Expected Arabic hashtag in {payload['hashtags']}",
        )
        self.assertTrue(
            any(any("a" <= ch.lower() <= "z" for ch in h) for h in payload["hashtags"]),
            f"Expected Italian hashtag in {payload['hashtags']}",
        )
        self.assertTrue(
            any("\u0600" <= ch <= "\u06FF" for ch in payload["youtube_tags"]),
            f"Expected Arabic keyword in youtube_tags: {payload['youtube_tags']}",
        )
        self.assertTrue(
            any("a" <= ch.lower() <= "z" for ch in payload["youtube_tags"]),
            f"Expected Italian keyword in youtube_tags: {payload['youtube_tags']}",
        )

    def test_returns_409_when_no_free_windows_remain(self) -> None:
        with mock.patch.dict(os.environ, self.env, clear=True):
            st, _, _ = find_short_endpoint.handle_find_short(
                self.same_origin_headers,
                json.dumps(
                    {
                        "segments": self.segments[:2],
                        "used_clips": [{"start_seconds": 0.0, "end_seconds": 30.0}],
                        "target_duration_seconds": 30,
                        "total_duration_seconds": 30.0,
                    }
                ).encode("utf-8"),
                now=self.now,
            )
        self.assertEqual(st, 409)


class VercelBuildAndConfigTests(unittest.TestCase):
    def test_build_vercel_public_outputs_only_static_assets_and_fonts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "public"
            summary = build_vercel_public(source_root=ROOT_DIR, output_dir=out_dir)

            self.assertGreater(summary["static_files"], 5)
            self.assertGreaterEqual(summary["font_files"], 12)

            built_html = (out_dir / "index.html").read_text(encoding="utf-8")
            self.assertIn('window.CLIPFLOW_MODE = "web-vercel";', built_html)

            # Desktop template must stay untouched (no hardcoded web-vercel mode!)
            template_html = (ROOT_DIR / "frontend" / "templates" / "index.html").read_text(encoding="utf-8")
            self.assertNotIn('window.CLIPFLOW_MODE = "web-vercel"', template_html)

            curated_fonts = (
                "Cairo-Regular.ttf",
                "Cairo-Bold.ttf",
                "Tajawal-Bold.ttf",
                "Almarai-ExtraBold.ttf",
                "Alexandria-Bold.ttf",
                "IBMPlexSansArabic-Bold.ttf",
                "ReadexPro-Bold.ttf",
                "Rubik-Bold.ttf",
                "Montserrat-ExtraBold.ttf",
                "Poppins-Bold.ttf",
                "BebasNeue-Regular.ttf",
                "Anton-Regular.ttf",
            )

            # Required static assets & all curated OFL fonts
            for rel in (
                "static/css/style.css",
                "static/js/runtime_adapter.js",
                "static/js/fs_workspace_store.js",
                "static/js/mp4_audio_utils.js",
                "static/js/wasm_media_fallback.js",
                "static/js/browser_audio_extractor.js",
                "static/js/canvas_compositor.js",
                "static/js/browser_renderer.js",
                "static/js/studio_flow.js",
                "static/js/vendor/mp4box.all.min.js",
                "static/js/vendor/mp4-muxer.js",
                "api/fonts/index.json",
                *(f"api/fonts/files/{fn}" for fn in curated_fonts),
            ):
                self.assertTrue((out_dir / rel).is_file(), f"Missing built file: {rel}")

            fonts_manifest = json.loads((out_dir / "api" / "fonts" / "index.json").read_text(encoding="utf-8"))
            by_file = {f["filename"]: f for f in fonts_manifest}
            for fn in curated_fonts:
                self.assertIn(fn, by_file, f"Font {fn} missing from public/api/fonts/index.json")
                entry = by_file[fn]
                self.assertTrue(entry.get("name"))
                self.assertTrue(entry.get("family"))
                self.assertIn(entry.get("category"), {"bilingual", "arabic", "latin"})
                # Sanity check TTF header bytes (never HTML 404 page!)
                raw_hdr = (out_dir / "api" / "fonts" / "files" / fn).read_bytes()[:4]
                self.assertIn(raw_hdr, (b"\x00\x01\x00\x00", b"OTTO", b"true"), f"Invalid TTF header in {fn}: {raw_hdr!r}")
            self.assertEqual(by_file["Tajawal-Bold.ttf"]["category"], "bilingual")
            self.assertEqual(by_file["Montserrat-ExtraBold.ttf"]["category"], "latin")

            # Verify ZERO sensitive/backend/data files leaked into public/
            all_rel_paths = [p.relative_to(out_dir).as_posix() for p in out_dir.rglob("*")]
            for forbidden in (".env", "data/", "backend/", "tests/", "scripts/", "config.py", "main.py"):
                self.assertFalse(
                    any(forbidden in rp or rp.startswith(forbidden) for rp in all_rel_paths),
                    f"Forbidden path '{forbidden}' found inside built public/!",
                )

    def test_vercel_json_routes_and_zero_secrets(self) -> None:
        vercel_path = ROOT_DIR / "vercel.json"
        self.assertTrue(vercel_path.is_file(), "vercel.json must exist at repository root.")
        raw = vercel_path.read_text(encoding="utf-8")
        self.assertNotIn("gsk_", raw)
        self.assertNotIn("sk-or-", raw)
        self.assertNotIn("youtube", raw.lower())
        self.assertNotIn("/api/downloads", raw)
        cfg = json.loads(raw)
        self.assertEqual(cfg["outputDirectory"], "public")
        self.assertIn("build_vercel_public.py", cfg["buildCommand"])
        rewrites = {r["source"]: r["destination"] for r in cfg.get("rewrites", [])}
        self.assertEqual(rewrites.get("/api/runtime-info"), "/api/runtime_info.py")
        self.assertEqual(rewrites.get("/api/auth"), "/api/auth.py")
        self.assertEqual(rewrites.get("/api/transcribe-chunk"), "/api/transcribe_chunk.py")
        self.assertEqual(rewrites.get("/api/translate-batch"), "/api/translate_batch.py")
        self.assertEqual(rewrites.get("/api/find-short"), "/api/find_short.py")
        self.assertEqual(rewrites.get("/api/fonts"), "/api/fonts/index.json")
        # Ensure zero YouTube serverless handlers exist in api/
        api_py_files = [p.name.lower() for p in (ROOT_DIR / "api").glob("*.py")]
        self.assertFalse(any("youtube" in n or "download" in n for n in api_py_files))
        # Security headers on /(.*) without breaking WebCodecs/ffmpeg.wasm (no COEP)
        headers_entries = {h["source"]: {x["key"]: x["value"] for x in h.get("headers", [])} for h in cfg.get("headers", [])}
        self.assertIn("/(.*)", headers_entries)
        self.assertEqual(headers_entries["/(.*)"].get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(headers_entries["/(.*)"].get("Referrer-Policy"), "strict-origin-when-cross-origin")
        self.assertEqual(headers_entries["/(.*)"].get("X-Frame-Options"), "DENY")
        self.assertTrue(headers_entries["/(.*)"].get("Permissions-Policy"))
        self.assertNotIn("Cross-Origin-Embedder-Policy", raw)

    def test_api_security_hardening_headers_mime_and_finite_floats(self) -> None:
        # 1. API JSON responses emit nosniff + Referrer-Policy
        status, headers, _ = _invoke_base_handler(
            runtime_info_endpoint.handler,
            "GET",
            headers={"Host": "clipflow.vercel.app"},
        )
        self.assertEqual(status, 200)
        hdrs_lower = {k.lower(): v for k, v in headers.items()}
        self.assertEqual(hdrs_lower.get("x-content-type-options"), "nosniff")
        self.assertEqual(hdrs_lower.get("referrer-policy"), "strict-origin-when-cross-origin")

        # 2. MIME sanitization blocks CRLF/header injection and invalid values
        self.assertEqual(transcribe_endpoint._sanitize_audio_mime("audio/wav"), "audio/wav")
        self.assertEqual(transcribe_endpoint._sanitize_audio_mime("audio/mp4; codecs=mp4a"), "audio/mp4")
        self.assertEqual(
            transcribe_endpoint._sanitize_audio_mime("audio/wav\r\nX-Injected: evil"),
            "audio/wav",
        )
        self.assertEqual(
            transcribe_endpoint._sanitize_audio_mime("text/html", default_mime="application/octet-stream"),
            "application/octet-stream",
        )

        # 3. Non-finite floats (NaN/Inf) are safely skipped in word normalization
        words = transcribe_endpoint._normalize_word_list([
            {"word": "ok", "start": 1.0, "end": 2.0},
            {"word": "bad_nan", "start": float("nan"), "end": 3.0},
            {"word": "bad_inf", "start": 1.0, "end": float("inf")},
        ])
        self.assertEqual(len(words), 1)
        self.assertEqual(words[0]["word"], "ok")

        # 4. Dense bilingual tags pack > 20 tags near 500 chars without ever exceeding 500 chars
        dense_tags = [
            f"تأمل {i}" if i % 2 == 0 else f"riflessione {i}"
            for i in range(1, 55)
        ]
        meta = translate_endpoint._validate_metadata(
            {"title": "Titolo", "description": "Descrizione", "tags": dense_tags}
        )
        joined = ", ".join(meta["tags"])
        self.assertGreater(len(meta["tags"]), 20)
        self.assertLessEqual(len(joined), 500)
        self.assertGreaterEqual(len(joined), 440)


if __name__ == "__main__":
    unittest.main()
