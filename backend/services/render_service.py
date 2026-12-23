from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, BinaryIO, Callable
from uuid import UUID, uuid4

from pydantic import ValidationError

from config import resolve_workspace_paths
from backend.models import (
    BackgroundMusicOptions,
    MusicPreviewRequest,
    RenderedVideoEntry,
    SourceMedia,
    SystemCapabilities,
    VideoRenderJob,
    VideoRenderRequest,
    compute_job_timing,
)
from backend.project_manager import (
    CLEAN_RENDERS_DIR,
    ProjectDataError,
    ProjectManager,
    ProjectNotFoundError,
)
from backend.services.groq_service import (
    GroqTranscriptionService,
    SourceMediaNotFoundError,
    TranscriptNotReadyError,
)
from backend.services.llm_translation_service import (
    LLMTranslationError,
    TranslationApprovalError,
)
from backend.services.metadata_service import VideoAnalysisError, resolve_ffmpeg, resolve_ffprobe
from backend.services.music_service import (
    MusicService,
    MusicServiceError,
    MusicTrackNotFoundError,
)
from backend.services.subtitle_service import (
    PRESETS,
    SubtitleGenerationError,
    SubtitlePreset,
    SubtitleService,
)

ROOT_DIR = Path(__file__).resolve().parents[2]
LOGGER = logging.getLogger(__name__)
RENDER_CACHE_DIR = ROOT_DIR / "data" / "temp" / "render_cache"
MAX_BROWSER_RENDER_BYTES = 2 * 1024 * 1024 * 1024  # 2 GB streaming cap
BROWSER_RENDER_CHUNK_BYTES = 1024 * 1024  # 1 MB chunks
QUALITY_PRESETS = {
    "preview": {"preset": "ultrafast", "crf": "30", "audio_bitrate": "128k"},
    "balanced": {"preset": "veryfast", "crf": "23", "audio_bitrate": "192k"},
    "high": {"preset": "medium", "crf": "18", "audio_bitrate": "192k"},
}
HARDWARE_ENCODER_CANDIDATES: tuple[str, ...] = ("h264_nvenc", "h264_qsv", "h264_amf")
_ENCODER_DETECTION_LOCK = threading.Lock()
_ENCODER_DETECTION_CACHE: dict[str, tuple[str, list[str]]] = {}
DUCKING_PRESETS = {
    "light": {"threshold": 0.03, "ratio": 3.0, "attack": 25, "release": 350, "makeup": 1.0},
    "medium": {"threshold": 0.02, "ratio": 6.0, "attack": 20, "release": 400, "makeup": 1.0},
    "strong": {"threshold": 0.015, "ratio": 10.0, "attack": 15, "release": 500, "makeup": 1.0},
}
OUT_TIME_PATTERN = re.compile(r"^(?:out_time_us|out_time_ms)=(\d+)$")
TERMINAL_STATES = {"completed", "failed", "cancelled", "interrupted"}
ACTIVE_STATES = {"queued", "running"}


class RenderServiceError(Exception):
    pass


class RenderAlreadyRunningError(RenderServiceError):
    pass


class RenderJobNotFoundError(RenderServiceError):
    pass


class RenderJobStateError(RenderServiceError):
    pass


class RenderService:
    def __init__(
        self,
        project_manager: ProjectManager,
        transcription_service: GroqTranscriptionService,
        subtitle_service: SubtitleService,
        ffmpeg_path: Path | None = None,
        ffprobe_path: Path | None = None,
        render_cache_dir: Path | None = None,
        popen_factory: Callable[..., Any] = subprocess.Popen,
        music_service: MusicService | None = None,
        settings_service: Any = None,
    ) -> None:
        self.project_manager = project_manager
        self.transcription_service = transcription_service
        self.subtitle_service = subtitle_service
        self.ffmpeg_path = Path(ffmpeg_path) if ffmpeg_path else None
        self.ffprobe_path = Path(ffprobe_path) if ffprobe_path else None
        self.render_cache_dir = (
            Path(render_cache_dir)
            if render_cache_dir is not None
            else resolve_workspace_paths().render_cache_dir
        )
        self.popen_factory = popen_factory
        self.music_service = music_service or MusicService(ffprobe_path=self.ffprobe_path)
        self.settings_service = settings_service
        self._jobs: dict[str, VideoRenderJob] = {}
        self._manifest_paths: dict[str, Path] = {}
        self._processes: dict[str, Any] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._cancel_requested: set[str] = set()
        self._active_job_id: str | None = None
        self._lock = threading.Lock()
        self._restore_jobs()

    def active_music_track_ids(self) -> set[str]:
        with self._lock:
            active_ids: set[str] = set()
            for job in self._jobs.values():
                if (
                    job.status in ACTIVE_STATES
                    and job.background_music is not None
                    and job.background_music.enabled
                    and job.background_music.track_id
                ):
                    active_ids.add(job.background_music.track_id)
            return active_ids

    @staticmethod
    def _effective_trim_bounds(request: VideoRenderRequest) -> tuple[float | None, float | None]:
        if request.output_mode == "full":
            return None, None
        return request.trim_start_seconds, request.trim_end_seconds

    @staticmethod
    def _probe_encoder_once(ffmpeg: Path, encoder: str) -> bool:
        command = [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=256x256:d=0.04",
            "-frames:v",
            "1",
            "-c:v",
            encoder,
            "-pix_fmt",
            "yuv420p",
            "-f",
            "null",
            "-",
        ]
        try:
            result = subprocess.run(
                command,
                cwd=ROOT_DIR,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
                check=False,
            )
            return result.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    def detect_hardware_encoder(self, *, force: bool = False) -> str:
        caps = self.get_system_capabilities(force=force)
        return caps.video_encoder

    def get_system_capabilities(self, *, force: bool = False) -> SystemCapabilities:
        try:
            ffmpeg = self._resolve_ffmpeg()
            cache_key = str(ffmpeg.resolve())
        except RenderServiceError:
            return SystemCapabilities(
                video_encoder="libx264",
                hardware_accelerated=False,
                available_encoders=["libx264"],
            )
        with _ENCODER_DETECTION_LOCK:
            cached = None if force else _ENCODER_DETECTION_CACHE.get(cache_key)
        if cached is not None:
            selected, available = cached
            return SystemCapabilities(
                video_encoder=selected,
                hardware_accelerated=selected != "libx264",
                available_encoders=list(available),
            )
        available: list[str] = []
        for candidate in HARDWARE_ENCODER_CANDIDATES:
            if self._probe_encoder_once(ffmpeg, candidate):
                available.append(candidate)
        available.append("libx264")
        selected = available[0]
        with _ENCODER_DETECTION_LOCK:
            _ENCODER_DETECTION_CACHE[cache_key] = (selected, list(available))
        LOGGER.info(
            "Encoder video selezionato: %s (disponibili: %s)",
            selected,
            ", ".join(available),
        )
        return SystemCapabilities(
            video_encoder=selected,
            hardware_accelerated=selected != "libx264",
            available_encoders=list(available),
        )

    @staticmethod
    def _video_encoder_args(video_encoder: str, quality_preset: str) -> list[str]:
        quality = QUALITY_PRESETS[quality_preset]
        if video_encoder == "h264_nvenc":
            nvenc_preset = {"preview": "p1", "balanced": "p4", "high": "p6"}[quality_preset]
            nvenc_cq = {"preview": "28", "balanced": "23", "high": "19"}[quality_preset]
            return [
                "-c:v",
                "h264_nvenc",
                "-preset",
                nvenc_preset,
                "-rc",
                "vbr",
                "-cq",
                nvenc_cq,
                "-b:v",
                "0",
                "-pix_fmt",
                "yuv420p",
            ]
        if video_encoder == "h264_qsv":
            qsv_preset = {"preview": "veryfast", "balanced": "faster", "high": "medium"}[quality_preset]
            qsv_quality = {"preview": "28", "balanced": "23", "high": "19"}[quality_preset]
            return [
                "-c:v",
                "h264_qsv",
                "-preset",
                qsv_preset,
                "-global_quality",
                qsv_quality,
                "-pix_fmt",
                "yuv420p",
            ]
        if video_encoder == "h264_amf":
            amf_quality = {"preview": "speed", "balanced": "balanced", "high": "quality"}[quality_preset]
            amf_qp = {"preview": "28", "balanced": "23", "high": "19"}[quality_preset]
            return [
                "-c:v",
                "h264_amf",
                "-quality",
                amf_quality,
                "-rc",
                "cqp",
                "-qp_i",
                amf_qp,
                "-qp_p",
                amf_qp,
                "-pix_fmt",
                "yuv420p",
            ]
        return [
            "-c:v",
            "libx264",
            "-preset",
            quality["preset"],
            "-crf",
            quality["crf"],
            "-pix_fmt",
            "yuv420p",
        ]

    def start_render(
        self,
        project_id: UUID | str,
        request: VideoRenderRequest,
    ) -> VideoRenderJob:
        self.subtitle_service.translation_service.require_render_approvals(
            project_id,
            request.source_media_id,
        )
        project, media = self._get_project_media(project_id, request.source_media_id)
        source_path = self._source_path(project.id, media)
        self._verify_source_hash(source_path, media.sha256)
        req_trim_start, req_trim_end = self._effective_trim_bounds(request)
        self.subtitle_service.resolve_trim_window(
            media.duration_seconds,
            req_trim_start,
            req_trim_end,
        )
        if request.background_music is not None and request.background_music.enabled:
            assert request.background_music.track_id is not None
            self.music_service.resolve_track_path(request.background_music.track_id)
        if self.settings_service is not None:
            try:
                self.settings_service.record_from_render_request(project.id, request)
            except Exception as exc:
                LOGGER.warning("Auto-salvataggio impostazioni render ignorato: %s", exc)
        output_directory = self._render_directory(project.id)
        manifests_directory = self._render_manifests_directory(project.id)
        now = datetime.now(timezone.utc)
        job = VideoRenderJob(
            id=uuid4(),
            project_id=project.id,
            source_media_id=media.id,
            status="queued",
            progress=0,
            message="Rendering in coda.",
            aspect_ratio=request.aspect_ratio,
            crop_position=request.crop_position,
            crop_offset_percent=request.crop_offset_percent,
            background_fill_mode=request.background_fill_mode,
            quality_preset=request.quality_preset,
            style_options=self.subtitle_service._apply_legacy_options(
                request.style_options,
                request.subtitle_preset,
                request.karaoke,
            ),
            background_music=(
                request.background_music.model_copy()
                if request.background_music is not None
                else None
            ),
            title_overlay=(
                request.title_overlay.model_copy()
                if request.title_overlay is not None
                else None
            ),
            trim_start_seconds=req_trim_start,
            trim_end_seconds=req_trim_end,
            created_at=now,
            updated_at=now,
        )
        job_key = str(job.id)
        manifest_path = manifests_directory / f"{job_key}.json"
        with self._lock:
            if self._active_job_id:
                active = self._jobs.get(self._active_job_id)
                if active and active.status in ACTIVE_STATES:
                    raise RenderAlreadyRunningError(
                        "È già attivo un rendering; attendi il completamento o annullalo."
                    )
                self._active_job_id = None
            self._jobs[job_key] = job
            self._manifest_paths[job_key] = manifest_path
            self._active_job_id = job_key
            try:
                self._persist_job(job_key)
            except RenderServiceError:
                self._jobs.pop(job_key, None)
                self._manifest_paths.pop(job_key, None)
                self._active_job_id = None
                raise
            thread = threading.Thread(
                target=self._run_render,
                args=(job_key, project, media, source_path, request),
                name=f"video-render-{job_key}",
                daemon=True,
            )
            self._threads[job_key] = thread
            thread.start()
        return job.model_copy()

    def get_job(
        self,
        project_id: UUID | str,
        job_id: UUID | str,
    ) -> VideoRenderJob:
        try:
            project_key = str(UUID(str(project_id)))
            job_key = str(UUID(str(job_id)))
        except ValueError as exc:
            raise RenderJobNotFoundError("Rendering non trovato.") from exc
        with self._lock:
            job = self._jobs.get(job_key)
            if job is None or str(job.project_id) != project_key:
                raise RenderJobNotFoundError("Rendering non trovato.")
            return job.model_copy()

    def cancel_render(
        self,
        project_id: UUID | str,
        job_id: UUID | str,
    ) -> VideoRenderJob:
        job = self.get_job(project_id, job_id)
        job_key = str(job.id)
        with self._lock:
            current = self._jobs[job_key]
            if current.status not in ACTIVE_STATES:
                raise RenderJobStateError("Il rendering non è più attivo.")
            self._cancel_requested.add(job_key)
            process = self._processes.get(job_key)
        if process is not None and process.poll() is None:
            self._terminate_process(process)
        elif current.status == "queued":
            self._finish_job(
                job_key,
                status="cancelled",
                progress=0,
                message="Rendering annullato.",
                error=None,
            )
        return self.get_job(project_id, job_id)

    def output_path(self, project_id: UUID | str, job_id: UUID | str) -> Path:
        job = self.get_job(project_id, job_id)
        if job.status != "completed" or not job.output_filename:
            raise RenderJobStateError("Il file MP4 non è ancora disponibile.")
        directory = self._render_directory(project_id)
        path = directory / job.output_filename
        if (
            Path(job.output_filename).name != job.output_filename
            or path.is_symlink()
            or not path.is_file()
            or path.resolve().parent != directory.resolve()
        ):
            raise RenderServiceError("Il file MP4 del rendering non è disponibile o non è valido.")
        return path

    def list_rendered_videos(self, project_id: UUID | str) -> list[RenderedVideoEntry]:
        project = self.project_manager.open_project(project_id)
        directory = self._render_directory(project.id)
        manifests_by_filename: dict[str, VideoRenderJob] = {}
        browser_meta_by_filename: dict[str, dict[str, Any]] = {}
        manifest_dirs = [self._render_manifests_directory(project.id)]
        if directory.resolve() != manifest_dirs[0].resolve():
            manifest_dirs.append(directory)
        for mdir in manifest_dirs:
            if not mdir.is_dir() or mdir.is_symlink():
                continue
            for manifest_path in mdir.glob("*.json"):
                if manifest_path.is_symlink() or not manifest_path.is_file():
                    continue
                try:
                    raw_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if isinstance(raw_manifest, dict) and raw_manifest.get("source") == "browser":
                    fname = raw_manifest.get("output_filename")
                    if isinstance(fname, str) and fname:
                        browser_meta_by_filename[fname] = raw_manifest
                    continue
                try:
                    job = VideoRenderJob.model_validate(raw_manifest)
                    if job.output_filename:
                        manifests_by_filename[job.output_filename] = job
                except ValidationError:
                    continue

        entries: list[RenderedVideoEntry] = []
        for path in directory.iterdir():
            if (
                path.name.startswith(".")
                or path.suffix.lower() != ".mp4"
                or path.name.endswith(".partial.mp4")
                or path.is_symlink()
                or not path.is_file()
                or path.resolve().parent != directory.resolve()
            ):
                continue
            stat = path.stat()
            job = manifests_by_filename.get(path.name)
            bmeta = browser_meta_by_filename.get(path.name)
            if job is not None:
                created_at = job.updated_at
                aspect_ratio = job.aspect_ratio
                quality_preset = job.quality_preset
                source_media_id = job.source_media_id
                job_id = job.id
                trim_start = job.trim_start_seconds
                trim_end = job.trim_end_seconds
                source_kind: str | None = "server"
            elif bmeta is not None:
                raw_created = bmeta.get("created_at")
                try:
                    created_at = (
                        datetime.fromisoformat(str(raw_created))
                        if raw_created
                        else datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
                    )
                except ValueError:
                    created_at = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
                aspect_ratio = bmeta.get("aspect_ratio")
                quality_preset = bmeta.get("quality_preset")
                raw_mid = bmeta.get("source_media_id")
                try:
                    source_media_id = UUID(str(raw_mid)) if raw_mid else None
                except ValueError:
                    source_media_id = None
                job_id = None
                trim_start = bmeta.get("trim_start_seconds")
                trim_end = bmeta.get("trim_end_seconds")
                source_kind = "browser"
            else:
                created_at = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
                aspect_ratio = None
                quality_preset = None
                source_media_id = None
                job_id = None
                trim_start = None
                trim_end = None
                source_kind = "server"
            if aspect_ratio is None:
                if "9x16" in path.name:
                    aspect_ratio = "9:16"
                elif "16x9" in path.name:
                    aspect_ratio = "16:9"
            entries.append(
                RenderedVideoEntry(
                    filename=path.name,
                    size_bytes=stat.st_size,
                    created_at=created_at,
                    aspect_ratio=aspect_ratio,
                    quality_preset=quality_preset,
                    source_media_id=source_media_id,
                    job_id=job_id,
                    trim_start_seconds=trim_start,
                    trim_end_seconds=trim_end,
                    source=source_kind,  # type: ignore[arg-type]
                    stream_url=f"/api/projects/{project.id}/renders/files/{path.name}",
                    download_url=f"/api/projects/{project.id}/renders/files/{path.name}?download=1",
                )
            )
        entries.sort(key=lambda item: item.created_at, reverse=True)
        return entries

    def save_browser_render(
        self,
        project_id: UUID | str,
        filename: str | None,
        stream: BinaryIO,
        *,
        aspect_ratio: str | None = None,
        output_mode: str | None = None,
        quality_preset: str | None = None,
        source_media_id: UUID | str | None = None,
        trim_start_seconds: float | None = None,
        trim_end_seconds: float | None = None,
    ) -> RenderedVideoEntry:
        """Stream a WebCodecs browser-rendered MP4 directly to '2 - Video Pronti/' in 1 MB chunks."""
        project = self.project_manager.open_project(project_id)
        renders_dir = self._render_directory(project.id)
        manifests_dir = self._render_manifests_directory(project.id)

        raw_name = (filename or "").strip()
        if raw_name and (".." in raw_name or "/" in raw_name or "\\" in raw_name or ":" in raw_name):
            raise RenderServiceError("Nome file video non valido.")
        if raw_name and Path(raw_name).suffix.lower() not in {"", ".mp4"}:
            raise RenderServiceError("Sono supportati solo file MP4 per il salvataggio del render.")

        norm_aspect = aspect_ratio if aspect_ratio in {"9:16", "16:9"} else (
            "9:16" if "9x16" in raw_name else "16:9" if "16x9" in raw_name else "9:16"
        )
        norm_mode = output_mode if output_mode in {"full", "short", "trim"} else (
            "short" if (trim_end_seconds is not None or "short" in raw_name.lower()) else "full"
        )
        norm_quality = quality_preset if quality_preset in {"preview", "balanced", "high"} else "balanced"

        parsed_media_id: UUID | None = None
        if source_media_id:
            try:
                parsed_media_id = UUID(str(source_media_id))
            except ValueError:
                parsed_media_id = None

        now = datetime.now(timezone.utc)
        output_filename = self._build_clean_render_filename(
            renders_dir,
            aspect_ratio=norm_aspect,
            output_mode=norm_mode,
            timestamp=now,
        )
        final_path = renders_dir / output_filename
        if final_path.is_symlink() or final_path.resolve().parent != renders_dir.resolve():
            raise RenderServiceError("Percorso di destinazione del video non valido.")

        temp_path = renders_dir / f".browser-{uuid4().hex}.partial.mp4"
        total_bytes = 0
        header_sample = bytearray()
        try:
            with temp_path.open("wb") as handle:
                while True:
                    chunk = stream.read(BROWSER_RENDER_CHUNK_BYTES)
                    if not chunk:
                        break
                    if not isinstance(chunk, (bytes, bytearray)):
                        raise RenderServiceError("Contenuto MP4 non valido.")
                    if len(header_sample) < 64:
                        header_sample.extend(chunk[: 64 - len(header_sample)])
                    total_bytes += len(chunk)
                    if total_bytes > MAX_BROWSER_RENDER_BYTES:
                        raise RenderServiceError("Il file MP4 supera il limite massimo consentito (2 GB).")
                    handle.write(chunk)
                handle.flush()
                os.fsync(handle.fileno())

            if total_bytes == 0:
                raise RenderServiceError("Il file MP4 esportato è vuoto.")
            if b"ftyp" not in bytes(header_sample):
                raise RenderServiceError("Il file caricato non ha un'intestazione MP4 valida.")

            os.replace(temp_path, final_path)
            manifest_payload = {
                "source": "browser",
                "project_id": str(project.id),
                "output_filename": output_filename,
                "aspect_ratio": norm_aspect,
                "output_mode": norm_mode,
                "quality_preset": norm_quality,
                "source_media_id": str(parsed_media_id) if parsed_media_id else None,
                "trim_start_seconds": trim_start_seconds,
                "trim_end_seconds": trim_end_seconds,
                "size_bytes": total_bytes,
                "created_at": now.isoformat(),
            }
            manifest_path = manifests_dir / f"browser-{uuid4().hex}.json"
            self._write_raw_json(manifest_path, manifest_payload)
            return RenderedVideoEntry(
                filename=output_filename,
                size_bytes=total_bytes,
                created_at=now,
                aspect_ratio=norm_aspect,
                quality_preset=norm_quality,
                source_media_id=parsed_media_id,
                job_id=None,
                trim_start_seconds=trim_start_seconds,
                trim_end_seconds=trim_end_seconds,
                source="browser",
                stream_url=f"/api/projects/{project.id}/renders/files/{output_filename}",
                download_url=f"/api/projects/{project.id}/renders/files/{output_filename}?download=1",
            )
        except Exception:
            if temp_path.exists():
                self._safe_unlink(temp_path, retries=4, delay=0.05)
            raise

    def resolve_render_file(self, project_id: UUID | str, filename: str) -> Path:
        clean_name = (filename or "").strip()
        if (
            not clean_name
            or clean_name.startswith(".")
            or "/" in clean_name
            or "\\" in clean_name
            or ":" in clean_name
            or ".." in clean_name
            or Path(clean_name).name != clean_name
            or not clean_name.lower().endswith(".mp4")
        ):
            raise RenderJobNotFoundError("File video renderizzato non valido o non trovato.")
        directory = self._render_directory(project_id)
        path = directory / clean_name
        if (
            path.is_symlink()
            or not path.is_file()
            or path.resolve().parent != directory.resolve()
        ):
            raise RenderJobNotFoundError("File video renderizzato non trovato.")
        return path

    def delete_render_file(self, project_id: UUID | str, filename: str) -> None:
        path = self.resolve_render_file(project_id, filename)
        project_key = str(UUID(str(project_id)))
        with self._lock:
            for job in self._jobs.values():
                if (
                    str(job.project_id) == project_key
                    and job.status in ACTIVE_STATES
                    and (
                        job.output_filename == path.name
                        or f"-{job.id}.mp4" in path.name
                    )
                ):
                    raise RenderJobStateError(
                        "Impossibile eliminare il file: un rendering attivo ci sta scrivendo."
                    )
        path.unlink()
        # Clean up associated terminal manifest JSON if present
        manifest_dirs = [self._render_manifests_directory(project_id)]
        if path.parent.resolve() != manifest_dirs[0].resolve():
            manifest_dirs.append(path.parent)
        for mdir in manifest_dirs:
            if not mdir.is_dir() or mdir.is_symlink():
                continue
            for manifest_path in mdir.glob("*.json"):
                if manifest_path.is_symlink() or not manifest_path.is_file():
                    continue
                try:
                    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict) and raw.get("source") == "browser":
                        if raw.get("output_filename") == path.name:
                            manifest_path.unlink(missing_ok=True)
                        continue
                    job = VideoRenderJob.model_validate(raw)
                    if job.output_filename == path.name and job.status in TERMINAL_STATES:
                        manifest_path.unlink(missing_ok=True)
                except (OSError, json.JSONDecodeError, ValidationError):
                    continue

    def render_preview(
        self,
        project_id: UUID | str,
        request: VideoRenderRequest,
    ) -> Path:
        self.subtitle_service.translation_service.require_render_approvals(
            project_id,
            request.source_media_id,
        )
        project, media = self._get_project_media(project_id, request.source_media_id)
        source_path = self._source_path(project.id, media)
        self._verify_source_hash(source_path, media.sha256)
        transcript = self.transcription_service.get_transcript(project.id, media.id)
        if not transcript.segments:
            raise SubtitleGenerationError("La trascrizione non contiene segmenti per l'anteprima.")
        req_trim_start, req_trim_end = self._effective_trim_bounds(request)
        eff_start, eff_end, is_trimmed = self.subtitle_service.resolve_trim_window(
            media.duration_seconds,
            req_trim_start,
            req_trim_end,
        )
        clip_duration = max(0.1, eff_end - eff_start)
        if is_trimmed:
            if request.preview_at_seconds is None:
                clip_ts = min(1.0, clip_duration / 2.0)
            elif eff_start <= request.preview_at_seconds <= eff_end:
                clip_ts = request.preview_at_seconds - eff_start
            else:
                clip_ts = request.preview_at_seconds
            clip_ts = min(max(clip_ts, 0.0), max(clip_duration - 0.05, 0.0))
            source_ts = eff_start + clip_ts
        else:
            timestamp = request.preview_at_seconds
            if timestamp is None:
                timestamp = (transcript.segments[0].start + transcript.segments[0].end) / 2
            timestamp = min(max(timestamp, 0), max(transcript.duration_seconds - 0.05, 0))
            source_ts = timestamp
            clip_ts = timestamp
        width, height = self.output_resolution(request.aspect_ratio)
        preview_directory = self._create_cache_directory(f"preview-{uuid4()}")
        try:
            ass_path = self.subtitle_service.write_render_ass(
                project.id,
                media.id,
                preview_directory / "subs.ass",
                self.subtitle_service._apply_legacy_options(
                    request.style_options,
                    request.subtitle_preset,
                    request.karaoke,
                ),
                (width, height),
                title_overlay=request.title_overlay,
                video_duration=media.duration_seconds,
                trim_start_seconds=req_trim_start,
                trim_end_seconds=req_trim_end,
            )
            crop_scale_filter = self.build_crop_scale_filter(
                request.aspect_ratio,
                request.crop_position,
                media.width,
                media.height,
                crop_offset_percent=request.crop_offset_percent,
                background_fill_mode=request.background_fill_mode,
            )
            preview_path = preview_directory / "preview.png"
            cache_key = self.subtitle_service.build_frame_cache_key(
                media.id,
                media.sha256,
                source_ts,
                aspect_ratio=request.aspect_ratio,
                crop_position=request.crop_position,
                trim_start_seconds=req_trim_start,
                crop_offset_percent=request.crop_offset_percent,
                background_fill_mode=request.background_fill_mode,
            )
            cached_frame = self.subtitle_service.extract_cached_frame(
                source_path,
                source_ts,
                cache_key,
                pre_filter=crop_scale_filter,
            )
            self.subtitle_service.render_ass_on_cached_frame(
                cached_frame,
                ass_path,
                preview_path,
                ass_timestamp=clip_ts,
                font_family=request.style_options.font_family,
            )
            if not preview_path.is_file() or preview_path.stat().st_size == 0:
                raise RenderServiceError("FFmpeg non ha prodotto un'anteprima crop valida.")
        except (
            LLMTranslationError,
            ProjectDataError,
            ProjectNotFoundError,
            RenderServiceError,
            SourceMediaNotFoundError,
            SubtitleGenerationError,
            TranscriptNotReadyError,
            OSError,
            subprocess.SubprocessError,
        ):
            self._remove_cache_directory(preview_directory)
            raise
        return preview_path

    def render_music_preview(
        self,
        project_id: UUID | str,
        request: MusicPreviewRequest,
    ) -> Path:
        self.subtitle_service.translation_service.require_render_approvals(
            project_id,
            request.source_media_id,
        )
        if not request.background_music.enabled or not request.background_music.track_id:
            raise RenderServiceError("Attiva e seleziona una traccia musicale per ascoltare l'anteprima.")
        project, media = self._get_project_media(project_id, request.source_media_id)
        source_path = self._source_path(project.id, media)
        self._verify_source_hash(source_path, media.sha256)
        _, music_path = self.music_service.resolve_track_path(request.background_music.track_id)

        clip_start = min(max(0.0, request.start_seconds), max(0.0, media.duration_seconds - 1.0))
        clip_duration = min(
            request.duration_seconds,
            max(1.0, media.duration_seconds - clip_start),
        )
        has_source_audio = bool(media.audio_codec)
        audio_filter = self.build_audio_filter_complex(
            clip_duration,
            has_source_audio,
            request.background_music,
        )
        preview_directory = self._create_cache_directory(f"preview-{uuid4()}")
        try:
            preview_path = preview_directory / "mix-preview.m4a"
            ffmpeg = self._resolve_ffmpeg()
            command = [
                str(ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                f"{clip_start:.3f}",
                "-t",
                f"{clip_duration:.3f}",
                "-i",
                str(source_path),
                "-stream_loop",
                "-1",
                "-i",
                str(music_path),
                "-filter_complex",
                audio_filter,
                "-map",
                "[aout]",
                "-vn",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                str(preview_path),
            ]
            self._run_ffmpeg_preview(command)
            if not preview_path.is_file() or preview_path.stat().st_size == 0:
                raise RenderServiceError("FFmpeg non ha prodotto un'anteprima audio valida.")
        except (
            LLMTranslationError,
            MusicServiceError,
            ProjectDataError,
            ProjectNotFoundError,
            RenderServiceError,
            SourceMediaNotFoundError,
            SubtitleGenerationError,
            TranscriptNotReadyError,
            OSError,
            subprocess.SubprocessError,
        ):
            self._remove_cache_directory(preview_directory)
            raise
        return preview_path

    def cleanup_preview(self, path: Path) -> None:
        path = Path(path)
        parent = path.parent
        cache_root = self.render_cache_dir.resolve()
        if (
            parent.is_symlink()
            or not parent.name.startswith("preview-")
            or parent.resolve().parent != cache_root
        ):
            raise RenderServiceError("Il percorso della preview temporanea non è valido.")
        if path.is_file() and not path.is_symlink():
            path.unlink()
        if parent.exists():
            self._remove_cache_directory(parent)

    @staticmethod
    def output_resolution(aspect_ratio: str) -> tuple[int, int]:
        if aspect_ratio == "16:9":
            return 1920, 1080
        if aspect_ratio == "9:16":
            return 1080, 1920
        raise RenderServiceError("Formato video non valido.")

    @staticmethod
    def resolve_crop_offset_percent(
        crop_position: str,
        crop_offset_percent: float | None = None,
    ) -> float:
        if crop_offset_percent is not None:
            val = float(crop_offset_percent)
            if not math.isfinite(val):
                raise RenderServiceError("crop_offset_percent non è valido.")
            return max(0.0, min(100.0, val))
        mapping = {"left": 0.0, "center": 50.0, "right": 100.0}
        if crop_position not in mapping:
            raise RenderServiceError("La posizione del crop non è valida.")
        return mapping[crop_position]

    @classmethod
    def build_crop_scale_filter(
        cls,
        aspect_ratio: str,
        crop_position: str,
        source_width: int,
        source_height: int,
        crop_offset_percent: float | None = None,
        background_fill_mode: str = "blur",
    ) -> str:
        if source_width <= 0 or source_height <= 0:
            raise RenderServiceError("La risoluzione del video sorgente non è valida.")
        if crop_position not in {"center", "left", "right"}:
            raise RenderServiceError("La posizione del crop non è valida.")
        if background_fill_mode not in {"blur", "black"}:
            raise RenderServiceError("La modalità sfondo non è valida.")
        if aspect_ratio == "16:9":
            source_ratio = source_width / source_height
            target_ratio = 16 / 9
            if source_ratio < target_ratio - 0.005 and background_fill_mode == "blur":
                return (
                    "split=2[bg_src][fg_src];"
                    "[bg_src]scale=1920:1080:force_original_aspect_ratio=increase,"
                    "crop=1920:1080,gblur=sigma=24,eq=brightness=-0.06,setsar=1[bg_blur];"
                    "[fg_src]scale=1920:1080:force_original_aspect_ratio=decrease:"
                    "force_divisible_by=2,setsar=1[fg_sharp];"
                    "[bg_blur][fg_sharp]overlay=(W-w)/2:(H-h)/2,setsar=1"
                )
            return (
                "scale=1920:1080:force_original_aspect_ratio=decrease:"
                "force_divisible_by=2,"
                "pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1"
            )
        if aspect_ratio == "9:16":
            source_ratio = source_width / source_height
            target_ratio = 9 / 16
            if source_ratio > target_ratio:
                crop_width = max(2, int(source_height * target_ratio) // 2 * 2)
                if crop_offset_percent is None:
                    crop_x = {
                        "left": "0",
                        "center": "(iw-ow)/2",
                        "right": "iw-ow",
                    }[crop_position]
                else:
                    pct = cls.resolve_crop_offset_percent(crop_position, crop_offset_percent)
                    max_x = max(0, source_width - crop_width)
                    crop_x = str(max(0, min(max_x, round(max_x * (pct / 100.0)))))
                return (
                    f"crop={crop_width}:{source_height - source_height % 2}:{crop_x}:0,"
                    "scale=1080:1920:flags=lanczos,setsar=1"
                )
            return (
                "scale=1080:1920:force_original_aspect_ratio=decrease:"
                "force_divisible_by=2,"
                "pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1"
            )
        raise RenderServiceError("Formato video non valido.")

    @classmethod
    def build_video_filter(
        cls,
        aspect_ratio: str,
        crop_position: str,
        source_width: int,
        source_height: int,
        ass_path: str,
        crop_offset_percent: float | None = None,
        background_fill_mode: str = "blur",
        fonts_dir: str = "fonts",
    ) -> str:
        transform = cls.build_crop_scale_filter(
            aspect_ratio,
            crop_position,
            source_width,
            source_height,
            crop_offset_percent=crop_offset_percent,
            background_fill_mode=background_fill_mode,
        )
        ass_filter = f"subtitles=filename={ass_path}:fontsdir={fonts_dir}"
        return f"{transform},{ass_filter}"

    @staticmethod
    def build_audio_filter_complex(
        duration_seconds: float,
        has_source_audio: bool,
        music_options: BackgroundMusicOptions,
    ) -> str:
        safe_duration = max(0.1, float(duration_seconds))
        fade_in = min(max(0.0, float(music_options.fade_in_seconds)), safe_duration / 2.0)
        fade_out = min(max(0.0, float(music_options.fade_out_seconds)), max(0.0, safe_duration - fade_in))
        fade_out_start = max(0.0, safe_duration - fade_out)

        music_filters = [
            "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo",
            f"atrim=0:{safe_duration:.3f}",
            "asetpts=PTS-STARTPTS",
            f"volume={float(music_options.music_volume):.4f}",
        ]
        if fade_in > 0.0:
            music_filters.append(f"afade=t=in:st=0:d={fade_in:.3f}")
        if fade_out > 0.0:
            music_filters.append(f"afade=t=out:st={fade_out_start:.3f}:d={fade_out:.3f}")
        music_chain = f"[1:a]{','.join(music_filters)}"

        if not has_source_audio:
            return f"{music_chain},alimiter=limit=0.95[aout]"

        if music_options.ducking_enabled:
            params = DUCKING_PRESETS[music_options.ducking_strength]
            return (
                "[0:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
                "asetpts=PTS-STARTPTS,asplit=2[voice_main][voice_sc];"
                f"{music_chain}[music_base];"
                f"[music_base][voice_sc]sidechaincompress="
                f"threshold={params['threshold']}:"
                f"ratio={params['ratio']}:"
                f"attack={params['attack']}:"
                f"release={params['release']}:"
                f"makeup={params['makeup']}[music_ducked];"
                "[voice_main][music_ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,"
                "alimiter=limit=0.95[aout]"
            )

        return (
            "[0:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
            "asetpts=PTS-STARTPTS[voice_main];"
            f"{music_chain}[music_base];"
            "[voice_main][music_base]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,"
            "alimiter=limit=0.95[aout]"
        )

    def build_ffmpeg_command(
        self,
        source_path: Path,
        ass_path: Path,
        output_path: Path,
        request: VideoRenderRequest,
        media: SourceMedia,
        music_path: Path | None = None,
        video_encoder: str = "libx264",
    ) -> list[str]:
        relative_ass = self._relative_cache_path(ass_path)
        resolved_fonts_dir = self.subtitle_service.resolve_fonts_dir_for_family(
            request.style_options.font_family
        )
        default_repo_fonts = (ROOT_DIR / "fonts").resolve()
        fonts_dir_arg = (
            "fonts"
            if resolved_fonts_dir.resolve() == default_repo_fonts
            else f"'{self.subtitle_service._escape_filter_path(resolved_fonts_dir)}'"
        )
        video_filter = self.build_video_filter(
            request.aspect_ratio,
            request.crop_position,
            media.width,
            media.height,
            relative_ass,
            crop_offset_percent=request.crop_offset_percent,
            background_fill_mode=request.background_fill_mode,
            fonts_dir=fonts_dir_arg,
        )
        quality = QUALITY_PRESETS[request.quality_preset]
        encoder_args = self._video_encoder_args(video_encoder, request.quality_preset)
        ffmpeg = self._resolve_ffmpeg()
        req_trim_start, req_trim_end = self._effective_trim_bounds(request)
        eff_start, eff_end, is_trimmed = self.subtitle_service.resolve_trim_window(
            media.duration_seconds,
            req_trim_start,
            req_trim_end,
        )
        clip_duration = max(0.1, eff_end - eff_start) if is_trimmed else media.duration_seconds
        decode_resilience = ["-err_detect", "ignore_err", "-max_error_rate", "1.0"]
        source_input_args = (
            [*decode_resilience, "-ss", f"{eff_start:.3f}", "-t", f"{clip_duration:.3f}", "-i", str(source_path)]
            if is_trimmed
            else [*decode_resilience, "-i", str(source_path)]
        )
        use_music = bool(
            request.background_music is not None
            and request.background_music.enabled
        )
        if not use_music:
            return [
                str(ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *source_input_args,
                "-map",
                "0:v:0",
                "-map",
                "0:a?",
                "-vf",
                video_filter,
                *encoder_args,
                "-c:a",
                "aac",
                "-b:a",
                quality["audio_bitrate"],
                "-movflags",
                "+faststart",
                "-progress",
                "pipe:1",
                "-nostats",
                str(output_path),
            ]

        assert request.background_music is not None
        if music_path is None:
            if not request.background_music.track_id:
                raise RenderServiceError("Traccia musicale mancante.")
            _, music_path = self.music_service.resolve_track_path(request.background_music.track_id)
        audio_filter = self.build_audio_filter_complex(
            clip_duration,
            bool(media.audio_codec),
            request.background_music,
        )
        filter_complex = f"[0:v:0]{video_filter}[vout];{audio_filter}"
        return [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            *source_input_args,
            "-stream_loop",
            "-1",
            "-i",
            str(music_path),
            "-filter_complex",
            filter_complex,
            "-map",
            "[vout]",
            "-map",
            "[aout]",
            *encoder_args,
            "-c:a",
            "aac",
            "-b:a",
            quality["audio_bitrate"],
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
            "-nostats",
            str(output_path),
        ]

    def shutdown(self) -> None:
        with self._lock:
            job_key = self._active_job_id
            process = self._processes.get(job_key) if job_key else None
            if job_key:
                self._cancel_requested.add(job_key)
        if process is not None and process.poll() is None:
            self._terminate_process(process)
        if job_key:
            self._finish_job(
                job_key,
                status="interrupted",
                message="Rendering interrotto dalla chiusura dell'app.",
                error="Riavvia o ripeti il rendering.",
            )

    def _run_render(
        self,
        job_key: str,
        project: Any,
        media: SourceMedia,
        source_path: Path,
        request: VideoRenderRequest,
    ) -> None:
        cache_directory: Path | None = None
        partial_path: Path | None = None
        process: Any = None
        try:
            with self._lock:
                current_status = self._jobs[job_key].status
                cancellation_requested = job_key in self._cancel_requested
            if current_status in TERMINAL_STATES:
                return
            if cancellation_requested:
                self._finish_job(
                    job_key,
                    status="cancelled",
                    message="Rendering annullato.",
                    error=None,
                )
                return
            self._update_job(
                job_key,
                status="running",
                message="Rendering video in corso.",
            )
            self.subtitle_service.translation_service.require_render_approvals(
                project.id,
                media.id,
            )
            self._verify_source_hash(source_path, media.sha256)
            cache_directory = self._create_cache_directory(job_key)
            req_trim_start, req_trim_end = self._effective_trim_bounds(request)
            eff_start, eff_end, is_trimmed = self.subtitle_service.resolve_trim_window(
                media.duration_seconds,
                req_trim_start,
                req_trim_end,
            )
            progress_duration = max(0.1, eff_end - eff_start) if is_trimmed else max(0.1, media.duration_seconds)
            ass_path = self.subtitle_service.write_render_ass(
                project.id,
                media.id,
                cache_directory / "subs.ass",
                self.subtitle_service._apply_legacy_options(
                    request.style_options,
                    request.subtitle_preset,
                    request.karaoke,
                ),
                self.output_resolution(request.aspect_ratio),
                title_overlay=request.title_overlay,
                video_duration=media.duration_seconds,
                trim_start_seconds=req_trim_start,
                trim_end_seconds=req_trim_end,
            )
            output_directory = self._render_directory(project.id)
            if output_directory.name == CLEAN_RENDERS_DIR:
                mode_tag = request.output_mode or (
                    "short" if is_trimmed else "full"
                )
                output_filename = self._build_clean_render_filename(
                    output_directory,
                    aspect_ratio=request.aspect_ratio,
                    output_mode=mode_tag,
                )
            else:
                output_filename = (
                    f"render-{request.aspect_ratio.replace(':', 'x')}-{job_key}.mp4"
                )
            final_path = output_directory / output_filename
            if final_path.exists() or final_path.is_symlink():
                raise RenderServiceError(
                    "Il nome del file di output esiste già; il rendering non lo sovrascriverà."
                )
            partial_path = cache_directory / "output.partial.mp4"
            music_path: Path | None = None
            if request.background_music is not None and request.background_music.enabled:
                assert request.background_music.track_id is not None
                _, music_path = self.music_service.resolve_track_path(request.background_music.track_id)

            primary_encoder = self.detect_hardware_encoder()
            encoder_attempts = (
                [primary_encoder, "libx264"] if primary_encoder != "libx264" else ["libx264"]
            )
            for attempt_index, current_encoder in enumerate(encoder_attempts):
                self._update_job(
                    job_key,
                    encoder_used=current_encoder,
                    message=(
                        f"Rendering video in corso ({current_encoder})…"
                        if attempt_index == 0
                        else "Fallback automatico su CPU (libx264) in corso…"
                    ),
                )
                command = self.build_ffmpeg_command(
                    source_path,
                    ass_path,
                    partial_path,
                    request,
                    media,
                    music_path=music_path,
                    video_encoder=current_encoder,
                )
                if self._is_cancel_requested(job_key):
                    self._finish_job(
                        job_key,
                        status="cancelled",
                        message="Rendering annullato prima dell'avvio di FFmpeg.",
                        error=None,
                    )
                    return
                process = self.popen_factory(
                    command,
                    cwd=ROOT_DIR,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    shell=False,
                )
                with self._lock:
                    self._processes[job_key] = process
                    cancellation_requested = job_key in self._cancel_requested
                if cancellation_requested and process.poll() is None:
                    self._terminate_process(process)
                error_lines: list[str] = []
                if process.stdout is not None:
                    for line in process.stdout:
                        output = line.strip()
                        match = OUT_TIME_PATTERN.match(output)
                        if match:
                            elapsed = int(match.group(1)) / 1_000_000
                            progress = min(
                                99.0,
                                max(0.0, elapsed / progress_duration * 100),
                            )
                            self._update_job(
                                job_key,
                                progress=progress,
                                encoder_used=current_encoder,
                                message=f"Rendering video: {progress:.1f}%.",
                            )
                        elif output and not output.startswith(
                            ("frame=", "fps=", "bitrate=", "speed=", "progress=", "out_time=")
                        ):
                            error_lines.append(output[-500:])
                            del error_lines[:-8]
                return_code = process.wait()
                if process.stdout is not None:
                    process.stdout.close()
                with self._lock:
                    self._processes.pop(job_key, None)
                process = None
                if self._is_cancel_requested(job_key):
                    self._finish_job(
                        job_key,
                        status="cancelled",
                        message="Rendering annullato; il file parziale è stato eliminato.",
                        error=None,
                    )
                    return
                has_fallback = attempt_index + 1 < len(encoder_attempts)
                if return_code != 0:
                    detail = "\n".join(error_lines)[-1200:]
                    if has_fallback:
                        LOGGER.warning(
                            "Encoder hardware %s fallito (codice %s); fallback automatico su libx264. %s",
                            current_encoder,
                            return_code,
                            detail[:300],
                        )
                        self._safe_unlink(partial_path, retries=5, delay=0.1)
                        continue
                    raise RenderServiceError(
                        "FFmpeg non ha completato il rendering."
                        + (f" Dettaglio: {detail}" if detail else "")
                    )
                if not partial_path.is_file() or partial_path.stat().st_size == 0:
                    if has_fallback:
                        LOGGER.warning(
                            "Encoder hardware %s ha prodotto output vuoto; fallback automatico su libx264.",
                            current_encoder,
                        )
                        self._safe_unlink(partial_path, retries=5, delay=0.1)
                        continue
                    raise RenderServiceError("FFmpeg non ha prodotto un MP4 valido.")
                try:
                    self._verify_rendered_video(partial_path, media, request)
                except RenderServiceError as verify_exc:
                    if has_fallback:
                        LOGGER.warning(
                            "Verifica output %s fallita (%s); fallback automatico su libx264.",
                            current_encoder,
                            verify_exc,
                        )
                        self._safe_unlink(partial_path, retries=5, delay=0.1)
                        continue
                    raise
                break
            self.subtitle_service.translation_service.require_render_approvals(
                project.id,
                media.id,
            )
            self._verify_source_hash(source_path, media.sha256)
            if final_path.exists() or final_path.is_symlink():
                raise RenderServiceError(
                    "Il file di output è apparso durante il rendering; non verrà sovrascritto."
                )
            os.replace(partial_path, final_path)
            self._finish_job(
                job_key,
                status="completed",
                progress=100,
                message="Rendering completato.",
                error=None,
                output_filename=output_filename,
            )
        except (
            LLMTranslationError,
            MusicServiceError,
            ProjectDataError,
            ProjectNotFoundError,
            RenderServiceError,
            SourceMediaNotFoundError,
            SubtitleGenerationError,
            TranscriptNotReadyError,
            VideoAnalysisError,
            OSError,
            subprocess.SubprocessError,
        ) as exc:
            if self._is_cancel_requested(job_key):
                self._finish_job(
                    job_key,
                    status="cancelled",
                    message="Rendering annullato; il file parziale è stato eliminato.",
                    error=None,
                )
            else:
                self._finish_job(
                    job_key,
                    status="failed",
                    message="Rendering non riuscito.",
                    error=str(exc),
                )
        finally:
            if process is not None:
                try:
                    if process.poll() is None:
                        self._terminate_process(process)
                    else:
                        process.wait(timeout=5)
                except Exception:
                    try:
                        process.kill()
                        process.wait(timeout=5)
                    except Exception:
                        pass
                if getattr(process, "stdout", None) is not None:
                    try:
                        process.stdout.close()
                    except OSError:
                        pass
            with self._lock:
                self._processes.pop(job_key, None)
                if self._active_job_id == job_key:
                    self._active_job_id = None
                self._threads.pop(job_key, None)
            if partial_path is not None:
                self._safe_unlink(partial_path)
            if cache_directory:
                self._remove_cache_directory(cache_directory)

    def _verify_rendered_video(
        self,
        path: Path,
        media: SourceMedia,
        request: VideoRenderRequest,
    ) -> None:
        ffprobe = self.ffprobe_path or resolve_ffprobe()
        command = [
            str(ffprobe),
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,codec_name,width,height,pix_fmt",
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
                timeout=60,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RenderServiceError("FFprobe non è riuscito a verificare l'MP4 finale.") from exc
        if result.returncode != 0:
            raise RenderServiceError("FFprobe ha rifiutato il file MP4 generato.")
        try:
            data = json.loads(result.stdout)
            streams = data["streams"]
            duration = float(data["format"]["duration"])
            video = next(item for item in streams if item.get("codec_type") == "video")
        except (KeyError, StopIteration, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise RenderServiceError("I metadati dell'MP4 finale non sono validi.") from exc
        expected_width, expected_height = self.output_resolution(request.aspect_ratio)
        if (
            video.get("codec_name") != "h264"
            or video.get("pix_fmt") != "yuv420p"
            or video.get("width") != expected_width
            or video.get("height") != expected_height
        ):
            raise RenderServiceError(
                "Il rendering non rispetta risoluzione, codec H.264 o formato yuv420p richiesti."
            )
        audio_streams = [item for item in streams if item.get("codec_type") == "audio"]
        expects_audio = bool(
            media.audio_codec
            or (request.background_music is not None and request.background_music.enabled)
        )
        if expects_audio and (not audio_streams or audio_streams[0].get("codec_name") != "aac"):
            raise RenderServiceError("La traccia audio finale non è codificata in AAC.")
        req_trim_start, req_trim_end = self._effective_trim_bounds(request)
        eff_start, eff_end, is_trimmed = self.subtitle_service.resolve_trim_window(
            media.duration_seconds,
            req_trim_start,
            req_trim_end,
        )
        expected_duration = max(0.1, eff_end - eff_start) if is_trimmed else media.duration_seconds
        tolerance = max(0.8, 2 / media.fps) if media.fps else 0.8
        if not math.isfinite(duration) or abs(duration - expected_duration) > tolerance:
            raise RenderServiceError("La durata dell'MP4 finale non corrisponde alla durata attesa.")

    def _get_project_media(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> tuple[Any, SourceMedia]:
        project = self.project_manager.open_project(project_id)
        try:
            media_id = UUID(str(source_media_id))
        except ValueError as exc:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.") from exc
        media = next((item for item in project.source_media if item.id == media_id), None)
        if media is None:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.")
        return project, media

    def _source_path(self, project_id: UUID, media: SourceMedia) -> Path:
        source_path, _ = self.transcription_service._source_path(project_id, media)
        return source_path

    @staticmethod
    def _verify_source_hash(source_path: Path, expected_hash: str) -> None:
        digest = hashlib.sha256()
        try:
            with source_path.open("rb") as source:
                for block in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(block)
        except OSError as exc:
            raise RenderServiceError("Impossibile leggere il video sorgente.") from exc
        if digest.hexdigest() != expected_hash:
            raise RenderServiceError(
                "Il video sorgente è cambiato dopo l'importazione; rendering interrotto."
            )

    def _render_directory(self, project_id: UUID | str) -> Path:
        return self.project_manager.get_project_renders_dir(project_id)

    def _render_manifests_directory(self, project_id: UUID | str) -> Path:
        return self.project_manager.get_project_render_manifests_dir(project_id)

    @staticmethod
    def _build_clean_render_filename(
        renders_dir: Path,
        *,
        aspect_ratio: str,
        output_mode: str,
        timestamp: datetime | None = None,
    ) -> str:
        stamp = (timestamp or datetime.now()).strftime("%Y-%m-%d_%H-%M")
        label = {
            "short": "Short",
            "trim": "Clip",
            "full": "VideoIntero",
        }.get(output_mode, "Video")
        ratio_tag = aspect_ratio.replace(":", "x")
        base = f"{stamp}_{label}_{ratio_tag}"
        candidate = f"{base}.mp4"
        counter = 2
        while (renders_dir / candidate).exists() or (renders_dir / candidate).is_symlink():
            candidate = f"{base}_{counter}.mp4"
            counter += 1
        return candidate

    def _create_cache_directory(self, name: str) -> Path:
        root = self.render_cache_dir
        root.mkdir(parents=True, exist_ok=True)
        if root.is_symlink():
            raise RenderServiceError("La cartella temporanea del rendering non è valida.")
        directory = root / name
        directory.mkdir()
        if directory.resolve().parent != root.resolve():
            raise RenderServiceError("Il percorso temporaneo del rendering non è valido.")
        return directory

    def _relative_cache_path(self, ass_path: Path) -> str:
        resolved_path = Path(ass_path).resolve()
        try:
            resolved_path.relative_to(self.render_cache_dir.resolve())
        except ValueError as exc:
            raise RenderServiceError(
                "Il file ASS temporaneo deve trovarsi nella cache interna del progetto."
            ) from exc
        if Path(ass_path).is_symlink():
            raise RenderServiceError("Il file ASS temporaneo non è valido.")
        try:
            relative = resolved_path.relative_to(ROOT_DIR.resolve())
            return relative.as_posix()
        except ValueError:
            return f"'{self.subtitle_service._escape_filter_path(resolved_path)}'"

    @staticmethod
    def _safe_unlink(path: Path, retries: int = 8, delay: float = 0.25) -> bool:
        target = Path(path)
        attempts = max(1, int(retries))
        for attempt in range(attempts):
            try:
                target.unlink(missing_ok=True)
                return True
            except (PermissionError, OSError) as exc:
                if attempt + 1 >= attempts:
                    LOGGER.warning(
                        "Impossibile rimuovere il file temporaneo %s dopo %d tentativi: %s",
                        target,
                        attempts,
                        exc,
                    )
                    return False
                if delay > 0:
                    time.sleep(delay)
        return False

    def _remove_cache_directory(self, directory: Path, retries: int = 8, delay: float = 0.25) -> None:
        root = self.render_cache_dir.resolve()
        directory = Path(directory)
        if (
            directory.is_symlink()
            or directory.resolve().parent != root
            or directory.name in {"", ".", ".."}
        ):
            return
        attempts = max(1, int(retries))
        for attempt in range(attempts):
            if not directory.exists():
                return
            try:
                shutil.rmtree(directory)
                return
            except (PermissionError, OSError) as exc:
                if attempt + 1 >= attempts:
                    LOGGER.warning(
                        "Impossibile rimuovere la cartella cache temporanea %s dopo %d tentativi: %s",
                        directory,
                        attempts,
                        exc,
                    )
                    return
                if delay > 0:
                    time.sleep(delay)

    def _restore_jobs(self) -> None:
        for project_index in self.project_manager.list_recent_projects():
            try:
                project_id = UUID(str(project_index["id"]))
                dirs_to_scan = [self._render_manifests_directory(project_id)]
                renders_dir = self._render_directory(project_id)
                if renders_dir.resolve() != dirs_to_scan[0].resolve():
                    dirs_to_scan.append(renders_dir)
                for directory in dirs_to_scan:
                    for manifest_path in directory.glob("*.json"):
                        if manifest_path.is_symlink() or manifest_path.resolve().parent != directory.resolve():
                            continue
                        try:
                            raw_text = manifest_path.read_text(encoding="utf-8")
                            parsed = json.loads(raw_text)
                            if isinstance(parsed, dict) and parsed.get("source") == "browser":
                                continue
                            job = VideoRenderJob.model_validate(parsed)
                        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValidationError):
                            continue
                        if job.project_id != project_id:
                            continue
                        job_key = str(job.id)
                        if job.status in ACTIVE_STATES:
                            job = job.model_copy(
                                update={
                                    "status": "interrupted",
                                    "message": "Rendering interrotto dalla chiusura inattesa dell'app.",
                                    "error": "Ripeti il rendering; il file parziale non è utilizzabile.",
                                    "updated_at": datetime.now(timezone.utc),
                                }
                            )
                            self._write_job_manifest(manifest_path, job)
                        self._jobs[job_key] = job
                        self._manifest_paths[job_key] = manifest_path
            except (KeyError, OSError, ProjectDataError, ProjectNotFoundError, ValueError):
                continue

    @staticmethod
    def _write_raw_json(path: Path, payload: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=path.parent,
                prefix=f".{path.stem}-",
                suffix=".tmp",
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                json.dump(payload, temporary, ensure_ascii=False, indent=2)
                temporary.write("\n")
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, path)
        except OSError as exc:
            if temporary_path and temporary_path.is_file():
                temporary_path.unlink(missing_ok=True)
            raise RenderServiceError("Impossibile salvare i metadati del video esportato.") from exc

    def _persist_job(self, job_key: str) -> None:
        path = self._manifest_paths[job_key]
        self._write_job_manifest(path, self._jobs[job_key])

    @staticmethod
    def _write_job_manifest(path: Path, job: VideoRenderJob) -> None:
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=path.parent,
                prefix=f".{path.stem}-",
                suffix=".tmp",
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                temporary.write(job.model_dump_json(indent=2))
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, path)
        except OSError as exc:
            if temporary_path and temporary_path.is_file():
                temporary_path.unlink()
            raise RenderServiceError("Impossibile salvare lo stato del rendering.") from exc

    def _update_job(self, job_key: str, **updates: object) -> None:
        with self._lock:
            current = self._jobs[job_key]
            if current.status in TERMINAL_STATES:
                return
            now = datetime.now(timezone.utc)
            next_progress = float(updates.get("progress", current.progress))
            elapsed_seconds, eta_seconds = compute_job_timing(current.created_at, next_progress, now)
            self._jobs[job_key] = current.model_copy(
                update={
                    **updates,
                    "elapsed_seconds": elapsed_seconds,
                    "eta_seconds": eta_seconds,
                    "updated_at": now,
                }
            )
            self._persist_job(job_key)

    def _finish_job(self, job_key: str, **updates: object) -> None:
        with self._lock:
            current = self._jobs.get(job_key)
            if current is None or current.status in TERMINAL_STATES:
                return
            now = datetime.now(timezone.utc)
            next_progress = float(updates.get("progress", current.progress))
            elapsed_seconds, _ = compute_job_timing(current.created_at, next_progress, now)
            self._jobs[job_key] = current.model_copy(
                update={
                    **updates,
                    "elapsed_seconds": elapsed_seconds,
                    "eta_seconds": None,
                    "updated_at": now,
                }
            )
            self._persist_job(job_key)
            if self._active_job_id == job_key:
                self._active_job_id = None

    def _is_cancel_requested(self, job_key: str) -> bool:
        with self._lock:
            return job_key in self._cancel_requested

    @staticmethod
    def _terminate_process(process: Any) -> None:
        if os.name == "nt":
            result = subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                text=True,
                check=False,
            )
            if result.returncode != 0 and process.poll() is None:
                process.terminate()
        elif process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    def _resolve_ffmpeg(self) -> Path:
        try:
            return self.ffmpeg_path or resolve_ffmpeg()
        except VideoAnalysisError as exc:
            raise RenderServiceError(str(exc)) from exc

    @staticmethod
    def _run_ffmpeg_preview(command: list[str]) -> None:
        try:
            result = subprocess.run(
                command,
                cwd=ROOT_DIR,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=90,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RenderServiceError("Impossibile generare l'anteprima di crop con FFmpeg.") from exc
        if result.returncode != 0:
            raise RenderServiceError(
                f"FFmpeg non è riuscito a generare l'anteprima: {result.stderr[-1000:]}"
            )

