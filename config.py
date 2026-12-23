from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath


ROOT_DIR = Path(__file__).resolve().parent
ENV_FILE = ROOT_DIR / ".env"
WORKSPACE_ENV_VAR = "CLIPFLOW_WORKSPACE_DIR"
DEFAULT_LLM_TRANSLATION_CHAIN = (
    "groq:openai/gpt-oss-120b,"
    "groq:qwen/qwen3.8-27b,"
    "groq:openai/gpt-oss-20b,"
    "openrouter:openrouter/free"
)

PROJECTS_DIR_NAME = "I Miei Progetti"
MUSIC_DIR_NAME = "La Mia Musica"
FONTS_DIR_NAME = "I Miei Font"
SYSTEM_DIR_NAME = "_Sistema"


@dataclass(frozen=True)
class WorkspacePaths:
    portable: bool
    workspace_root: Path
    projects_dir: Path
    legacy_projects_dir: Path | None
    music_dir: Path
    legacy_music_dirs: tuple[Path, ...]
    fonts_dir: Path
    legacy_fonts_dir: Path | None
    system_dir: Path
    data_dir: Path
    database_path: Path
    preferences_path: Path
    last_settings_path: Path
    temp_dir: Path
    frame_cache_dir: Path
    render_cache_dir: Path
    downloads_dir: Path
    logs_dir: Path
    ffmpeg_dir: Path


def resolve_workspace_paths(workspace_dir: Path | str | None = None) -> WorkspacePaths:
    """Resolve portable or dev workspace directories without hardcoding drive letters."""
    raw_override = (
        str(workspace_dir).strip()
        if workspace_dir is not None
        else os.getenv(WORKSPACE_ENV_VAR, "").strip()
    )
    in_portable_tree = ROOT_DIR.parent.name == SYSTEM_DIR_NAME
    portable = bool(raw_override) or in_portable_tree

    if raw_override:
        ws_root = Path(raw_override).expanduser().resolve()
    elif in_portable_tree:
        ws_root = ROOT_DIR.parents[1].resolve()
    else:
        ws_root = ROOT_DIR.resolve()

    if portable:
        system_dir = ws_root / SYSTEM_DIR_NAME
        data_dir = system_dir / "dati"
        temp_dir = data_dir / "temp"
        return WorkspacePaths(
            portable=True,
            workspace_root=ws_root,
            projects_dir=ws_root / PROJECTS_DIR_NAME,
            legacy_projects_dir=ws_root / "data" / "Projects",
            music_dir=ws_root / MUSIC_DIR_NAME,
            legacy_music_dirs=(ws_root / "data" / "Music", ws_root / "data" / "music"),
            fonts_dir=ws_root / FONTS_DIR_NAME,
            legacy_fonts_dir=ROOT_DIR / "fonts",
            system_dir=system_dir,
            data_dir=data_dir,
            database_path=data_dir / "clipflow.db",
            preferences_path=data_dir / "impostazioni_utente.json",
            last_settings_path=data_dir / "last_settings.json",
            temp_dir=temp_dir,
            frame_cache_dir=temp_dir / "frame_cache",
            render_cache_dir=temp_dir / "render_cache",
            downloads_dir=temp_dir / "downloads",
            logs_dir=data_dir / "logs",
            ffmpeg_dir=system_dir / "ffmpeg" / "bin",
        )

    data_dir = ws_root / "data"
    temp_dir = data_dir / "temp"
    return WorkspacePaths(
        portable=False,
        workspace_root=ws_root,
        projects_dir=ws_root / PROJECTS_DIR_NAME,
        legacy_projects_dir=data_dir / "Projects",
        music_dir=ws_root / MUSIC_DIR_NAME,
        legacy_music_dirs=(data_dir / "Music", data_dir / "music"),
        fonts_dir=ws_root / FONTS_DIR_NAME,
        legacy_fonts_dir=ws_root / "fonts",
        system_dir=data_dir,
        data_dir=data_dir,
        database_path=data_dir / "clipflow.db",
        preferences_path=data_dir / "impostazioni_utente.json",
        last_settings_path=data_dir / "last_settings.json",
        temp_dir=temp_dir,
        frame_cache_dir=temp_dir / "frame_cache",
        render_cache_dir=temp_dir / "render_cache",
        downloads_dir=data_dir / "Downloads",
        logs_dir=data_dir / "logs",
        ffmpeg_dir=ws_root / "ffmpeg" / "bin",
    )


def normalize_relative_path(path: Path | str, base_dir: Path) -> str:
    """Return a POSIX-normalized relative path inside base_dir; raises ValueError if outside."""
    base_resolved = Path(base_dir).resolve()
    target = Path(path)
    if not target.is_absolute():
        target = base_resolved / target
    target_resolved = target.resolve()
    relative = target_resolved.relative_to(base_resolved)
    if any(part == ".." for part in relative.parts):
        raise ValueError("Percorso relativo non valido.")
    return relative.as_posix()


def resolve_portable_path(
    stored_path: str,
    base_dir: Path,
    *,
    allowed_subdirs: tuple[str, ...] = (),
) -> Path:
    """Resolve a stored POSIX relative path (or recover a legacy absolute path) strictly inside base_dir."""
    raw = (stored_path or "").strip()
    if not raw or "\x00" in raw:
        raise ValueError("Percorso archiviato vuoto o non valido.")
    base_resolved = Path(base_dir).resolve()

    normalized = raw.replace("\\", "/")
    win_probe = PureWindowsPath(raw)
    is_abs = win_probe.is_absolute() or normalized.startswith("/") or bool(win_probe.drive)

    candidate_parts: tuple[str, ...] | None = None
    if not is_abs:
        posix = PurePosixPath(normalized)
        if any(part in {"", ".", ".."} for part in posix.parts):
            raise ValueError("Il percorso contiene segmenti non consentiti.")
        candidate_parts = posix.parts
    else:
        # Resilient recovery for legacy absolute paths from another PC/USB drive:
        # locate an allowed subdir anchor in the path tail and rebase onto base_dir.
        raw_parts = [p for p in normalized.split("/") if p and p != "."]
        if any(p == ".." for p in raw_parts):
            raise ValueError("Il percorso assoluto contiene segmenti non consentiti.")
        lower_allowed = {item.casefold(): item for item in allowed_subdirs}
        for idx in range(len(raw_parts) - 1, -1, -1):
            key = raw_parts[idx].casefold()
            if key in lower_allowed:
                tail = raw_parts[idx + 1 :]
                if tail:
                    candidate_parts = (lower_allowed[key], *tail)
                    break
        if candidate_parts is None:
            raise ValueError("Impossibile risolvere il percorso assoluto nel workspace corrente.")

    if allowed_subdirs and candidate_parts[0] not in allowed_subdirs:
        raise ValueError("Sottocartella non consentita nel percorso archiviato.")

    target = base_resolved.joinpath(*candidate_parts)
    if target.is_symlink():
        raise ValueError("I collegamenti simbolici non sono consentiti.")
    resolved = target.resolve()
    try:
        resolved.relative_to(base_resolved)
    except ValueError as exc:
        raise ValueError("Il percorso risolto esce dalla cartella consentita.") from exc
    return target


def _clean_env_value(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        value = value[1:-1].strip()
    return value


def _candidate_env_files() -> list[Path]:
    default_env = ROOT_DIR / ".env"
    if ENV_FILE != default_env:
        return [ENV_FILE]
    ws = resolve_workspace_paths()
    if not ws.portable:
        return [ENV_FILE]
    candidates = [
        ws.system_dir / ".env",
        ws.data_dir / ".env",
        ws.workspace_root / ".env",
        ENV_FILE,
    ]
    seen: set[Path] = set()
    unique: list[Path] = []
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved not in seen:
            seen.add(resolved)
            unique.append(candidate)
    return unique


def _load_env_file() -> None:
    env_file = next((path for path in _candidate_env_files() if path.is_file()), None)
    if env_file is None:
        return

    for line in env_file.read_text(encoding="utf-8").splitlines():
        entry = line.strip()
        if not entry or entry.startswith("#") or "=" not in entry:
            continue
        key, value = entry.split("=", 1)
        key = key.strip()
        value = _clean_env_value(value)
        current_value = os.environ.get(key)
        if key and (current_value is None or not current_value.strip()):
            os.environ[key] = value


@dataclass(frozen=True)
class Settings:
    groq_api_key: str
    openrouter_api_key: str
    groq_model: str
    llm_translation_chain: str
    app_host: str
    app_port: int


def load_settings() -> Settings:
    _load_env_file()

    host = os.getenv("APP_HOST", "0.0.0.0").strip()
    if host not in {"0.0.0.0", "127.0.0.1"}:
        raise ValueError("APP_HOST must be 0.0.0.0 or 127.0.0.1")

    try:
        port = int(os.getenv("APP_PORT", "8765"))
    except ValueError as exc:
        raise ValueError("APP_PORT must be an integer from 1 to 65535") from exc
    if not 1 <= port <= 65535:
        raise ValueError("APP_PORT must be an integer from 1 to 65535")

    return Settings(
        groq_api_key=_clean_env_value(os.getenv("GROQ_API_KEY", "")),
        openrouter_api_key=_clean_env_value(os.getenv("OPENROUTER_API_KEY", "")),
        groq_model=os.getenv("GROQ_MODEL", "whisper-large-v3-turbo").strip(),
        llm_translation_chain=(
            _clean_env_value(os.getenv("LLM_TRANSLATION_CHAIN", ""))
            or DEFAULT_LLM_TRANSLATION_CHAIN
        ),
        app_host=host,
        app_port=port,
    )
