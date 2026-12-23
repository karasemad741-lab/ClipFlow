from __future__ import annotations

import json
import logging
import math
import shutil
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

from config import resolve_workspace_paths


ROOT_DIR = Path(__file__).resolve().parents[2]
SUPPORTED_VIDEO_EXTENSIONS = {".mp4", ".mov"}
LOGGER = logging.getLogger(__name__)


class VideoAnalysisError(Exception):
    pass


class UnsupportedVideoFormatError(Exception):
    pass


@dataclass(frozen=True)
class VideoMetadata:
    duration_seconds: float
    width: int
    height: int
    fps: float | None
    video_codec: str
    audio_codec: str | None
    format_name: str


def _bundled_binary_candidates(binary_name: str) -> list[Path]:
    ws = resolve_workspace_paths()
    exe_name = f"{binary_name}.exe" if binary_name and not binary_name.endswith(".exe") else binary_name
    return [
        ws.ffmpeg_dir / exe_name,
        ROOT_DIR.parent / "ffmpeg" / "bin" / exe_name,
        ROOT_DIR / "ffmpeg" / "bin" / exe_name,
    ]


def resolve_ffprobe() -> Path:
    candidates = _bundled_binary_candidates("ffprobe")
    path_from_path = shutil.which("ffprobe")
    if path_from_path:
        candidates.append(Path(path_from_path))
    candidates.append(Path(r"C:\ffmpeg\bin\ffprobe.exe"))
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise VideoAnalysisError("FFprobe non è disponibile. Verifica l'installazione di FFmpeg.")


def resolve_ffmpeg() -> Path:
    candidates = _bundled_binary_candidates("ffmpeg")
    path_from_path = shutil.which("ffmpeg")
    if path_from_path:
        candidates.append(Path(path_from_path))
    candidates.append(Path(r"C:\ffmpeg\bin\ffmpeg.exe"))
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise VideoAnalysisError("FFmpeg non è disponibile.")


class MetadataService:
    def __init__(self, ffprobe_path: Path | None = None) -> None:
        self.ffprobe_path = Path(ffprobe_path) if ffprobe_path else None

    def analyze(self, video_path: Path) -> VideoMetadata:
        video_path = Path(video_path)
        if video_path.suffix.lower() not in SUPPORTED_VIDEO_EXTENSIONS:
            raise UnsupportedVideoFormatError("Sono supportati solo i video MP4 e MOV.")
        if not video_path.is_file():
            raise VideoAnalysisError("Il file video non è disponibile.")

        executable = self.ffprobe_path or resolve_ffprobe()
        command = [
            str(executable),
            "-v",
            "error",
            "-show_entries",
            "format=duration,format_name:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration",
            "-of",
            "json",
            str(video_path),
        ]
        try:
            result = subprocess.run(
                command,
                cwd=ROOT_DIR,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise VideoAnalysisError("L'analisi del video ha superato il tempo massimo.") from exc
        except OSError as exc:
            raise VideoAnalysisError("Impossibile avviare FFprobe.") from exc

        if result.returncode != 0:
            LOGGER.warning("FFprobe ha rifiutato %s: %s", video_path.name, result.stderr[-1000:])
            raise VideoAnalysisError("Il file non è un video valido o FFprobe non è riuscito ad analizzarlo.")
        try:
            metadata: Any = json.loads(result.stdout)
        except json.JSONDecodeError as exc:
            raise VideoAnalysisError("FFprobe ha restituito metadati non validi.") from exc

        return self._parse_metadata(metadata)

    @classmethod
    def _parse_metadata(cls, metadata: Any) -> VideoMetadata:
        if not isinstance(metadata, dict):
            raise VideoAnalysisError("FFprobe ha restituito metadati non validi.")
        streams = metadata.get("streams")
        if not isinstance(streams, list) or not all(isinstance(stream, dict) for stream in streams):
            raise VideoAnalysisError("Il file non contiene tracce video.")
        video_stream = next(
            (stream for stream in streams if stream.get("codec_type") == "video"),
            None,
        )
        if not isinstance(video_stream, dict):
            raise VideoAnalysisError("Il file non contiene una traccia video.")

        format_info = metadata.get("format")
        if not isinstance(format_info, dict):
            format_info = {}
        try:
            duration_value = format_info.get("duration") or video_stream.get("duration")
            duration = float(duration_value)
            width = int(video_stream["width"])
            height = int(video_stream["height"])
            video_codec = str(video_stream["codec_name"])
            format_name = str(format_info["format_name"])
        except (KeyError, TypeError, ValueError) as exc:
            raise VideoAnalysisError("FFprobe non ha restituito durata o risoluzione validi.") from exc
        if not math.isfinite(duration) or duration <= 0 or width <= 0 or height <= 0:
            raise VideoAnalysisError("FFprobe non ha restituito durata o risoluzione validi.")

        fps = cls._parse_rate(
            video_stream.get("avg_frame_rate") or video_stream.get("r_frame_rate")
        )
        audio_stream = next(
            (stream for stream in streams if stream.get("codec_type") == "audio"),
            None,
        )
        audio_codec = audio_stream.get("codec_name") if isinstance(audio_stream, dict) else None
        if not format_name:
            raise VideoAnalysisError("FFprobe non ha identificato il formato del video.")
        return VideoMetadata(
            duration_seconds=duration,
            width=width,
            height=height,
            fps=fps,
            video_codec=video_codec,
            audio_codec=str(audio_codec) if audio_codec else None,
            format_name=format_name,
        )

    @staticmethod
    def _parse_rate(value: object) -> float | None:
        if not isinstance(value, str) or not value:
            return None
        try:
            rate = float(Fraction(value))
        except (ValueError, ZeroDivisionError):
            return None
        return rate if math.isfinite(rate) and rate > 0 else None
