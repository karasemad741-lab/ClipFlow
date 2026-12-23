from __future__ import annotations

import logging
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from backend.services.metadata_service import VideoAnalysisError, resolve_ffmpeg


ROOT_DIR = Path(__file__).resolve().parents[2]
LOGGER = logging.getLogger(__name__)


class AudioProcessingError(Exception):
    pass


@dataclass(frozen=True)
class AudioChunk:
    index: int
    start_seconds: float
    end_seconds: float
    path: Path


class AudioService:
    def __init__(
        self,
        ffmpeg_path: Path | None = None,
        max_chunk_bytes: int = 24_900_000,
        max_chunk_seconds: float = 600,
        overlap_seconds: float = 5,
    ) -> None:
        try:
            self.ffmpeg_path = Path(ffmpeg_path) if ffmpeg_path else resolve_ffmpeg()
        except VideoAnalysisError as exc:
            raise AudioProcessingError(str(exc)) from exc
        if max_chunk_bytes < 1 or max_chunk_seconds <= overlap_seconds or overlap_seconds < 0:
            raise ValueError("Configurazione chunk audio non valida.")
        self.max_chunk_bytes = max_chunk_bytes
        self.max_chunk_seconds = max_chunk_seconds
        self.overlap_seconds = overlap_seconds

    def prepare_audio(
        self,
        source_path: Path,
        audio_directory: Path,
        duration_seconds: float,
    ) -> list[AudioChunk]:
        source_path = Path(source_path)
        audio_directory = Path(audio_directory)
        if not source_path.is_file():
            raise AudioProcessingError("Il video sorgente non è disponibile.")
        if duration_seconds <= 0:
            raise AudioProcessingError("La durata del video non è valida.")
        self._ensure_directory(audio_directory)

        extracted_audio = audio_directory / "original.flac"
        if extracted_audio.is_symlink():
            raise AudioProcessingError("Il file audio preparato non può essere un collegamento simbolico.")
        if not extracted_audio.is_file():
            temporary_audio = audio_directory / f".extract-{uuid4().hex}.flac"
            try:
                self._run_ffmpeg(
                    [
                        str(self.ffmpeg_path),
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-i",
                        str(source_path),
                        "-map",
                        "0:a:0",
                        "-vn",
                        "-ac",
                        "1",
                        "-ar",
                        "16000",
                        "-c:a",
                        "flac",
                        str(temporary_audio),
                    ],
                    timeout_seconds=max(120, duration_seconds * 3 + 30),
                )
                if not temporary_audio.is_file() or temporary_audio.stat().st_size == 0:
                    raise AudioProcessingError("FFmpeg non ha prodotto un file audio valido.")
                os.replace(temporary_audio, extracted_audio)
            finally:
                if temporary_audio.exists():
                    temporary_audio.unlink()

        if extracted_audio.stat().st_size <= self.max_chunk_bytes:
            return [AudioChunk(0, 0, duration_seconds, extracted_audio)]

        chunk_source = self._ensure_pcm_chunk_source(
            extracted_audio,
            audio_directory,
            duration_seconds,
        )
        chunk_directory = audio_directory / "chunks"
        self._ensure_directory(chunk_directory)
        target_seconds = min(self.max_chunk_seconds, duration_seconds)
        for _ in range(10):
            ranges = self._chunk_ranges(
                duration_seconds,
                target_seconds,
                self.overlap_seconds,
            )
            chunks = [
                self._write_chunk(
                    chunk_source,
                    chunk_directory,
                    index,
                    start_seconds,
                    end_seconds,
                )
                for index, (start_seconds, end_seconds) in enumerate(ranges)
            ]
            oversized = [chunk for chunk in chunks if chunk.path.stat().st_size > self.max_chunk_bytes]
            if not oversized:
                try:
                    chunk_source.unlink()
                except OSError:
                    LOGGER.warning("Non è stato possibile rimuovere l'audio PCM temporaneo.")
                return chunks
            largest_bytes = max(chunk.path.stat().st_size for chunk in oversized)
            target_seconds *= min(0.8, self.max_chunk_bytes / largest_bytes * 0.9)
            if target_seconds <= self.overlap_seconds + 0.25:
                break

        raise AudioProcessingError(
            "Non è stato possibile suddividere l'audio sotto il limite di upload Groq."
        )

    def _ensure_pcm_chunk_source(
        self,
        extracted_audio: Path,
        audio_directory: Path,
        duration_seconds: float,
    ) -> Path:
        chunk_source = audio_directory / "chunk-source.wav"
        if chunk_source.is_symlink():
            raise AudioProcessingError(
                "Il file audio temporaneo non può essere un collegamento simbolico."
            )
        if not chunk_source.is_file() or chunk_source.stat().st_size == 0:
            temporary_audio = audio_directory / f".chunk-source-{uuid4().hex}.wav"
            try:
                self._run_ffmpeg(
                    [
                        str(self.ffmpeg_path),
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-i",
                        str(extracted_audio),
                        "-map",
                        "0:a:0",
                        "-vn",
                        "-ac",
                        "1",
                        "-ar",
                        "16000",
                        "-c:a",
                        "pcm_s16le",
                        str(temporary_audio),
                    ],
                    timeout_seconds=max(120, duration_seconds * 3 + 30),
                )
                if not temporary_audio.is_file() or temporary_audio.stat().st_size == 0:
                    raise AudioProcessingError("FFmpeg non ha prodotto una sorgente PCM valida.")
                os.replace(temporary_audio, chunk_source)
            finally:
                if temporary_audio.exists():
                    temporary_audio.unlink()
        return chunk_source

    def _write_chunk(
        self,
        chunk_source: Path,
        chunk_directory: Path,
        index: int,
        start_seconds: float,
        end_seconds: float,
    ) -> AudioChunk:
        chunk_path = chunk_directory / (
            f"chunk_{index:04d}_{round(start_seconds * 1000)}_{round(end_seconds * 1000)}.flac"
        )
        if chunk_path.is_symlink():
            raise AudioProcessingError("Il file chunk non può essere un collegamento simbolico.")
        if not chunk_path.is_file() or chunk_path.stat().st_size == 0:
            temporary_chunk = chunk_directory / f".chunk-{uuid4().hex}.flac"
            try:
                self._run_ffmpeg(
                    [
                        str(self.ffmpeg_path),
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-ss",
                        f"{start_seconds:.3f}",
                        "-i",
                        str(chunk_source),
                        "-t",
                        f"{end_seconds - start_seconds:.3f}",
                        "-map",
                        "0:a:0",
                        "-vn",
                        "-ac",
                        "1",
                        "-ar",
                        "16000",
                        "-c:a",
                        "flac",
                        str(temporary_chunk),
                    ],
                    timeout_seconds=max(120, (end_seconds - start_seconds) * 3 + 30),
                )
                if not temporary_chunk.is_file() or temporary_chunk.stat().st_size == 0:
                    raise AudioProcessingError("FFmpeg non ha prodotto un chunk audio valido.")
                os.replace(temporary_chunk, chunk_path)
            finally:
                if temporary_chunk.exists():
                    temporary_chunk.unlink()
        return AudioChunk(index, start_seconds, end_seconds, chunk_path)

    @staticmethod
    def _chunk_ranges(
        duration_seconds: float,
        chunk_seconds: float,
        overlap_seconds: float,
    ) -> list[tuple[float, float]]:
        if chunk_seconds <= overlap_seconds:
            raise AudioProcessingError("La durata del chunk deve superare la sovrapposizione.")
        ranges: list[tuple[float, float]] = []
        start_seconds = 0.0
        while start_seconds < duration_seconds:
            end_seconds = min(duration_seconds, start_seconds + chunk_seconds)
            ranges.append((start_seconds, end_seconds))
            if end_seconds >= duration_seconds:
                break
            next_start = end_seconds - overlap_seconds
            if next_start <= start_seconds:
                raise AudioProcessingError("Impossibile avanzare nella suddivisione dell'audio.")
            start_seconds = next_start
        return ranges

    @staticmethod
    def _ensure_directory(path: Path) -> None:
        if path.is_symlink():
            raise AudioProcessingError("Il percorso dei file audio non è valido.")
        path.mkdir(parents=True, exist_ok=True)
        if not path.is_dir():
            raise AudioProcessingError("La cartella dei file audio non è disponibile.")

    @staticmethod
    def _run_ffmpeg(command: list[str], timeout_seconds: float) -> None:
        try:
            result = subprocess.run(
                command,
                cwd=ROOT_DIR,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout_seconds,
                check=False,
                shell=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise AudioProcessingError("L'elaborazione audio ha superato il tempo massimo.") from exc
        except OSError as exc:
            raise AudioProcessingError("Impossibile avviare FFmpeg per l'audio.") from exc
        if result.returncode != 0:
            if "matches no streams" in result.stderr or "does not contain any stream" in result.stderr:
                raise AudioProcessingError("Il video sorgente non contiene una traccia audio.")
            LOGGER.warning("FFmpeg audio è terminato con codice %s.", result.returncode)
            raise AudioProcessingError("FFmpeg non è riuscito a estrarre o dividere l'audio.")
