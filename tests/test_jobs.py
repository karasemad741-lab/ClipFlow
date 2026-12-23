import hashlib
import io
import subprocess
import tempfile
import time
from collections.abc import Iterable
import unittest
from pathlib import Path

from backend.file_manager import SourceFileManager, UnsupportedVideoFormatError, VideoImportError
from backend.project_manager import ProjectManager
from backend.services.downloader_service import (
    InvalidDownloadUrlError,
    YouTubeDownloader,
)
from backend.services.metadata_service import VideoAnalysisError, resolve_ffmpeg


class VideoImportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.projects_dir = self.root / "Projects"
        self.manager = ProjectManager(self.projects_dir, self.root / "clipflow.db")
        self.project = self.manager.create_project("Video test")
        self.file_manager = SourceFileManager(self.manager)
        try:
            self.ffmpeg = resolve_ffmpeg()
        except VideoAnalysisError as exc:
            self.skipTest(str(exc))
        self.mp4 = self.root / "fixture.mp4"
        self.mov = self.root / "fixture.mov"
        for path in (self.mp4, self.mov):
            result = subprocess.run(
                [
                    str(self.ffmpeg),
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=black:s=64x64:r=10",
                    "-t",
                    "0.6",
                    "-an",
                    "-c:v",
                    "mpeg4",
                    str(path),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if result.returncode != 0:
                self.skipTest(f"FFmpeg non ha creato il video di test: {result.stderr}")

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_mp4_and_mov_are_analyzed_and_original_bytes_remain_unchanged(self) -> None:
        for video_path in (self.mp4, self.mov):
            original_hash = hashlib.sha256(video_path.read_bytes()).hexdigest()
            with video_path.open("rb") as source:
                project = self.file_manager.import_video(
                    self.project.id,
                    video_path.name,
                    source,
                )

            media = project.source_media[-1]
            stored_path = self.projects_dir / "Video test" / Path(media.stored_path)
            self.assertEqual(hashlib.sha256(video_path.read_bytes()).hexdigest(), original_hash)
            self.assertEqual(hashlib.sha256(stored_path.read_bytes()).hexdigest(), original_hash)
            self.assertEqual(media.sha256, original_hash)
            self.assertEqual(media.width, 64)
            self.assertEqual(media.height, 64)
            self.assertGreater(media.duration_seconds, 0)
            self.assertGreater(media.fps or 0, 0)

    def test_rejects_unsupported_and_invalid_video_without_partial_files(self) -> None:
        source_dir = self.projects_dir / "Video test" / "source"
        with self.assertRaises(UnsupportedVideoFormatError):
            self.file_manager.import_video(self.project.id, "clip.avi", io.BytesIO(b"video"))
        with self.assertRaises(VideoImportError):
            self.file_manager.import_video(
                self.project.id,
                "broken.mp4",
                io.BytesIO(b"not an mp4"),
            )
        self.assertEqual(list(source_dir.iterdir()), [])
        self.assertEqual(self.manager.open_project(self.project.id).source_media, [])


class FakeProcess:
    def __init__(self, output: str | Iterable[str], return_code: int) -> None:
        self.stdout = io.StringIO(output) if isinstance(output, str) else output
        self.returncode = return_code

    def wait(self, timeout: float | None = None) -> int:
        return self.returncode

    def poll(self) -> int:
        return self.returncode

    def terminate(self) -> None:
        self.returncode = -1

    def kill(self) -> None:
        self.returncode = -9


class YouTubeDownloaderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.downloads_dir = Path(self.temporary_directory.name) / "Downloads"

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_accepts_youtube_https_url_without_authorization_and_rejects_other_hosts(self) -> None:
        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=Path(r"C:\Program Files\nodejs\node.exe"),
            ffmpeg_path=Path(r"C:\ffmpeg\bin\ffmpeg.exe"),
        )
        downloader._validate_url("https://www.youtube.com/watch?v=sample")
        with self.assertRaises(InvalidDownloadUrlError):
            downloader._validate_url("https://youtube.com.example.org/video")

    def test_runs_yt_dlp_with_argument_list_and_reports_progress(self) -> None:
        output_file = self.downloads_dir / "Video [sample].mp4"
        output_file.parent.mkdir(parents=True)
        output_file.write_bytes(b"download")
        calls: list[tuple[list[str], dict[str, object]]] = []

        def fake_popen(args: list[str], **kwargs: object) -> FakeProcess:
            calls.append((args, kwargs))
            def progress_output() -> Iterable[str]:
                yield "[download] 42.0% of 1.00MiB at 1.00MiB/s\n"
                time.sleep(0.08)
                yield f"{output_file}\n"

            class DelayedOutput:
                def __iter__(self) -> Iterable[str]:
                    return iter(progress_output())

                def close(self) -> None:
                    return None

            return FakeProcess(DelayedOutput(), 0)

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=Path(r"C:\Program Files\nodejs\node.exe"),
            ffmpeg_path=Path(r"C:\ffmpeg\bin\ffmpeg.exe"),
            python_executable="python.exe",
            popen_factory=fake_popen,
        )
        job = downloader.start_download("https://youtu.be/sample")
        result = job
        observed_progress: set[float] = set()
        for _ in range(200):
            result = downloader.get_job(job.id)
            observed_progress.add(result.progress)
            if result.status in {"completed", "failed"}:
                break
            time.sleep(0.01)

        self.assertEqual(result.status, "completed")
        self.assertEqual(result.progress, 100)
        self.assertIn(42, observed_progress)
        self.assertEqual(result.filename, output_file.name)
        args, kwargs = calls[0]
        self.assertEqual(args[:3], ["python.exe", "-m", "yt_dlp"])
        self.assertIn("--no-overwrites", args)
        self.assertIn("--no-playlist", args)
        format_index = args.index("--format")
        self.assertEqual(
            args[format_index + 1],
            "bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b",
        )
        merge_index = args.index("--merge-output-format")
        self.assertEqual(args[merge_index + 1], "mp4")
        self.assertIn("node:C:\\Program Files\\nodejs\\node.exe", args)
        self.assertIn("--ffmpeg-location", args)
        self.assertFalse(kwargs["shell"])
        self.assertIs(kwargs["stdout"], subprocess.PIPE)

    def test_failed_download_reports_error_without_echoing_url(self) -> None:
        def fake_popen(args: list[str], **kwargs: object) -> FakeProcess:
            return FakeProcess(
                "ERROR: request failed https://youtu.be/private-token\n",
                1,
            )

        downloader = YouTubeDownloader(
            downloads_dir=self.downloads_dir,
            node_path=Path(r"C:\Program Files\nodejs\node.exe"),
            ffmpeg_path=Path(r"C:\ffmpeg\bin\ffmpeg.exe"),
            popen_factory=fake_popen,
        )
        job = downloader.start_download("https://youtu.be/sample")
        for _ in range(200):
            result = downloader.get_job(job.id)
            if result.status in {"completed", "failed"}:
                break
            time.sleep(0.01)

        self.assertEqual(result.status, "failed")
        self.assertNotIn("private-token", result.error or "")


if __name__ == "__main__":
    unittest.main()
