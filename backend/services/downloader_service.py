from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from pydantic import BaseModel, Field

from backend.models import compute_job_timing
from backend.services.metadata_service import VideoAnalysisError, resolve_ffmpeg
from config import resolve_workspace_paths

if TYPE_CHECKING:
    from backend.file_manager import SourceFileManager
    from backend.services.music_service import MusicService


ROOT_DIR = Path(__file__).resolve().parents[2]
DOWNLOADS_DIR = ROOT_DIR / "data" / "Downloads"
NODE_CANDIDATES = (Path(r"C:\Program Files\nodejs\node.exe"),)
YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
}
PROGRESS_PATTERN = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")
URL_PATTERN = re.compile(r"https?://\S+", re.IGNORECASE)


class InvalidDownloadUrlError(Exception):
    pass


class DownloadPrerequisiteError(Exception):
    pass


class DownloadNotFoundError(Exception):
    pass


class DownloadFileNotReadyError(Exception):
    pass


class DownloadJob(BaseModel):
    id: UUID
    mode: Literal["video", "audio_mp3"] = "video"
    project_id: UUID | None = None
    status: Literal["queued", "downloading", "completed", "failed"]
    progress: float = Field(ge=0, le=100)
    message: str
    filename: str | None = None
    imported_media_id: UUID | None = None
    music_track_id: str | None = None
    elapsed_seconds: float | None = None
    eta_seconds: int | None = None
    error: str | None = None
    created_at: datetime
    updated_at: datetime


class YouTubeDownloader:
    def __init__(
        self,
        downloads_dir: Path | None = None,
        node_path: Path | None = None,
        ffmpeg_path: Path | None = None,
        python_executable: str = sys.executable,
        popen_factory=subprocess.Popen,
        source_file_manager: SourceFileManager | None = None,
        music_service: MusicService | None = None,
    ) -> None:
        self.downloads_dir = (
            Path(downloads_dir)
            if downloads_dir is not None
            else resolve_workspace_paths().downloads_dir
        )
        self.node_path = Path(node_path) if node_path else self._resolve_executable(
            "node", NODE_CANDIDATES
        )
        try:
            self.ffmpeg_path = Path(ffmpeg_path) if ffmpeg_path else resolve_ffmpeg()
        except VideoAnalysisError:
            self.ffmpeg_path = None
        self.python_executable = python_executable
        self.popen_factory = popen_factory
        self.source_file_manager = source_file_manager
        self.music_service = music_service
        self._jobs: dict[str, DownloadJob] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._processes: dict[str, subprocess.Popen[str]] = {}
        self._lock = threading.Lock()

    def start_download(
        self,
        url: str,
        mode: Literal["video", "audio_mp3"] = "video",
        project_id: UUID | None = None,
        save_to_library: bool = True,
    ) -> DownloadJob:
        self._validate_url(url)
        if self.node_path is None:
            raise DownloadPrerequisiteError(
                "Per YouTube è necessario un runtime JavaScript supportato; Node.js non è disponibile."
            )
        if self.ffmpeg_path is None:
            raise DownloadPrerequisiteError("FFmpeg non è disponibile per completare il download.")
        if mode == "audio_mp3" and save_to_library and self.music_service is None:
            raise DownloadPrerequisiteError("La libreria musicale non è disponibile per importare l'MP3.")
        if mode == "video" and project_id is not None and self.source_file_manager is not None:
            # Verify project exists upfront before starting yt-dlp
            self.source_file_manager.project_manager.open_project(project_id)

        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        job_id = uuid4()
        now = datetime.now(timezone.utc)
        job = DownloadJob(
            id=job_id,
            mode=mode,
            project_id=project_id if mode == "video" else None,
            status="queued",
            progress=0,
            message="Download audio MP3 in coda." if mode == "audio_mp3" else "Download in coda.",
            created_at=now,
            updated_at=now,
        )
        if mode == "audio_mp3":
            command = [
                self.python_executable,
                "-m",
                "yt_dlp",
                "--newline",
                "--progress",
                "--no-playlist",
                "--no-overwrites",
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "192K",
                "--js-runtimes",
                f"node:{self.node_path}",
                "--ffmpeg-location",
                str(self.ffmpeg_path),
                "--paths",
                str(self.downloads_dir),
                "--output",
                "%(title)s [%(id)s].%(ext)s",
                "--print",
                "after_move:filepath",
                url,
            ]
        else:
            command = [
                self.python_executable,
                "-m",
                "yt_dlp",
                "--newline",
                "--progress",
                "--no-playlist",
                "--no-overwrites",
                "--format",
                "bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b",
                "--merge-output-format",
                "mp4",
                "--js-runtimes",
                f"node:{self.node_path}",
                "--ffmpeg-location",
                str(self.ffmpeg_path),
                "--paths",
                str(self.downloads_dir),
                "--output",
                "%(title)s [%(id)s].%(ext)s",
                "--print",
                "after_move:filepath",
                url,
            ]
        environment = os.environ.copy()
        binary_directories = [
            str(self.node_path.parent),
            str(self.ffmpeg_path.parent),
        ]
        environment["PATH"] = os.pathsep.join(
            [*binary_directories, environment.get("PATH", "")]
        )

        job_key = str(job_id)
        with self._lock:
            self._jobs[job_key] = job
            thread = threading.Thread(
                target=self._run_download,
                args=(job_key, command, environment, mode, project_id, save_to_library),
                name=f"yt-dlp-{job_key}",
                daemon=True,
            )
            self._threads[job_key] = thread
            thread.start()
        return job.model_copy()

    def get_job(self, job_id: UUID | str) -> DownloadJob:
        try:
            job_key = str(UUID(str(job_id)))
        except ValueError as exc:
            raise DownloadNotFoundError("Download non trovato.") from exc
        with self._lock:
            job = self._jobs.get(job_key)
            if job is None:
                raise DownloadNotFoundError("Download non trovato.")
            return job.model_copy()

    def shutdown(self) -> None:
        with self._lock:
            processes = list(self._processes.values())
        for process in processes:
            if process.poll() is None:
                process.terminate()
        for process in processes:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    def resolve_download_file(self, job_id: UUID | str) -> tuple[Path, str, str]:
        job = self.get_job(job_id)
        if job.status != "completed":
            raise DownloadFileNotReadyError("Il file scaricato non è ancora pronto.")

        # Case 1: MP3 registered in music library
        if job.mode == "audio_mp3" and job.music_track_id and self.music_service is not None:
            try:
                track, track_path = self.music_service.resolve_track_path(job.music_track_id)
            except Exception as exc:
                raise DownloadNotFoundError("File audio scaricato non trovato.") from exc
            download_name = Path(track.original_name or track.filename).name
            if not download_name.lower().endswith(".mp3"):
                download_name = f"{Path(download_name).stem}.mp3"
            return track_path, download_name, "audio/mpeg"

        # Case 2: Video auto-imported into project source/
        if (
            job.mode == "video"
            and job.project_id is not None
            and job.imported_media_id is not None
            and self.source_file_manager is not None
        ):
            try:
                project = self.source_file_manager.project_manager.open_project(job.project_id)
                media = next((m for m in project.source_media if m.id == job.imported_media_id), None)
                if media is not None:
                    source_dir = self.source_file_manager.project_manager.source_directory_for(project.id)
                    stored_name = Path(media.stored_path).name
                    candidate = source_dir / stored_name
                    if (
                        not candidate.is_symlink()
                        and candidate.is_file()
                        and candidate.resolve().parent == source_dir.resolve()
                    ):
                        media_type = "video/quicktime" if candidate.suffix.lower() == ".mov" else "video/mp4"
                        return candidate, Path(media.filename).name, media_type
            except Exception:
                pass

        # Case 3: Standalone file stored directly in downloads_dir
        raw_name = (job.filename or "").strip()
        if (
            not raw_name
            or raw_name.startswith(".")
            or "/" in raw_name
            or "\\" in raw_name
            or ":" in raw_name
            or ".." in raw_name
            or Path(raw_name).name != raw_name
        ):
            raise DownloadNotFoundError("Percorso del file scaricato non valido.")
        downloads_root = self.downloads_dir.resolve()
        candidate = self.downloads_dir / raw_name
        if (
            candidate.is_symlink()
            or not candidate.is_file()
            or candidate.resolve().parent != downloads_root
        ):
            raise DownloadNotFoundError("File scaricato non disponibile.")
        ext = candidate.suffix.lower()
        media_type = {
            ".mp3": "audio/mpeg",
            ".m4a": "audio/mp4",
            ".mov": "video/quicktime",
            ".webm": "video/webm",
        }.get(ext, "video/mp4")
        return candidate, candidate.name, media_type

    def _run_download(
        self,
        job_id: str,
        command: list[str],
        environment: dict[str, str],
        mode: Literal["video", "audio_mp3"] = "video",
        project_id: UUID | None = None,
        save_to_library: bool = True,
    ) -> None:
        self._update_job(
            job_id,
            status="downloading",
            message=(
                "Estrazione audio MP3 da YouTube…"
                if mode == "audio_mp3"
                else "Avvio download YouTube."
            ),
        )
        try:
            process = self.popen_factory(
                command,
                cwd=ROOT_DIR,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=environment,
                shell=False,
            )
        except OSError:
            self._update_job(
                job_id,
                status="failed",
                message="Impossibile avviare yt-dlp.",
                error="Verifica l'installazione di yt-dlp nel virtual environment.",
            )
            return

        with self._lock:
            self._processes[job_id] = process

        last_error: str | None = None
        downloaded_file: Path | None = None
        try:
            if process.stdout is not None:
                for line in process.stdout:
                    output = line.strip()
                    progress_match = PROGRESS_PATTERN.search(output)
                    if progress_match:
                        progress = min(100.0, max(0.0, float(progress_match.group(1))))
                        self._update_job(
                            job_id,
                            progress=progress,
                            message=f"Scaricamento: {progress:.1f}%.",
                        )
                    if output.startswith("ERROR:"):
                        last_error = URL_PATTERN.sub("[URL]", output)[:500]
                    candidate = Path(output)
                    if candidate.is_file() and candidate.resolve().parent == self.downloads_dir.resolve():
                        downloaded_file = candidate
            return_code = process.wait()
        except OSError:
            process.terminate()
            process.wait()
            self._update_job(
                job_id,
                status="failed",
                message="Errore durante la lettura dell'avanzamento yt-dlp.",
                error="Il processo di download si è interrotto in modo inatteso.",
            )
            return
        finally:
            if process.stdout is not None:
                process.stdout.close()
            with self._lock:
                self._processes.pop(job_id, None)

        if return_code != 0:
            self._update_job(
                job_id,
                status="failed",
                message="Download non riuscito.",
                error=last_error or f"yt-dlp si è chiuso con codice {return_code}.",
            )
            return
        if downloaded_file is None:
            self._update_job(
                job_id,
                status="failed",
                message="Download terminato senza un file finale verificabile.",
                error="yt-dlp non ha restituito un percorso file valido.",
            )
            return

        if mode == "audio_mp3" and save_to_library:
            if self.music_service is None:
                self._update_job(
                    job_id,
                    status="failed",
                    message="Servizio libreria musicale non disponibile.",
                    error="Impossibile registrare la traccia MP3 scaricata.",
                )
                return
            self._update_job(
                job_id,
                progress=99,
                message="Importazione MP3 nella libreria musicale…",
            )
            try:
                with downloaded_file.open("rb") as audio_stream:
                    track = self.music_service.upload_track(downloaded_file.name, audio_stream)
            except Exception as exc:
                self._update_job(
                    job_id,
                    status="failed",
                    message="Importazione MP3 nella libreria musicale non riuscita.",
                    error=str(exc),
                )
                return
            finally:
                if downloaded_file.is_file() and not downloaded_file.is_symlink():
                    try:
                        downloaded_file.unlink()
                    except OSError:
                        pass
            self._update_job(
                job_id,
                status="completed",
                progress=100,
                message="Musica MP3 aggiunta alla libreria.",
                filename=track.filename,
                music_track_id=track.id,
                error=None,
            )
            return

        if project_id is not None and self.source_file_manager is not None:
            self._update_job(
                job_id,
                progress=99,
                message="Importazione video nel progetto…",
            )
            try:
                before_ids = {
                    media.id
                    for media in self.source_file_manager.project_manager.open_project(project_id).source_media
                }
                with downloaded_file.open("rb") as video_stream:
                    updated_project = self.source_file_manager.import_video(
                        project_id,
                        downloaded_file.name,
                        video_stream,
                    )
                added = [m for m in updated_project.source_media if m.id not in before_ids]
                imported_media_id = (
                    added[-1].id
                    if added
                    else (updated_project.source_media[-1].id if updated_project.source_media else None)
                )
            except Exception as exc:
                self._update_job(
                    job_id,
                    status="failed",
                    message="Importazione del video scaricato nel progetto non riuscita.",
                    error=str(exc),
                )
                return
            finally:
                if downloaded_file.is_file() and not downloaded_file.is_symlink():
                    try:
                        downloaded_file.unlink()
                    except OSError:
                        pass
            self._update_job(
                job_id,
                status="completed",
                progress=100,
                message="Video scaricato e importato nel progetto.",
                filename=downloaded_file.name,
                imported_media_id=imported_media_id,
                error=None,
            )
            return

        self._update_job(
            job_id,
            status="completed",
            progress=100,
            message="Download completato.",
            filename=downloaded_file.name,
            error=None,
        )

    def _update_job(self, job_id: str, **updates: object) -> None:
        with self._lock:
            job = self._jobs[job_id]
            now = datetime.now(timezone.utc)
            next_progress = float(updates.get("progress", job.progress))
            next_status = str(updates.get("status", job.status))
            elapsed, eta = compute_job_timing(job.created_at, next_progress, now)
            if next_status in {"completed", "failed"}:
                eta = None
            self._jobs[job_id] = job.model_copy(
                update={
                    **updates,
                    "elapsed_seconds": elapsed,
                    "eta_seconds": eta,
                    "updated_at": now,
                }
            )

    @staticmethod
    def _validate_url(url: str) -> None:
        if not url or len(url) > 2048 or any(ord(character) < 32 for character in url):
            raise InvalidDownloadUrlError("Inserisci un URL YouTube valido.")
        try:
            parsed_url = urlsplit(url)
            hostname = parsed_url.hostname.lower() if parsed_url.hostname else ""
            parsed_url.port
        except ValueError as exc:
            raise InvalidDownloadUrlError("Inserisci un URL YouTube valido.") from exc
        if (
            parsed_url.scheme != "https"
            or hostname not in YOUTUBE_HOSTS
            or parsed_url.username is not None
            or parsed_url.password is not None
            or parsed_url.port is not None
        ):
            raise InvalidDownloadUrlError("Sono accettati solo URL HTTPS di YouTube.")

    @staticmethod
    def _resolve_executable(name: str, candidates: tuple[Path, ...]) -> Path | None:
        found = shutil.which(name)
        if found:
            return Path(found)
        return next((candidate for candidate in candidates if candidate.is_file()), None)
