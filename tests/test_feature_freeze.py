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
from backend.models import (
    BackgroundMusicOptions,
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
from backend.services.groq_service import GroqTranscriptionService
from backend.services.metadata_service import resolve_ffmpeg, resolve_ffprobe
from backend.services.music_service import MusicService
from backend.services.render_service import ROOT_DIR, RenderService
from backend.services.shorts_finder_service import (
    NoAvailableShortWindowError,
    ShortsFinderService,
    compute_overlap_ratio,
    normalize_youtube_tags,
)
from backend.services.subtitle_service import FONTS_DIR, SubtitleService


async def _asgi_request(
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    query_string: str = "",
    raw_body: bytes | None = None,
    content_type: str = "application/json",
) -> tuple[int, dict[str, str], bytes]:
    if raw_body is not None:
        body = raw_body
    elif payload is not None:
        body = json.dumps(payload).encode("utf-8")
    else:
        body = b""
    request_messages = [{"type": "http.request", "body": body, "more_body": False}]
    response_messages: list[dict] = []
    finished = asyncio.Event()

    async def receive() -> dict:
        if request_messages:
            return request_messages.pop(0)
        await finished.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict) -> None:
        response_messages.append(message)
        if message["type"] == "http.response.body" and not message.get("more_body", False):
            finished.set()

    await api.app(
        {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": query_string.encode("ascii"),
            "root_path": "",
            "headers": [
                (b"host", b"clipflow.test"),
                (b"content-type", content_type.encode("ascii")),
                (b"content-length", str(len(body)).encode("ascii")),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8765),
        },
        receive,
        send,
    )
    start_msg = next(m for m in response_messages if m["type"] == "http.response.start")
    headers = {
        k.decode("latin1").lower(): v.decode("latin1")
        for k, v in start_msg.get("headers", [])
    }
    body_bytes = b"".join(
        m.get("body", b"") for m in response_messages if m["type"] == "http.response.body"
    )
    return start_msg["status"], headers, body_bytes


def _multipart(field_name: str, filename: str, content: bytes, mime: str) -> tuple[bytes, str]:
    boundary = "----ClipFlowFeatureFreezeBoundary"
    parts = [
        f"--{boundary}\r\n".encode("ascii"),
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode("utf-8"),
        f"Content-Type: {mime}\r\n\r\n".encode("ascii"),
        content,
        f"\r\n--{boundary}--\r\n".encode("ascii"),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def _make_mp4(target: Path, duration: float = 5.0) -> None:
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
            f"color=c=0x1e2536:s=320x180:r=15:d={duration}",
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


def _make_wav(target: Path, duration: float = 2.0) -> None:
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
            f"sine=frequency=220:sample_rate=44100:duration={duration}",
            str(target),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr)


class _FakeTranslationService:
    def __init__(self, doc: TranslationDocument) -> None:
        self.doc = doc

    def require_render_approvals(self, project_id: object, source_media_id: object) -> None:
        return None

    def get_translation(self, project_id: object, source_media_id: object) -> TranslationDocument:
        return self.doc


class FeatureFreezeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("Feature Freeze Project")
        self.music_service = MusicService(music_directory=self.root / "Music")

        self.source_path = self.manager.source_directory_for(self.project.id) / "long.mp4"
        _make_mp4(self.source_path, duration=5.0)
        now = datetime.now(timezone.utc)
        self.media = SourceMedia(
            id=uuid4(),
            filename=self.source_path.name,
            stored_path=f"source/{self.source_path.name}",
            format_name="mp4",
            size_bytes=self.source_path.stat().st_size,
            sha256=hashlib.sha256(self.source_path.read_bytes()).hexdigest(),
            duration_seconds=5.0,
            width=320,
            height=180,
            fps=15.0,
            video_codec="h264",
            audio_codec="aac",
            imported_at=now,
        )
        self.manager.register_source_media(self.project.id, self.media)

        # Write original.json with 5 distinct 1s segments (0..5s)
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
                    "duration_seconds": 5.0,
                    "status": "completed",
                    "error": None,
                    "chunks": [],
                    "segments": [
                        {"id": f"seg-{i+1}", "start": float(i), "end": float(i + 1), "text": f"كلام رقم {i+1}"}
                        for i in range(5)
                    ],
                    "words": [],
                    "text": "كلام",
                    "updated_at": now.isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.translation = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint="f" * 64,
            model="test-model",
            provider="groq",
            models_used=["groq:test-model"],
            metadata=TranslationMetadata(title="Titolo", description="Desc", tags=["uno", "due"]),
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            segments=[
                TranslationSegment(
                    id=f"seg-{i+1}",
                    start=float(i),
                    end=float(i + 1),
                    it=f"Frase numero {i+1}",
                    ar=f"كلام رقم {i+1}",
                )
                for i in range(5)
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
            prefix="test-ffreeze-",
        )
        self.render_service = RenderService(
            self.manager,
            self.transcript_service,
            self.subtitle_service,
            music_service=self.music_service,
            render_cache_dir=Path(self.cache_temp.name),
        )

    def tearDown(self) -> None:
        self.render_service.shutdown()
        self.cache_temp.cleanup()
        self.temp_dir.cleanup()

    def test_font_default_100_and_max_180(self) -> None:
        defaults = SubtitleStyleOptions()
        self.assertEqual(defaults.arabic_font_size, 100)
        self.assertEqual(defaults.italian_font_size, 100)

        reels_box = SubtitleService.preset_style_options("reels_box")
        self.assertEqual(reels_box.arabic_font_size, 100)
        self.assertEqual(reels_box.italian_font_size, 100)

        maxed = SubtitleStyleOptions(arabic_font_size=180, italian_font_size=180)
        self.assertEqual(maxed.arabic_font_size, 180)
        self.assertEqual(maxed.italian_font_size, 180)

        with self.assertRaises(ValidationError):
            SubtitleStyleOptions(arabic_font_size=181)
        with self.assertRaises(ValidationError):
            SubtitleStyleOptions(italian_font_size=181)

    def test_trim_ass_shift_music_duration_and_real_ffmpeg_trimmed_render(self) -> None:
        # Validate invalid trim rejected at model level
        with self.assertRaises(ValidationError):
            VideoRenderRequest(
                source_media_id=self.media.id,
                trim_start_seconds=3.0,
                trim_end_seconds=2.0,
            )

        # Upload sample BGM track
        wav = self.root / "bgm.wav"
        _make_wav(wav, duration=2.0)
        with wav.open("rb") as stream:
            track = self.music_service.upload_track("Trim BGM.wav", stream)

        # Check ASS cue filtering + timestamp shifting + Title Hook duration clamping
        ass_dest = Path(self.cache_temp.name) / "trimmed.ass"
        self.subtitle_service.write_render_ass(
            self.project.id,
            self.media.id,
            ass_dest,
            SubtitleService.preset_style_options("reels_box"),
            (1080, 1920),
            title_overlay=TitleOverlayOptions(
                enabled=True,
                text="Hook Tagliato",
                preset="top_banner",
                duration_seconds=10.0,  # exceeds 2.5s clip -> must clamp to 2.5s
            ),
            video_duration=5.0,
            trim_start_seconds=1.5,
            trim_end_seconds=4.0,
        )
        ass_content = ass_dest.read_text(encoding="utf-8")
        # Seg 1 (0..1) and Seg 5 (4..5) must be excluded; Seg 2..4 shifted to 0.00..2.50
        self.assertNotIn("Frase numero 1", ass_content)
        self.assertNotIn("Frase numero 5", ass_content)
        self.assertIn("Frase numero 2", ass_content)
        self.assertIn("Frase numero 4", ass_content)
        self.assertIn("Dialogue: 3,0:00:00.00,0:00:02.50,TitleText,", ass_content)

        # Check build_ffmpeg_command uses -ss / -t and clip_duration=2.5 for music fade-out
        req = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="9:16",
            crop_position="center",
            quality_preset="preview",
            style_options=SubtitleService.preset_style_options("reels_box"),
            title_overlay=TitleOverlayOptions(enabled=True, text="Hook Tagliato"),
            background_music=BackgroundMusicOptions(
                enabled=True,
                track_id=track.id,
                music_volume=0.25,
                ducking_enabled=True,
                fade_in_seconds=0.5,
                fade_out_seconds=0.5,
            ),
            trim_start_seconds=1.5,
            trim_end_seconds=4.0,
        )
        _, track_path = self.music_service.resolve_track_path(track.id)
        cmd = self.render_service.build_ffmpeg_command(
            self.source_path, ass_dest, self.root / "out.mp4", req, self.media, music_path=track_path
        )
        self.assertIn("-ss", cmd)
        self.assertIn("1.500", cmd)
        self.assertIn("-t", cmd)
        self.assertIn("2.500", cmd)
        fc = cmd[cmd.index("-filter_complex") + 1]
        self.assertIn("atrim=0:2.500", fc)
        self.assertIn("afade=t=out:st=2.000:d=0.500", fc)

        # Real FFmpeg trimmed smoke render + FFprobe duration verification
        job = self.render_service.start_render(self.project.id, req)
        deadline = time.monotonic() + 45
        done = job
        while time.monotonic() < deadline:
            done = self.render_service.get_job(self.project.id, job.id)
            if done.status in {"completed", "failed", "cancelled"}:
                break
            time.sleep(0.15)
        self.assertEqual(done.status, "completed", msg=done.error)
        out_mp4 = self.render_service.output_path(self.project.id, job.id)
        ffprobe = resolve_ffprobe()
        probed = json.loads(
            subprocess.run(
                [
                    str(ffprobe),
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration:stream=codec_type,codec_name",
                    "-of",
                    "json",
                    str(out_mp4),
                ],
                capture_output=True,
                text=True,
                check=True,
                timeout=30,
            ).stdout
        )
        actual_duration = float(probed["format"]["duration"])
        self.assertGreaterEqual(actual_duration, 2.1)
        self.assertLessEqual(actual_duration, 3.0)
        codecs = {s["codec_type"]: s["codec_name"] for s in probed["streams"]}
        self.assertEqual(codecs["video"], "h264")
        self.assertEqual(codecs["audio"], "aac")

    def test_shorts_finder_anti_duplicates_exhaustion_409_delete_and_youtube_tags(self) -> None:
        # Test YouTube Tags normalization <= 500 chars without '#'
        huge_tags = [f"#TagMoltoLungoNumero{i}" for i in range(60)]
        normalized = normalize_youtube_tags(huge_tags)
        self.assertLessEqual(len(normalized), 500)
        self.assertNotIn("#", normalized)
        self.assertIn("TagMoltoLungoNumero0", normalized)

        # Create a 90s transcript with 6 segments of 15s each (0..90s)
        long_media_id = uuid4()
        now = datetime.now(timezone.utc)
        long_media = self.media.model_copy(
            update={"id": long_media_id, "duration_seconds": 90.0}
        )
        self.manager.register_source_media(self.project.id, long_media)
        orig_long = (
            self.manager.project_directory_for(self.project.id)
            / "transcripts"
            / str(long_media_id)
            / "original.json"
        )
        orig_long.parent.mkdir(parents=True, exist_ok=True)
        orig_long.write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "source_media_id": str(long_media_id),
                    "model": "whisper-large-v3-turbo",
                    "language": "ar",
                    "detected_language": "ar",
                    "duration_seconds": 90.0,
                    "status": "completed",
                    "error": None,
                    "chunks": [],
                    "segments": [
                        {
                            "id": f"lseg-{i}",
                            "start": float(i * 15),
                            "end": float((i + 1) * 15),
                            "text": f"Parte {i+1} del discorso molto interessante",
                        }
                        for i in range(6)
                    ],
                    "words": [],
                    "text": "discorso",
                    "updated_at": now.isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        # Stub LLM always trying to return [0..2] (0..45s) even on the 2nd request!
        def stubborn_llm(system_prompt: str, user_prompt: str) -> str:
            return json.dumps(
                {
                    "start_segment_index": 0,
                    "end_segment_index": 2,
                    "title_hook": "Ascolta questo segreto!",
                    "social_title": "Il segreto che nessuno ti dice",
                    "social_description": "Guarda fino alla fine.",
                    "hashtags": ["reels", "#shorts", "#viral"],
                    "youtube_tags": "#segreto, #cucina, " + ", ".join(f"tag{k}" for k in range(100)),
                    "reason": "Momento ad alta energia.",
                }
            )

        finder = ShortsFinderService(
            self.manager,
            self.transcript_service,
            llm_caller=stubborn_llm,
        )
        with patch.object(api, "shorts_finder_service", finder):
            # 1st Short -> [0..45s]
            s1, _, b1 = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/shorts/find",
                    {"source_media_id": str(long_media_id), "target_duration_seconds": 45},
                )
            )
            self.assertEqual(s1, 201)
            clip1 = json.loads(b1.decode("utf-8"))
            self.assertEqual((clip1["start_seconds"], clip1["end_seconds"]), (0.0, 45.0))
            self.assertLessEqual(len(clip1["youtube_tags"]), 500)
            self.assertNotIn("#", clip1["youtube_tags"])

            # 2nd Short -> stubborn LLM returns [0..45s] again, backend MUST enforce non-overlap -> [45..90s]
            s2, _, b2 = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/shorts/find",
                    {"source_media_id": str(long_media_id), "target_duration_seconds": 45},
                )
            )
            self.assertEqual(s2, 201)
            clip2 = json.loads(b2.decode("utf-8"))
            self.assertLessEqual(
                compute_overlap_ratio(
                    clip1["start_seconds"],
                    clip1["end_seconds"],
                    clip2["start_seconds"],
                    clip2["end_seconds"],
                ),
                0.15,
            )
            self.assertEqual((clip2["start_seconds"], clip2["end_seconds"]), (45.0, 90.0))

            # 3rd Short -> all 90s used -> HTTP 409!
            s3, _, _ = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/shorts/find",
                    {"source_media_id": str(long_media_id), "target_duration_seconds": 45},
                )
            )
            self.assertEqual(s3, 409)

            # GET list returns both clips
            s_list, _, b_list = asyncio.run(
                _asgi_request(
                    "GET",
                    f"/api/projects/{self.project.id}/source-media/{long_media_id}/shorts",
                )
            )
            self.assertEqual(s_list, 200)
            self.assertEqual(len(json.loads(b_list.decode("utf-8"))), 2)

            # DELETE clip1 frees [0..45s] -> next find succeeds again!
            s_del, _, _ = asyncio.run(
                _asgi_request("DELETE", f"/api/projects/{self.project.id}/shorts/{clip1['id']}")
            )
            self.assertEqual(s_del, 200)
            s4, _, b4 = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/shorts/find",
                    {"source_media_id": str(long_media_id), "target_duration_seconds": 45},
                )
            )
            self.assertEqual(s4, 201)
            clip4 = json.loads(b4.decode("utf-8"))
            self.assertEqual((clip4["start_seconds"], clip4["end_seconds"]), (0.0, 45.0))

    def test_render_history_streaming_download_delete_and_path_traversal_block(self) -> None:
        renders_dir = self.manager.project_directory_for(self.project.id) / "renders"
        renders_dir.mkdir(parents=True, exist_ok=True)
        exported_mp4 = renders_dir / "render-9x16-demo.mp4"
        _make_mp4(exported_mp4, duration=1.5)
        expected_bytes = exported_mp4.read_bytes()

        with patch.object(api, "render_service", self.render_service):
            # List renders
            s_list, _, b_list = asyncio.run(
                _asgi_request("GET", f"/api/projects/{self.project.id}/renders")
            )
            self.assertEqual(s_list, 200)
            entries = json.loads(b_list.decode("utf-8"))
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["filename"], "render-9x16-demo.mp4")
            self.assertEqual(entries[0]["aspect_ratio"], "9:16")

            # Stream inline for <video>
            s_stream, h_stream, b_stream = asyncio.run(
                _asgi_request("GET", entries[0]["stream_url"])
            )
            self.assertEqual(s_stream, 200)
            self.assertEqual(b_stream, expected_bytes)
            self.assertNotIn("attachment", h_stream.get("content-disposition", ""))

            # Download attachment via ?download=1
            s_dl, h_dl, b_dl = asyncio.run(
                _asgi_request("GET", entries[0]["stream_url"], query_string="download=1")
            )
            self.assertEqual(s_dl, 200)
            self.assertEqual(b_dl, expected_bytes)
            self.assertIn("attachment", h_dl.get("content-disposition", ""))

            # Reject path traversal & invalid filenames
            for bad_name in ("..%2Fsecret.mp4", "bad.txt", ".hidden.mp4", "a:b.mp4"):
                s_bad, _, _ = asyncio.run(
                    _asgi_request("GET", f"/api/projects/{self.project.id}/renders/files/{bad_name}")
                )
                self.assertEqual(s_bad, 404)

            # Delete file cleanly
            s_del, _, _ = asyncio.run(
                _asgi_request("DELETE", entries[0]["stream_url"])
            )
            self.assertEqual(s_del, 200)
            self.assertFalse(exported_mp4.exists())

    def test_upload_font_valid_ttf_and_rejections(self) -> None:
        iso_fonts_dir = self.root / "fonts"
        iso_fonts_dir.mkdir(parents=True, exist_ok=True)
        cairo_bytes = (FONTS_DIR / "Cairo-Regular.ttf").read_bytes()

        orig_upload = SubtitleService.upload_font

        def patched_upload(filename, stream):
            return orig_upload(filename, stream, fonts_directory=iso_fonts_dir)

        with patch.object(api.subtitle_service, "upload_font", side_effect=patched_upload):
            # Valid TTF -> HTTP 201
            body, ctype = _multipart("file", "CustomCairo.ttf", cairo_bytes, "font/ttf")
            s_ok, _, b_ok = asyncio.run(
                _asgi_request("POST", "/api/fonts", raw_body=body, content_type=ctype)
            )
            self.assertEqual(s_ok, 201)
            created = json.loads(b_ok.decode("utf-8"))
            self.assertEqual(created["family"], "Cairo")
            self.assertTrue((iso_fonts_dir / created["filename"]).is_file())

            # Unsupported extension -> HTTP 415
            b_bad_ext, c_bad_ext = _multipart("file", "notes.txt", b"hello", "text/plain")
            s_415, _, _ = asyncio.run(
                _asgi_request("POST", "/api/fonts", raw_body=b_bad_ext, content_type=c_bad_ext)
            )
            self.assertEqual(s_415, 415)

            # Corrupted TTF -> HTTP 422 and zero temp files left behind
            b_corrupt, c_corrupt = _multipart("file", "broken.ttf", b"not a real ttf font", "font/ttf")
            s_422, _, _ = asyncio.run(
                _asgi_request("POST", "/api/fonts", raw_body=b_corrupt, content_type=c_corrupt)
            )
            self.assertEqual(s_422, 422)
            self.assertEqual([p.name for p in iso_fonts_dir.iterdir()], [created["filename"]])


if __name__ == "__main__":
    unittest.main()
