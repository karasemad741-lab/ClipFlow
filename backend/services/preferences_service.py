from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path

from pydantic import ValidationError

from backend.models import UserPreferences
from config import resolve_workspace_paths

LOGGER = logging.getLogger(__name__)


class PreferencesServiceError(Exception):
    pass


class PreferencesService:
    """Atomic disk persistence for user UI preferences independent of Chrome profiles."""

    def __init__(self, preferences_path: Path | None = None) -> None:
        self.preferences_path = (
            Path(preferences_path)
            if preferences_path is not None
            else resolve_workspace_paths().preferences_path
        )
        self._lock = threading.Lock()

    def get_preferences(self) -> UserPreferences:
        with self._lock:
            return self._read()

    def save_preferences(self, preferences: UserPreferences) -> UserPreferences:
        normalized = preferences.model_copy(
            update={
                "custom_presets": list(preferences.custom_presets)[:20],
                "updated_at": datetime.now(timezone.utc),
            }
        )
        with self._lock:
            self._write(normalized)
        return normalized

    def _read(self) -> UserPreferences:
        path = self.preferences_path
        if not path.is_file() or path.is_symlink():
            return UserPreferences()
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            return UserPreferences.model_validate(raw)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValidationError) as exc:
            LOGGER.warning("impostazioni_utente.json non leggibile (%s); uso i valori predefiniti.", exc)
            return UserPreferences()

    def _write(self, preferences: UserPreferences) -> None:
        path = self.preferences_path
        if path.is_symlink():
            raise PreferencesServiceError(
                "Il file delle preferenze utente non può essere un collegamento simbolico."
            )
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
                json.dump(
                    preferences.model_dump(mode="json"),
                    handle,
                    ensure_ascii=False,
                    indent=2,
                    allow_nan=False,
                )
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary_path, path)
        except (OSError, TypeError, ValueError) as exc:
            raise PreferencesServiceError(
                "Impossibile salvare atomicamente le preferenze utente."
            ) from exc
        finally:
            if temporary_path is not None and temporary_path.exists():
                try:
                    temporary_path.unlink()
                except OSError:
                    pass
