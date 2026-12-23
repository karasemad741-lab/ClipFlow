from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Literal
from uuid import UUID, uuid4

from pydantic import ValidationError

from backend.database import DATABASE_PATH, Database
from backend.models import ProjectDocument, SourceMedia, utc_now, validate_project_name
from config import resolve_portable_path, resolve_workspace_paths


ROOT_DIR = Path(__file__).resolve().parents[1]
PROJECTS_DIR = ROOT_DIR / "data" / "Projects"
PROJECT_SUBDIRECTORIES = (
    "source",
    "audio",
    "transcripts",
    "metadata",
    "drafts",
    "renders",
    "logs",
)

CLEAN_MEDIA_DIR = "1 - Video Originale"
CLEAN_RENDERS_DIR = "2 - Video Pronti"
CLEAN_TEXTS_DIR = "3 - Testi"
CLEAN_META_DIR = "_dati_app"
CLEAN_PROJECT_SUBDIRECTORIES = (
    CLEAN_MEDIA_DIR,
    CLEAN_RENDERS_DIR,
    CLEAN_TEXTS_DIR,
    CLEAN_META_DIR,
)

_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")


class ProjectNotFoundError(Exception):
    pass


class ProjectConflictError(Exception):
    pass


class ProjectConfirmationRequiredError(Exception):
    pass


class ProjectDataError(Exception):
    pass


def _format_srt_timestamp(seconds: float) -> str:
    ms = max(0, int(round(float(seconds) * 1000)))
    hours, rem = divmod(ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def _atomic_write_text(path: Path, content: str, *, encoding: str = "utf-8") -> None:
    if path.is_symlink():
        raise ProjectDataError(f"Il file {path.name} non può essere un collegamento simbolico.")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding=encoding,
            newline="\n",
            dir=path.parent,
            prefix=f".{path.stem}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary_path = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            try:
                temporary_path.unlink()
            except OSError:
                pass


class ProjectManager:
    def __init__(
        self,
        projects_dir: Path | None = None,
        database_path: Path | None = None,
        *,
        legacy_projects_dir: Path | None = None,
        clean_layout: bool | None = None,
    ) -> None:
        if projects_dir is None and database_path is None:
            ws = resolve_workspace_paths()
            self.projects_dir = ws.projects_dir
            self.database = Database(ws.database_path)
            self.legacy_projects_dir = (
                Path(legacy_projects_dir)
                if legacy_projects_dir is not None
                else ws.legacy_projects_dir
            )
            self.clean_layout = True if clean_layout is None else bool(clean_layout)
        else:
            self.projects_dir = Path(projects_dir) if projects_dir is not None else PROJECTS_DIR
            self.database = Database(
                Path(database_path) if database_path is not None else DATABASE_PATH
            )
            self.legacy_projects_dir = (
                Path(legacy_projects_dir) if legacy_projects_dir is not None else None
            )
            self.clean_layout = False if clean_layout is None else bool(clean_layout)
        self._source_registration_lock = threading.Lock()

    @staticmethod
    def is_clean_layout_dir(project_path: Path) -> bool:
        return (
            (project_path / CLEAN_META_DIR).is_dir()
            or (project_path / CLEAN_RENDERS_DIR).is_dir()
            or (project_path / CLEAN_MEDIA_DIR).is_dir()
        )

    @classmethod
    def get_project_json_path(cls, project_path: Path) -> Path:
        meta_json = project_path / CLEAN_META_DIR / "project.json"
        legacy_json = project_path / "project.json"
        if meta_json.is_file() or (cls.is_clean_layout_dir(project_path) and not legacy_json.is_file()):
            return meta_json
        return legacy_json

    def create_project(self, name: str) -> ProjectDocument:
        name = validate_project_name(name)
        self.database.initialize()
        self.projects_dir.mkdir(parents=True, exist_ok=True)
        project_path = self._new_project_path(name)
        if self.legacy_projects_dir is not None:
            try:
                legacy_collision = self._validate_direct_child(self.legacy_projects_dir, name)
                if legacy_collision.exists():
                    raise ProjectConflictError("Esiste già una cartella con questo nome.")
            except ProjectDataError:
                pass
        now = utc_now()
        document = ProjectDocument(
            id=uuid4(),
            name=name,
            created_at=now,
            updated_at=now,
        )

        try:
            project_path.mkdir()
        except FileExistsError as exc:
            raise ProjectConflictError("Esiste già una cartella con questo nome.") from exc

        try:
            if self.clean_layout:
                for directory in CLEAN_PROJECT_SUBDIRECTORIES:
                    (project_path / directory).mkdir()
                json_path = project_path / CLEAN_META_DIR / "project.json"
            else:
                for directory in PROJECT_SUBDIRECTORIES:
                    (project_path / directory).mkdir()
                json_path = project_path / "project.json"
            self._write_document(json_path, document)
            self.database.insert_project(
                project_id=str(document.id),
                name=document.name,
                folder_name=project_path.name,
                created_at=self._timestamp(document.created_at),
                updated_at=self._timestamp(document.updated_at),
                schema_version=document.schema_version,
            )
        except sqlite3.IntegrityError as exc:
            shutil.rmtree(project_path)
            raise ProjectConflictError("Esiste già un progetto con questo nome.") from exc
        except (OSError, sqlite3.Error, TypeError):
            shutil.rmtree(project_path)
            raise
        return document

    def list_recent_projects(self) -> list[dict[str, object]]:
        rows = self.database.list_recent_projects()
        enriched: list[dict[str, object]] = []
        for row in rows:
            entry = dict(row)
            folder_name = str(entry.get("folder_name") or "")
            if not folder_name and entry.get("id"):
                full_row = self.database.get_project(str(entry["id"]))
                if full_row is not None:
                    folder_name = str(full_row.get("folder_name") or "")
            summary = self._inspect_project_home_summary(folder_name)
            entry.update(summary)
            enriched.append(entry)
        return enriched

    def _inspect_project_home_summary(self, folder_name: str) -> dict[str, object]:
        summary: dict[str, object] = {
            "render_count": 0,
            "latest_render_at": None,
            "shorts_count": 0,
            "has_transcript": False,
            "has_translation": False,
            "active_media_duration": None,
            "last_output_mode": None,
        }
        if not folder_name:
            return summary
        try:
            project_path = self._project_path(folder_name)
        except ProjectDataError:
            return summary
        if not project_path.is_dir() or project_path.is_symlink():
            return summary

        clean = self.is_clean_layout_dir(project_path)
        meta_dir = (project_path / CLEAN_META_DIR) if clean else project_path

        # 1. Renders count & latest render timestamp (clean + legacy)
        renders_candidates = (
            [project_path / CLEAN_RENDERS_DIR, project_path / "renders"]
            if clean
            else [project_path / "renders", project_path / CLEAN_RENDERS_DIR]
        )
        latest_mtime: float | None = None
        render_count = 0
        seen_names: set[str] = set()
        for renders_dir in renders_candidates:
            if not renders_dir.is_dir() or renders_dir.is_symlink():
                continue
            try:
                for item in renders_dir.iterdir():
                    if (
                        item.name in seen_names
                        or item.name.startswith(".")
                        or item.suffix.lower() != ".mp4"
                        or item.name.endswith(".partial.mp4")
                        or item.is_symlink()
                        or not item.is_file()
                    ):
                        continue
                    seen_names.add(item.name)
                    render_count += 1
                    mtime = item.stat().st_mtime
                    if latest_mtime is None or mtime > latest_mtime:
                        latest_mtime = mtime
            except OSError:
                pass
        summary["render_count"] = render_count
        if latest_mtime is not None:
            summary["latest_render_at"] = datetime.fromtimestamp(
                latest_mtime, tz=timezone.utc
            )

        # 2. Shorts count from shorts_history.json
        for shorts_path in (meta_dir / "shorts_history.json", project_path / "shorts_history.json"):
            if shorts_path.is_file() and not shorts_path.is_symlink():
                try:
                    raw_shorts = json.loads(shorts_path.read_text(encoding="utf-8"))
                    if isinstance(raw_shorts, list):
                        summary["shorts_count"] = len(raw_shorts)
                    elif isinstance(raw_shorts, dict) and isinstance(raw_shorts.get("clips"), list):
                        summary["shorts_count"] = len(raw_shorts["clips"])
                    break
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    pass

        # 3. Transcript & translation presence
        for transcripts_dir in (meta_dir / "transcripts", project_path / "transcripts"):
            if not transcripts_dir.is_dir() or transcripts_dir.is_symlink():
                continue
            try:
                for media_dir in transcripts_dir.iterdir():
                    if not media_dir.is_dir() or media_dir.is_symlink():
                        continue
                    orig = media_dir / "original.json"
                    if orig.is_file() and not orig.is_symlink():
                        summary["has_transcript"] = True
                    trans = media_dir / "translated.json"
                    if trans.is_file() and not trans.is_symlink():
                        summary["has_translation"] = True
            except OSError:
                pass

        # 4. Active media duration from project.json (read-only)
        project_json_path = self.get_project_json_path(project_path)
        if project_json_path.is_file() and not project_json_path.is_symlink():
            try:
                raw_doc = json.loads(project_json_path.read_text(encoding="utf-8"))
                source_media = raw_doc.get("source_media") if isinstance(raw_doc, dict) else None
                if isinstance(source_media, list) and source_media:
                    first = source_media[0]
                    if isinstance(first, dict) and isinstance(first.get("duration_seconds"), (int, float)):
                        summary["active_media_duration"] = float(first["duration_seconds"])
            except (OSError, UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError):
                pass

        # 5. Last output mode from settings.json (read-only)
        for settings_path in (meta_dir / "settings.json", project_path / "settings.json"):
            if settings_path.is_file() and not settings_path.is_symlink():
                try:
                    raw_settings = json.loads(settings_path.read_text(encoding="utf-8"))
                    mode = raw_settings.get("output_mode") if isinstance(raw_settings, dict) else None
                    if isinstance(mode, str) and mode in {"full", "short", "trim"}:
                        summary["last_output_mode"] = mode
                    break
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    pass

        return summary

    def open_project(self, project_id: UUID | str) -> ProjectDocument:
        project_id = self._project_id(project_id)
        row = self.database.get_project(project_id)
        if row is None:
            raise ProjectNotFoundError("Progetto non trovato.")

        project_path = self._project_path(str(row["folder_name"]))
        json_path = self.get_project_json_path(project_path)
        document, migrated = self._read_document(json_path)
        if str(document.id) != project_id:
            raise ProjectDataError("L'ID nel project.json non corrisponde all'indice SQLite.")
        if migrated:
            self._write_document(json_path, document)
        try:
            self.database.sync_project(
                project_id=project_id,
                name=document.name,
                updated_at=self._timestamp(document.updated_at),
                schema_version=document.schema_version,
                opened_at=self._timestamp(utc_now()),
            )
        except KeyError as exc:
            raise ProjectNotFoundError("Progetto non trovato.") from exc
        return document

    def project_directory_for(self, project_id: UUID | str) -> Path:
        project_id = self._project_id(project_id)
        row = self.database.get_project(project_id)
        if row is None:
            raise ProjectNotFoundError("Progetto non trovato.")
        project_path = self._project_path(str(row["folder_name"]))
        if not project_path.is_dir():
            raise ProjectNotFoundError("La cartella del progetto non è disponibile.")
        return project_path

    def get_project_meta_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path):
            meta_dir = project_path / CLEAN_META_DIR
            if meta_dir.is_symlink() or meta_dir.resolve().parent != project_path.resolve():
                raise ProjectDataError("Il percorso _dati_app del progetto non è valido.")
            meta_dir.mkdir(exist_ok=True)
            return meta_dir
        return project_path

    def get_project_media_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path) and not (project_path / "source").is_dir():
            target = project_path / CLEAN_MEDIA_DIR
        else:
            target = project_path / "source"
        if target.is_symlink() or target.resolve().parent != project_path.resolve():
            raise ProjectDataError("Il percorso della cartella sorgente non è valido.")
        target.mkdir(exist_ok=True)
        return target

    def source_directory_for(self, project_id: UUID | str) -> Path:
        return self.get_project_media_dir(project_id)

    def get_project_renders_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path) and not (project_path / "renders").is_dir():
            target = project_path / CLEAN_RENDERS_DIR
        else:
            target = project_path / "renders"
        if target.is_symlink() or target.resolve().parent != project_path.resolve():
            raise ProjectDataError("Il percorso della cartella video esportati non è valido.")
        target.mkdir(exist_ok=True)
        return target

    def get_project_render_manifests_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path):
            meta_dir = self.get_project_meta_dir(project_id)
            target = meta_dir / "render_manifests"
            if target.is_symlink() or target.resolve().parent != meta_dir.resolve():
                raise ProjectDataError("Il percorso dei manifest di rendering non è valido.")
            target.mkdir(exist_ok=True)
            return target
        return self.get_project_renders_dir(project_id)

    def get_project_texts_dir(self, project_id: UUID | str, *, create: bool = True) -> Path:
        project_path = self.project_directory_for(project_id)
        target = project_path / CLEAN_TEXTS_DIR
        if target.is_symlink() or target.resolve().parent != project_path.resolve():
            raise ProjectDataError("Il percorso della cartella testi non è valido.")
        if create:
            target.mkdir(exist_ok=True)
        return target

    def get_project_transcripts_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path) and not (project_path / "transcripts").is_dir():
            parent = self.get_project_meta_dir(project_id)
        else:
            parent = project_path
        target = parent / "transcripts"
        if target.is_symlink() or target.resolve().parent != parent.resolve():
            raise ProjectDataError("Il percorso delle trascrizioni non è valido.")
        target.mkdir(exist_ok=True)
        return target

    def get_project_audio_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path) and not (project_path / "audio").is_dir():
            parent = self.get_project_meta_dir(project_id)
        else:
            parent = project_path
        target = parent / "audio"
        if target.is_symlink() or target.resolve().parent != parent.resolve():
            raise ProjectDataError("Il percorso audio del progetto non è valido.")
        target.mkdir(exist_ok=True)
        return target

    def get_project_subtitles_dir(self, project_id: UUID | str) -> Path:
        project_path = self.project_directory_for(project_id)
        if self.is_clean_layout_dir(project_path) and not (project_path / "subtitles").is_dir():
            parent = self.get_project_meta_dir(project_id)
        else:
            parent = project_path
        target = parent / "subtitles"
        if target.is_symlink() or target.resolve().parent != parent.resolve():
            raise ProjectDataError("Il percorso dei sottotitoli non è valido.")
        target.mkdir(exist_ok=True)
        return target

    def resolve_media_file(self, project_id: UUID | str, stored_path: str) -> Path:
        """Resolve a stored media path (relative POSIX or legacy absolute) strictly inside project media dir."""
        project_path = self.project_directory_for(project_id)
        try:
            candidate = resolve_portable_path(
                stored_path,
                project_path,
                allowed_subdirs=(CLEAN_MEDIA_DIR, "source"),
            )
            if candidate.is_file() and not candidate.is_symlink():
                return candidate
        except ValueError as exc:
            raise ProjectDataError("Il percorso del video sorgente non è valido.") from exc

        # Fallback: look up filename inside the active media dir (covers migrated folders)
        filename = PurePosixPath(stored_path.replace("\\", "/")).name
        if not filename or filename in {".", ".."} or "/" in filename or "\\" in filename:
            raise ProjectDataError("Il percorso del video sorgente non è valido.")
        for subdir_name in (CLEAN_MEDIA_DIR, "source"):
            subdir = project_path / subdir_name
            if not subdir.is_dir() or subdir.is_symlink():
                continue
            alt = subdir / filename
            if (
                not alt.is_symlink()
                and alt.is_file()
                and alt.resolve().parent == subdir.resolve()
            ):
                return alt
        raise ProjectDataError("Il video sorgente non è disponibile o non è valido.")

    def resolve_project_subfolder(
        self,
        project_id: UUID | str,
        subfolder: Literal["root", "renders", "texts"] = "root",
    ) -> Path:
        if subfolder == "root":
            return self.project_directory_for(project_id)
        if subfolder == "renders":
            return self.get_project_renders_dir(project_id)
        if subfolder == "texts":
            return self.get_project_texts_dir(project_id, create=True)
        raise ProjectDataError("Sottocartella richiesta non valida.")

    def export_readable_texts(
        self,
        project_id: UUID | str,
        *,
        transcript_segments: list[Any] | None = None,
        translation_segments: list[Any] | None = None,
    ) -> list[Path]:
        """Auto-export user-friendly .txt and .srt files into '3 - Testi/'."""
        texts_dir = self.get_project_texts_dir(project_id, create=True)
        written: list[Path] = []

        if transcript_segments is not None:
            txt_lines: list[str] = []
            srt_blocks: list[str] = []
            for idx, seg in enumerate(transcript_segments, start=1):
                text = str(seg.get("text") if isinstance(seg, dict) else getattr(seg, "text", "")).strip()
                start = float(seg.get("start") if isinstance(seg, dict) else getattr(seg, "start", 0.0))
                end = float(seg.get("end") if isinstance(seg, dict) else getattr(seg, "end", start))
                if not text:
                    continue
                txt_lines.append(text)
                srt_blocks.append(
                    f"{idx}\n{_format_srt_timestamp(start)} --> {_format_srt_timestamp(end)}\n{text}\n"
                )
            orig_txt = texts_dir / "Trascrizione_Originale.txt"
            orig_srt = texts_dir / "Trascrizione_Originale.srt"
            _atomic_write_text(orig_txt, "\n".join(txt_lines) + ("\n" if txt_lines else ""))
            _atomic_write_text(orig_srt, "\n".join(srt_blocks), encoding="utf-8-sig")
            written.extend([orig_txt, orig_srt])

        if translation_segments is not None:
            it_lines: list[str] = []
            ar_lines: list[str] = []
            it_srt_blocks: list[str] = []
            ar_srt_blocks: list[str] = []
            bilingual_srt_blocks: list[str] = []
            for idx, seg in enumerate(translation_segments, start=1):
                it_text = str(seg.get("it") if isinstance(seg, dict) else getattr(seg, "it", "")).strip()
                ar_text = str(seg.get("ar") if isinstance(seg, dict) else getattr(seg, "ar", "")).strip()
                start = float(seg.get("start") if isinstance(seg, dict) else getattr(seg, "start", 0.0))
                end = float(seg.get("end") if isinstance(seg, dict) else getattr(seg, "end", start))
                ts = f"{_format_srt_timestamp(start)} --> {_format_srt_timestamp(end)}"
                if it_text:
                    it_lines.append(it_text)
                    it_srt_blocks.append(f"{idx}\n{ts}\n{it_text}\n")
                if ar_text:
                    ar_lines.append(ar_text)
                    ar_srt_blocks.append(f"{idx}\n{ts}\n{ar_text}\n")
                if it_text or ar_text:
                    body = "\n".join(part for part in (it_text, ar_text) if part)
                    bilingual_srt_blocks.append(f"{idx}\n{ts}\n{body}\n")
            files_to_write = [
                (texts_dir / "Traduzione_Italiano.txt", "\n".join(it_lines) + ("\n" if it_lines else ""), "utf-8"),
                (texts_dir / "Traduzione_Italiano.srt", "\n".join(it_srt_blocks), "utf-8-sig"),
                (texts_dir / "Traduzione_Arabo.txt", "\n".join(ar_lines) + ("\n" if ar_lines else ""), "utf-8"),
                (texts_dir / "Traduzione_Arabo.srt", "\n".join(ar_srt_blocks), "utf-8-sig"),
                (texts_dir / "Sottotitoli_Bilingue.srt", "\n".join(bilingual_srt_blocks), "utf-8-sig"),
            ]
            for path, content, enc in files_to_write:
                _atomic_write_text(path, content, encoding=enc)
                written.append(path)

        return written

    def register_source_media(
        self,
        project_id: UUID | str,
        media: SourceMedia,
    ) -> ProjectDocument:
        with self._source_registration_lock:
            return self._register_source_media(project_id, media)

    def _register_source_media(
        self,
        project_id: UUID | str,
        media: SourceMedia,
    ) -> ProjectDocument:
        project_id = self._project_id(project_id)
        document = self.open_project(project_id)
        project_path = self.project_directory_for(project_id)
        json_path = self.get_project_json_path(project_path)
        source_path = self.get_project_media_dir(project_id)
        stored_file = source_path / PurePosixPath(media.stored_path).name
        if (
            stored_file.is_symlink()
            or stored_file.resolve().parent != source_path.resolve()
            or not stored_file.is_file()
            or stored_file.stat().st_size != media.size_bytes
        ):
            raise ProjectDataError("Il file video importato non è disponibile o non è valido.")
        if any(existing.id == media.id for existing in document.source_media):
            raise ProjectConflictError("Il file video è già registrato nel progetto.")

        now = utc_now()
        updated_document = ProjectDocument.model_validate(
            {
                **document.model_dump(),
                "source_media": [*document.source_media, media],
                "updated_at": now,
            }
        )
        document_written = False
        try:
            with self.database.transaction() as connection:
                self._write_document(json_path, updated_document)
                document_written = True
                connection.execute(
                    """
                    UPDATE projects
                    SET updated_at = ?, schema_version = ?
                    WHERE id = ?
                    """,
                    (
                        self._timestamp(now),
                        updated_document.schema_version,
                        project_id,
                    ),
                )
        except (OSError, sqlite3.Error):
            if document_written:
                self._write_document(json_path, document)
            raise
        return updated_document

    def rename_project(self, project_id: UUID | str, name: str) -> ProjectDocument:
        project_id = self._project_id(project_id)
        name = validate_project_name(name)
        row = self.database.get_project(project_id)
        if row is None:
            raise ProjectNotFoundError("Progetto non trovato.")
        old_path = self._project_path(str(row["folder_name"]))
        old_json = self.get_project_json_path(old_path)
        old_document, migrated = self._read_document(old_json)
        if str(old_document.id) != project_id:
            raise ProjectDataError("L'ID nel project.json non corrisponde all'indice SQLite.")

        now = utc_now()
        updated_document = ProjectDocument.model_validate(
            {
                **old_document.model_dump(),
                "name": name,
                "updated_at": now,
            }
        )
        new_path = self._validate_direct_child(old_path.parent, name)
        moved = False
        document_written = False

        try:
            with self.database.transaction() as connection:
                collision = connection.execute(
                    "SELECT id FROM projects WHERE folder_name = ? COLLATE NOCASE AND id != ?",
                    (new_path.name, project_id),
                ).fetchone()
                if collision:
                    raise ProjectConflictError("Esiste già un progetto con questo nome.")
                if new_path != old_path and new_path.exists():
                    raise ProjectConflictError("Esiste già una cartella con questo nome.")
                if new_path != old_path:
                    os.replace(old_path, new_path)
                    moved = True
                new_json = self.get_project_json_path(new_path)
                self._write_document(new_json, updated_document)
                document_written = True
                connection.execute(
                    """
                    UPDATE projects
                    SET name = ?, folder_name = ?, updated_at = ?, schema_version = ?
                    WHERE id = ?
                    """,
                    (
                        name,
                        new_path.name,
                        self._timestamp(now),
                        updated_document.schema_version,
                        project_id,
                    ),
                )
        except (OSError, sqlite3.Error, ProjectConflictError):
            if moved:
                if document_written:
                    self._write_document(self.get_project_json_path(new_path), old_document)
                os.replace(new_path, old_path)
            elif document_written or migrated:
                self._write_document(old_json, old_document)
            raise

        return updated_document

    def save_description(self, project_id: UUID | str, description: str) -> ProjectDocument:
        project_id = self._project_id(project_id)
        row = self.database.get_project(project_id)
        if row is None:
            raise ProjectNotFoundError("Progetto non trovato.")
        project_path = self._project_path(str(row["folder_name"]))
        json_path = self.get_project_json_path(project_path)
        old_document, migrated = self._read_document(json_path)
        if str(old_document.id) != project_id:
            raise ProjectDataError("L'ID nel project.json non corrisponde all'indice SQLite.")

        now = utc_now()
        updated_document = ProjectDocument.model_validate(
            {
                **old_document.model_dump(),
                "description": description,
                "updated_at": now,
            }
        )
        document_written = False
        try:
            with self.database.transaction() as connection:
                self._write_document(json_path, updated_document)
                document_written = True
                connection.execute(
                    """
                    UPDATE projects
                    SET name = ?, updated_at = ?, schema_version = ?
                    WHERE id = ?
                    """,
                    (
                        updated_document.name,
                        self._timestamp(now),
                        updated_document.schema_version,
                        project_id,
                    ),
                )
        except (OSError, sqlite3.Error):
            if document_written or migrated:
                self._write_document(json_path, old_document)
            raise
        return updated_document

    def delete_project(self, project_id: UUID | str, confirmed: bool = False) -> None:
        if not confirmed:
            raise ProjectConfirmationRequiredError("Conferma esplicita richiesta.")
        project_id = self._project_id(project_id)
        row = self.database.get_project(project_id)
        if row is None:
            raise ProjectNotFoundError("Progetto non trovato.")

        project_path = self._project_path(str(row["folder_name"]))
        if not project_path.is_dir() or project_path.is_symlink():
            raise ProjectDataError("La cartella del progetto non è disponibile o non è valida.")
        staged_path = self._validate_direct_child(project_path.parent, f".deleting-{project_id}")
        if staged_path.exists():
            raise ProjectConflictError("È già in corso l'eliminazione di questo progetto.")

        staged = False
        try:
            with self.database.transaction() as connection:
                os.replace(project_path, staged_path)
                staged = True
                result = connection.execute(
                    "DELETE FROM projects WHERE id = ?",
                    (project_id,),
                )
                if result.rowcount != 1:
                    raise ProjectNotFoundError("Progetto non trovato.")
        except (OSError, sqlite3.Error, ProjectNotFoundError):
            if staged and staged_path.exists():
                os.replace(staged_path, project_path)
            raise

        shutil.rmtree(staged_path)

    @staticmethod
    def _validate_direct_child(root: Path, folder_name: str) -> Path:
        if (
            not folder_name
            or "/" in folder_name
            or "\\" in folder_name
            or ":" in folder_name
            or Path(folder_name).name != folder_name
            or folder_name in {".", ".."}
        ):
            raise ProjectDataError("Il percorso del progetto non è valido.")
        resolved_root = root.resolve()
        path = resolved_root / folder_name
        if path.is_symlink() or path.resolve().parent != resolved_root:
            raise ProjectDataError("Il percorso del progetto non è valido.")
        return path

    def _new_project_path(self, folder_name: str) -> Path:
        return self._validate_direct_child(self.projects_dir, folder_name)

    def _extract_portable_folder_name(self, stored_folder: str) -> str:
        raw = (stored_folder or "").strip()
        if not raw:
            raise ProjectDataError("Il percorso del progetto non è valido.")
        # Legacy absolute path recovery (e.g. C:\Users\OldPC\...\Projects\MioProgetto)
        if _WINDOWS_DRIVE_RE.match(raw) or raw.startswith("/"):
            normalized = raw.replace("\\", "/")
            parts = [p for p in normalized.split("/") if p and p != "."]
            if any(p == ".." for p in parts) or len(parts) < 2:
                raise ProjectDataError("Il percorso del progetto non è valido.")
            parent_token = parts[-2].casefold()
            if parent_token not in {"projects", "i miei progetti"}:
                raise ProjectDataError("Il percorso del progetto non è valido.")
            leaf = parts[-1]
            if leaf in {".", ".."} or ":" in leaf:
                raise ProjectDataError("Il percorso del progetto non è valido.")
            return leaf
        return raw

    def _project_path(self, folder_name: str) -> Path:
        clean_name = self._extract_portable_folder_name(folder_name)
        primary = self._validate_direct_child(self.projects_dir, clean_name)
        if primary.is_dir():
            return primary
        if self.legacy_projects_dir is not None and self.legacy_projects_dir.is_dir():
            legacy = self._validate_direct_child(self.legacy_projects_dir, clean_name)
            if legacy.is_dir():
                return legacy
        return primary

    @staticmethod
    def _project_id(project_id: UUID | str) -> str:
        try:
            return str(UUID(str(project_id)))
        except ValueError as exc:
            raise ProjectNotFoundError("ID progetto non valido.") from exc

    @staticmethod
    def _timestamp(value: datetime) -> str:
        return value.isoformat()

    @staticmethod
    def _write_document(path: Path, document: ProjectDocument) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                newline="\n",
                dir=path.parent,
                prefix=f".{path.name}.",
                suffix=".tmp",
                delete=False,
            ) as temporary_file:
                temporary_path = Path(temporary_file.name)
                json.dump(
                    document.model_dump(mode="json"),
                    temporary_file,
                    ensure_ascii=False,
                    indent=2,
                )
                temporary_file.write("\n")
                temporary_file.flush()
                os.fsync(temporary_file.fileno())
            os.replace(temporary_path, path)
        finally:
            if temporary_path is not None and temporary_path.exists():
                temporary_path.unlink()

    @classmethod
    def _read_document(cls, path: Path) -> tuple[ProjectDocument, bool]:
        if path.is_symlink():
            raise ProjectDataError("Il file project.json non può essere un collegamento simbolico.")
        try:
            raw_document: Any = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError as exc:
            raise ProjectNotFoundError("Il file project.json non è stato trovato.") from exc
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ProjectDataError(f"Impossibile leggere {path.name}: {exc}") from exc

        if not isinstance(raw_document, dict):
            raise ProjectDataError("Il contenuto di project.json deve essere un oggetto JSON.")

        version = raw_document.get("schema_version", 0)
        if isinstance(version, bool) or not isinstance(version, int):
            raise ProjectDataError(f"Versione schema project.json non supportata: {version}.")
        migrated = False
        if version in {0, 1}:
            created_at = raw_document.get("created_at")
            raw_document = {
                "schema_version": 2,
                "id": raw_document.get("id"),
                "name": raw_document.get("name"),
                "description": raw_document.get("description", ""),
                "created_at": created_at,
                "updated_at": raw_document.get("updated_at", created_at),
                "source_media": raw_document.get("source_media", []),
            }
            migrated = True
        elif version != 2:
            raise ProjectDataError(f"Versione schema project.json non supportata: {version}.")

        # Resiliently normalize legacy absolute stored_path entries to POSIX relative paths
        media_list = raw_document.get("source_media")
        if isinstance(media_list, list):
            for entry in media_list:
                if not isinstance(entry, dict):
                    continue
                sp = entry.get("stored_path")
                if not isinstance(sp, str):
                    continue
                norm_sp = sp.replace("\\", "/")
                win_probe = PureWindowsPath(sp)
                if win_probe.is_absolute() or norm_sp.startswith("/") or bool(win_probe.drive):
                    parts = [p for p in norm_sp.split("/") if p and p != "."]
                    if ".." not in parts and len(parts) >= 2:
                        for anchor in (CLEAN_MEDIA_DIR, "source"):
                            if parts[-2].casefold() == anchor.casefold():
                                entry["stored_path"] = f"{anchor}/{parts[-1]}"
                                migrated = True
                                break

        try:
            return ProjectDocument.model_validate(raw_document), migrated
        except ValidationError as exc:
            raise ProjectDataError(f"project.json non valido: {exc}") from exc
