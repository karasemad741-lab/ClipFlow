from __future__ import annotations

import logging
import shutil
import time
from pathlib import Path

from config import WorkspacePaths, resolve_workspace_paths

LOGGER = logging.getLogger(__name__)
DEFAULT_MAX_FRAME_CACHE_ENTRIES = 12
DEFAULT_MAX_FRAME_CACHE_AGE_SECONDS = 24 * 3600
_TEMP_FILE_MARKERS = (".tmp", ".partial.mp4", ".part", ".ytdl")


def _is_orphan_temp_file(path: Path) -> bool:
    name = path.name.lower()
    if name.startswith(".") and (
        name.endswith(".tmp")
        or ".partial." in name
        or name.startswith(".upload-")
        or name.startswith(".frame-")
        or name.startswith(".browser-")
    ):
        return True
    return any(name.endswith(marker) for marker in _TEMP_FILE_MARKERS)


def cleanup_temporary_files(
    workspace_paths: WorkspacePaths | None = None,
    *,
    max_frame_cache_entries: int = DEFAULT_MAX_FRAME_CACHE_ENTRIES,
    max_frame_cache_age_hours: float = 24.0,
) -> dict[str, int]:
    """Remove orphan temp files, stale frame caches, and empty temp dirs without touching user projects."""
    ws = workspace_paths or resolve_workspace_paths()
    removed_files = 0
    removed_dirs = 0
    freed_bytes = 0
    now = time.time()
    max_age_seconds = max(0.0, float(max_frame_cache_age_hours) * 3600.0)

    def _safe_unlink(target: Path) -> bool:
        nonlocal removed_files, freed_bytes
        if target.is_symlink() or not target.is_file():
            return False
        try:
            size = target.stat().st_size
            target.unlink(missing_ok=True)
            removed_files += 1
            freed_bytes += size
            return True
        except OSError:
            return False

    # 1. Prune frame cache (age + LRU cap) and orphan temp files inside frame_cache_dir
    frame_dir = ws.frame_cache_dir
    if frame_dir.is_dir() and not frame_dir.is_symlink():
        png_entries: list[tuple[float, Path]] = []
        try:
            for item in frame_dir.iterdir():
                if item.is_symlink():
                    continue
                if item.is_file():
                    if _is_orphan_temp_file(item):
                        _safe_unlink(item)
                        continue
                    if item.suffix.lower() == ".png":
                        try:
                            mtime = item.stat().st_mtime
                        except OSError:
                            continue
                        if max_age_seconds > 0 and (now - mtime) > max_age_seconds:
                            _safe_unlink(item)
                        else:
                            png_entries.append((mtime, item))
            if len(png_entries) > max_frame_cache_entries:
                png_entries.sort(key=lambda pair: pair[0], reverse=True)
                for _, stale in png_entries[max_frame_cache_entries:]:
                    _safe_unlink(stale)
        except OSError:
            pass

    # 2. Clean stale render_cache temp subdirectories and orphan files
    render_cache = ws.render_cache_dir
    if render_cache.is_dir() and not render_cache.is_symlink():
        try:
            for item in list(render_cache.iterdir()):
                if item.is_symlink():
                    continue
                if item.is_file() and _is_orphan_temp_file(item):
                    _safe_unlink(item)
                elif item.is_dir():
                    try:
                        # Remove leftover temp render/preview folders whose files are temp/partial or empty
                        for sub in list(item.rglob("*")):
                            if sub.is_file() and not sub.is_symlink():
                                if _is_orphan_temp_file(sub) or sub.suffix.lower() in {".ass", ".png"}:
                                    _safe_unlink(sub)
                        if not any(item.iterdir()):
                            shutil.rmtree(item, ignore_errors=True)
                            removed_dirs += 1
                    except OSError:
                        pass
        except OSError:
            pass

    # 3. Clean orphan .tmp / .partial files inside temp_dir root and downloads_dir
    for directory in (ws.temp_dir, ws.downloads_dir):
        if not directory.is_dir() or directory.is_symlink():
            continue
        try:
            for item in list(directory.iterdir()):
                if item.is_symlink():
                    continue
                if item.is_file() and _is_orphan_temp_file(item):
                    _safe_unlink(item)
                elif item.is_dir() and item not in {ws.frame_cache_dir, ws.render_cache_dir}:
                    try:
                        if not any(item.iterdir()):
                            item.rmdir()
                            removed_dirs += 1
                    except OSError:
                        pass
        except OSError:
            pass

    # 4. Remove orphan .tmp files in data_dir (never touching .db, .json, or user projects)
    if ws.data_dir.is_dir() and not ws.data_dir.is_symlink():
        try:
            for item in list(ws.data_dir.iterdir()):
                if item.is_symlink() or not item.is_file():
                    continue
                if _is_orphan_temp_file(item):
                    _safe_unlink(item)
        except OSError:
            pass

    if removed_files or removed_dirs:
        LOGGER.info(
            "Pulizia temporanei completata: %d file, %d cartelle vuote (%.2f MB liberati).",
            removed_files,
            removed_dirs,
            freed_bytes / (1024 * 1024),
        )
    return {
        "removed_files": removed_files,
        "removed_dirs": removed_dirs,
        "freed_bytes": freed_bytes,
    }
