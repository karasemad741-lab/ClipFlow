from __future__ import annotations

import asyncio
import hashlib
import json
import subprocess
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from pydantic import ValidationError

from backend import api
from backend.file_manager import SourceFileManager
from backend.models import (
    SourceMedia,
    SubtitleStyleOptions,
    TitleOverlayOptions,
    TranslationApprovals,
    TranslationDocument,
    TranslationMetadata,
    TranslationSegment,
    VideoRenderRequest,
)
from backend.project_manager import ProjectManager
from backend.services.downloader_service import YouTubeDownloader
from backend.services.groq_service import GroqTranscriptionService
from backend.services.metadata_service import resolve_ffmpeg, resolve_ffprobe
from backend.services.music_service import MusicService
from backend.services.render_service import ROOT_DIR, RenderService
from backend.services.subtitle_service import SubtitleService


class _FakeProcess:
    def __init__(self, lines: list[str], return_code: int = 0) -> None:
        self._lines = list(lines)
        self._return_code = return_code
        self.stdout = self

    def __iter__(self):
        return iter(self._lines)

    def close(self) -> None:
        pass

    def poll(self) -> int:
        return self._return_code

    def wait(self, timeout: float | None = None) -> int:
        return self._return_code

    def terminate(self) -> None:
        pass

    def kill(self) -> None:
        pass


class _FakeTranslationService:
    def __init__(self, translation: TranslationDocument) -> None:
        self.translation = translation

    def require_render_approvals(self, project_id: object, source_media_id: object) -> None:
        return None

    def get_translation(self, project_id: object, source_media_id: object) -> TranslationDocument:
        return self.translation


async def _asgi_post_json(path: str, payload: dict) -> tuple[int, dict]:
    body = json.dumps(payload).encode("utf-8")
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
            "method": "POST",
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


def _create_sample_mp4(target: Path, duration: float = 2.0) -> None:
    ffmpeg = resolve_ffmpeg()
    res = subprocess.run(
        [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"color=c=0x223344:s=320x180:r=15:d={duration}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=44100:duration={duration}",
            "-shortest",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(target),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr)


def _create_sample_mp3(target: Path, duration: float = 2.0) -> None:
    ffmpeg = resolve_ffmpeg()
    res = subprocess.run(
        [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=330:sample_rate=44100:duration={duration}",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "192k",
            str(target),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr)


class YouTubeDestinationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.downloads_dir = self.root / "Downloads"
        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("YT AutoImport")
        self.file_manager = SourceFileManager(self.manager)
        self.music_service = MusicService(music_directory=self.root / "Music")
        self.fake_node = self.root / "node.exe"
        self.fake_node.write_text("", encoding="utf-8")
        self.ffmpeg = resolve_ffmpeg()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def _wait_download(self, downloader: YouTubeDownloader, job_id) -> object:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            job = downloader.get_job(job_id)
            if job.status in {"completed", "failed"}:
                return job
            time.sleep(0.05)
        self.fail("Timed out waiting for download job.")

    def test_video_mode_with_project_id_auto_imports_and_cleans_temp(self) -> None:
        recorded: dict[str, object] = {}

        def fake_popen(command, **kwargs):
            recorded["command"] = command
            recorded["shell"] = kwargs.get("shell")
            out_mp4 = self.downloads_dir / "Demo Clip [abc123].mp4"
            _create_sample_mp4(out_mp4, duration=2.0)
            return _FakeProcess(
                ["[download]  50.0% of 1.00MiB\n", "[download] 100% of 1.00MiB\n", f"{out_mp4}\n"]
            )

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen,
            source_file_manager=self.file_manager,
            music_service=self.music_service,
        )
        job = downloader.start_download(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            mode="video",
            project_id=self.project.id,
        )
        done = self._wait_download(downloader, job.id)
        self.assertEqual(done.status, "completed", msg=done.error)
        self.assertEqual(done.mode, "video")
        self.assertEqual(done.project_id, self.project.id)
        self.assertIsNotNone(done.imported_media_id)
        self.assertIsNone(done.music_track_id)
        self.assertFalse(recorded["shell"])
        self.assertIn("--merge-output-format", recorded["command"])
        self.assertIn("mp4", recorded["command"])

        # Project now contains the imported media and temp download was cleaned up
        reloaded = self.manager.open_project(self.project.id)
        self.assertEqual(len(reloaded.source_media), 1)
        self.assertEqual(reloaded.source_media[0].id, done.imported_media_id)
        self.assertFalse((self.downloads_dir / "Demo Clip [abc123].mp4").exists())

    def test_audio_mp3_mode_extracts_mp3_and_registers_in_music_service(self) -> None:
        recorded: dict[str, object] = {}

        def fake_popen(command, **kwargs):
            recorded["command"] = command
            recorded["shell"] = kwargs.get("shell")
            out_mp3 = self.downloads_dir / "Relaxing Beat [xyz789].mp3"
            _create_sample_mp3(out_mp3, duration=2.0)
            return _FakeProcess(
                ["[download] 100% of 0.50MiB\n", f"{out_mp3}\n"]
            )

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen,
            source_file_manager=self.file_manager,
            music_service=self.music_service,
        )
        job = downloader.start_download(
            "https://youtu.be/dQw4w9WgXcQ",
            mode="audio_mp3",
        )
        done = self._wait_download(downloader, job.id)
        self.assertEqual(done.status, "completed", msg=done.error)
        self.assertEqual(done.mode, "audio_mp3")
        self.assertIsNotNone(done.music_track_id)
        self.assertIsNone(done.imported_media_id)
        self.assertFalse(recorded["shell"])
        cmd = recorded["command"]
        self.assertIn("-x", cmd)
        self.assertIn("--audio-format", cmd)
        self.assertIn("mp3", cmd)
        self.assertIn("--audio-quality", cmd)
        self.assertIn("192K", cmd)
        self.assertIn("--ffmpeg-location", cmd)

        tracks = self.music_service.list_tracks()
        self.assertEqual(len(tracks), 1)
        self.assertEqual(tracks[0].id, done.music_track_id)
        self.assertEqual(tracks[0].audio_codec, "mp3")
        self.assertGreater(tracks[0].duration_seconds, 1.5)
        self.assertFalse((self.downloads_dir / "Relaxing Beat [xyz789].mp3").exists())

    def test_rest_api_downloads_accepts_mode_and_validates_project_id(self) -> None:
        def fake_popen(command, **kwargs):
            out_mp3 = self.downloads_dir / "Api Track [111].mp3"
            _create_sample_mp3(out_mp3, duration=1.5)
            return _FakeProcess([f"{out_mp3}\n"])

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen,
            source_file_manager=self.file_manager,
            music_service=self.music_service,
        )
        with patch.object(api, "youtube_downloader", downloader):
            # Unknown project_id returns HTTP 404 cleanly
            missing_status, _ = asyncio.run(
                _asgi_post_json(
                    "/api/downloads",
                    {
                        "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                        "mode": "video",
                        "project_id": str(uuid4()),
                    },
                )
            )
            self.assertEqual(missing_status, 404)

            # audio_mp3 mode returns HTTP 202 with mode="audio_mp3"
            mp3_status, payload = asyncio.run(
                _asgi_post_json(
                    "/api/downloads",
                    {
                        "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                        "mode": "audio_mp3",
                    },
                )
            )
            self.assertEqual(mp3_status, 202)
            self.assertEqual(payload["mode"], "audio_mp3")
            done = self._wait_download(downloader, payload["id"])
            self.assertEqual(done.status, "completed")
            self.assertIsNotNone(done.music_track_id)


class TitleOverlayTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("Title Overlay Test")
        self.source_path = self.manager.source_directory_for(self.project.id) / "clip.mp4"
        _create_sample_mp4(self.source_path, duration=3.0)
        now = datetime.now(timezone.utc)
        self.media = SourceMedia(
            id=uuid4(),
            filename=self.source_path.name,
            stored_path=f"source/{self.source_path.name}",
            format_name="mp4",
            size_bytes=self.source_path.stat().st_size,
            sha256=hashlib.sha256(self.source_path.read_bytes()).hexdigest(),
            duration_seconds=3.0,
            width=320,
            height=180,
            fps=15.0,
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
                    "duration_seconds": 3.0,
                    "status": "completed",
                    "error": None,
                    "chunks": [],
                    "segments": [{"id": "seg-1", "start": 0.2, "end": 2.8, "text": "مرحبا"}],
                    "words": [],
                    "text": "مرحبا",
                    "updated_at": now.isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.translation = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint="a" * 64,
            model="test-model",
            provider="groq",
            models_used=["groq:test-model"],
            metadata=TranslationMetadata(title="T", description="D", tags=["t"]),
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            segments=[
                TranslationSegment(
                    id="seg-1",
                    start=0.2,
                    end=2.8,
                    it="oggi vi dico",
                    ar="تعالوا النهاردة بقى",
                )
            ],
            updated_at=now,
        )
        self.transcript_service = GroqTranscriptionService(self.manager)
        self.subtitle_service = SubtitleService(
            self.manager,
            self.transcript_service,
            _FakeTranslationService(self.translation),  # type: ignore[arg-type]
        )
        render_cache_root = ROOT_DIR / "data" / "temp" / "render_cache"
        render_cache_root.mkdir(parents=True, exist_ok=True)
        self.cache_temp = tempfile.TemporaryDirectory(
            dir=render_cache_root,
            prefix="test-title-",
        )
        self.render_service = RenderService(
            self.manager,
            self.transcript_service,
            self.subtitle_service,
            render_cache_dir=Path(self.cache_temp.name),
        )

    def tearDown(self) -> None:
        self.render_service.shutdown()
        self.cache_temp.cleanup()
        self.temp_dir.cleanup()

    def test_title_overlay_options_validation(self) -> None:
        opt = TitleOverlayOptions(enabled=True, text="  Senti   queste parole  ")
        self.assertEqual(opt.text, "Senti queste parole")
        self.assertEqual(opt.preset, "top_banner")
        self.assertEqual(opt.duration_seconds, 4.0)
        self.assertEqual(opt.top_margin_percent, 12)

        full_video = TitleOverlayOptions(enabled=True, text="Ciao", duration_seconds=None)
        self.assertIsNone(full_video.duration_seconds)

        with self.assertRaises(ValidationError):
            TitleOverlayOptions(enabled=True, text="x" * 161)
        with self.assertRaises(ValidationError):
            TitleOverlayOptions(enabled=True, text="ok", duration_seconds=0.1)
        with self.assertRaises(ValidationError):
            TitleOverlayOptions(enabled=True, text="ok", top_margin_percent=40)
        with self.assertRaises(ValidationError):
            TitleOverlayOptions(enabled=True, text="ok", preset="invalid_preset")  # type: ignore[arg-type]

    def test_ass_generation_for_all_five_presets_durations_and_rtl(self) -> None:
        style = SubtitleService.preset_style_options("reels_box")
        cues = SubtitleService.build_subtitle_cues(self.translation.segments, {}, style)

        boxed_presets = ("top_banner", "reels_pill", "dark_glass")
        unboxed_presets = ("yellow_impact", "minimal_bold")

        for preset in boxed_presets:
            ass = SubtitleService._to_ass(
                cues,
                style,
                (1080, 1920),
                title_overlay=TitleOverlayOptions(
                    enabled=True,
                    text="Senti queste parole...",
                    preset=preset,  # type: ignore[arg-type]
                    duration_seconds=3.5,
                    top_margin_percent=12,
                ),
                video_duration=10.0,
            )
            self.assertIn("WrapStyle: 0", ass)
            self.assertNotIn(r"\q2", ass)
            self.assertNotIn(r"\h", ass)
            self.assertIn("Style: TitleBox,", ass)
            self.assertIn("Style: TitleText,", ass)
            self.assertIn("Dialogue: 2,0:00:00.00,0:00:03.50,TitleBox,", ass)
            self.assertIn(r"\fad(150,250)\p1", ass)
            self.assertIn(r"Dialogue: 3,0:00:00.00,0:00:03.50,TitleText,,0,0,0,,{\fad(150,250)}Senti queste parole...", ass)

        for preset in unboxed_presets:
            ass = SubtitleService._to_ass(
                cues,
                style,
                (1080, 1920),
                title_overlay=TitleOverlayOptions(
                    enabled=True,
                    text="Titolo tutto il video",
                    preset=preset,  # type: ignore[arg-type]
                    duration_seconds=None,
                    top_margin_percent=15,
                ),
                video_duration=10.0,
            )
            self.assertNotIn("Style: TitleBox,", ass)
            self.assertNotIn("Dialogue: 2,", ass)
            self.assertIn("Dialogue: 3,0:00:00.00,0:00:10.00,TitleText,", ass)

        # Arabic RTL outer-edge embedding only (never between words)
        ass_ar = SubtitleService._to_ass(
            cues,
            style,
            (1080, 1920),
            title_overlay=TitleOverlayOptions(
                enabled=True,
                text="اسمع الكلام ده كويس أوي",
                preset="reels_pill",
                duration_seconds=4.0,
                top_margin_percent=12,
            ),
            video_duration=10.0,
        )
        title_line = next(line for line in ass_ar.splitlines() if line.startswith("Dialogue: 3,"))
        self.assertIn("\u202Bاسمع الكلام ده كويس أوي\u202C", title_line)
        self.assertEqual(title_line.count("\u202B"), 1)
        self.assertEqual(title_line.count("\u202C"), 1)

    def test_real_ffmpeg_9x16_title_hook_preview_smoke(self) -> None:
        preview_path = self.render_service.render_preview(
            self.project.id,
            VideoRenderRequest(
                source_media_id=self.media.id,
                aspect_ratio="9:16",
                crop_position="center",
                preview_at_seconds=1.2,
                style_options=SubtitleService.preset_style_options("reels_box"),
                title_overlay=TitleOverlayOptions(
                    enabled=True,
                    text="Senti queste parole...",
                    preset="top_banner",
                    duration_seconds=4.0,
                    top_margin_percent=12,
                ),
            ),
        )
        try:
            self.assertTrue(preview_path.is_file())
            self.assertGreater(preview_path.stat().st_size, 1000)
            ffprobe = resolve_ffprobe()
            probed = subprocess.run(
                [
                    str(ffprobe),
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width,height",
                    "-of",
                    "json",
                    str(preview_path),
                ],
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(probed.returncode, 0, msg=probed.stderr)
            info = json.loads(probed.stdout)["streams"][0]
            self.assertEqual((info["width"], info["height"]), (1080, 1920))
        finally:
            self.render_service.cleanup_preview(preview_path)
        self.assertFalse(preview_path.parent.exists())


if __name__ == "__main__":
    unittest.main()
