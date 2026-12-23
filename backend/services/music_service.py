from __future__ import annotations

import json
import logging
import math
import os
import re
import subprocess
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO
from uuid import uuid4

from pydantic import ValidationError

from backend.models import MusicTrack
from backend.services.metadata_service import VideoAnalysisError, resolve_ffprobe
from config import resolve_workspace_paths

ROOT_DIR = Path(__file__).resolve().parents[2]
MUSIC_DIR = ROOT_DIR / "data" / "Music"
ALLOWED_MUSIC_EXTENSIONS = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
}
MAX_MUSIC_BYTES = 50 * 1024 * 1024
_INVALID_NAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
LOGGER = logging.getLogger(__name__)


class MusicServiceError(Exception):
    pass


class UnsupportedAudioFormatError(MusicServiceError):
    pass


class AudioValidationError(MusicServiceError):
    pass


class MusicTrackNotFoundError(MusicServiceError):
    pass


class MusicTrackInUseError(MusicServiceError):
    pass


class MusicService:
    def __init__(
        self,
        music_directory: Path | None = None,
        ffprobe_path: Path | None = None,
        max_bytes: int = MAX_MUSIC_BYTES,
        fallback_directories: tuple[Path, ...] | None = None,
    ) -> None:
        if music_directory is None:
            ws = resolve_workspace_paths()
            self.music_directory = ws.music_dir
            self.fallback_directories = (
                tuple(Path(p) for p in fallback_directories)
                if fallback_directories is not None
                else ws.legacy_music_dirs
            )
        else:
            self.music_directory = Path(music_directory)
            self.fallback_directories = (
                tuple(Path(p) for p in fallback_directories)
                if fallback_directories is not None
                else ()
            )
        self.ffprobe_path = Path(ffprobe_path) if ffprobe_path else None
        self.max_bytes = max_bytes
        self._lock = threading.Lock()

    def _scan_directory(self, directory: Path, *, write_index: bool) -> list[MusicTrack]:
        if directory.is_symlink() or not directory.is_dir():
            return []
        tracks = self._load_index(directory)
        existing_filenames = {track.filename for track in tracks}
        cleaned: list[MusicTrack] = []
        changed = False
        for track in tracks:
            path = directory / track.filename
            if (
                Path(track.filename).name != track.filename
                or path.is_symlink()
                or not path.is_file()
                or path.resolve().parent != directory.resolve()
            ):
                changed = True
                continue
            cleaned.append(track)
        for entry in sorted(directory.iterdir(), key=lambda p: p.name.casefold()):
            if (
                entry.name in existing_filenames
                or entry.name == "library.json"
                or entry.name.startswith(".")
                or entry.is_symlink()
                or not entry.is_file()
                or entry.suffix.lower() not in ALLOWED_MUSIC_EXTENSIONS
            ):
                continue
            try:
                size = entry.stat().st_size
                if size <= 0 or size > self.max_bytes:
                    continue
                meta = self._probe_audio(entry)
                discovered = MusicTrack(
                    id=entry.stem if self._is_safe_id(entry.stem) else str(uuid4()),
                    filename=entry.name,
                    original_name=entry.name,
                    duration_seconds=meta["duration_seconds"],
                    size_bytes=size,
                    audio_codec=meta["audio_codec"],
                    sample_rate=meta["sample_rate"],
                    channels=meta["channels"],
                    created_at=datetime.fromtimestamp(
                        entry.stat().st_mtime,
                        tz=timezone.utc,
                    ),
                )
                cleaned.append(discovered)
                changed = True
            except (MusicServiceError, OSError, ValidationError):
                continue
        if changed and write_index:
            self._save_index(cleaned, directory)
        return cleaned

    def list_tracks(self) -> list[MusicTrack]:
        with self._lock:
            self._ensure_directory()
            primary = self._scan_directory(self.music_directory, write_index=True)
            seen_ids = {track.id for track in primary}
            combined = list(primary)
            seen_dirs = {self.music_directory.resolve()}
            for fb_dir in self.fallback_directories:
                if fb_dir.is_symlink() or not fb_dir.is_dir():
                    continue
                resolved_fb = fb_dir.resolve()
                if resolved_fb in seen_dirs:
                    continue
                seen_dirs.add(resolved_fb)
                for track in self._scan_directory(fb_dir, write_index=False):
                    if track.id not in seen_ids:
                        seen_ids.add(track.id)
                        combined.append(track)
            combined.sort(key=lambda item: item.created_at, reverse=True)
            return combined

    def upload_track(self, filename: str | None, stream: BinaryIO) -> MusicTrack:
        raw_name = Path((filename or "").strip()).name
        if not raw_name:
            raise UnsupportedAudioFormatError("Il nome del file audio è obbligatorio.")
        extension = Path(raw_name).suffix.lower()
        if extension not in ALLOWED_MUSIC_EXTENSIONS:
            raise UnsupportedAudioFormatError(
                "Formato audio non supportato. Usa MP3, WAV, M4A, AAC oppure OGG."
            )
        safe_original = self._sanitize_display_name(raw_name)
        self._ensure_directory()
        track_id = str(uuid4())
        stored_filename = f"{track_id}{extension}"
        destination = self.music_directory / stored_filename
        temporary_path = self.music_directory / f".upload-{uuid4().hex}{extension}"
        total_bytes = 0
        try:
            with temporary_path.open("wb") as target:
                while True:
                    chunk = stream.read(1024 * 1024)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > self.max_bytes:
                        raise AudioValidationError(
                            f"Il file audio supera il limite massimo consentito ({self.max_bytes // (1024 * 1024)} MB)."
                        )
                    target.write(chunk)
                target.flush()
                os.fsync(target.fileno())
            if total_bytes == 0:
                raise AudioValidationError("Il file audio caricato è vuoto.")
            meta = self._probe_audio(temporary_path)
            os.replace(temporary_path, destination)
            track = MusicTrack(
                id=track_id,
                filename=stored_filename,
                original_name=safe_original,
                duration_seconds=meta["duration_seconds"],
                size_bytes=total_bytes,
                audio_codec=meta["audio_codec"],
                sample_rate=meta["sample_rate"],
                channels=meta["channels"],
                created_at=datetime.now(timezone.utc),
            )
            with self._lock:
                tracks = self._load_index()
                tracks.append(track)
                self._save_index(tracks)
            return track
        except Exception:
            if temporary_path.exists():
                try:
                    temporary_path.unlink()
                except OSError:
                    pass
            raise

    def get_track(self, track_id: str) -> MusicTrack:
        clean_id = self._validate_track_id(track_id)
        for track in self.list_tracks():
            if track.id == clean_id or track.filename == clean_id:
                return track
        raise MusicTrackNotFoundError("Traccia musicale non trovata nella libreria.")

    def resolve_track_path(self, track_id: str) -> tuple[MusicTrack, Path]:
        track = self.get_track(track_id)
        search_dirs = [self.music_directory, *self.fallback_directories]
        for directory in search_dirs:
            if directory.is_symlink() or not directory.is_dir():
                continue
            path = directory / track.filename
            if (
                Path(track.filename).name == track.filename
                and not path.is_symlink()
                and path.is_file()
                and path.resolve().parent == directory.resolve()
            ):
                return track, path
        raise MusicTrackNotFoundError("Il file della traccia musicale non è disponibile.")

    def delete_track(
        self,
        track_id: str,
        active_track_ids: set[str] | None = None,
    ) -> None:
        clean_id = self._validate_track_id(track_id)
        with self._lock:
            self._ensure_directory()
            search_dirs = [self.music_directory, *self.fallback_directories]
            for directory in search_dirs:
                if directory.is_symlink() or not directory.is_dir():
                    continue
                tracks = self._load_index(directory)
                target = next(
                    (item for item in tracks if item.id == clean_id or item.filename == clean_id),
                    None,
                )
                if target is None:
                    continue
                in_use = active_track_ids or set()
                if target.id in in_use or target.filename in in_use:
                    raise MusicTrackInUseError(
                        "Impossibile eliminare la traccia: è attualmente in uso in un rendering attivo."
                    )
                path = directory / target.filename
                if (
                    Path(target.filename).name == target.filename
                    and not path.is_symlink()
                    and path.is_file()
                    and path.resolve().parent == directory.resolve()
                ):
                    path.unlink()
                remaining = [item for item in tracks if item.id != target.id]
                self._save_index(remaining, directory)
                return
            raise MusicTrackNotFoundError("Traccia musicale non trovata nella libreria.")

    @staticmethod
    def media_type_for(path: Path) -> str:
        return ALLOWED_MUSIC_EXTENSIONS.get(path.suffix.lower(), "application/octet-stream")

    def _probe_audio(self, path: Path) -> dict[str, object]:
        try:
            ffprobe = self.ffprobe_path or resolve_ffprobe()
        except VideoAnalysisError as exc:
            raise MusicServiceError(str(exc)) from exc
        command = [
            str(ffprobe),
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,codec_name,sample_rate,channels,duration",
            "-of",
            "json",
            str(path),
        ]
        try:
            result = subprocess.run(
                command,
                cwd=ROOT_DIR,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
                shell=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise AudioValidationError("Impossibile analizzare il file audio con FFprobe.") from exc
        if result.returncode != 0:
            raise AudioValidationError("Il file caricato non è un file audio valido.")
        try:
            data = json.loads(result.stdout)
            streams = data.get("streams", [])
            audio = next(
                (stream for stream in streams if stream.get("codec_type") == "audio"),
                None,
            )
            if audio is None:
                raise AudioValidationError("Il file non contiene una traccia audio valida.")
            raw_duration = (data.get("format") or {}).get("duration") or audio.get("duration")
            duration = float(raw_duration)
            if not math.isfinite(duration) or duration <= 0:
                raise AudioValidationError("La durata della traccia audio non è valida.")
            codec = str(audio.get("codec_name") or "").strip()
            if not codec:
                raise AudioValidationError("Codec audio non riconosciuto.")
            sample_rate = int(audio["sample_rate"]) if audio.get("sample_rate") else None
            channels = int(audio["channels"]) if audio.get("channels") else None
            return {
                "duration_seconds": duration,
                "audio_codec": codec,
                "sample_rate": sample_rate if (sample_rate and sample_rate > 0) else None,
                "channels": channels if (channels and channels > 0) else None,
            }
        except AudioValidationError:
            raise
        except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise AudioValidationError("Metadati audio non leggibili.") from exc

    def _index_path(self, directory: Path | None = None) -> Path:
        base = directory if directory is not None else self.music_directory
        return base / "library.json"

    def _load_index(self, directory: Path | None = None) -> list[MusicTrack]:
        index_path = self._index_path(directory)
        if index_path.is_symlink() or not index_path.is_file():
            return []
        try:
            raw = json.loads(index_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            LOGGER.warning("Indice libreria musicale illeggibile; verrà rigenerato.")
            return []
        if not isinstance(raw, dict) or not isinstance(raw.get("tracks"), list):
            return []
        tracks: list[MusicTrack] = []
        for entry in raw["tracks"]:
            try:
                tracks.append(MusicTrack.model_validate(entry))
            except ValidationError:
                continue
        return tracks

    def _save_index(self, tracks: list[MusicTrack], directory: Path | None = None) -> None:
        target_dir = directory if directory is not None else self.music_directory
        index_path = self._index_path(target_dir)
        payload = {
            "schema_version": 1,
            "tracks": [track.model_dump(mode="json") for track in tracks],
        }
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=target_dir,
                prefix=".library-",
                suffix=".tmp",
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                temporary.write(json.dumps(payload, indent=2, ensure_ascii=False))
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, index_path)
        except OSError as exc:
            if temporary_path and temporary_path.exists():
                try:
                    temporary_path.unlink()
                except OSError:
                    pass
            raise MusicServiceError("Impossibile salvare l'indice della libreria musicale.") from exc

    def _ensure_directory(self) -> None:
        if self.music_directory.is_symlink():
            raise MusicServiceError("La cartella della libreria musicale non è valida.")
        self.music_directory.mkdir(parents=True, exist_ok=True)
        if not self.music_directory.is_dir():
            raise MusicServiceError("La cartella della libreria musicale non è disponibile.")

    @staticmethod
    def _validate_track_id(track_id: str) -> str:
        cleaned = (track_id or "").strip()
        if not MusicService._is_safe_id(cleaned):
            raise MusicTrackNotFoundError("Identificativo traccia musicale non valido.")
        return cleaned

    @staticmethod
    def _is_safe_id(value: str) -> bool:
        return bool(
            value
            and "/" not in value
            and "\\" not in value
            and ".." not in value
            and value not in {".", ".."}
        )

    @staticmethod
    def _sanitize_display_name(raw_name: str) -> str:
        cleaned = _INVALID_NAME_CHARS.sub(" ", raw_name).strip()
        return cleaned[:255] or "audio"
