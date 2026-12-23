from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

from pydantic import ValidationError

from backend.models import (
    BackgroundMusicOptions,
    ProjectSettings,
    SubtitleStyleOptions,
    TitleOverlayOptions,
    VideoRenderRequest,
)
from backend.project_manager import ProjectDataError, ProjectManager
from config import resolve_workspace_paths

ROOT_DIR = Path(__file__).resolve().parents[2]
LAST_SETTINGS_PATH = ROOT_DIR / "data" / "last_settings.json"
LOGGER = logging.getLogger(__name__)


class SettingsServiceError(Exception):
    pass


class SettingsService:
    """Atomic persistence for per-project settings and global last-used video settings."""

    def __init__(
        self,
        project_manager: ProjectManager,
        last_settings_path: Path | None = None,
    ) -> None:
        self.project_manager = project_manager
        self.last_settings_path = (
            Path(last_settings_path)
            if last_settings_path is not None
            else resolve_workspace_paths().last_settings_path
        )
        self._lock = threading.Lock()

    def get_last_settings(self) -> ProjectSettings:
        with self._lock:
            loaded = self._read_settings_file(self.last_settings_path)
        if loaded is None:
            return ProjectSettings(inherited_from_last=False)
        return loaded.model_copy(update={"inherited_from_last": False})

    def save_last_settings(self, settings: ProjectSettings) -> ProjectSettings:
        now = datetime.now(timezone.utc)
        normalized = settings.model_copy(
            update={
                "inherited_from_last": False,
                "updated_at": now,
            }
        )
        with self._lock:
            self._write_settings_file(self.last_settings_path, normalized)
        return normalized

    def get_project_settings(self, project_id: UUID | str) -> ProjectSettings:
        settings_path = self._project_settings_path(project_id)
        with self._lock:
            loaded = self._read_settings_file(settings_path)
        if loaded is not None:
            return loaded.model_copy(update={"inherited_from_last": False})
        fallback = self.get_last_settings()
        return fallback.model_copy(update={"inherited_from_last": True})

    def save_project_settings(
        self,
        project_id: UUID | str,
        settings: ProjectSettings,
    ) -> ProjectSettings:
        settings_path = self._project_settings_path(project_id)
        now = datetime.now(timezone.utc)
        normalized = settings.model_copy(
            update={
                "inherited_from_last": False,
                "updated_at": now,
            }
        )
        with self._lock:
            self._write_settings_file(settings_path, normalized)
            self._write_settings_file(self.last_settings_path, normalized)
        return normalized

    def record_from_render_request(
        self,
        project_id: UUID | str,
        request: VideoRenderRequest,
    ) -> ProjectSettings:
        current = self.get_project_settings(project_id)
        output_mode = request.output_mode
        if output_mode is None:
            if request.trim_start_seconds is not None or request.trim_end_seconds is not None:
                output_mode = "trim"
            else:
                output_mode = "full"
        trim_start = None if output_mode == "full" else request.trim_start_seconds
        trim_end = None if output_mode == "full" else request.trim_end_seconds
        updated = current.model_copy(
            update={
                "subtitle_style": (
                    request.style_options.model_copy()
                    if request.style_options is not None
                    else SubtitleStyleOptions()
                ),
                "title_overlay": (
                    request.title_overlay.model_copy()
                    if request.title_overlay is not None
                    else current.title_overlay.model_copy()
                ),
                "background_music": (
                    request.background_music.model_copy()
                    if request.background_music is not None
                    else BackgroundMusicOptions(enabled=False)
                ),
                "aspect_ratio": request.aspect_ratio,
                "crop_position": request.crop_position,
                "crop_offset_percent": request.crop_offset_percent,
                "background_fill_mode": request.background_fill_mode,
                "quality_preset": request.quality_preset,
                "output_mode": output_mode,
                "trim_start_seconds": trim_start,
                "trim_end_seconds": trim_end,
            }
        )
        return self.save_project_settings(project_id, updated)

    def _project_settings_path(self, project_id: UUID | str) -> Path:
        meta_dir = self.project_manager.get_project_meta_dir(project_id)
        path = meta_dir / "settings.json"
        if path.is_symlink() or path.resolve().parent != meta_dir.resolve():
            raise ProjectDataError("Il percorso del file settings.json non è valido.")
        return path

    @staticmethod
    def _read_settings_file(path: Path) -> ProjectSettings | None:
        if not path.is_file() or path.is_symlink():
            return None
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            return ProjectSettings.model_validate(raw)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValidationError) as exc:
            LOGGER.warning("File impostazioni %s non leggibile (%s); uso i valori predefiniti.", path, exc)
            return None

    @staticmethod
    def _write_settings_file(path: Path, settings: ProjectSettings) -> None:
        if path.is_symlink():
            raise SettingsServiceError("Il file delle impostazioni non può essere un collegamento simbolico.")
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                newline="\n",
                dir=path.parent,
                prefix=f".{path.stem}.",
                suffix=".tmp",
                delete=False,
            ) as handle:
                temporary_path = Path(handle.name)
                payload = settings.model_dump(mode="json")
                payload["inherited_from_last"] = False
                json.dump(payload, handle, ensure_ascii=False, indent=2, allow_nan=False)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary_path, path)
        except (OSError, TypeError, ValueError) as exc:
            raise SettingsServiceError("Impossibile salvare atomicamente le impostazioni.") from exc
        finally:
            if temporary_path is not None and temporary_path.exists():
                try:
                    temporary_path.unlink()
                except OSError:
                    pass
