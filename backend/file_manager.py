from __future__ import annotations

import errno
import hashlib
import os
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import BinaryIO
from uuid import UUID, uuid4

from backend.models import ProjectDocument, SourceMedia
from backend.project_manager import CLEAN_MEDIA_DIR, ProjectManager
from backend.services.metadata_service import (
    MetadataService,
    SUPPORTED_VIDEO_EXTENSIONS,
    VideoAnalysisError,
    resolve_ffmpeg,
)

_CLEAN_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


class VideoImportError(Exception):
    pass


class UnsupportedVideoFormatError(Exception):
    pass


class SourceFileManager:
    def __init__(
        self,
        project_manager: ProjectManager,
        metadata_service: MetadataService | None = None,
    ) -> None:
        self.project_manager = project_manager
        self.metadata_service = metadata_service or MetadataService()

    def import_video(
        self,
        project_id: UUID | str,
        filename: str | None,
        source: BinaryIO,
    ) -> ProjectDocument:
        safe_filename = self._validate_filename(filename)
        extension = PurePosixPath(safe_filename).suffix.lower()
        source_dir = self.project_manager.source_directory_for(project_id)
        media_id = uuid4()
        is_clean_dir = source_dir.name == CLEAN_MEDIA_DIR
        if is_clean_dir:
            destination_name = self._clean_destination_name(source_dir, safe_filename, extension)
            stored_relative_path = f"{CLEAN_MEDIA_DIR}/{destination_name}"
        else:
            destination_name = f"{media_id.hex}{extension}"
            stored_relative_path = f"source/{destination_name}"
        destination_path = source_dir / destination_name
        temporary_path = source_dir / f".{media_id.hex}.partial{extension}"
        digest = hashlib.sha256()
        size_bytes = 0

        try:
            with temporary_path.open("xb") as destination:
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    if not isinstance(chunk, bytes):
                        raise VideoImportError("Il contenuto caricato non è un file binario valido.")
                    if shutil.disk_usage(source_dir).free < len(chunk):
                        raise OSError("Spazio insufficiente per importare il video.")
                    destination.write(chunk)
                    digest.update(chunk)
                    size_bytes += len(chunk)
                destination.flush()
                os.fsync(destination.fileno())

            if size_bytes == 0:
                raise VideoImportError("Il file video è vuoto.")
            metadata = self.metadata_service.analyze(temporary_path)
            self._verify_video_decodable(temporary_path)
            media = SourceMedia(
                id=media_id,
                filename=safe_filename,
                stored_path=stored_relative_path,
                sha256=digest.hexdigest(),
                size_bytes=size_bytes,
                imported_at=datetime.now(timezone.utc),
                duration_seconds=metadata.duration_seconds,
                width=metadata.width,
                height=metadata.height,
                fps=metadata.fps,
                video_codec=metadata.video_codec,
                audio_codec=metadata.audio_codec,
                format_name=metadata.format_name,
            )
            os.rename(temporary_path, destination_path)
            registered = False
            try:
                project = self.project_manager.register_source_media(project_id, media)
                registered = True
                return project
            finally:
                if not registered and destination_path.exists():
                    destination_path.unlink()
        except VideoAnalysisError as exc:
            raise VideoImportError(str(exc)) from exc
        except OSError as exc:
            if exc.errno == errno.ENOSPC:
                raise VideoImportError("Spazio insufficiente per importare il video.") from exc
            raise VideoImportError("Impossibile salvare il video nel progetto.") from exc
        finally:
            if temporary_path.exists():
                temporary_path.unlink()

    @staticmethod
    def _verify_video_decodable(path: Path) -> None:
        ffmpeg = resolve_ffmpeg()
        try:
            result = subprocess.run(
                [
                    str(ffmpeg),
                    "-hide_banner",
                    "-v",
                    "error",
                    "-err_detect",
                    "ignore_err",
                    "-max_error_rate",
                    "1.0",
                    "-i",
                    str(path),
                    "-frames:v",
                    "1",
                    "-f",
                    "null",
                    "-",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise VideoImportError(
                "Impossibile verificare la decodifica del video con FFmpeg."
            ) from exc
        if result.returncode != 0:
            raise VideoImportError(
                "Il file video è danneggiato o non decodificabile: impossibile estrarre un frame valido."
            )

    @staticmethod
    def _clean_destination_name(source_dir: Path, safe_filename: str, extension: str) -> str:
        raw_stem = PurePosixPath(safe_filename).stem
        cleaned = _CLEAN_FILENAME_RE.sub("_", raw_stem).strip(" ._")
        cleaned = re.sub(r"\s+", "_", cleaned)[:80] or "video_originale"
        candidate = f"{cleaned}{extension}"
        counter = 2
        while (source_dir / candidate).exists() or (source_dir / candidate).is_symlink():
            candidate = f"{cleaned}_{counter}{extension}"
            counter += 1
        return candidate

    @staticmethod
    def _validate_filename(filename: str | None) -> str:
        if not filename:
            raise VideoImportError("Seleziona un file video da importare.")
        name = PureWindowsPath(PurePosixPath(filename).name).name.strip()
        extension = PurePosixPath(name).suffix.lower()
        if not name or extension not in SUPPORTED_VIDEO_EXTENSIONS:
            raise UnsupportedVideoFormatError("Sono supportati solo i video MP4 e MOV.")
        if len(name) > 255 or any(ord(character) < 32 for character in name):
            raise VideoImportError("Il nome del file video non è valido.")
        return name
