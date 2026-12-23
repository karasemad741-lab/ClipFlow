from __future__ import annotations

import asyncio
import hashlib
import io
import json
import subprocess
import tempfile
import time
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from uuid import uuid4

from config import Settings
from backend import api
from backend.file_manager import SourceFileManager
from backend.models import (
    ProjectSettings,
    ShortClipCandidate,
    SubtitleStyleOptions,
    TranscriptDocument,
    TranscriptSegment,
    TranslationApprovals,
    TranslationDocument,
    TranslationMetadata,
    TranslationSegment,
    VideoRenderRequest,
    compute_job_timing,
)
from backend.project_manager import ProjectManager
from backend.services.groq_service import GroqTranscriptionService
from backend.services.llm_translation_service import LLMTranslationService, OpenAICompatibleClient
from backend.services.metadata_service import resolve_ffmpeg, resolve_ffprobe
from backend.services.music_service import MusicService
from backend.services.render_service import RenderService, _ENCODER_DETECTION_CACHE
from backend.services.settings_service import SettingsService
from backend.services.shorts_finder_service import ShortsFinderService, _OpenAIChainClient
from backend.services.subtitle_service import SubtitleService

ROOT_DIR = Path(__file__).resolve().parents[1]


async def _asgi_json(method: str, path: str, payload: dict | None = None) -> tuple[int, dict | list | None]:
    body = json.dumps(payload).encode("utf-8") if payload is not None else b""
    headers = [(b"content-type", b"application/json")] if payload is not None else []
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 8765),
    }
    sent = False
    status_code = 500
    chunks: list[bytes] = []

    async def receive() -> dict[str, object]:
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message: dict[str, object]) -> None:
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = int(message["status"])
        elif message["type"] == "http.response.body":
            chunks.append(bytes(message.get("body", b"")))

    await api.app(scope, receive, send)
    raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
    return status_code, (json.loads(raw) if raw else None)


class _FakeResponse:
    def __init__(self, payload: dict) -> None:
        self._data = json.dumps(payload).encode("utf-8")
        self._pos = 0

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            out = self._data[self._pos :]
            self._pos = len(self._data)
            return out
        out = self._data[self._pos : self._pos + size]
        self._pos += len(out)
        return out


class _FakeHeaders:
    def __init__(self, values: dict[str, str]) -> None:
        self._values = {k.lower(): v for k, v in values.items()}

    def get(self, key: str, default: str | None = None) -> str | None:
        return self._values.get(key.lower(), default)


def _create_sample_mp4(path: Path, duration: float = 2.0) -> None:
    ffmpeg = resolve_ffmpeg()
    result = subprocess.run(
        [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"testsrc=size=320x180:rate=25:duration={duration}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:duration={duration}",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(f"Impossibile creare sample MP4: {result.stderr}")


class JobTimingTests(unittest.TestCase):
    def test_compute_job_timing_thresholds(self) -> None:
        start = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        elapsed_low, eta_low = compute_job_timing(start, 2.0, start + timedelta(seconds=2))
        self.assertEqual(elapsed_low, 2.0)
        self.assertIsNone(eta_low)

        elapsed_mid, eta_mid = compute_job_timing(start, 25.0, start + timedelta(seconds=10))
        self.assertEqual(elapsed_mid, 10.0)
        self.assertEqual(eta_mid, 30)

        elapsed_done, eta_done = compute_job_timing(start, 100.0, start + timedelta(seconds=40))
        self.assertEqual(elapsed_done, 40.0)
        self.assertIsNone(eta_done)


class CooldownAndStickyModelTests(unittest.TestCase):
    def test_translation_client_429_cooldown_and_sticky_model(self) -> None:
        now = [1000.0]
        calls: list[str] = []

        def fake_sender(req: object, timeout: float = 30.0) -> _FakeResponse:
            body = json.loads(req.data.decode("utf-8"))  # type: ignore[attr-defined]
            model = body["model"]
            calls.append(model)
            if model == "m1":
                raise urllib.error.HTTPError(
                    url="https://api.groq.com/openai/v1/chat/completions",
                    code=429,
                    msg="Too Many Requests",
                    hdrs=_FakeHeaders({"Retry-After": "45"}),  # type: ignore[arg-type]
                    fp=io.BytesIO(b'{"error":{"message":"rate limit"}}'),
                )
            return _FakeResponse(
                {"choices": [{"message": {"content": '{"ok": true}'}}]}
            )

        settings = Settings(
            groq_api_key="test-groq",
            groq_model="whisper-large-v3",
            app_host="127.0.0.1",
            app_port=8765,
            openrouter_api_key="test-or",
            llm_translation_chain="groq:m1,groq:m2,openrouter:m3",
        )
        client = OpenAICompatibleClient(
            settings,
            request_sender=fake_sender,
            monotonic_fn=lambda: now[0],
            sleep_fn=lambda s: now.__setitem__(0, now[0] + s),
        )

        # Batch 1: m1 returns 429 -> put in cooldown for 45s -> m2 succeeds and becomes sticky
        c1 = client.complete_json("batch 1")
        self.assertEqual(c1.model, "m2")
        self.assertEqual(calls, ["m1", "m2"])

        # Batch 2 (10s later): m1 is still in cooldown AND m2 is sticky -> calls m2 directly in 1 hop
        now[0] += 10.0
        c2 = client.complete_json("batch 2")
        self.assertEqual(c2.model, "m2")
        self.assertEqual(calls, ["m1", "m2", "m2"])

        # Batch 3 (after cooldown expires): m2 is still sticky so it stays first!
        now[0] += 50.0
        c3 = client.complete_json("batch 3")
        self.assertEqual(c3.model, "m2")
        self.assertEqual(calls, ["m1", "m2", "m2", "m2"])

    def test_translation_client_waits_briefly_when_all_models_in_cooldown(self) -> None:
        now = [2000.0]
        sleeps: list[float] = []
        attempt_count = [0]

        def fake_sender(req: object, timeout: float = 30.0) -> _FakeResponse:
            attempt_count[0] += 1
            if attempt_count[0] <= 2:
                raise urllib.error.HTTPError(
                    url="https://api.groq.com/openai/v1/chat/completions",
                    code=429,
                    msg="Too Many Requests",
                    hdrs=_FakeHeaders({"Retry-After": "8"}),  # type: ignore[arg-type]
                    fp=io.BytesIO(b'{"error":{"message":"rate limit"}}'),
                )
            return _FakeResponse({"choices": [{"message": {"content": '{"ok": true}'}}]})

        settings = Settings(
            groq_api_key="test-groq",
            groq_model="whisper-large-v3",
            app_host="127.0.0.1",
            app_port=8765,
            openrouter_api_key="",
            llm_translation_chain="groq:m1,groq:m2",
        )
        client = OpenAICompatibleClient(
            settings,
            request_sender=fake_sender,
            monotonic_fn=lambda: now[0],
            sleep_fn=lambda s: (sleeps.append(s), now.__setitem__(0, now[0] + s)),
            max_all_cooldown_wait_seconds=15.0,
        )

        # First call puts both m1 and m2 in 8s cooldown and fails
        with self.assertRaises(Exception):
            client.complete_json("batch 1")

        # Second call sees ALL models in cooldown -> waits <= 8s and retries soonest model successfully!
        result = client.complete_json("batch 2")
        self.assertEqual(result.model, "m1")
        total_slept = sum(sleeps)
        self.assertGreaterEqual(total_slept, 7.5)
        self.assertLessEqual(total_slept, 15.0)

    def test_shorts_finder_client_skips_cooled_down_model(self) -> None:
        now = [500.0]
        calls: list[str] = []

        def fake_sender(req: object, timeout: float = 20.0) -> _FakeResponse:
            body = json.loads(req.data.decode("utf-8"))  # type: ignore[attr-defined]
            model = body["model"]
            calls.append(model)
            if model == "m1":
                raise urllib.error.HTTPError(
                    url="https://api.groq.com/openai/v1/chat/completions",
                    code=429,
                    msg="Too Many Requests",
                    hdrs=_FakeHeaders({"Retry-After": "60"}),  # type: ignore[arg-type]
                    fp=io.BytesIO(b"{}"),
                )
            return _FakeResponse({"choices": [{"message": {"content": '{"start_segment_index": 0}'}}]})

        settings = Settings(
            groq_api_key="test-groq",
            groq_model="whisper-large-v3",
            app_host="127.0.0.1",
            app_port=8765,
            openrouter_api_key="",
            llm_translation_chain="groq:m1,groq:m2",
        )
        client = _OpenAIChainClient(
            settings_loader=lambda: settings,
            request_sender=fake_sender,
            monotonic_fn=lambda: now[0],
            sleep_fn=lambda s: now.__setitem__(0, now[0] + s),
        )
        self.assertIn("start_segment_index", client.complete("sys", "usr1"))
        self.assertEqual(calls, ["m1", "m2"])
        now[0] += 5.0
        self.assertIn("start_segment_index", client.complete("sys", "usr2"))
        self.assertEqual(calls, ["m1", "m2", "m2"])


class PerformanceSettingsAndHomeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.cache_temp = tempfile.TemporaryDirectory(dir=ROOT_DIR / "data" / "temp")
        self.cache_dir = Path(self.cache_temp.name)
        self.frame_cache_dir = self.root / "frame_cache"

        self.manager = ProjectManager(
            projects_dir=self.root / "Projects",
            database_path=self.root / "clipflow.db",
        )
        self.file_manager = SourceFileManager(self.manager)
        self.transcription_service = GroqTranscriptionService(self.manager)
        self.translation_service = LLMTranslationService(self.manager, self.transcription_service)
        self.subtitle_service = SubtitleService(
            self.manager,
            self.transcription_service,
            self.translation_service,
            frame_cache_dir=self.frame_cache_dir,
        )
        self.music_service = MusicService(music_directory=self.root / "Music")
        self.settings_service = SettingsService(
            self.manager,
            last_settings_path=self.root / "last_settings.json",
        )
        self.render_service = RenderService(
            self.manager,
            self.transcription_service,
            self.subtitle_service,
            render_cache_dir=self.cache_dir,
            music_service=self.music_service,
            settings_service=self.settings_service,
        )
        self.shorts_service = ShortsFinderService(
            self.manager,
            self.transcription_service,
            llm_caller=lambda _s, _u: json.dumps(
                {
                    "start_segment_index": 0,
                    "end_segment_index": 0,
                    "title_hook": "Hook Test",
                    "social_title": "Titolo Social",
                    "social_description": "Descrizione",
                    "hashtags": ["#clipflow"],
                    "youtube_tags": "clipflow, test",
                    "reason": "Momento chiave",
                }
            ),
        )

        self.project = self.manager.create_project("Test Performance")
        sample_mp4 = self.root / "sample.mp4"
        _create_sample_mp4(sample_mp4, duration=2.0)
        with sample_mp4.open("rb") as fh:
            updated = self.file_manager.import_video(self.project.id, "sample.mp4", fh)
        self.media = updated.source_media[0]
        self._seed_approved_transcript_and_translation()

    def tearDown(self) -> None:
        self.render_service.shutdown()
        self.cache_temp.cleanup()
        self.temp_dir.cleanup()

    def _seed_approved_transcript_and_translation(self) -> None:
        now = datetime.now(timezone.utc)
        t_dir = self.manager.project_directory_for(self.project.id) / "transcripts" / str(self.media.id)
        t_dir.mkdir(parents=True, exist_ok=True)
        seg = TranscriptSegment(
            id="seg-1",
            start=0.0,
            end=1.8,
            text="oggi vi dico",
        )
        transcript = TranscriptDocument(
            source_media_id=self.media.id,
            duration_seconds=self.media.duration_seconds,
            text="oggi vi dico",
            segments=[seg],
        )
        raw_original = {
            "schema_version": 1,
            "source_media_id": str(self.media.id),
            "model": "whisper-large-v3-turbo",
            "language": "it",
            "detected_language": "it",
            "duration_seconds": self.media.duration_seconds,
            "status": "completed",
            "error": None,
            "chunks": [],
            "text": "oggi vi dico",
            "segments": [
                {"id": "seg-1", "start": 0.0, "end": 1.8, "text": "oggi vi dico"}
            ],
            "words": [
                {"word": "oggi", "start": 0.0, "end": 0.5},
                {"word": "vi", "start": 0.5, "end": 1.0},
                {"word": "dico", "start": 1.0, "end": 1.8},
            ],
            "updated_at": now.isoformat(),
        }
        (t_dir / "original.json").write_text(json.dumps(raw_original, indent=2), encoding="utf-8")
        fp = self.translation_service._fingerprint(transcript.segments)
        translation = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint=fp,
            model="test-model",
            provider="groq",
            metadata=TranslationMetadata(
                title="Titolo test",
                description="Descrizione test",
                tags=["test", "clipflow"],
            ),
            segments=[
                TranslationSegment(
                    id="seg-1",
                    start=0.0,
                    end=1.8,
                    it="oggi vi dico",
                    ar="تعالوا النهاردة بقى",
                )
            ],
            failed_segment_ids=[],
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            updated_at=now,
        )
        (t_dir / "translated.json").write_text(translation.model_dump_json(indent=2), encoding="utf-8")

    def test_detect_hardware_encoder_and_capabilities_endpoint(self) -> None:
        _ENCODER_DETECTION_CACHE.clear()
        with patch.object(
            RenderService,
            "_probe_encoder_once",
            side_effect=lambda _ff, enc: enc == "h264_qsv",
        ):
            caps = self.render_service.get_system_capabilities(force=True)
            self.assertEqual(caps.video_encoder, "h264_qsv")
            self.assertTrue(caps.hardware_accelerated)
            self.assertEqual(caps.available_encoders, ["h264_qsv", "libx264"])

        with patch.object(api, "render_service", self.render_service):
            code, body = asyncio.run(_asgi_json("GET", "/api/system/capabilities"))
            self.assertEqual(code, 200)
            assert isinstance(body, dict)
            self.assertEqual(body["video_encoder"], "h264_qsv")
            self.assertTrue(body["hardware_accelerated"])

        _ENCODER_DETECTION_CACHE.clear()

    def test_hardware_encoder_failure_falls_back_automatically_to_libx264(self) -> None:
        invoked_encoders: list[str] = []
        real_popen = subprocess.Popen

        class _FailingProcess:
            def __init__(self) -> None:
                self.stdout = io.StringIO("Error initializing output stream (nvenc unavailable)\n")
                self.pid = 999999

            def poll(self) -> int:
                return 1

            def wait(self, timeout: float | None = None) -> int:
                return 1

            def terminate(self) -> None:
                return None

            def kill(self) -> None:
                return None

        def spy_popen(command: list[str], **kwargs: object) -> object:
            enc = command[command.index("-c:v") + 1]
            invoked_encoders.append(enc)
            if enc == "h264_nvenc":
                return _FailingProcess()
            return real_popen(command, **kwargs)

        service = RenderService(
            self.manager,
            self.transcription_service,
            self.subtitle_service,
            render_cache_dir=self.cache_dir,
            popen_factory=spy_popen,
            music_service=self.music_service,
            settings_service=self.settings_service,
        )
        try:
            with patch.object(service, "detect_hardware_encoder", return_value="h264_nvenc"):
                job = service.start_render(
                    self.project.id,
                    VideoRenderRequest(
                        source_media_id=self.media.id,
                        aspect_ratio="9:16",
                        quality_preset="preview",
                        output_mode="full",
                    ),
                )
                for _ in range(400):
                    polled = service.get_job(self.project.id, job.id)
                    if polled.status in {"completed", "failed", "cancelled"}:
                        break
                    time.sleep(0.05)
                self.assertEqual(polled.status, "completed", polled.error)
                self.assertEqual(invoked_encoders, ["h264_nvenc", "libx264"])
                self.assertEqual(polled.encoder_used, "libx264")
                self.assertIsNotNone(polled.elapsed_seconds)
                self.assertIsNone(polled.eta_seconds)
        finally:
            service.shutdown()

    def test_preview_frame_cache_reuses_frame_and_preserves_word_box_pill(self) -> None:
        req1 = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="9:16",
            crop_position="center",
            preview_at_seconds=1.2,
            style_options=SubtitleStyleOptions(
                box_mode="per_word",
                box_color="#B061FF",
                language_mode="it_only",
            ),
        )
        req2 = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="9:16",
            crop_position="center",
            preview_at_seconds=1.2,
            style_options=SubtitleStyleOptions(
                box_mode="per_word",
                box_color="#FFE600",
                language_mode="it_only",
            ),
        )
        extract_calls = [0]
        original_run = self.subtitle_service._run_ffmpeg_frame_command

        def count_extract(cmd: list[str]) -> subprocess.CompletedProcess[str]:
            extract_calls[0] += 1
            return original_run(cmd)

        with patch.object(self.subtitle_service, "_run_ffmpeg_frame_command", side_effect=count_extract):
            p1 = self.render_service.render_preview(self.project.id, req1)
            bytes1 = p1.read_bytes()
            self.render_service.cleanup_preview(p1)
            self.assertEqual(extract_calls[0], 1)

            # Second preview at same timestamp with a different box color reuses the cached frame (0 new decodes!)
            p2 = self.render_service.render_preview(self.project.id, req2)
            bytes2 = p2.read_bytes()
            self.render_service.cleanup_preview(p2)
            self.assertEqual(extract_calls[0], 1)

        # PNGs must be valid and visibly different because box color changed from purple to yellow
        self.assertTrue(bytes1.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertTrue(bytes2.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertNotEqual(hashlib.sha256(bytes1).hexdigest(), hashlib.sha256(bytes2).hexdigest())

    def test_settings_endpoints_fallback_and_auto_save_on_render(self) -> None:
        with patch.object(api, "settings_service", self.settings_service), patch.object(
            api, "project_manager", self.manager
        ):
            # 1. Default global last settings
            code, body = asyncio.run(_asgi_json("GET", "/api/settings/last"))
            self.assertEqual(code, 200)
            assert isinstance(body, dict)
            self.assertEqual(body["subtitle_style"]["arabic_font_size"], 100)

            # 2. Save custom last settings
            custom = ProjectSettings(
                subtitle_style=SubtitleStyleOptions(
                    arabic_font_size=112,
                    box_mode="per_word",
                    box_color="#00D26A",
                ),
                aspect_ratio="16:9",
                quality_preset="high",
            )
            code, saved = asyncio.run(
                _asgi_json("PUT", "/api/settings/last", custom.model_dump(mode="json"))
            )
            self.assertEqual(code, 200)
            assert isinstance(saved, dict)
            self.assertEqual(saved["aspect_ratio"], "16:9")

            # 3. Project without settings.json inherits from last_settings.json
            code, proj_settings = asyncio.run(
                _asgi_json("GET", f"/api/projects/{self.project.id}/settings")
            )
            self.assertEqual(code, 200)
            assert isinstance(proj_settings, dict)
            self.assertTrue(proj_settings["inherited_from_last"])
            self.assertEqual(proj_settings["subtitle_style"]["arabic_font_size"], 112)
            self.assertEqual(proj_settings["subtitle_style"]["box_color"], "#00D26A")

            # 4. Save project-specific settings -> updates both project settings.json and last_settings.json
            proj_custom = ProjectSettings(
                subtitle_style=SubtitleStyleOptions(arabic_font_size=124, box_color="#FF3B5C"),
                aspect_ratio="9:16",
                output_mode="short",
                trim_start_seconds=0.2,
                trim_end_seconds=1.5,
            )
            code, saved_proj = asyncio.run(
                _asgi_json(
                    "PUT",
                    f"/api/projects/{self.project.id}/settings",
                    proj_custom.model_dump(mode="json"),
                )
            )
            self.assertEqual(code, 200)
            assert isinstance(saved_proj, dict)
            self.assertFalse(saved_proj["inherited_from_last"])
            self.assertEqual(saved_proj["output_mode"], "short")

            code, refreshed_last = asyncio.run(_asgi_json("GET", "/api/settings/last"))
            self.assertEqual(code, 200)
            assert isinstance(refreshed_last, dict)
            self.assertEqual(refreshed_last["subtitle_style"]["arabic_font_size"], 124)

        # 5. Auto-save on render + output_mode="full" exports full video even when shorts exist
        self.shorts_service._save_history(
            self.project.id,
            [
                ShortClipCandidate(
                    id=uuid4(),
                    source_media_id=self.media.id,
                    start_seconds=0.2,
                    end_seconds=1.5,
                    duration_seconds=1.3,
                    title_hook="Hook esistente",
                    social_title="Titolo",
                    social_description="Desc",
                    hashtags=["#clipflow"],
                    youtube_tags="clipflow, test",
                    reason="Test",
                    created_at=datetime.now(timezone.utc),
                )
            ],
        )
        with patch.object(self.render_service, "detect_hardware_encoder", return_value="libx264"):
            job = self.render_service.start_render(
                self.project.id,
                VideoRenderRequest(
                    source_media_id=self.media.id,
                    aspect_ratio="9:16",
                    quality_preset="preview",
                    output_mode="full",
                    trim_start_seconds=0.5,
                    trim_end_seconds=1.5,
                    style_options=SubtitleStyleOptions(arabic_font_size=108),
                ),
            )
            for _ in range(400):
                polled = self.render_service.get_job(self.project.id, job.id)
                if polled.status in {"completed", "failed", "cancelled"}:
                    break
                time.sleep(0.05)
            self.assertEqual(polled.status, "completed", polled.error)
            self.assertIsNone(polled.trim_start_seconds)
            self.assertIsNone(polled.trim_end_seconds)

        auto_saved = self.settings_service.get_project_settings(self.project.id)
        self.assertFalse(auto_saved.inherited_from_last)
        self.assertEqual(auto_saved.output_mode, "full")
        self.assertEqual(auto_saved.subtitle_style.arabic_font_size, 108)

        # 6. Rich Home summary fields in GET /api/projects
        with patch.object(api, "project_manager", self.manager):
            code, items = asyncio.run(_asgi_json("GET", "/api/projects"))
            self.assertEqual(code, 200)
            assert isinstance(items, list) and len(items) == 1
            entry = items[0]
            self.assertEqual(entry["render_count"], 1)
            self.assertIsNotNone(entry["latest_render_at"])
            self.assertEqual(entry["shorts_count"], 1)
            self.assertTrue(entry["has_transcript"])
            self.assertTrue(entry["has_translation"])
            self.assertAlmostEqual(entry["active_media_duration"], self.media.duration_seconds, places=1)
            self.assertEqual(entry["last_output_mode"], "full")

    def test_continuous_crop_offset_and_blurred_fill_settings_and_ffmpeg_filters(self) -> None:
        from pydantic import ValidationError

        # 1. Validation & persistence of crop_offset_percent and background_fill_mode
        custom = ProjectSettings(
            aspect_ratio="9:16",
            crop_position="center",
            crop_offset_percent=27.5,
            background_fill_mode="black",
        )
        saved = self.settings_service.save_project_settings(self.project.id, custom)
        self.assertEqual(saved.crop_offset_percent, 27.5)
        self.assertEqual(saved.background_fill_mode, "black")
        reloaded = self.settings_service.get_project_settings(self.project.id)
        self.assertEqual(reloaded.crop_offset_percent, 27.5)
        self.assertEqual(reloaded.background_fill_mode, "black")

        for bad_kwargs in (
            {"crop_offset_percent": -0.5},
            {"crop_offset_percent": 100.5},
            {"background_fill_mode": "gradient"},
        ):
            with self.assertRaises(ValidationError):
                ProjectSettings(**bad_kwargs)

        # 2. Continuous crop_offset_percent FFmpeg crop_x computation (1920x1080 -> 9:16, crop_w=606)
        f0 = RenderService.build_crop_scale_filter("9:16", "center", 1920, 1080, crop_offset_percent=0.0)
        f25 = RenderService.build_crop_scale_filter("9:16", "center", 1920, 1080, crop_offset_percent=25.0)
        f50 = RenderService.build_crop_scale_filter("9:16", "center", 1920, 1080, crop_offset_percent=50.0)
        f100 = RenderService.build_crop_scale_filter("9:16", "center", 1920, 1080, crop_offset_percent=100.0)
        self.assertIn("crop=606:1080:0:0,", f0)
        self.assertIn(f"crop=606:1080:{round((1920 - 606) * 0.25)}:0,", f25)
        self.assertIn(f"crop=606:1080:{round((1920 - 606) * 0.50)}:0,", f50)
        self.assertIn(f"crop=606:1080:{1920 - 606}:0,", f100)

        # Legacy None keeps symbolic expressions for full backwards compatibility
        f_legacy = RenderService.build_crop_scale_filter("9:16", "center", 1920, 1080, crop_offset_percent=None)
        self.assertIn("crop=606:1080:(iw-ow)/2:0,", f_legacy)

        # 3. Blurred fill FFmpeg filtergraph for narrow/vertical source -> 16:9
        blur_filter = RenderService.build_crop_scale_filter(
            "16:9", "center", 1080, 1920, background_fill_mode="blur"
        )
        self.assertIn("split=2[bg_src][fg_src]", blur_filter)
        self.assertIn("gblur=sigma=24", blur_filter)
        self.assertIn("eq=brightness=-0.06", blur_filter)
        self.assertIn("overlay=(W-w)/2:(H-h)/2", blur_filter)

        black_filter = RenderService.build_crop_scale_filter(
            "16:9", "center", 1080, 1920, background_fill_mode="black"
        )
        self.assertNotIn("gblur", black_filter)
        self.assertIn("pad=1920:1080:(ow-iw)/2:(oh-ih)/2", black_filter)

        # Already-16:9 landscape source does not need blurred pillarbox
        wide_filter = RenderService.build_crop_scale_filter(
            "16:9", "center", 1920, 1080, background_fill_mode="blur"
        )
        self.assertNotIn("gblur", wide_filter)

        # 4. Real FFmpeg execution check for vertical 180x320 -> 16:9 blurred fill
        vert_src = self.root / "vert_blur_test.mp4"
        vert_png = self.root / "vert_blur_preview.png"
        ffmpeg = resolve_ffmpeg()
        gen = subprocess.run(
            [
                str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "testsrc=size=180x320:rate=15:duration=0.4",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                str(vert_src),
            ],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(gen.returncode, 0, gen.stderr)
        apply_blur = subprocess.run(
            [
                str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y",
                "-ss", "0.1", "-i", str(vert_src),
                "-vf", blur_filter, "-frames:v", "1", str(vert_png),
            ],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(apply_blur.returncode, 0, apply_blur.stderr)
        self.assertTrue(vert_png.is_file() and vert_png.stat().st_size > 1000)


if __name__ == "__main__":
    unittest.main()
