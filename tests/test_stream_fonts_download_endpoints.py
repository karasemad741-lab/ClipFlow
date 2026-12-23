from __future__ import annotations

import asyncio
import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from backend import api
from backend.file_manager import SourceFileManager
from backend.project_manager import ProjectManager
from backend.services.downloader_service import YouTubeDownloader
from backend.services.metadata_service import resolve_ffmpeg, resolve_ffprobe
from backend.services.music_service import MusicService
from backend.services.subtitle_service import FONTS_DIR, FontNotFoundError, SubtitleService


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


async def _asgi_request(
    method: str,
    path: str,
    *,
    headers: list[tuple[bytes, bytes]] | None = None,
    json_body: dict | None = None,
) -> tuple[int, dict[str, str], bytes]:
    body = json.dumps(json_body).encode("utf-8") if json_body is not None else b""
    req_headers: list[tuple[bytes, bytes]] = [(b"host", b"clipflow.test")]
    if json_body is not None:
        req_headers.append((b"content-type", b"application/json"))
        req_headers.append((b"content-length", str(len(body)).encode("ascii")))
    if headers:
        req_headers.extend(headers)

    request_messages = [{"type": "http.request", "body": body, "more_body": False}]
    response_messages: list[dict] = []
    disconnected = asyncio.Event()

    async def receive() -> dict:
        if request_messages:
            return request_messages.pop(0)
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict) -> None:
        response_messages.append(message)
        if message["type"] == "http.response.body" and not message.get("more_body", False):
            disconnected.set()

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
            "headers": req_headers,
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8765),
        },
        receive,
        send,
    )
    start = next(m for m in response_messages if m["type"] == "http.response.start")
    resp_headers = {
        k.decode("latin1").lower(): v.decode("latin1")
        for k, v in start.get("headers", [])
    }
    raw = b"".join(
        m.get("body", b"") for m in response_messages if m["type"] == "http.response.body"
    )
    return start["status"], resp_headers, raw


def _create_sample_mp4(target: Path, duration: float = 1.5) -> None:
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


def _create_sample_mp3(target: Path, duration: float = 1.5) -> None:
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
            "128k",
            str(target),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr)


class StreamFontsDownloadEndpointsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.projects_dir = self.root / "Projects"
        self.downloads_dir = self.root / "Downloads"
        self.music_dir = self.root / "Music"
        self.projects_dir.mkdir(parents=True, exist_ok=True)
        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        self.music_dir.mkdir(parents=True, exist_ok=True)
        self.project_manager = ProjectManager(self.projects_dir, self.root / "clipflow.db")
        self.file_manager = SourceFileManager(self.project_manager)
        self.music_service = MusicService(music_directory=self.music_dir)
        self.fake_node = self.root / "node.exe"
        self.fake_node.write_text("", encoding="utf-8")
        self.ffmpeg = resolve_ffmpeg()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def _wait_download_done(self, downloader: YouTubeDownloader, job_id) -> object:
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            job = downloader.get_job(job_id)
            if job.status in {"completed", "failed"}:
                return job
            time.sleep(0.05)
        self.fail("Download job timed out")

    # ---------- 1. Source Media Stream Endpoint ----------

    def test_stream_source_media_full_and_range_206(self) -> None:
        project = self.project_manager.create_project("Stream Project")
        sample = self.root / "clip.mp4"
        _create_sample_mp4(sample)
        expected_bytes = sample.read_bytes()
        with sample.open("rb") as handle:
            updated = self.file_manager.import_video(project.id, "clip.mp4", handle)
        media = updated.source_media[0]

        with patch.object(api, "project_manager", self.project_manager):
            status_full, headers_full, body_full = asyncio.run(
                _asgi_request(
                    "GET",
                    f"/api/projects/{project.id}/source-media/{media.id}/stream",
                )
            )
            self.assertEqual(status_full, 200)
            self.assertEqual(headers_full.get("content-type"), "video/mp4")
            self.assertEqual(body_full, expected_bytes)

            status_rng, headers_rng, body_rng = asyncio.run(
                _asgi_request(
                    "GET",
                    f"/api/projects/{project.id}/source-media/{media.id}/stream",
                    headers=[(b"range", b"bytes=0-1023")],
                )
            )
            self.assertEqual(status_rng, 206)
            self.assertIn("content-range", headers_rng)
            self.assertEqual(len(body_rng), 1024)
            self.assertEqual(body_rng, expected_bytes[:1024])

            status_404, _, _ = asyncio.run(
                _asgi_request(
                    "GET",
                    f"/api/projects/{project.id}/source-media/{uuid4()}/stream",
                )
            )
            self.assertEqual(status_404, 404)

    def test_stream_source_media_rejects_missing_or_tampered_path(self) -> None:
        project = self.project_manager.create_project("Tampered Stream")
        sample = self.root / "clip.mp4"
        _create_sample_mp4(sample)
        with sample.open("rb") as handle:
            updated = self.file_manager.import_video(project.id, "clip.mp4", handle)
        media = updated.source_media[0]
        source_dir = self.project_manager.source_directory_for(project.id)

        # Missing file on disk -> 404
        stored_file = source_dir / Path(media.stored_path).name
        stored_file.unlink()
        with patch.object(api, "project_manager", self.project_manager):
            status_missing, _, _ = asyncio.run(
                _asgi_request(
                    "GET",
                    f"/api/projects/{project.id}/source-media/{media.id}/stream",
                )
            )
            self.assertEqual(status_missing, 404)

        # Tamper stored_path in project.json to attempt traversal -> rejected (>= 400, never 200)
        proj_json = source_dir.parent / "project.json"
        data = json.loads(proj_json.read_text(encoding="utf-8"))
        data["source_media"][0]["stored_path"] = "source/../../outside.mp4"
        proj_json.write_text(json.dumps(data), encoding="utf-8")

        with patch.object(api, "project_manager", self.project_manager):
            status_code, _, body = asyncio.run(
                _asgi_request(
                    "GET",
                    f"/api/projects/{project.id}/source-media/{media.id}/stream",
                )
            )
            self.assertIn(status_code, {404, 500})
            self.assertNotIn(b"ftyp", body)

    # ---------- 2. Font File Serving Endpoint ----------

    def test_font_file_endpoint_valid_and_security_rejections(self) -> None:
        cairo_path = FONTS_DIR / "Cairo-Regular.ttf"
        self.assertTrue(cairo_path.is_file(), "Cairo-Regular.ttf must exist in fonts/")

        status_ok, headers_ok, body_ok = asyncio.run(
            _asgi_request("GET", "/api/fonts/files/Cairo-Regular.ttf")
        )
        self.assertEqual(status_ok, 200)
        self.assertEqual(headers_ok.get("content-type"), "font/ttf")
        self.assertIn("max-age=", headers_ok.get("cache-control", ""))
        self.assertEqual(body_ok[:4], cairo_path.read_bytes()[:4])

        for bad_path in [
            "/api/fonts/files/OFL.txt",
            "/api/fonts/files/NonExistentFont.ttf",
            "/api/fonts/files/..%2Fconfig.py",
            "/api/fonts/files/..%5Cconfig.py",
            "/api/fonts/files/.hidden.ttf",
        ]:
            status_bad, _, _ = asyncio.run(_asgi_request("GET", bad_path))
            self.assertEqual(status_bad, 404, f"Expected 404 for {bad_path}, got {status_bad}")

    def test_resolve_font_file_rejects_traversal_and_non_font_extensions(self) -> None:
        fake_fonts = self.root / "fonts"
        fake_fonts.mkdir(parents=True, exist_ok=True)
        (fake_fonts / "Valid.otf").write_bytes(b"OTTOdummy")
        (fake_fonts / "notes.txt").write_text("secret", encoding="utf-8")
        (self.root / "outside.ttf").write_bytes(b"secret")

        resolved, mime = SubtitleService.resolve_font_file("Valid.otf", fonts_directory=fake_fonts)
        self.assertEqual(resolved.name, "Valid.otf")
        self.assertEqual(mime, "font/otf")

        for bad_name in ["notes.txt", "../outside.ttf", "..\\outside.ttf", "sub/Valid.otf", ".Valid.otf", ""]:
            with self.assertRaises(FontNotFoundError):
                SubtitleService.resolve_font_file(bad_name, fonts_directory=fake_fonts)

    # ---------- 3. YouTube Downloader Direct File Endpoint & save_to_library ----------

    def test_download_file_endpoint_standalone_mp4_mp3_and_library_mp3(self) -> None:
        # 3a. Standalone MP4 (project_id=None) -> downloadable via /api/downloads/{id}/file
        mp4_file = self.downloads_dir / "yt_standalone.mp4"
        _create_sample_mp4(mp4_file)

        def fake_popen_mp4(command, **kwargs):
            return _FakeProcess(["[download] 100.0% of 1.0MiB", str(mp4_file)], return_code=0)

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen_mp4,
            music_service=self.music_service,
            source_file_manager=self.file_manager,
        )
        with patch.object(api, "youtube_downloader", downloader):
            job_mp4 = downloader.start_download(
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                mode="video",
                project_id=None,
            )
            done_mp4 = self._wait_download_done(downloader, job_mp4.id)
            self.assertEqual(done_mp4.status, "completed")
            self.assertIsNone(done_mp4.imported_media_id)

            st, hdrs, body = asyncio.run(_asgi_request("GET", f"/api/downloads/{job_mp4.id}/file"))
            self.assertEqual(st, 200)
            self.assertEqual(hdrs.get("content-type"), "video/mp4")
            self.assertIn("attachment", hdrs.get("content-disposition", "").lower())
            self.assertEqual(body, mp4_file.read_bytes())

        # 3b. Standalone MP3 (mode="audio_mp3", save_to_library=False) -> NOT added to music library
        mp3_pc = self.downloads_dir / "yt_pc_only.mp3"
        _create_sample_mp3(mp3_pc)

        def fake_popen_mp3_pc(command, **kwargs):
            return _FakeProcess(["[download] 100.0% of 0.5MiB", str(mp3_pc)], return_code=0)

        downloader_pc = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen_mp3_pc,
            music_service=self.music_service,
            source_file_manager=self.file_manager,
        )
        with patch.object(api, "youtube_downloader", downloader_pc):
            job_pc = downloader_pc.start_download(
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                mode="audio_mp3",
                save_to_library=False,
            )
            done_pc = self._wait_download_done(downloader_pc, job_pc.id)
            self.assertEqual(done_pc.status, "completed")
            self.assertIsNone(done_pc.music_track_id)
            self.assertEqual(self.music_service.list_tracks(), [])

            st, hdrs, body = asyncio.run(_asgi_request("GET", f"/api/downloads/{job_pc.id}/file"))
            self.assertEqual(st, 200)
            self.assertEqual(hdrs.get("content-type"), "audio/mpeg")
            self.assertIn("attachment", hdrs.get("content-disposition", "").lower())
            self.assertEqual(body, mp3_pc.read_bytes())

        # 3c. Library MP3 (mode="audio_mp3", save_to_library=True) -> added to library AND downloadable
        mp3_lib = self.downloads_dir / "yt_music_lib.mp3"
        _create_sample_mp3(mp3_lib)
        mp3_lib_bytes = mp3_lib.read_bytes()

        def fake_popen_mp3_lib(command, **kwargs):
            return _FakeProcess(["[download] 100.0% of 0.5MiB", str(mp3_lib)], return_code=0)

        downloader_lib = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen_mp3_lib,
            music_service=self.music_service,
            source_file_manager=self.file_manager,
        )
        with patch.object(api, "youtube_downloader", downloader_lib):
            job_lib = downloader_lib.start_download(
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                mode="audio_mp3",
                save_to_library=True,
            )
            done_lib = self._wait_download_done(downloader_lib, job_lib.id)
            self.assertEqual(done_lib.status, "completed")
            self.assertIsNotNone(done_lib.music_track_id)
            self.assertEqual(len(self.music_service.list_tracks()), 1)

            st, hdrs, body = asyncio.run(_asgi_request("GET", f"/api/downloads/{job_lib.id}/file"))
            self.assertEqual(st, 200)
            self.assertEqual(hdrs.get("content-type"), "audio/mpeg")
            self.assertIn("attachment", hdrs.get("content-disposition", "").lower())
            self.assertEqual(body, mp3_lib_bytes)

    def test_download_file_endpoint_409_in_progress_and_404_traversal(self) -> None:
        mp4_file = self.downloads_dir / "yt_tamper.mp4"
        _create_sample_mp4(mp4_file)

        def fake_popen(command, **kwargs):
            return _FakeProcess(["[download] 100.0% of 1.0MiB", str(mp4_file)], return_code=0)

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=self.fake_node,
            ffmpeg_path=self.ffmpeg,
            popen_factory=fake_popen,
            music_service=self.music_service,
            source_file_manager=self.file_manager,
        )
        with patch.object(api, "youtube_downloader", downloader):
            # Unknown job -> 404
            st_missing, _, _ = asyncio.run(_asgi_request("GET", f"/api/downloads/{uuid4()}/file"))
            self.assertEqual(st_missing, 404)

            job = downloader.start_download("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
            self._wait_download_done(downloader, job.id)

            # Simulate still-downloading state -> 409
            downloader._update_job(str(job.id), status="downloading", progress=40.0)
            st_busy, _, _ = asyncio.run(_asgi_request("GET", f"/api/downloads/{job.id}/file"))
            self.assertEqual(st_busy, 409)

            # Simulate tampered path traversal in filename -> 404
            downloader._update_job(str(job.id), status="completed", progress=100.0, filename="../secret.mp4")
            st_trav, _, _ = asyncio.run(_asgi_request("GET", f"/api/downloads/{job.id}/file"))
            self.assertEqual(st_trav, 404)


if __name__ == "__main__":
    unittest.main()
