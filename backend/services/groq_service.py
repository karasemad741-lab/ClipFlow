from __future__ import annotations

import difflib
import hashlib
import json
import logging
import math
import os
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable
from uuid import UUID, uuid4

from backend.models import (
    SourceMedia,
    TranscriptDocument,
    TranscriptSegment,
    TranscriptionJob,
    compute_job_timing,
)
from backend.project_manager import (
    ProjectDataError,
    ProjectManager,
    ProjectNotFoundError,
)
from backend.services.audio_service import AudioChunk, AudioProcessingError, AudioService
from config import Settings, load_settings


ROOT_DIR = Path(__file__).resolve().parents[2]
GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
GROQ_MAX_REQUEST_BYTES = 25_000_000
MULTIPART_HEADER_RESERVE = 64_000
MAX_AUDIO_CHUNK_BYTES = GROQ_MAX_REQUEST_BYTES - MULTIPART_HEADER_RESERVE
DEFAULT_MODEL = "whisper-large-v3-turbo"
GROQ_USER_AGENT = "ClipFlow/1.0"
LOGGER = logging.getLogger(__name__)


class TranscriptionServiceError(Exception):
    pass


class GroqConfigurationError(TranscriptionServiceError):
    pass


class GroqRequestError(TranscriptionServiceError):
    pass


class TranscriptDataError(TranscriptionServiceError):
    pass


class SourceMediaNotFoundError(TranscriptionServiceError):
    pass


class TranscriptionAlreadyRunningError(TranscriptionServiceError):
    pass


class TranscriptionNotFoundError(TranscriptionServiceError):
    pass


class TranscriptNotReadyError(TranscriptionServiceError):
    pass


class TranscriptEditError(TranscriptionServiceError):
    pass


class TranscriptAudioNotFoundError(TranscriptionServiceError):
    pass


class GroqAPIClient:
    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        timeout_seconds: float = 120,
        max_request_bytes: int = GROQ_MAX_REQUEST_BYTES,
        max_attempts: int = 3,
        request_sender: Callable[..., Any] = urllib.request.urlopen,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if not api_key.strip():
            raise GroqConfigurationError("Configura GROQ_API_KEY in .env per avviare la trascrizione.")
        if max_request_bytes <= 0 or max_attempts < 1:
            raise ValueError("Configurazione client Groq non valida.")
        self.api_key = api_key
        self.model = model
        self.timeout_seconds = timeout_seconds
        self.max_request_bytes = max_request_bytes
        self.max_attempts = max_attempts
        self.request_sender = request_sender
        self.sleep = sleep

    def transcribe(self, audio_path: Path, language: str | None = None) -> dict[str, Any]:
        request = self._build_request(Path(audio_path), language)
        for attempt in range(self.max_attempts):
            try:
                with self.request_sender(request, timeout=self.timeout_seconds) as response:
                    response_body = response.read()
                return self._parse_response(response_body)
            except urllib.error.HTTPError as exc:
                try:
                    detail = self._response_error(exc)
                finally:
                    exc.close()
                retryable = exc.code == 429 or 500 <= exc.code <= 599
                if retryable and attempt + 1 < self.max_attempts:
                    self.sleep(self._retry_delay(attempt, exc.headers))
                    continue
                if exc.code == 413:
                    raise GroqRequestError(
                        "Groq ha rifiutato il chunk perché supera il limite di 25 MB."
                    ) from exc
                if exc.code == 401:
                    raise GroqRequestError(
                        "Groq ha rifiutato l'autenticazione (HTTP 401): verifica che "
                        "GROQ_API_KEY sia valida e attiva."
                    ) from exc
                if exc.code == 403:
                    if "cloudflare" in detail.lower() or "1010" in detail:
                        raise GroqRequestError(
                            "Groq ha bloccato la richiesta tramite Cloudflare (HTTP 403). "
                            f"Dettaglio: {detail}"
                        ) from exc
                    raise GroqRequestError(
                        "Groq ha negato i permessi della richiesta (HTTP 403). "
                        f"Verifica i permessi della chiave/progetto. Dettaglio: {detail}"
                    ) from exc
                if exc.code == 429:
                    raise GroqRequestError(
                        "Limite Groq raggiunto dopo i tentativi automatici; riprova più tardi."
                    ) from exc
                if 500 <= exc.code <= 599:
                    raise GroqRequestError(
                        f"Il servizio Groq non è disponibile (HTTP {exc.code}); riprova più tardi."
                    ) from exc
                raise GroqRequestError(
                    f"Groq ha rifiutato il chunk (HTTP {exc.code}): {detail}"
                ) from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                if attempt + 1 < self.max_attempts:
                    self.sleep(min(2**attempt, 8))
                    continue
                raise GroqRequestError(
                    "Connessione a Groq non disponibile dopo i tentativi automatici."
                ) from exc
        raise GroqRequestError("La richiesta Groq non è stata completata.")

    def _build_request(self, audio_path: Path, language: str | None) -> urllib.request.Request:
        if not audio_path.is_file():
            raise GroqRequestError("Il chunk audio da inviare non è disponibile.")
        if audio_path.stat().st_size > self.max_request_bytes - MULTIPART_HEADER_RESERVE:
            raise GroqRequestError("Il chunk audio supera il limite di upload Groq di 25 MB.")

        boundary = f"clipflow-{uuid4().hex}"
        fields = [
            ("model", self.model),
            ("response_format", "verbose_json"),
            ("timestamp_granularities[]", "segment"),
            ("timestamp_granularities[]", "word"),
        ]
        if language:
            fields.append(("language", language))

        body_parts: list[bytes] = []
        for name, value in fields:
            body_parts.append(
                (
                    f"--{boundary}\r\n"
                    f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                    f"{value}\r\n"
                ).encode("utf-8")
            )
        body_parts.append(
            (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="file"; filename="audio.flac"\r\n'
                "Content-Type: audio/flac\r\n\r\n"
            ).encode("utf-8")
        )
        try:
            body_parts.append(audio_path.read_bytes())
        except OSError as exc:
            raise GroqRequestError("Impossibile leggere il chunk audio da inviare.") from exc
        body_parts.append(f"\r\n--{boundary}--\r\n".encode("ascii"))
        body = b"".join(body_parts)
        if len(body) > self.max_request_bytes:
            raise GroqRequestError("La richiesta supera il limite Groq di 25 MB.")

        return urllib.request.Request(
            GROQ_TRANSCRIPTIONS_URL,
            data=body,
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "User-Agent": GROQ_USER_AGENT,
            },
            method="POST",
        )

    @staticmethod
    def _parse_response(response_body: bytes) -> dict[str, Any]:
        try:
            response: Any = json.loads(response_body)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GroqRequestError("Groq ha restituito una risposta JSON non valida.") from exc
        if not isinstance(response, dict):
            raise GroqRequestError("Groq ha restituito una risposta non valida.")
        if not isinstance(response.get("text"), str):
            raise GroqRequestError("La risposta Groq non contiene il testo della trascrizione.")
        if not isinstance(response.get("segments"), list):
            raise GroqRequestError("La risposta Groq non contiene i segmenti con timestamp.")
        if response.get("words") is not None and not isinstance(response["words"], list):
            raise GroqRequestError("La risposta Groq contiene timestamp parola non validi.")
        return response

    @staticmethod
    def _response_error(error: urllib.error.HTTPError) -> str:
        try:
            response_body = error.read()
        except OSError:
            return "errore del servizio."
        try:
            body = json.loads(response_body)
        except (UnicodeDecodeError, json.JSONDecodeError):
            detail = response_body.decode("utf-8", errors="replace").strip()
            return detail[:250] or "errore del servizio."
        if isinstance(body, dict):
            detail = body.get("error")
            if isinstance(detail, dict) and isinstance(detail.get("message"), str):
                return detail["message"][:250]
            if isinstance(detail, str):
                return detail[:250]
        return "errore del servizio."

    @staticmethod
    def _retry_delay(attempt: int, headers: Any) -> float:
        try:
            retry_after = float(headers.get("Retry-After", ""))
        except (AttributeError, TypeError, ValueError):
            retry_after = 0
        if retry_after > 0:
            return min(retry_after, 10)
        return min(2**attempt, 8)


class GroqTranscriptionService:
    def __init__(
        self,
        project_manager: ProjectManager,
        settings_provider: Callable[[], Settings] = load_settings,
        audio_service: AudioService | None = None,
        client_factory: Callable[[str, str], GroqAPIClient] = GroqAPIClient,
    ) -> None:
        self.project_manager = project_manager
        self.settings_provider = settings_provider
        self.audio_service = audio_service
        self.client_factory = client_factory
        self._jobs: dict[str, TranscriptionJob] = {}
        self._job_projects: dict[str, str] = {}
        self._active_sources: dict[str, str] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._lock = threading.Lock()

    def start_transcription(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        language: str | None = "ar",
    ) -> TranscriptionJob:
        project = self.project_manager.open_project(project_id)
        try:
            media_uuid = UUID(str(source_media_id))
        except ValueError as exc:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.") from exc
        media = next((item for item in project.source_media if item.id == media_uuid), None)
        if media is None:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.")
        if language is not None and (
            len(language) != 2
            or not language.isascii()
            or not language.isalpha()
            or not language.islower()
        ):
            raise TranscriptionServiceError("Codice lingua non valido; usa un codice ISO-639-1.")

        project_uuid = project.id
        active_key = f"{project_uuid}:{media_uuid}"
        now = datetime.now(timezone.utc)
        job = TranscriptionJob(
            id=uuid4(),
            source_media_id=media_uuid,
            status="queued",
            progress=0,
            message="Trascrizione in coda.",
            created_at=now,
            updated_at=now,
        )
        job_key = str(job.id)
        with self._lock:
            previous_job_key = self._active_sources.get(active_key)
            if previous_job_key is not None:
                previous_job = self._jobs[previous_job_key]
                if previous_job.status in {"completed", "failed"}:
                    self._active_sources.pop(active_key, None)
                else:
                    raise TranscriptionAlreadyRunningError(
                        "Una trascrizione di questo video è già in corso."
                    )
            self._jobs[job_key] = job
            self._job_projects[job_key] = str(project_uuid)
            self._active_sources[active_key] = job_key
            thread = threading.Thread(
                target=self._run_transcription,
                args=(job_key, active_key, project_uuid, media, language),
                name=f"groq-transcription-{job_key}",
                daemon=True,
            )
            self._threads[job_key] = thread
            thread.start()
        return job.model_copy()

    def get_job(
        self,
        project_id: UUID | str,
        job_id: UUID | str,
    ) -> TranscriptionJob:
        try:
            job_key = str(UUID(str(job_id)))
            project_key = str(UUID(str(project_id)))
        except ValueError as exc:
            raise TranscriptionNotFoundError("Trascrizione non trovata.") from exc
        with self._lock:
            job = self._jobs.get(job_key)
            if job is None or self._job_projects.get(job_key) != project_key:
                raise TranscriptionNotFoundError("Trascrizione non trovata.")
            return job.model_copy()

    def get_active_job(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> TranscriptionJob | None:
        try:
            active_key = f"{UUID(str(project_id))}:{UUID(str(source_media_id))}"
        except ValueError:
            return None
        with self._lock:
            job_key = self._active_sources.get(active_key)
            if job_key is None:
                return None
            job = self._jobs.get(job_key)
            if job is None or job.status in {"completed", "failed"}:
                return None
            return job.model_copy()

    def get_transcript(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> TranscriptDocument:
        media, project_directory = self._get_project_media(project_id, source_media_id)
        checkpoint_path = self._transcript_path(project_id, project_directory, media.id)
        if not checkpoint_path.is_file():
            raise TranscriptNotReadyError("La trascrizione non è ancora disponibile.")
        checkpoint = self._read_checkpoint(checkpoint_path, media.id)
        if checkpoint.get("status") != "completed":
            raise TranscriptNotReadyError("Completa la trascrizione prima di aprire l'editor.")
        try:
            segments = [
                TranscriptSegment.model_validate(segment)
                for segment in checkpoint.get("segments", [])
            ]
        except (TypeError, ValueError) as exc:
            raise TranscriptDataError(
                "I segmenti in original.json non sono validi; il file è stato conservato."
            ) from exc
        return TranscriptDocument(
            source_media_id=media.id,
            duration_seconds=media.duration_seconds,
            segments=segments,
            text=" ".join(segment.text for segment in segments),
        )

    def save_transcript(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        segments: list[TranscriptSegment],
    ) -> TranscriptDocument:
        media, project_directory = self._get_project_media(project_id, source_media_id)
        checkpoint_path = self._transcript_path(project_id, project_directory, media.id)
        if not checkpoint_path.is_file():
            raise TranscriptNotReadyError("La trascrizione non è ancora disponibile.")
        checkpoint = self._read_checkpoint(checkpoint_path, media.id)
        if checkpoint.get("status") != "completed":
            raise TranscriptNotReadyError("Completa la trascrizione prima di salvare le modifiche.")
        self._validate_edited_segments(segments, media.duration_seconds)

        checkpoint["segments"] = [
            segment.model_dump(mode="json")
            for segment in segments
        ]
        checkpoint["words"] = []
        checkpoint["text"] = " ".join(segment.text for segment in segments)
        checkpoint["updated_at"] = self._timestamp()
        self._write_checkpoint(checkpoint_path, checkpoint)
        self._export_readable_transcript_safe(project_id, checkpoint["segments"])
        return TranscriptDocument(
            source_media_id=media.id,
            duration_seconds=media.duration_seconds,
            segments=segments,
            text=checkpoint["text"],
        )

    def audio_path(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> Path:
        media, _ = self._get_project_media(project_id, source_media_id)
        audio_directory = self.project_manager.get_project_audio_dir(project_id)
        media_audio_directory = audio_directory / str(media.id)
        if (
            media_audio_directory.is_symlink()
            or media_audio_directory.resolve().parent != audio_directory.resolve()
        ):
            raise ProjectDataError("Il percorso audio del video non è valido.")
        audio_path = media_audio_directory / "original.flac"
        if (
            audio_path.is_symlink()
            or audio_path.resolve().parent != media_audio_directory.resolve()
        ):
            raise ProjectDataError("Il file audio non è valido.")
        if not audio_path.is_file():
            raise TranscriptAudioNotFoundError(
                "Audio non disponibile; completa prima l'estrazione audio."
            )
        return audio_path

    @staticmethod
    def _validate_edited_segments(
        segments: list[TranscriptSegment],
        duration_seconds: float,
    ) -> None:
        seen_ids: set[str] = set()
        previous_start = -1.0
        for segment in segments:
            if segment.id in seen_ids:
                raise TranscriptEditError("Gli identificativi dei segmenti devono essere univoci.")
            if segment.end > duration_seconds:
                raise TranscriptEditError(
                    "Il timestamp finale non può superare la durata del video."
                )
            if segment.start < previous_start:
                raise TranscriptEditError("I segmenti devono restare ordinati per timestamp iniziale.")
            seen_ids.add(segment.id)
            previous_start = segment.start

    def _get_project_media(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> tuple[SourceMedia, Path]:
        project = self.project_manager.open_project(project_id)
        try:
            media_uuid = UUID(str(source_media_id))
        except ValueError as exc:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.") from exc
        media = next((item for item in project.source_media if item.id == media_uuid), None)
        if media is None:
            raise SourceMediaNotFoundError("Video sorgente non trovato nel progetto.")
        project_directory = self.project_manager.project_directory_for(project.id)
        return media, project_directory

    def _transcript_path(
        self,
        project_id: UUID | str,
        project_directory: Path,
        media_id: UUID,
    ) -> Path:
        transcripts_directory = self.project_manager.get_project_transcripts_dir(project_id)
        media_directory = transcripts_directory / str(media_id)
        if (
            media_directory.is_symlink()
            or media_directory.resolve().parent != transcripts_directory.resolve()
        ):
            raise ProjectDataError("Il percorso della trascrizione non è valido.")
        return media_directory / "original.json"

    def _export_readable_transcript_safe(
        self,
        project_id: UUID | str,
        segments: list[Any],
    ) -> None:
        try:
            project_dir = self.project_manager.project_directory_for(project_id)
            if self.project_manager.is_clean_layout_dir(project_dir) or (project_dir / "3 - Testi").is_dir():
                self.project_manager.export_readable_texts(
                    project_id,
                    transcript_segments=segments,
                )
        except Exception as exc:
            LOGGER.warning("Esportazione automatica '3 - Testi' ignorata: %s", exc)

    def _run_transcription(
        self,
        job_id: str,
        active_key: str,
        project_id: UUID,
        media: Any,
        language: str | None,
    ) -> None:
        checkpoint: dict[str, Any] | None = None
        checkpoint_path: Path | None = None
        checkpoint_can_be_updated = True
        try:
            source_path, project_directory = self._source_path(project_id, media)
            transcript_directory = self._media_directory(
                self.project_manager.get_project_transcripts_dir(project_id),
                media.id,
            )
            checkpoint_path = transcript_directory / "original.json"
            settings = self.settings_provider()
            model = settings.groq_model or DEFAULT_MODEL
            if checkpoint_path.exists():
                checkpoint = self._read_checkpoint(checkpoint_path, media.id)
                if checkpoint.get("status") == "completed":
                    checkpoint_can_be_updated = False
                self._validate_checkpoint_settings(checkpoint, model, language)
                if checkpoint.get("status") == "completed":
                    self._update_job(
                        job_id,
                        status="completed",
                        progress=100,
                        message="Trascrizione già completata; nessun nuovo invio a Groq.",
                        transcript_path=self._relative_transcript_path(project_directory, checkpoint_path),
                        segment_count=len(checkpoint.get("segments", [])),
                    )
                    return
            else:
                checkpoint = self._new_checkpoint(media, model, language)
                self._write_checkpoint(checkpoint_path, checkpoint)

            if not settings.groq_api_key.strip():
                raise GroqConfigurationError(
                    "Configura GROQ_API_KEY in .env prima di trascrivere."
                )
            self._verify_source_hash(source_path, media.sha256)
            self._update_job(
                job_id,
                status="extracting_audio",
                progress=5,
                message="Estrazione e compressione audio con FFmpeg.",
            )
            audio_directory = self._media_directory(
                self.project_manager.get_project_audio_dir(project_id),
                media.id,
            )
            audio_service = self.audio_service or AudioService(
                max_chunk_bytes=MAX_AUDIO_CHUNK_BYTES,
            )
            chunks = audio_service.prepare_audio(
                source_path,
                audio_directory,
                media.duration_seconds,
            )
            self._configure_chunks(checkpoint, chunks)
            checkpoint["status"] = "in_progress"
            checkpoint["error"] = None
            checkpoint["updated_at"] = self._timestamp()
            self._write_checkpoint(checkpoint_path, checkpoint)
            client = self.client_factory(settings.groq_api_key, model)
            completed_count = sum(chunk["status"] == "completed" for chunk in checkpoint["chunks"])
            for chunk in chunks:
                chunk_state = checkpoint["chunks"][chunk.index]
                if chunk_state["status"] == "completed":
                    continue
                progress = 10 + 85 * completed_count / len(chunks)
                self._update_job(
                    job_id,
                    status="transcribing",
                    progress=progress,
                    message=f"Trascrivo segmento {chunk.index + 1} di {len(chunks)} con Groq.",
                )
                response = client.transcribe(chunk.path, language)
                chunk_state["status"] = "completed"
                chunk_state["segments"] = response["segments"]
                chunk_state["words"] = response.get("words") or []
                chunk_state["text"] = response["text"]
                chunk_state["detected_language"] = response.get("language")
                checkpoint["detected_language"] = (
                    checkpoint.get("detected_language") or response.get("language")
                )
                checkpoint["status"] = "in_progress"
                checkpoint["updated_at"] = self._timestamp()
                checkpoint["segments"], checkpoint["words"] = self._merge_results(
                    checkpoint["chunks"],
                    media.duration_seconds,
                )
                self._write_checkpoint(checkpoint_path, checkpoint)
                completed_count += 1
                self._update_job(
                    job_id,
                    progress=10 + 85 * completed_count / len(chunks),
                    message=f"Completati {completed_count} di {len(chunks)} segmenti audio.",
                    segment_count=len(checkpoint["segments"]),
                )

            checkpoint["status"] = "completed"
            checkpoint["error"] = None
            checkpoint["updated_at"] = self._timestamp()
            checkpoint["segments"], checkpoint["words"] = self._merge_results(
                checkpoint["chunks"],
                media.duration_seconds,
            )
            checkpoint["text"] = " ".join(
                segment["text"] for segment in checkpoint["segments"]
            )
            self._write_checkpoint(checkpoint_path, checkpoint)
            self._export_readable_transcript_safe(project_id, checkpoint["segments"])
            self._update_job(
                job_id,
                status="completed",
                progress=100,
                message="Trascrizione completata e salvata in original.json.",
                transcript_path=self._relative_transcript_path(project_directory, checkpoint_path),
                segment_count=len(checkpoint["segments"]),
            )
        except (
            AudioProcessingError,
            GroqConfigurationError,
            GroqRequestError,
            ProjectDataError,
            ProjectNotFoundError,
            TranscriptDataError,
            TranscriptionServiceError,
            OSError,
            ValueError,
        ) as exc:
            if isinstance(
                exc,
                (
                    AudioProcessingError,
                    ProjectDataError,
                    ProjectNotFoundError,
                    TranscriptionServiceError,
                ),
            ):
                error = str(exc)
            elif isinstance(exc, ValueError):
                error = "La configurazione della trascrizione non è valida."
            else:
                error = "Errore durante l'accesso ai file del progetto."
            if (
                checkpoint is not None
                and checkpoint_path is not None
                and checkpoint_can_be_updated
            ):
                checkpoint["status"] = "failed"
                checkpoint["error"] = error
                checkpoint["updated_at"] = self._timestamp()
                try:
                    self._write_checkpoint(checkpoint_path, checkpoint)
                except TranscriptDataError:
                    error = f"{error} Impossibile salvare lo stato di ripresa."
            self._update_job(
                job_id,
                status="failed",
                message="Trascrizione non riuscita.",
                error=error,
            )
        finally:
            with self._lock:
                if self._active_sources.get(active_key) == job_id:
                    self._active_sources.pop(active_key, None)
                self._threads.pop(job_id, None)

    def _source_path(self, project_id: UUID, media: Any) -> tuple[Path, Path]:
        project_directory = self.project_manager.project_directory_for(project_id)
        source_path = self.project_manager.resolve_media_file(project_id, media.stored_path)
        if (
            source_path.is_symlink()
            or not source_path.is_file()
            or source_path.stat().st_size != media.size_bytes
        ):
            raise ProjectDataError("Il video sorgente non è disponibile o non è valido.")
        return source_path, project_directory

    @staticmethod
    def _verify_source_hash(source_path: Path, expected_hash: str) -> None:
        digest = hashlib.sha256()
        try:
            with source_path.open("rb") as source:
                for block in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(block)
        except OSError as exc:
            raise AudioProcessingError("Impossibile leggere il video sorgente.") from exc
        if digest.hexdigest() != expected_hash:
            raise AudioProcessingError(
                "Il video sorgente è cambiato dopo l'importazione; non verrà modificato né trascritto."
            )

    @staticmethod
    def _media_directory(
        parent: Path,
        media_id: UUID,
    ) -> Path:
        if parent.is_symlink():
            raise ProjectDataError("Il percorso dei file di trascrizione non è valido.")
        parent.mkdir(parents=True, exist_ok=True)
        media_directory = parent / str(media_id)
        if media_directory.is_symlink() or media_directory.resolve().parent != parent.resolve():
            raise ProjectDataError("Il percorso dei file di trascrizione non è valido.")
        media_directory.mkdir(exist_ok=True)
        return media_directory

    @staticmethod
    def _new_checkpoint(media: Any, model: str, language: str | None) -> dict[str, Any]:
        return {
            "schema_version": 1,
            "source_media_id": str(media.id),
            "model": model,
            "language": language,
            "detected_language": None,
            "duration_seconds": media.duration_seconds,
            "status": "preparing",
            "error": None,
            "chunks": [],
            "segments": [],
            "words": [],
            "text": "",
            "updated_at": GroqTranscriptionService._timestamp(),
        }

    @staticmethod
    def _read_checkpoint(path: Path, media_id: UUID) -> dict[str, Any]:
        if path.is_symlink():
            raise TranscriptDataError("original.json non può essere un collegamento simbolico.")
        try:
            checkpoint: Any = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise TranscriptDataError(
                "Impossibile leggere original.json; il file esistente è stato conservato."
            ) from exc
        if (
            not isinstance(checkpoint, dict)
            or checkpoint.get("schema_version") != 1
            or checkpoint.get("source_media_id") != str(media_id)
            or not isinstance(checkpoint.get("chunks"), list)
            or checkpoint.get("status")
            not in {"preparing", "in_progress", "failed", "completed"}
        ):
            raise TranscriptDataError(
                "original.json non è valido; il file esistente è stato conservato."
            )
        return checkpoint

    @staticmethod
    def _validate_checkpoint_settings(
        checkpoint: dict[str, Any],
        model: str,
        language: str | None,
    ) -> None:
        if checkpoint.get("model") != model or checkpoint.get("language") != language:
            raise TranscriptDataError(
                "La trascrizione salvata usa lingua o modello diversi; non verrà sovrascritta."
            )

    def _configure_chunks(
        self,
        checkpoint: dict[str, Any],
        chunks: list[AudioChunk],
    ) -> None:
        saved_chunks = checkpoint["chunks"]
        if not saved_chunks:
            checkpoint["chunks"] = [
                {
                    "index": chunk.index,
                    "start_seconds": chunk.start_seconds,
                    "end_seconds": chunk.end_seconds,
                    "status": "pending",
                    "segments": [],
                    "words": [],
                    "text": "",
                    "detected_language": None,
                }
                for chunk in chunks
            ]
            checkpoint["status"] = "in_progress"
            checkpoint["updated_at"] = self._timestamp()
            return
        if len(saved_chunks) != len(chunks):
            raise TranscriptDataError(
                "Il piano dei chunk è cambiato; i risultati salvati non verranno sovrascritti."
            )
        for state, chunk in zip(saved_chunks, chunks):
            try:
                matches_chunk = (
                    isinstance(state, dict)
                    and state.get("index") == chunk.index
                    and math.isclose(
                        float(state.get("start_seconds", -1)),
                        chunk.start_seconds,
                        abs_tol=0.001,
                    )
                    and math.isclose(
                        float(state.get("end_seconds", -1)),
                        chunk.end_seconds,
                        abs_tol=0.001,
                    )
                    and state.get("status") in {"pending", "completed"}
                )
            except (TypeError, ValueError):
                matches_chunk = False
            if not matches_chunk:
                raise TranscriptDataError(
                    "Il piano dei chunk non corrisponde alla ripresa; i risultati salvati sono intatti."
                )

    @classmethod
    def _merge_results(
        cls,
        chunks: list[dict[str, Any]],
        duration_seconds: float,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        merged_segments: list[dict[str, Any]] = []
        merged_words: list[dict[str, Any]] = []
        for chunk in chunks:
            if chunk.get("status") != "completed":
                continue
            chunk_index = chunk["index"]
            offset = float(chunk["start_seconds"])
            for segment in chunk.get("segments", []):
                if not isinstance(segment, dict) or not isinstance(segment.get("text"), str):
                    raise GroqRequestError("Groq ha restituito un segmento non valido.")
                text = segment["text"].strip()
                if not text:
                    continue
                start = cls._absolute_timestamp(segment.get("start"), offset, duration_seconds)
                end = cls._absolute_timestamp(segment.get("end"), offset, duration_seconds)
                if end <= start:
                    raise GroqRequestError("Groq ha restituito timestamp segmento non validi.")
                candidate = {
                    "start": start,
                    "end": end,
                    "text": text,
                    "_chunk_index": chunk_index,
                }
                if not cls._is_duplicate(candidate, merged_segments, "text"):
                    merged_segments.append(candidate)
            for word in chunk.get("words", []):
                if not isinstance(word, dict) or not isinstance(word.get("word"), str):
                    raise GroqRequestError("Groq ha restituito un timestamp parola non valido.")
                text = word["word"].strip()
                if not text:
                    continue
                start = cls._absolute_timestamp(word.get("start"), offset, duration_seconds)
                end = cls._absolute_timestamp(word.get("end"), offset, duration_seconds)
                if end <= start:
                    raise GroqRequestError("Groq ha restituito timestamp parola non validi.")
                candidate = {
                    "start": start,
                    "end": end,
                    "word": text,
                    "_chunk_index": chunk_index,
                }
                if not cls._is_duplicate(candidate, merged_words, "word"):
                    merged_words.append(candidate)

        merged_segments.sort(key=lambda item: (item["start"], item["end"]))
        merged_words.sort(key=lambda item: (item["start"], item["end"]))
        segments = [
            {
                "id": f"seg-{index:06d}",
                "start": item["start"],
                "end": item["end"],
                "text": item["text"],
            }
            for index, item in enumerate(merged_segments, start=1)
        ]
        words = [
            {
                "id": f"word-{index:06d}",
                "start": item["start"],
                "end": item["end"],
                "word": item["word"],
            }
            for index, item in enumerate(merged_words, start=1)
        ]
        return segments, words

    @staticmethod
    def _absolute_timestamp(value: Any, offset: float, duration_seconds: float) -> float:
        try:
            timestamp = float(value)
        except (TypeError, ValueError) as exc:
            raise GroqRequestError("Groq ha restituito un timestamp non numerico.") from exc
        if not math.isfinite(timestamp) or timestamp < 0:
            raise GroqRequestError("Groq ha restituito un timestamp non valido.")
        return round(min(offset + timestamp, duration_seconds), 3)

    @staticmethod
    def _is_duplicate(
        candidate: dict[str, Any],
        existing: list[dict[str, Any]],
        text_key: str,
    ) -> bool:
        candidate_text = GroqTranscriptionService._normalize_text(candidate[text_key])
        for previous in existing:
            if previous["_chunk_index"] == candidate["_chunk_index"]:
                continue
            overlap = min(previous["end"], candidate["end"]) - max(
                previous["start"],
                candidate["start"],
            )
            if overlap <= 0:
                continue
            previous_text = GroqTranscriptionService._normalize_text(previous[text_key])
            if (
                candidate_text == previous_text
                or difflib.SequenceMatcher(None, candidate_text, previous_text).ratio() >= 0.9
            ):
                return True
        return False

    @staticmethod
    def _normalize_text(value: str) -> str:
        return " ".join(unicodedata.normalize("NFKC", value).casefold().split())

    @staticmethod
    def _write_checkpoint(path: Path, checkpoint: dict[str, Any]) -> None:
        if path.is_symlink():
            raise TranscriptDataError("original.json non può essere un collegamento simbolico.")
        temporary_path: Path | None = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                newline="\n",
                dir=path.parent,
                prefix=".original.",
                suffix=".tmp",
                delete=False,
            ) as output:
                temporary_path = Path(output.name)
                json.dump(checkpoint, output, ensure_ascii=False, indent=2, allow_nan=False)
                output.write("\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary_path, path)
        except (OSError, TypeError, ValueError) as exc:
            raise TranscriptDataError(
                "Impossibile salvare atomicamente original.json."
            ) from exc
        finally:
            if temporary_path is not None and temporary_path.exists():
                temporary_path.unlink()

    @staticmethod
    def _relative_transcript_path(project_directory: Path, transcript_path: Path) -> str:
        return transcript_path.relative_to(project_directory).as_posix()

    @staticmethod
    def _timestamp() -> str:
        return datetime.now(timezone.utc).isoformat()

    def _update_job(self, job_id: str, **updates: object) -> None:
        with self._lock:
            job = self._jobs[job_id]
            now = datetime.now(timezone.utc)
            next_progress = float(updates.get("progress", job.progress))
            next_status = str(updates.get("status", job.status))
            elapsed, eta = compute_job_timing(job.created_at, next_progress, now)
            if next_status in {"completed", "failed"}:
                eta = None
            self._jobs[job_id] = job.model_copy(
                update={
                    **updates,
                    "elapsed_seconds": elapsed,
                    "eta_seconds": eta,
                    "updated_at": now,
                }
            )
