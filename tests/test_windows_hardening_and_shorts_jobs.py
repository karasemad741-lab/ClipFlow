from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import struct
import subprocess
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import main as app_main
from backend import api
from backend.file_manager import SourceFileManager, VideoImportError
from backend.models import SourceMedia, VideoRenderRequest
from backend.project_manager import ProjectManager
from backend.services.groq_service import GroqTranscriptionService
from backend.services.metadata_service import resolve_ffmpeg
from backend.services.render_service import ROOT_DIR, RenderService
from backend.services.shorts_finder_service import (
    MAX_PROMPT_CHARS,
    ShortsFinderService,
    _OpenAIChainClient,
    _extract_choice_text,
)
from backend.services.subtitle_service import SubtitleService
from config import Settings


async def _asgi_json(method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    body = json.dumps(payload).encode("utf-8") if payload is not None else b""
    request_messages = [{"type": "http.request", "body": body, "more_body": False}]
    response_messages: list[dict] = []

    async def receive() -> dict:
        if request_messages:
            return request_messages.pop(0)
        return {"type": "http.disconnect"}

    async def send(message: dict) -> None:
        response_messages.append(message)

    await api.app(
        {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"host", b"clipflow.test"),
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("ascii")),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8765),
        },
        receive,
        send,
    )
    status_code = next(
        m["status"] for m in response_messages if m["type"] == "http.response.start"
    )
    raw = b"".join(
        m.get("body", b"") for m in response_messages if m["type"] == "http.response.body"
    )
    return status_code, json.loads(raw.decode("utf-8")) if raw else {}


class _FakeHTTPResponse:
    def __init__(self, payload: dict) -> None:
        self._buf = io.BytesIO(json.dumps(payload).encode("utf-8"))

    def read(self, size: int = -1) -> bytes:
        return self._buf.read(size)

    def __enter__(self) -> "_FakeHTTPResponse":
        return self

    def __exit__(self, *args: object) -> None:
        self._buf.close()


class WindowsHardeningTests(unittest.TestCase):
    def test_safe_unlink_retries_winerror_32_and_never_raises_on_persistent_lock(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "output.partial.mp4"
            target.write_bytes(b"partial-bytes")

            # 1) Fails twice with PermissionError (WinError 32), succeeds on 3rd attempt
            original_unlink = Path.unlink
            calls = {"n": 0}

            def flaky_unlink(self_path: Path, missing_ok: bool = False) -> None:
                calls["n"] += 1
                if calls["n"] <= 2:
                    raise PermissionError(13, "File in use", str(self_path), 32)
                original_unlink(self_path, missing_ok=missing_ok)

            with patch.object(Path, "unlink", flaky_unlink):
                ok = RenderService._safe_unlink(target, retries=5, delay=0.0)
            self.assertTrue(ok)
            self.assertEqual(calls["n"], 3)
            self.assertFalse(target.exists())

            # 2) Persistent lock across all attempts logs WARNING and returns False without raising
            target.write_bytes(b"still-locked")

            def always_locked(self_path: Path, missing_ok: bool = False) -> None:
                raise PermissionError(13, "File in use", str(self_path), 32)

            with patch.object(Path, "unlink", always_locked), self.assertLogs(
                "backend.services.render_service", level="WARNING"
            ) as logs:
                ok_locked = RenderService._safe_unlink(target, retries=3, delay=0.0)
            self.assertFalse(ok_locked)
            self.assertTrue(any("Impossibile rimuovere" in line for line in logs.output))

    def test_disable_windows_quick_edit_handles_missing_console_and_mocked_handle(self) -> None:
        # Mocked kernel32 with active console (QuickEdit bit 0x0040 initially ON)
        set_calls: list[tuple[int, int]] = []

        class FakeKernel32Success:
            def GetStdHandle(self, std_handle: int) -> int:
                return 42

            def GetConsoleMode(self, handle: int, mode_ptr: object) -> int:
                mode_ptr._obj.value = 0x00F7  # includes ENABLE_QUICK_EDIT_MODE (0x0040)
                return 1

            def SetConsoleMode(self, handle: int, new_mode: int) -> int:
                set_calls.append((handle, new_mode))
                return 1

        fake_windll_ok = SimpleNamespace(kernel32=FakeKernel32Success())
        with patch.object(app_main.sys, "platform", "win32"), patch.object(
            app_main.ctypes, "windll", fake_windll_ok, create=True
        ):
            self.assertTrue(app_main._disable_windows_quick_edit())
        self.assertEqual(set_calls, [(42, (0x00F7 & ~0x0040) | 0x0080)])

        # Mocked kernel32 with NO console (pythonw.exe / redirected stdin) -> returns False cleanly
        class FakeKernel32NoConsole:
            def GetStdHandle(self, std_handle: int) -> int:
                return 0

            def GetConsoleMode(self, handle: int, mode_ptr: object) -> int:
                return 0

            def SetConsoleMode(self, handle: int, new_mode: int) -> int:
                return 0

        fake_windll_none = SimpleNamespace(kernel32=FakeKernel32NoConsole())
        with patch.object(app_main.sys, "platform", "win32"), patch.object(
            app_main.ctypes, "windll", fake_windll_none, create=True
        ):
            self.assertFalse(app_main._disable_windows_quick_edit())

    def test_polling_access_log_filter_suppresses_get_polling_but_keeps_errors_and_posts(self) -> None:
        log_filter = app_main._PollingAccessLogFilter()

        def make_rec(msg: str) -> logging.LogRecord:
            return logging.LogRecord("uvicorn.access", logging.INFO, "", 0, msg, (), None)

        self.assertFalse(log_filter.filter(make_rec('127.0.0.1 - "GET /api/projects/1/shorts/jobs/2 HTTP/1.1" 200')))
        self.assertFalse(log_filter.filter(make_rec('127.0.0.1 - "GET /api/projects/1/renders/2 HTTP/1.1" 200')))
        self.assertFalse(log_filter.filter(make_rec('127.0.0.1 - "GET /api/downloads/9 HTTP/1.1" 200')))
        # Errors & POSTs MUST remain visible
        self.assertTrue(log_filter.filter(make_rec('127.0.0.1 - "GET /api/projects/1/shorts/jobs/2 HTTP/1.1" 500')))
        self.assertTrue(log_filter.filter(make_rec('127.0.0.1 - "POST /api/projects/1/shorts/jobs HTTP/1.1" 202')))
        self.assertTrue(log_filter.filter(make_rec('127.0.0.1 - "GET /api/projects HTTP/1.1" 200')))

    def test_h264_accurate_seek_fallback_and_err_detect_in_preview_and_render(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ass_path = root / "subs.ass"
            ass_path.write_text("[Script Info]\n", encoding="utf-8")
            src_path = root / "broken-start.mp4"
            src_path.write_bytes(b"mp4")
            img_path = root / "preview.png"

            calls: list[list[str]] = []

            def fake_run(cmd, **kwargs):
                calls.append(list(cmd))
                if len(calls) == 1:
                    # 1st attempt (fast-seek) fails with H.264 NAL error
                    return subprocess.CompletedProcess(
                        cmd, 1, stdout="", stderr="Invalid NAL unit size (12345 > 678). Invalid data found"
                    )
                # 2nd attempt (accurate-seek with -err_detect ignore_err) succeeds!
                img_path.write_bytes(b"\x89PNG\r\n\x1a\nvalid")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            manager = ProjectManager(root / "Projects", root / "clipflow.db")
            tx = GroqTranscriptionService(manager)
            sub_service = SubtitleService(manager, tx, None, ffmpeg_path=resolve_ffmpeg())  # type: ignore[arg-type]
            with patch("backend.services.subtitle_service.subprocess.run", side_effect=fake_run):
                sub_service._render_preview(ass_path, img_path, source_path=src_path, timestamp=1.5)

            self.assertEqual(len(calls), 2)
            # 1st call: fast-seek (-ss BEFORE -i)
            self.assertLess(calls[0].index("-ss"), calls[0].index("-i"))
            # 2nd call: accurate-seek (-err_detect ignore_err -max_error_rate 1.0 BEFORE -i, -ss AFTER -i)
            self.assertIn("-err_detect", calls[1])
            self.assertIn("ignore_err", calls[1])
            self.assertIn("-max_error_rate", calls[1])
            self.assertIn("1.0", calls[1])
            self.assertGreater(calls[1].index("-ss"), calls[1].index("-i"))

            # Verify render command includes -err_detect ignore_err -max_error_rate 1.0
            render_cache_root = ROOT_DIR / "data" / "temp" / "render_cache"
            render_cache_root.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=render_cache_root, prefix="test-h264-") as rcache:
                rcache_path = Path(rcache)
                cached_ass = rcache_path / "subs.ass"
                cached_ass.write_text("[Script Info]\n", encoding="utf-8")
                render_service = RenderService(manager, tx, sub_service, render_cache_dir=rcache_path)
                media = SourceMedia(
                    id=uuid4(),
                    filename="broken-start.mp4",
                    stored_path="source/broken-start.mp4",
                    format_name="mp4",
                    size_bytes=100,
                    sha256="a" * 64,
                    duration_seconds=5.0,
                    width=1280,
                    height=720,
                    fps=30.0,
                    video_codec="h264",
                    audio_codec="aac",
                    imported_at=datetime.now(timezone.utc),
                )
                cmd = render_service.build_ffmpeg_command(
                    src_path,
                    cached_ass,
                    root / "out.mp4",
                    VideoRenderRequest(source_media_id=media.id),
                    media,
                )
                self.assertIn("-err_detect", cmd)
                self.assertIn("ignore_err", cmd)
                self.assertIn("-max_error_rate", cmd)
                self.assertIn("1.0", cmd)
                self.assertLess(cmd.index("-err_detect"), cmd.index("-i"))

            # Verify SourceFileManager._verify_video_decodable rejects undecodable video cleanly
            with patch(
                "backend.file_manager.subprocess.run",
                return_value=subprocess.CompletedProcess(["ffmpeg"], 1, stdout="", stderr="Invalid data"),
            ):
                with self.assertRaises(VideoImportError):
                    SourceFileManager._verify_video_decodable(src_path)

    def test_clipflow_ico_is_valid_multi_size_and_main_parses_no_browser_flag(self) -> None:
        ico_path = ROOT_DIR / "frontend" / "static" / "clipflow.ico"
        self.assertTrue(ico_path.is_file())
        raw = ico_path.read_bytes()
        reserved, icon_type, count = struct.unpack_from("<HHH", raw, 0)
        self.assertEqual((reserved, icon_type), (0, 1))
        self.assertGreaterEqual(count, 3)
        sizes: list[int] = []
        for idx in range(count):
            w, h, *_ = struct.unpack_from("<BBBBHHII", raw, 6 + idx * 16)
            sizes.append(256 if w == 0 else w)
        self.assertEqual(sizes, [32, 64, 256])

        self.assertFalse(app_main.parse_args([]).no_browser)
        self.assertTrue(app_main.parse_args(["--no-browser"]).no_browser)


class ShortsFinderHardeningAndAsyncJobsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("Shorts Jobs Test")
        self.transcript_service = GroqTranscriptionService(self.manager)

        now = datetime.now(timezone.utc)
        dummy_video = self.manager.source_directory_for(self.project.id) / "long-talk.mp4"
        dummy_video.write_bytes(b"mp4-placeholder-bytes")
        self.media = SourceMedia(
            id=uuid4(),
            filename="long-talk.mp4",
            stored_path="source/long-talk.mp4",
            format_name="mp4",
            size_bytes=dummy_video.stat().st_size,
            sha256=hashlib.sha256(dummy_video.read_bytes()).hexdigest(),
            duration_seconds=90.0,
            width=1280,
            height=720,
            fps=30.0,
            video_codec="h264",
            audio_codec="aac",
            imported_at=now,
        )
        self.manager.register_source_media(self.project.id, self.media)
        orig = (
            self.manager.project_directory_for(self.project.id)
            / "transcripts"
            / str(self.media.id)
            / "original.json"
        )
        orig.parent.mkdir(parents=True, exist_ok=True)
        orig.write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "source_media_id": str(self.media.id),
                    "model": "whisper-large-v3-turbo",
                    "language": "ar",
                    "detected_language": "ar",
                    "duration_seconds": 90.0,
                    "status": "completed",
                    "error": None,
                    "chunks": [],
                    "segments": [
                        {
                            "id": f"seg-{i}",
                            "start": float(i * 15),
                            "end": float((i + 1) * 15),
                            "text": f"Segmento numero {i + 1} sul tema principale",
                        }
                        for i in range(6)
                    ],
                    "words": [],
                    "text": "discorso completo",
                    "updated_at": now.isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_prompt_compaction_on_long_40min_transcript_and_empty_reasoning_fallback(self) -> None:
        # 1,200 micro-segments of 2s each (= 40 minutes, ~100,000 raw chars)
        long_segments = [
            SimpleNamespace(
                id=f"s-{i}",
                start=float(i * 2),
                end=float(i * 2 + 2),
                text=f"Parola chiave importante numero {i} nel discorso lungo di quaranta minuti",
            )
            for i in range(1200)
        ]
        blocks = ShortsFinderService.build_compact_prompt_blocks(
            long_segments,
            used_clips=[],
            translated_by_id={},
            best_fallback_window=(0, 29),
            max_chars=MAX_PROMPT_CHARS,
        )
        joined_len = sum(len(line) + 1 for line in blocks)
        self.assertGreater(len(blocks), 5)
        self.assertLessEqual(joined_len, MAX_PROMPT_CHARS)
        # Blocks group multiple segments (~18s) instead of dumping 1200 raw lines
        self.assertLess(len(blocks), 300)

        # Verify _extract_choice_text handles reasoning_content fallback when content is empty
        empty_only = {"choices": [{"message": {"content": "   "}}]}
        self.assertEqual(_extract_choice_text(empty_only), "")
        reasoning_json = {
            "choices": [
                {
                    "message": {
                        "content": "",
                        "reasoning_content": 'Pensiero... {"start_segment_index": 0, "end_segment_index": 2}',
                    }
                }
            ]
        }
        self.assertIn('"start_segment_index": 0', _extract_choice_text(reasoning_json))

        # Verify _OpenAIChainClient moves immediately past empty content to next model without hang
        fake_settings = Settings(
            groq_api_key="test-groq",
            openrouter_api_key="test-or",
            groq_model="whisper-large-v3-turbo",
            llm_translation_chain="groq:model-empty,openrouter:model-ok",
            app_host="127.0.0.1",
            app_port=8765,
        )
        responses = [
            _FakeHTTPResponse({"choices": [{"message": {"content": ""}}]}),
            _FakeHTTPResponse(
                {"choices": [{"message": {"content": '{"start_segment_index":0,"end_segment_index":2}'}}]}
            ),
        ]
        attempts_seen: list[tuple[int, int, str]] = []
        client = _OpenAIChainClient(
            settings_loader=lambda: fake_settings,
            request_sender=lambda req, timeout=None: responses.pop(0),
            timeout_seconds=10.0,
        )
        reply = client.complete(
            "sys",
            "usr",
            on_model_attempt=lambda i, n, lbl: attempts_seen.append((i, n, lbl)),
        )
        self.assertIn("start_segment_index", reply)
        self.assertEqual(len(attempts_seen), 2)
        self.assertEqual(attempts_seen[0][2], "groq:model-empty")
        self.assertEqual(attempts_seen[1][2], "openrouter:model-ok")

    def test_async_shorts_jobs_endpoint_polls_to_100_and_reports_409_when_exhausted(self) -> None:
        # Fake LLM returning empty string -> service uses fast deterministic free window cleanly
        finder = ShortsFinderService(
            self.manager,
            self.transcript_service,
            llm_caller=lambda sys_p, usr_p: "",
        )

        def run_job_and_poll(target_duration: int) -> dict:
            status_code, job = asyncio.run(
                _asgi_json(
                    "POST",
                    f"/api/projects/{self.project.id}/shorts/jobs",
                    {
                        "source_media_id": str(self.media.id),
                        "target_duration_seconds": target_duration,
                    },
                )
            )
            self.assertEqual(status_code, 202)
            job_id = job["id"]
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                p_status, polled = asyncio.run(
                    _asgi_json("GET", f"/api/projects/{self.project.id}/shorts/jobs/{job_id}")
                )
                self.assertEqual(p_status, 200)
                if polled["status"] in {"completed", "failed"}:
                    return polled
                time.sleep(0.05)
            self.fail("Timed out polling ShortsFinder job.")

        with patch.object(api, "shorts_finder_service", finder):
            # 1st async job -> completed 100%, clip populated (0..45s)
            job1 = run_job_and_poll(45)
            self.assertEqual(job1["status"], "completed", msg=job1.get("error"))
            self.assertEqual(job1["progress"], 100)
            self.assertIsNotNone(job1["clip"])
            self.assertEqual(
                (job1["clip"]["start_seconds"], job1["clip"]["end_seconds"]),
                (0.0, 45.0),
            )

            # 2nd async job -> completed 100%, non-overlapping clip (45..90s)
            job2 = run_job_and_poll(45)
            self.assertEqual(job2["status"], "completed", msg=job2.get("error"))
            self.assertEqual(job2["progress"], 100)
            self.assertIsNotNone(job2["clip"])
            self.assertEqual(
                (job2["clip"]["start_seconds"], job2["clip"]["end_seconds"]),
                (45.0, 90.0),
            )

            # 3rd async job -> all windows exhausted -> failed with error_code == 409
            job3 = run_job_and_poll(45)
            self.assertEqual(job3["status"], "failed")
            self.assertEqual(job3["error_code"], 409)
            self.assertIsNone(job3["clip"])


if __name__ == "__main__":
    unittest.main()
