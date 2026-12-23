from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from backend import api
from backend.models import (
    SourceMedia,
    TranslationApprovals,
    TranslationDocument,
    TranslationMetadata,
    TranslationSegment,
    SubtitleStyleOptions,
    VideoRenderRequest,
)
from backend.project_manager import ProjectManager
from backend.services.groq_service import GroqTranscriptionService
from backend.services.llm_translation_service import TranslationApprovalError
from backend.services.metadata_service import resolve_ffmpeg, resolve_ffprobe
from backend.services.render_service import ROOT_DIR, RenderService
from backend.services.subtitle_service import SubtitleService


async def _asgi_request(method: str, path: str, payload: dict | None) -> int:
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
    return next(
        message["status"]
        for message in response_messages
        if message["type"] == "http.response.start"
    )


class FakeTranslationService:
    def __init__(self, translation: TranslationDocument, ready: bool = True) -> None:
        self.translation = translation
        self.ready = ready

    def require_render_approvals(self, project_id: object, source_media_id: object) -> None:
        if not self.ready:
            raise TranslationApprovalError("Operazione bloccata: approva prima i contenuti.")

    def get_translation(self, project_id: object, source_media_id: object) -> TranslationDocument:
        return self.translation


class BlockingOutput:
    def __init__(self) -> None:
        self.release = threading.Event()
        self.started = threading.Event()

    def __iter__(self):
        self.started.set()
        yield "out_time_us=500000"
        self.release.wait(timeout=10)
        yield "progress=end"

    def close(self) -> None:
        self.release.set()


class BlockingProcess:
    pid = 12345

    def __init__(self, command: list[str]) -> None:
        self.stdout = BlockingOutput()
        self.terminated = threading.Event()
        self.command = command
        self.returncode: int | None = None

    def poll(self) -> int | None:
        return self.returncode

    def terminate(self) -> None:
        self.returncode = -1
        self.terminated.set()
        self.stdout.release.set()

    def wait(self, timeout: float | None = None) -> int:
        self.terminated.wait(timeout=timeout)
        return self.returncode or 0

    def kill(self) -> None:
        self.terminate()


class RenderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("Render test")
        self.source_path = self.manager.source_directory_for(self.project.id) / "clip.mp4"
        ffmpeg = resolve_ffmpeg()
        generated = subprocess.run(
            [
                str(ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=0x40b060:s=320x180:r=15:d=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=44100:duration=2",
                "-shortest",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                str(self.source_path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if generated.returncode != 0:
            self.fail(f"Impossibile creare il video di test FFmpeg: {generated.stderr}")
        now = datetime.now(timezone.utc)
        self.media = SourceMedia(
            id=uuid4(),
            filename="clip.mp4",
            stored_path="source/clip.mp4",
            sha256=hashlib.sha256(self.source_path.read_bytes()).hexdigest(),
            size_bytes=self.source_path.stat().st_size,
            imported_at=now,
            duration_seconds=2,
            width=320,
            height=180,
            fps=15,
            video_codec="h264",
            audio_codec="aac",
            format_name="mp4",
        )
        self.manager.register_source_media(self.project.id, self.media)
        self.original_path = (
            self.manager.project_directory_for(self.project.id)
            / "transcripts"
            / str(self.media.id)
            / "original.json"
        )
        self.original_path.parent.mkdir(parents=True, exist_ok=True)
        self.original_path.write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "source_media_id": str(self.media.id),
                    "model": "whisper-large-v3-turbo",
                    "language": "ar",
                    "detected_language": "ar",
                    "duration_seconds": 2,
                    "status": "completed",
                    "error": None,
                    "chunks": [],
                    "segments": [
                        {"id": "seg-1", "start": 0.3, "end": 1.8, "text": "السلام عليكم"}
                    ],
                    "words": [],
                    "text": "السلام عليكم",
                    "updated_at": now.isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.original_bytes = self.original_path.read_bytes()
        self.transcription_service = GroqTranscriptionService(self.manager)
        self.translation_service = FakeTranslationService(
            TranslationDocument(
                source_media_id=self.media.id,
                source_fingerprint="a" * 64,
                model="openai/gpt-oss-120b",
                provider="groq",
                models_used=["groq:openai/gpt-oss-120b"],
                metadata=TranslationMetadata(
                    title="Titolo di prova",
                    description="Descrizione di prova",
                    tags=["prova"],
                ),
                segments=[
                    TranslationSegment(
                        id="seg-1",
                        start=0.3,
                        end=1.8,
                        it=(
                            "Ciao a tutti, spero che stiate bene e che vi godiate "
                            "questo video insieme a noi oggi, perché parleremo di un "
                            "argomento importante e condivideremo altri dettagli utili "
                            "da ricordare."
                        ),
                        ar=(
                            "السلام عليكم يا أصدقائي، أتمنى أن تكونوا بخير "
                            "وتستمتعوا بمشاهدة هذا الفيديو اليوم، لأننا سنتحدث عن "
                            "موضوع مهم ونشارككم تفاصيل مفيدة لتتذكروها لاحقاً."
                        ),
                    )
                ],
                approvals=TranslationApprovals(
                    transcript="approved",
                    translation="approved",
                    metadata="approved",
                ),
                updated_at=now,
            )
        )
        self.subtitle_service = SubtitleService(
            self.manager,
            self.transcription_service,
            self.translation_service,  # type: ignore[arg-type]
            ffmpeg,
        )
        render_cache_root = ROOT_DIR / "data" / "temp" / "render_cache"
        render_cache_root.mkdir(parents=True, exist_ok=True)
        self.cache_temporary_directory = tempfile.TemporaryDirectory(
            dir=render_cache_root,
            prefix="test-",
        )
        self.cache_directory = Path(self.cache_temporary_directory.name)
        self.service = RenderService(
            self.manager,
            self.transcription_service,
            self.subtitle_service,
            ffmpeg_path=ffmpeg,
            ffprobe_path=resolve_ffprobe(),
            render_cache_dir=self.cache_directory,
        )

    def tearDown(self) -> None:
        self.service.shutdown()
        self.cache_temporary_directory.cleanup()
        self.temporary_directory.cleanup()

    def _wait(self, job_id: object):
        for _ in range(600):
            job = self.service.get_job(self.project.id, job_id)
            if job.status in {"completed", "failed", "cancelled", "interrupted"}:
                return job
            time.sleep(0.05)
        self.fail("Il rendering non ha raggiunto uno stato terminale.")

    def test_ffmpeg_commands_use_target_aspect_crop_and_compatible_encoders(self) -> None:
        ass_path = self.cache_directory / "test" / "subs.ass"
        ass_path.parent.mkdir(parents=True)
        ass_path.write_text("[Script Info]\n", encoding="utf-8")
        output_path = self.root / "output.mp4"
        for aspect_ratio, crop_position in [
            ("16:9", "center"),
            ("9:16", "left"),
            ("9:16", "center"),
            ("9:16", "right"),
        ]:
            request = VideoRenderRequest(
                source_media_id=self.media.id,
                aspect_ratio=aspect_ratio,
                crop_position=crop_position,
                quality_preset="preview",
            )
            command = self.service.build_ffmpeg_command(
                self.source_path,
                ass_path,
                output_path,
                request,
                self.media,
            )
            video_filter = command[command.index("-vf") + 1]
            expected_ass_path = ass_path.resolve().relative_to(ROOT_DIR.resolve()).as_posix()
            self.assertIn(
                f"subtitles=filename={expected_ass_path}:fontsdir=fonts",
                video_filter,
            )
            self.assertIn("libx264", command)
            self.assertIn("yuv420p", command)
            self.assertIn("aac", command)
            self.assertIn("+faststart", command)
            self.assertIn("-progress", command)
            if aspect_ratio == "16:9":
                self.assertIn("scale=1920:1080", video_filter)
            else:
                self.assertIn("crop=100:180", video_filter)
                self.assertIn("scale=1080:1920", video_filter)
                expected_x = {
                    "left": ":0:0,",
                    "center": ":(iw-ow)/2:0,",
                    "right": ":iw-ow:0,",
                }[crop_position]
                self.assertIn(expected_x, video_filter)

    def test_start_render_endpoint_returns_http_409_when_approvals_are_missing(self) -> None:
        class BlockedRenderService:
            @staticmethod
            def start_render(project_id: object, request: VideoRenderRequest):
                raise TranslationApprovalError("Operazione bloccata: approva prima i contenuti.")

        with patch.object(api, "render_service", BlockedRenderService()):
            status_code = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/renders",
                    VideoRenderRequest(source_media_id=self.media.id).model_dump(mode="json"),
                )
            )
        self.assertEqual(status_code, 409)

    def test_cancellation_removes_partial_output_and_preserves_no_corrupt_export(self) -> None:
        process: BlockingProcess | None = None

        def fake_popen(command: list[str], **kwargs: object) -> BlockingProcess:
            nonlocal process
            process = BlockingProcess(command)
            return process

        service = RenderService(
            self.manager,
            self.transcription_service,
            self.subtitle_service,
            ffmpeg_path=resolve_ffmpeg(),
            ffprobe_path=resolve_ffprobe(),
            render_cache_dir=self.cache_directory,
            popen_factory=fake_popen,
        )
        try:
            request = VideoRenderRequest(
                source_media_id=self.media.id,
                quality_preset="preview",
            )
            job = service.start_render(self.project.id, request)
            for _ in range(200):
                if process is not None:
                    break
                time.sleep(0.01)
            self.assertIsNotNone(process)
            self.assertTrue(process.stdout.started.wait(timeout=2))
            with patch.object(
                service,
                "_terminate_process",
                lambda running: running.terminate(),
            ):
                service.cancel_render(self.project.id, job.id)
            completed = None
            for _ in range(200):
                completed = service.get_job(self.project.id, job.id)
                if completed.status == "cancelled":
                    break
                time.sleep(0.01)
            self.assertIsNotNone(completed)
            self.assertEqual(completed.status, "cancelled")
            render_directory = self.manager.project_directory_for(self.project.id) / "renders"
            self.assertEqual(list(render_directory.glob("render-*.mp4")), [])
            self.assertEqual(list(self.cache_directory.iterdir()), [])
        finally:
            service.shutdown()

    def test_cancellation_during_setup_does_not_launch_ffmpeg(self) -> None:
        setup_started = threading.Event()
        continue_setup = threading.Event()
        popen_calls: list[list[str]] = []

        def delayed_ass_write(*args: object, **kwargs: object) -> Path:
            setup_started.set()
            continue_setup.wait(timeout=5)
            return self.cache_directory / "unused.ass"

        def unexpected_popen(command: list[str], **kwargs: object) -> BlockingProcess:
            popen_calls.append(command)
            raise AssertionError("FFmpeg must not start after cancellation.")

        service = RenderService(
            self.manager,
            self.transcription_service,
            self.subtitle_service,
            ffmpeg_path=resolve_ffmpeg(),
            ffprobe_path=resolve_ffprobe(),
            render_cache_dir=self.cache_directory,
            popen_factory=unexpected_popen,
        )
        try:
            with patch.object(self.subtitle_service, "write_render_ass", delayed_ass_write):
                job = service.start_render(
                    self.project.id,
                    VideoRenderRequest(
                        source_media_id=self.media.id,
                        quality_preset="preview",
                    ),
                )
                self.assertTrue(setup_started.wait(timeout=3))
                service.cancel_render(self.project.id, job.id)
                continue_setup.set()
                completed = self._wait_with_service(service, job.id)
            self.assertEqual(completed.status, "cancelled")
            self.assertEqual(popen_calls, [])
        finally:
            continue_setup.set()
            service.shutdown()

    def test_real_ffmpeg_renders_16_9_and_9_16_with_valid_mp4_and_intact_source(self) -> None:
        source_hash = hashlib.sha256(self.source_path.read_bytes()).hexdigest()
        original_before = self.original_path.read_bytes()
        style_options = SubtitleStyleOptions(
            font_family="Cairo",
            arabic_font_size=64,
            italian_font_size=48,
            max_words_per_cue=3,
            highlight_mode="active_word",
        )
        for aspect_ratio in ("16:9", "9:16"):
            request = VideoRenderRequest(
                source_media_id=self.media.id,
                aspect_ratio=aspect_ratio,
                crop_position="center",
                style_options=style_options,
                quality_preset="preview",
            )
            if aspect_ratio == "9:16":
                preview = self.service.render_preview(self.project.id, request)
                preview_output = ROOT_DIR / "data" / "temp" / "previews" / "render-vertical-smoke.png"
                preview_output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(preview, preview_output)
                preview_probe = subprocess.run(
                    [
                        str(resolve_ffprobe()),
                        "-v",
                        "error",
                        "-show_entries",
                        "stream=width,height",
                        "-of",
                        "json",
                        str(preview),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=30,
                    check=True,
                )
                preview_stream = json.loads(preview_probe.stdout)["streams"][0]
                self.assertEqual((preview_stream["width"], preview_stream["height"]), (1080, 1920))
                self.service.cleanup_preview(preview)

            job = self.service.start_render(self.project.id, request)
            completed = self._wait(job.id)
            self.assertEqual(completed.status, "completed", completed.error)
            self.assertEqual(completed.style_options, style_options)
            output_path = self.service.output_path(self.project.id, job.id)
            probe = subprocess.run(
                [
                    str(resolve_ffprobe()),
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration:stream=codec_type,codec_name,width,height,pix_fmt",
                    "-of",
                    "json",
                    str(output_path),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=True,
            )
            result = json.loads(probe.stdout)
            video = next(stream for stream in result["streams"] if stream["codec_type"] == "video")
            audio = next(stream for stream in result["streams"] if stream["codec_type"] == "audio")
            expected_size = (1920, 1080) if aspect_ratio == "16:9" else (1080, 1920)
            self.assertEqual((video["width"], video["height"]), expected_size)
            self.assertEqual(video["codec_name"], "h264")
            self.assertEqual(video["pix_fmt"], "yuv420p")
            self.assertEqual(audio["codec_name"], "aac")
            self.assertAlmostEqual(float(result["format"]["duration"]), 2, delta=0.8)
            self.assertEqual(hashlib.sha256(self.source_path.read_bytes()).hexdigest(), source_hash)
            self.assertEqual(self.original_path.read_bytes(), original_before)

    def _wait_with_service(self, service: RenderService, job_id: object):
        for _ in range(300):
            job = service.get_job(self.project.id, job_id)
            if job.status in {"completed", "failed", "cancelled", "interrupted"}:
                return job
            time.sleep(0.02)
        self.fail("Il rendering non ha raggiunto uno stato terminale.")

    def test_invalid_subtitle_preset_is_rejected_by_request_model(self) -> None:
        with self.assertRaises(ValueError):
            VideoRenderRequest(
                source_media_id=self.media.id,
                subtitle_preset="unknown",
            )


if __name__ == "__main__":
    unittest.main()
