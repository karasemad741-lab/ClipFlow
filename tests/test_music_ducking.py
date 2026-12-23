from __future__ import annotations

import asyncio
import hashlib
import io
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
    MusicPreviewRequest,
    SourceMedia,
    SubtitleStyleOptions,
    TranslationApprovals,
    TranslationDocument,
    TranslationMetadata,
    TranslationSegment,
    VideoRenderRequest,
)
from backend.project_manager import ProjectManager
from backend.services.groq_service import GroqTranscriptionService
from backend.services.llm_translation_service import TranslationApprovalError
from backend.services.metadata_service import resolve_ffmpeg, resolve_ffprobe
from backend.services.music_service import (
    AudioValidationError,
    MusicService,
    MusicTrackInUseError,
    MusicTrackNotFoundError,
    UnsupportedAudioFormatError,
)
from backend.services.render_service import ROOT_DIR, RenderService
from backend.services.subtitle_service import SubtitleService


async def _asgi_request(
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    raw_body: bytes | None = None,
    content_type: str = "application/json",
) -> tuple[int, bytes]:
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
            "query_string": b"",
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
    status_code = next(
        message["status"]
        for message in response_messages
        if message["type"] == "http.response.start"
    )
    body_bytes = b"".join(
        message.get("body", b"")
        for message in response_messages
        if message["type"] == "http.response.body"
    )
    return status_code, body_bytes


def _multipart_upload(field_name: str, filename: str, content: bytes, mime: str) -> tuple[bytes, str]:
    boundary = "----ClipFlowTestBoundary98765"
    parts = [
        f"--{boundary}\r\n".encode("ascii"),
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode("utf-8"),
        f"Content-Type: {mime}\r\n\r\n".encode("ascii"),
        content,
        f"\r\n--{boundary}--\r\n".encode("ascii"),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


class FakeTranslationService:
    def __init__(self, translation: TranslationDocument, ready: bool = True) -> None:
        self.translation = translation
        self.ready = ready

    def require_render_approvals(self, project_id: object, source_media_id: object) -> None:
        if not self.ready:
            raise TranslationApprovalError("Operazione bloccata: approva prima i contenuti.")

    def get_translation(self, project_id: object, source_media_id: object) -> TranslationDocument:
        return self.translation


def _generate_lavfi_audio(target: Path, frequency: int = 220, duration: float = 2.0) -> None:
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
            f"sine=frequency={frequency}:sample_rate=44100:duration={duration}",
            str(target),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg audio generation failed: {result.stderr}")


def _generate_lavfi_video(target: Path, duration: float = 3.0, with_audio: bool = True) -> None:
    ffmpeg = resolve_ffmpeg()
    command = [
        str(ffmpeg),
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"color=c=0x2a3550:s=320x180:r=15:d={duration}",
    ]
    if with_audio:
        command.extend(
            [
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
                "-b:a",
                "128k",
            ]
        )
    else:
        command.extend(["-an", "-c:v", "libx264", "-pix_fmt", "yuv420p"])
    command.append(str(target))
    result = subprocess.run(command, capture_output=True, text=True, check=False, timeout=30)
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg video generation failed: {result.stderr}")


def _probe_streams(path: Path) -> dict:
    ffprobe = resolve_ffprobe()
    result = subprocess.run(
        [
            str(ffprobe),
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,codec_name,pix_fmt,width,height,sample_rate,channels",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if result.returncode != 0:
        raise RuntimeError(f"FFprobe failed: {result.stderr}")
    return json.loads(result.stdout)


class MusicServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.music_dir = self.root / "Music"
        self.service = MusicService(music_directory=self.music_dir)
        self.sample_wav = self.root / "sample-bgm.wav"
        _generate_lavfi_audio(self.sample_wav, frequency=261, duration=2.0)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_upload_list_resolve_and_delete_valid_audio(self) -> None:
        with self.sample_wav.open("rb") as stream:
            track = self.service.upload_track("Chill Beat.wav", stream)

        self.assertEqual(track.original_name, "Chill Beat.wav")
        self.assertTrue(track.filename.endswith(".wav"))
        self.assertGreater(track.duration_seconds, 1.5)
        self.assertGreater(track.size_bytes, 0)

        listed = self.service.list_tracks()
        self.assertEqual([item.id for item in listed], [track.id])

        _, resolved = self.service.resolve_track_path(track.id)
        self.assertTrue(resolved.is_file())
        self.assertEqual(resolved.parent, self.music_dir.resolve())

        self.service.delete_track(track.id)
        self.assertFalse(resolved.exists())
        self.assertEqual(self.service.list_tracks(), [])

    def test_rejects_unsupported_extension_non_audio_oversized_and_traversal(self) -> None:
        with self.assertRaises(UnsupportedAudioFormatError):
            self.service.upload_track("notes.txt", io.BytesIO(b"hello world"))

        with self.assertRaises(AudioValidationError):
            self.service.upload_track("fake.mp3", io.BytesIO(b"definitely not an mp3 audio stream"))
        # Ensure failed validation leaves no stray files in Music directory
        leftovers = [p for p in self.music_dir.iterdir() if p.name != "library.json"]
        self.assertEqual(leftovers, [])

        tiny_service = MusicService(music_directory=self.root / "TinyMusic", max_bytes=1024)
        with self.sample_wav.open("rb") as stream:
            with self.assertRaises(AudioValidationError):
                tiny_service.upload_track("too-big.wav", stream)

        for bad_id in ["../secret.mp3", "..\\secret.wav", "sub/track.mp3", "a:b"]:
            with self.assertRaises(MusicTrackNotFoundError):
                self.service.resolve_track_path(bad_id)
            with self.assertRaises(ValidationError):
                BackgroundMusicOptions(enabled=True, track_id=bad_id)

    def test_delete_blocked_when_track_in_use(self) -> None:
        with self.sample_wav.open("rb") as stream:
            track = self.service.upload_track("In Use.wav", stream)

        with self.assertRaises(MusicTrackInUseError):
            self.service.delete_track(track.id, active_track_ids={track.id})

        _, path_after = self.service.resolve_track_path(track.id)
        self.assertTrue(path_after.is_file())

    def test_background_music_options_model_validation(self) -> None:
        with self.assertRaises(ValidationError):
            BackgroundMusicOptions(enabled=True, track_id=None)

        with self.assertRaises(ValidationError):
            BackgroundMusicOptions(enabled=True, track_id="abc", music_volume=1.5)

        with self.assertRaises(ValidationError):
            BackgroundMusicOptions(enabled=True, track_id="abc", fade_in_seconds=15.0)

        disabled = BackgroundMusicOptions(enabled=False)
        self.assertFalse(disabled.enabled)
        self.assertIsNone(disabled.track_id)

    def test_rest_api_music_crud_and_rejections(self) -> None:
        with patch.object(api, "music_service", self.service):
            # Upload valid WAV
            wav_bytes = self.sample_wav.read_bytes()
            body, ctype = _multipart_upload("file", "LoFi.wav", wav_bytes, "audio/wav")
            status_code, resp_body = asyncio.run(
                _asgi_request("POST", "/api/music", raw_body=body, content_type=ctype)
            )
            self.assertEqual(status_code, 201)
            created = json.loads(resp_body.decode("utf-8"))
            track_id = created["id"]

            # List tracks
            list_status, list_body = asyncio.run(_asgi_request("GET", "/api/music"))
            self.assertEqual(list_status, 200)
            self.assertEqual(len(json.loads(list_body.decode("utf-8"))), 1)

            # Stream audio
            stream_status, stream_body = asyncio.run(
                _asgi_request("GET", f"/api/music/{track_id}/stream")
            )
            self.assertEqual(stream_status, 200)
            self.assertEqual(stream_body, wav_bytes)

            # Reject unsupported extension (HTTP 415)
            bad_ext_body, bad_ext_ctype = _multipart_upload("file", "bad.txt", b"text", "text/plain")
            bad_ext_status, _ = asyncio.run(
                _asgi_request("POST", "/api/music", raw_body=bad_ext_body, content_type=bad_ext_ctype)
            )
            self.assertEqual(bad_ext_status, 415)

            # Reject corrupted MP3 (HTTP 422)
            fake_body, fake_ctype = _multipart_upload("file", "fake.mp3", b"not audio", "audio/mpeg")
            fake_status, _ = asyncio.run(
                _asgi_request("POST", "/api/music", raw_body=fake_body, content_type=fake_ctype)
            )
            self.assertEqual(fake_status, 422)

            # Delete track (HTTP 200)
            del_status, _ = asyncio.run(_asgi_request("DELETE", f"/api/music/{track_id}"))
            self.assertEqual(del_status, 200)

            # Missing track after delete (HTTP 404)
            miss_status, _ = asyncio.run(_asgi_request("GET", f"/api/music/{track_id}/stream"))
            self.assertEqual(miss_status, 404)


class RenderAudioDuckingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("Music Render Test")
        self.music_service = MusicService(music_directory=self.root / "Music")

        # Create 3s synthetic video with voice audio
        self.source_path = self.manager.source_directory_for(self.project.id) / "voiced.mp4"
        _generate_lavfi_video(self.source_path, duration=3.0, with_audio=True)
        self.source_sha256 = hashlib.sha256(self.source_path.read_bytes()).hexdigest()

        # Create 3s silent (no-audio) video
        self.silent_path = self.manager.source_directory_for(self.project.id) / "silent.mp4"
        _generate_lavfi_video(self.silent_path, duration=3.0, with_audio=False)
        self.silent_sha256 = hashlib.sha256(self.silent_path.read_bytes()).hexdigest()

        # Upload 2s synthetic background music (shorter than 3s video to verify -stream_loop -1)
        self.bgm_wav = self.root / "bgm.wav"
        _generate_lavfi_audio(self.bgm_wav, frequency=220, duration=2.0)
        with self.bgm_wav.open("rb") as stream:
            self.track = self.music_service.upload_track("Ambient Loop.wav", stream)

        self.media = SourceMedia(
            id=uuid4(),
            filename=self.source_path.name,
            stored_path=f"source/{self.source_path.name}",
            format_name="mp4",
            size_bytes=self.source_path.stat().st_size,
            sha256=self.source_sha256,
            duration_seconds=3.0,
            width=320,
            height=180,
            fps=15.0,
            video_codec="h264",
            audio_codec="aac",
            imported_at=datetime.now(timezone.utc),
        )
        self.silent_media = SourceMedia(
            id=uuid4(),
            filename=self.silent_path.name,
            stored_path=f"source/{self.silent_path.name}",
            format_name="mp4",
            size_bytes=self.silent_path.stat().st_size,
            sha256=self.silent_sha256,
            duration_seconds=3.0,
            width=320,
            height=180,
            fps=15.0,
            video_codec="h264",
            audio_codec=None,
            imported_at=datetime.now(timezone.utc),
        )
        self.manager.register_source_media(self.project.id, self.media)
        self.manager.register_source_media(self.project.id, self.silent_media)
        now = datetime.now(timezone.utc)
        for m in (self.media, self.silent_media):
            orig = (
                self.manager.project_directory_for(self.project.id)
                / "transcripts"
                / str(m.id)
                / "original.json"
            )
            orig.parent.mkdir(parents=True, exist_ok=True)
            orig.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "source_media_id": str(m.id),
                        "model": "whisper-large-v3-turbo",
                        "language": "ar",
                        "detected_language": "ar",
                        "duration_seconds": 3.0,
                        "status": "completed",
                        "error": None,
                        "chunks": [],
                        "segments": [
                            {"id": "seg-1", "start": 0.2, "end": 2.6, "text": "مرحبا بكم"}
                        ],
                        "words": [],
                        "text": "مرحبا بكم",
                        "updated_at": now.isoformat(),
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )

        self.translation = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint="b" * 64,
            model="test-model",
            provider="groq",
            models_used=["groq:test-model"],
            metadata=TranslationMetadata(title="Titolo", description="Desc", tags=["clip"]),
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            segments=[
                TranslationSegment(
                    id="seg-1",
                    start=0.2,
                    end=2.6,
                    it="Benvenuti tutti",
                    ar="أهلاً بكم كلكم",
                )
            ],
            updated_at=now,
        )
        self.fake_translation = FakeTranslationService(self.translation, ready=True)
        self.transcript_service = GroqTranscriptionService(self.manager)
        self.subtitle_service = SubtitleService(
            self.manager,
            self.transcript_service,
            self.fake_translation,
        )
        render_cache_root = ROOT_DIR / "data" / "temp" / "render_cache"
        render_cache_root.mkdir(parents=True, exist_ok=True)
        self.cache_temp_dir = tempfile.TemporaryDirectory(
            dir=render_cache_root,
            prefix="test-music-",
        )
        self.render_service = RenderService(
            self.manager,
            self.transcript_service,
            self.subtitle_service,
            music_service=self.music_service,
            render_cache_dir=Path(self.cache_temp_dir.name),
        )

    def tearDown(self) -> None:
        self.render_service.shutdown()
        self.cache_temp_dir.cleanup()
        self.temp_dir.cleanup()

    def _wait_for_render(self, job_id) -> object:
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            job = self.render_service.get_job(self.project.id, job_id)
            if job.status in {"completed", "failed", "cancelled", "interrupted"}:
                return job
            time.sleep(0.15)
        self.fail("Timed out waiting for render job to complete.")

    def test_audio_filter_complex_variants_and_legacy_backwards_compat(self) -> None:
        _, music_path = self.music_service.resolve_track_path(self.track.id)
        ass_path = self.render_service.render_cache_dir / "sub.ass"
        ass_path.parent.mkdir(parents=True, exist_ok=True)
        ass_path.write_text("", encoding="utf-8")
        output_path = self.root / "out.mp4"

        # 1) Legacy command when music is None / disabled
        legacy_req = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="16:9",
            quality_preset="preview",
            background_music=None,
        )
        legacy_cmd = self.render_service.build_ffmpeg_command(
            self.source_path, ass_path, output_path, legacy_req, media=self.media
        )
        self.assertNotIn("-stream_loop", legacy_cmd)
        self.assertNotIn("-filter_complex", legacy_cmd)
        self.assertIn("-vf", legacy_cmd)
        self.assertIn("0:a?", legacy_cmd)

        # 2) Voice + Ducking (light / medium / strong)
        for strength in ("light", "medium", "strong"):
            duck_opts = BackgroundMusicOptions(
                enabled=True,
                track_id=self.track.id,
                music_volume=0.25,
                ducking_enabled=True,
                ducking_strength=strength,
                fade_in_seconds=1.0,
                fade_out_seconds=1.5,
            )
            duck_req = VideoRenderRequest(
                source_media_id=self.media.id,
                aspect_ratio="9:16",
                crop_position="center",
                quality_preset="preview",
                background_music=duck_opts,
            )
            cmd = self.render_service.build_ffmpeg_command(
                self.source_path,
                ass_path,
                output_path,
                duck_req,
                media=self.media,
                music_path=music_path,
            )
            self.assertIn("-stream_loop", cmd)
            self.assertIn("-filter_complex", cmd)
            fc = cmd[cmd.index("-filter_complex") + 1]
            self.assertIn("asplit=2[voice_main][voice_sc]", fc)
            self.assertIn("sidechaincompress=", fc)
            self.assertIn("afade=t=in:st=0:d=1.000", fc)
            self.assertIn("afade=t=out:st=1.500:d=1.500", fc)
            self.assertIn("amix=inputs=2:duration=first:dropout_transition=2:normalize=0", fc)
            self.assertIn("alimiter=limit=0.95", fc)
            self.assertIn("[vout]", cmd)
            self.assertIn("[aout]", cmd)

        # 3) Voice WITHOUT ducking
        noduck_opts = BackgroundMusicOptions(
            enabled=True,
            track_id=self.track.id,
            music_volume=0.3,
            ducking_enabled=False,
            fade_in_seconds=0.5,
            fade_out_seconds=0.5,
        )
        fc_noduck = self.render_service.build_audio_filter_complex(
            3.0, True, noduck_opts
        )
        self.assertNotIn("sidechaincompress", fc_noduck)
        self.assertIn("amix=inputs=2:duration=first:dropout_transition=2:normalize=0", fc_noduck)
        self.assertIn("alimiter=limit=0.95", fc_noduck)

        # 4) Silent video (no source audio) + music
        fc_silent = self.render_service.build_audio_filter_complex(
            3.0, False, noduck_opts
        )
        self.assertNotIn("[0:a:0]", fc_silent)
        self.assertNotIn("sidechaincompress", fc_silent)
        self.assertIn("atrim=0:3.000", fc_silent)
        self.assertIn("afade=t=in", fc_silent)
        self.assertIn("alimiter=limit=0.95", fc_silent)

    def test_http_409_gate_blocks_render_and_music_preview_when_unapproved(self) -> None:
        self.fake_translation.ready = False
        music_opts = {
            "enabled": True,
            "track_id": self.track.id,
            "music_volume": 0.25,
            "ducking_enabled": True,
            "ducking_strength": "medium",
            "fade_in_seconds": 1.0,
            "fade_out_seconds": 1.5,
        }
        with patch.object(api, "render_service", self.render_service), patch.object(
            api, "music_service", self.music_service
        ):
            render_status, _ = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/renders",
                    {
                        "source_media_id": str(self.media.id),
                        "aspect_ratio": "16:9",
                        "quality_preset": "preview",
                        "background_music": music_opts,
                    },
                )
            )
            self.assertEqual(render_status, 409)

            preview_status, _ = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{self.project.id}/renders/music-preview",
                    {
                        "source_media_id": str(self.media.id),
                        "start_seconds": 0.0,
                        "duration_seconds": 5.0,
                        "background_music": music_opts,
                    },
                )
            )
            self.assertEqual(preview_status, 409)

    def test_real_ffmpeg_render_with_ducking_and_without_ducking_and_silent_source(self) -> None:
        # 1) Real MP4 render WITH voice + music + ducking
        req_duck = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="16:9",
            quality_preset="preview",
            style_options=SubtitleStyleOptions(box_mode="per_word", strip_punctuation=True),
            background_music=BackgroundMusicOptions(
                enabled=True,
                track_id=self.track.id,
                music_volume=0.25,
                ducking_enabled=True,
                ducking_strength="medium",
                fade_in_seconds=0.5,
                fade_out_seconds=0.5,
            ),
        )
        job_duck = self.render_service.start_render(self.project.id, req_duck)
        done_duck = self._wait_for_render(job_duck.id)
        self.assertEqual(done_duck.status, "completed", msg=done_duck.error)
        out_duck = self.render_service.output_path(self.project.id, job_duck.id)
        probe_duck = _probe_streams(out_duck)
        codecs_duck = {s["codec_type"]: s for s in probe_duck["streams"]}
        self.assertEqual(codecs_duck["video"]["codec_name"], "h264")
        self.assertEqual(codecs_duck["video"]["pix_fmt"], "yuv420p")
        self.assertEqual(codecs_duck["audio"]["codec_name"], "aac")
        duration_duck = float(probe_duck["format"]["duration"])
        self.assertGreaterEqual(duration_duck, 2.5)
        self.assertLessEqual(duration_duck, 3.6)

        # 2) Real MP4 render WITH voice + music WITHOUT ducking
        req_noduck = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="9:16",
            crop_position="center",
            quality_preset="preview",
            background_music=BackgroundMusicOptions(
                enabled=True,
                track_id=self.track.id,
                music_volume=0.20,
                ducking_enabled=False,
                fade_in_seconds=0.5,
                fade_out_seconds=0.5,
            ),
        )
        job_noduck = self.render_service.start_render(self.project.id, req_noduck)
        done_noduck = self._wait_for_render(job_noduck.id)
        self.assertEqual(done_noduck.status, "completed", msg=done_noduck.error)
        out_noduck = self.render_service.output_path(self.project.id, job_noduck.id)
        probe_noduck = _probe_streams(out_noduck)
        codecs_noduck = {s["codec_type"]: s for s in probe_noduck["streams"]}
        self.assertEqual(codecs_noduck["video"]["codec_name"], "h264")
        self.assertEqual(codecs_noduck["audio"]["codec_name"], "aac")

        # 3) Real MP4 render on SILENT (no-audio) video + music enabled
        self.translation.source_media_id = self.silent_media.id
        req_silent = VideoRenderRequest(
            source_media_id=self.silent_media.id,
            aspect_ratio="16:9",
            quality_preset="preview",
            background_music=BackgroundMusicOptions(
                enabled=True,
                track_id=self.track.id,
                music_volume=0.35,
                ducking_enabled=True,
                ducking_strength="strong",
                fade_in_seconds=0.5,
                fade_out_seconds=0.5,
            ),
        )
        job_silent = self.render_service.start_render(self.project.id, req_silent)
        done_silent = self._wait_for_render(job_silent.id)
        self.assertEqual(done_silent.status, "completed", msg=done_silent.error)
        out_silent = self.render_service.output_path(self.project.id, job_silent.id)
        probe_silent = _probe_streams(out_silent)
        codecs_silent = {s["codec_type"]: s for s in probe_silent["streams"]}
        self.assertEqual(codecs_silent["video"]["codec_name"], "h264")
        self.assertEqual(codecs_silent["audio"]["codec_name"], "aac")

        # 4) Real short audio mix preview (.m4a)
        self.translation.source_media_id = self.media.id
        preview_path = self.render_service.render_music_preview(
            self.project.id,
            MusicPreviewRequest(
                source_media_id=self.media.id,
                start_seconds=0.0,
                duration_seconds=3.0,
                background_music=BackgroundMusicOptions(
                    enabled=True,
                    track_id=self.track.id,
                    music_volume=0.25,
                    ducking_enabled=True,
                    ducking_strength="medium",
                    fade_in_seconds=0.5,
                    fade_out_seconds=0.5,
                ),
            ),
        )
        try:
            self.assertTrue(preview_path.is_file())
            probe_prev = _probe_streams(preview_path)
            audio_streams = [s for s in probe_prev["streams"] if s["codec_type"] == "audio"]
            self.assertEqual(len(audio_streams), 1)
            self.assertEqual(audio_streams[0]["codec_name"], "aac")
        finally:
            self.render_service.cleanup_preview(preview_path)
        self.assertFalse(preview_path.parent.exists())

        # Verify source file integrity (non-destructive guarantee)
        self.assertEqual(
            hashlib.sha256(self.source_path.read_bytes()).hexdigest(),
            self.source_sha256,
        )


if __name__ == "__main__":
    unittest.main()
