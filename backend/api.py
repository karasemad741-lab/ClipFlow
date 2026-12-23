import logging
import os
import sys
import threading
from pathlib import Path
from typing import Callable
from uuid import UUID

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, status
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask

from config import load_settings, resolve_workspace_paths
from backend.file_manager import (
    SourceFileManager,
    UnsupportedVideoFormatError,
    VideoImportError,
)
from backend.models import (
    CreateProjectRequest,
    DeleteProjectRequest,
    FindShortRequest,
    MusicPreviewRequest,
    MusicTrack,
    OpenFolderRequest,
    RenderReadiness,
    RenderedVideoEntry,
    ProjectDocument,
    ProjectIndexEntry,
    ProjectSettings,
    RenameProjectRequest,
    SaveProjectRequest,
    SaveTranscriptRequest,
    ShortClipCandidate,
    ShortsFinderJob,
    SubtitleFontOption,
    SyncArabicSegmentRequest,
    StartTranscriptionRequest,
    StartTranslationRequest,
    SubtitleGenerationRequest,
    SystemCapabilities,
    UserPreferences,
    VideoRenderJob,
    VideoRenderRequest,
    SaveTranslationRequest,
    TranslationApprovalRequest,
    TranscriptDocument,
    TranscriptionJob,
    TranslationDocument,
    TranslationJob,
    YouTubeDownloadRequest,
)
from backend.project_manager import (
    ProjectConfirmationRequiredError,
    ProjectConflictError,
    ProjectDataError,
    ProjectManager,
    ProjectNotFoundError,
)
from backend.services.downloader_service import (
    DownloadFileNotReadyError,
    DownloadJob,
    DownloadNotFoundError,
    DownloadPrerequisiteError,
    InvalidDownloadUrlError,
    YouTubeDownloader,
)
from backend.services.groq_service import (
    GroqTranscriptionService,
    SourceMediaNotFoundError,
    TranscriptAudioNotFoundError,
    TranscriptDataError,
    TranscriptEditError,
    TranscriptNotReadyError,
    TranscriptionAlreadyRunningError,
    TranscriptionNotFoundError,
    TranscriptionServiceError,
)
from backend.services.llm_translation_service import (
    LLMConfigurationError,
    LLMRequestError,
    LLMTimeoutError,
    LLMTranslationError,
    LLMTranslationService,
    TranslationAlreadyRunningError,
    TranslationApprovalError,
    TranslationDataError,
    TranslationNotFoundError,
    TranslationNotReadyError,
    TranslationStaleSourceError,
)
from backend.services.subtitle_service import (
    FontNotFoundError,
    FontValidationError,
    SubtitleGenerationError,
    SubtitleOutputNotFoundError,
    SubtitleService,
    UnsupportedFontFormatError,
)
from backend.services.shorts_finder_service import (
    NoAvailableShortWindowError,
    ShortClipNotFoundError,
    ShortsFinderError,
    ShortsFinderService,
    ShortsJobAlreadyRunningError,
    ShortsJobNotFoundError,
)
from backend.services.music_service import (
    AudioValidationError,
    MusicService,
    MusicServiceError,
    MusicTrackInUseError,
    MusicTrackNotFoundError,
    UnsupportedAudioFormatError,
)
from backend.services.render_service import (
    RenderAlreadyRunningError,
    RenderJobNotFoundError,
    RenderJobStateError,
    RenderService,
    RenderServiceError,
)
from backend.services.cleanup_service import cleanup_temporary_files
from backend.services.preferences_service import (
    PreferencesService,
    PreferencesServiceError,
)
from backend.services.settings_service import SettingsService, SettingsServiceError

LOGGER = logging.getLogger(__name__)
ROOT_DIR = Path(__file__).resolve().parents[1]
DASHBOARD_FILE = ROOT_DIR / "frontend" / "templates" / "index.html"

app = FastAPI(title="ClipFlow", version="0.1.0")
project_manager = ProjectManager()
source_file_manager = SourceFileManager(project_manager)
music_service = MusicService()
youtube_downloader = YouTubeDownloader(
    source_file_manager=source_file_manager,
    music_service=music_service,
)
groq_transcription_service = GroqTranscriptionService(project_manager)
llm_translation_service = LLMTranslationService(
    project_manager,
    groq_transcription_service,
)
subtitle_service = SubtitleService(
    project_manager,
    groq_transcription_service,
    llm_translation_service,
)
shorts_finder_service = ShortsFinderService(
    project_manager,
    groq_transcription_service,
)
settings_service = SettingsService(project_manager)
preferences_service = PreferencesService()
render_service = RenderService(
    project_manager,
    groq_transcription_service,
    subtitle_service,
    music_service=music_service,
    settings_service=settings_service,
)
app.mount("/static", StaticFiles(directory=ROOT_DIR / "frontend" / "static"), name="static")

_LOCAL_SHUTDOWN_HOSTS = {"127.0.0.1", "::1", "localhost", "testclient"}
_shutdown_trigger: Callable[[], None] | None = None


def set_shutdown_trigger(trigger: Callable[[], None] | None) -> None:
    global _shutdown_trigger
    _shutdown_trigger = trigger


def folder_opener(target: Path) -> None:
    """Open a validated local folder in the OS file explorer (Windows Explorer on win32)."""
    if sys.platform == "win32" and hasattr(os, "startfile"):
        os.startfile(str(target))  # type: ignore[attr-defined]


def _export_translation_texts_safe(project_id: UUID, doc: TranslationDocument) -> None:
    try:
        pm = llm_translation_service.project_manager
        project_dir = pm.project_directory_for(project_id)
        if pm.is_clean_layout_dir(project_dir) or (project_dir / "3 - Testi").is_dir():
            pm.export_readable_texts(
                project_id,
                translation_segments=doc.segments,
            )
    except Exception as exc:
        LOGGER.warning("Esportazione automatica '3 - Testi' (traduzione) ignorata: %s", exc)


def _project_http_error(error: Exception) -> HTTPException:
    if isinstance(error, ProjectNotFoundError):
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(error))
    if isinstance(error, ProjectConflictError):
        return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(error))
    if isinstance(error, ProjectConfirmationRequiredError):
        return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error))
    if isinstance(error, ProjectDataError):
        return HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(error))
    raise error


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/system/capabilities", response_model=SystemCapabilities)
def get_system_capabilities() -> SystemCapabilities:
    return render_service.get_system_capabilities()


@app.post("/api/system/shutdown")
def shutdown_application(request: Request) -> dict[str, object]:
    client_host = (request.client.host if request.client is not None else "").strip().lower()
    if client_host not in _LOCAL_SHUTDOWN_HOSTS:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Lo spegnimento è consentito solo da questo computer locale.",
        )
    youtube_downloader.shutdown()
    render_service.shutdown()
    stats = cleanup_temporary_files(resolve_workspace_paths())
    trigger = _shutdown_trigger
    if trigger is not None:
        timer = threading.Timer(0.15, trigger)
        timer.daemon = True
        timer.start()
    return {"status": "shutting_down", "cleanup": stats}


@app.get("/api/preferences", response_model=UserPreferences)
def get_user_preferences() -> UserPreferences:
    try:
        return preferences_service.get_preferences()
    except PreferencesServiceError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@app.put("/api/preferences", response_model=UserPreferences)
def put_user_preferences(payload: UserPreferences) -> UserPreferences:
    try:
        return preferences_service.save_preferences(payload)
    except PreferencesServiceError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@app.get("/api/settings/last", response_model=ProjectSettings)
def get_last_settings() -> ProjectSettings:
    try:
        return settings_service.get_last_settings()
    except SettingsServiceError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@app.put("/api/settings/last", response_model=ProjectSettings)
def put_last_settings(payload: ProjectSettings) -> ProjectSettings:
    try:
        return settings_service.save_last_settings(payload)
    except SettingsServiceError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@app.get("/api/projects/{project_id}/settings", response_model=ProjectSettings)
def get_project_settings(project_id: UUID) -> ProjectSettings:
    try:
        return settings_service.get_project_settings(project_id)
    except SettingsServiceError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.put("/api/projects/{project_id}/settings", response_model=ProjectSettings)
def put_project_settings(project_id: UUID, payload: ProjectSettings) -> ProjectSettings:
    try:
        return settings_service.save_project_settings(project_id, payload)
    except SettingsServiceError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get("/", include_in_schema=False)
def dashboard() -> FileResponse:
    return FileResponse(DASHBOARD_FILE, media_type="text/html; charset=utf-8")


@app.get("/api/projects", response_model=list[ProjectIndexEntry])
def list_projects() -> list[dict[str, object]]:
    return project_manager.list_recent_projects()


@app.post(
    "/api/projects",
    response_model=ProjectDocument,
    status_code=status.HTTP_201_CREATED,
)
def create_project(request: CreateProjectRequest) -> ProjectDocument:
    try:
        return project_manager.create_project(request.name)
    except (ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get("/api/projects/{project_id}", response_model=ProjectDocument)
def open_project(project_id: UUID) -> ProjectDocument:
    try:
        return project_manager.open_project(project_id)
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.patch("/api/projects/{project_id}", response_model=ProjectDocument)
def rename_project(project_id: UUID, request: RenameProjectRequest) -> ProjectDocument:
    try:
        return project_manager.rename_project(project_id, request.name)
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.put("/api/projects/{project_id}", response_model=ProjectDocument)
def save_project(project_id: UUID, request: SaveProjectRequest) -> ProjectDocument:
    try:
        return project_manager.save_description(project_id, request.description)
    except (ProjectNotFoundError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.delete("/api/projects/{project_id}")
def delete_project(project_id: UUID, request: DeleteProjectRequest) -> dict[str, str]:
    try:
        project_manager.delete_project(project_id, confirmed=request.confirm)
    except (
        ProjectConfirmationRequiredError,
        ProjectNotFoundError,
        ProjectConflictError,
        ProjectDataError,
    ) as exc:
        raise _project_http_error(exc) from exc
    return {"status": "deleted"}


@app.post("/api/projects/{project_id}/open-folder")
def open_project_folder(
    project_id: UUID,
    request: OpenFolderRequest | None = None,
) -> dict[str, str]:
    payload = request or OpenFolderRequest()
    try:
        target = project_manager.resolve_project_subfolder(project_id, payload.subfolder)
        project_root = project_manager.project_directory_for(project_id).resolve()
        resolved_target = target.resolve()
        if target.is_symlink() or not target.is_dir():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Cartella del progetto non disponibile.",
            )
        try:
            resolved_target.relative_to(project_root)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Percorso cartella non valido.",
            ) from exc
        folder_opener(resolved_target)
    except HTTPException:
        raise
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    except OSError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Impossibile aprire la cartella in Esplora File.",
        ) from exc
    return {"status": "opened", "subfolder": payload.subfolder}


@app.post(
    "/api/projects/{project_id}/source",
    response_model=ProjectDocument,
    status_code=status.HTTP_201_CREATED,
)
def import_source_video(
    project_id: UUID,
    file: UploadFile = File(...),
) -> ProjectDocument:
    try:
        return source_file_manager.import_video(project_id, file.filename, file.file)
    except UnsupportedVideoFormatError as exc:
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail=str(exc)) from exc
    except VideoImportError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/stream",
    include_in_schema=False,
)
def stream_source_media(project_id: UUID, source_media_id: UUID) -> FileResponse:
    try:
        project = project_manager.open_project(project_id)
        media = next((item for item in project.source_media if item.id == source_media_id), None)
        if media is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Video sorgente non trovato nel progetto.",
            )
        try:
            path = project_manager.resolve_media_file(project.id, media.stored_path)
        except ProjectDataError as exc:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="File video sorgente non trovato.",
            ) from exc
        if path.is_symlink() or not path.is_file():
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File video sorgente non trovato.")
    except HTTPException:
        raise
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    media_type = "video/quicktime" if path.suffix.lower() == ".mov" else "video/mp4"
    return FileResponse(path, media_type=media_type)


@app.post("/api/downloads", response_model=DownloadJob, status_code=status.HTTP_202_ACCEPTED)
def start_youtube_download(request: YouTubeDownloadRequest) -> DownloadJob:
    try:
        return youtube_downloader.start_download(
            request.url,
            mode=request.mode,
            project_id=request.project_id,
            save_to_library=request.save_to_library,
        )
    except InvalidDownloadUrlError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc
    except DownloadPrerequisiteError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get("/api/downloads/{job_id}", response_model=DownloadJob)
def get_youtube_download(job_id: UUID) -> DownloadJob:
    try:
        return youtube_downloader.get_job(job_id)
    except DownloadNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@app.get("/api/downloads/{job_id}/file", include_in_schema=False)
def download_youtube_file(job_id: UUID) -> FileResponse:
    try:
        path, filename, media_type = youtube_downloader.resolve_download_file(job_id)
    except DownloadNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except DownloadFileNotReadyError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return FileResponse(
        path,
        media_type=media_type,
        filename=filename,
        content_disposition_type="attachment",
    )


@app.post(
    "/api/projects/{project_id}/transcriptions",
    response_model=TranscriptionJob,
    status_code=status.HTTP_202_ACCEPTED,
)
def start_transcription(
    project_id: UUID,
    request: StartTranscriptionRequest,
) -> TranscriptionJob:
    try:
        return groq_transcription_service.start_transcription(
            project_id,
            request.source_media_id,
            request.language,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except TranscriptionAlreadyRunningError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranscriptionServiceError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/transcriptions/{job_id}",
    response_model=TranscriptionJob,
)
def get_transcription(project_id: UUID, job_id: UUID) -> TranscriptionJob:
    try:
        return groq_transcription_service.get_job(project_id, job_id)
    except TranscriptionNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/transcript",
    response_model=TranscriptDocument,
)
def get_transcript(project_id: UUID, source_media_id: UUID) -> TranscriptDocument:
    try:
        return groq_transcription_service.get_transcript(project_id, source_media_id)
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except TranscriptNotReadyError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranscriptDataError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.put(
    "/api/projects/{project_id}/source-media/{source_media_id}/transcript",
    response_model=TranscriptDocument,
)
def save_transcript(
    project_id: UUID,
    source_media_id: UUID,
    request: SaveTranscriptRequest,
) -> TranscriptDocument:
    try:
        return groq_transcription_service.save_transcript(
            project_id,
            source_media_id,
            request.segments,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except TranscriptNotReadyError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranscriptEditError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except TranscriptDataError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/audio",
    include_in_schema=False,
)
def get_transcription_audio(project_id: UUID, source_media_id: UUID) -> FileResponse:
    try:
        audio_path = groq_transcription_service.audio_path(project_id, source_media_id)
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except TranscriptAudioNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    return FileResponse(audio_path, media_type="audio/flac")


@app.get("/api/settings/llm")
def get_llm_settings() -> dict[str, object]:
    settings = load_settings()
    return {
        "chain": [
            item.strip()
            for item in settings.llm_translation_chain.split(",")
            if item.strip()
        ],
        "providers": {
            "groq": bool(settings.groq_api_key),
            "openrouter": bool(settings.openrouter_api_key),
        },
    }


@app.post(
    "/api/projects/{project_id}/translations",
    response_model=TranslationJob,
    status_code=status.HTTP_202_ACCEPTED,
)
def start_translation(
    project_id: UUID,
    request: StartTranslationRequest,
) -> TranslationJob:
    try:
        return llm_translation_service.start_translation(
            project_id,
            request.source_media_id,
            trim_start_seconds=request.trim_start_seconds,
            trim_end_seconds=request.trim_end_seconds,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except LLMConfigurationError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except TranslationAlreadyRunningError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except LLMTranslationError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.post(
    "/api/projects/{project_id}/source-media/{source_media_id}/skip-translation",
    response_model=TranslationDocument,
)
def skip_translation(
    project_id: UUID,
    source_media_id: UUID,
) -> TranslationDocument:
    try:
        doc = llm_translation_service.skip_translation(project_id, source_media_id)
        _export_translation_texts_safe(project_id, doc)
        return doc
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (TranslationDataError, TranscriptDataError) as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get("/api/projects/{project_id}/source-media/{source_media_id}/active-jobs")
def get_active_media_jobs(
    project_id: UUID,
    source_media_id: UUID,
) -> dict[str, object]:
    tr = groq_transcription_service.get_active_job(project_id, source_media_id)
    tl = llm_translation_service.get_active_job(project_id, source_media_id)
    return {
        "transcription": tr.model_dump(mode="json") if tr is not None else None,
        "translation": tl.model_dump(mode="json") if tl is not None else None,
    }


@app.get(
    "/api/projects/{project_id}/translations/{job_id}",
    response_model=TranslationJob,
)
def get_translation_job(project_id: UUID, job_id: UUID) -> TranslationJob:
    try:
        return llm_translation_service.get_job(project_id, job_id)
    except TranslationNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/translation",
    response_model=TranslationDocument,
)
def get_translation(project_id: UUID, source_media_id: UUID) -> TranslationDocument:
    try:
        doc = llm_translation_service.get_translation(project_id, source_media_id)
        if doc.segments:
            try:
                pm = llm_translation_service.project_manager
                pdir = pm.project_directory_for(project_id)
                if pm.is_clean_layout_dir(pdir) and not (
                    pdir / "3 - Testi" / "Sottotitoli_Bilingue.srt"
                ).is_file():
                    _export_translation_texts_safe(project_id, doc)
            except Exception:
                pass
        return doc
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (TranslationDataError, TranscriptDataError) as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.put(
    "/api/projects/{project_id}/source-media/{source_media_id}/translation",
    response_model=TranslationDocument,
)
def save_translation(
    project_id: UUID,
    source_media_id: UUID,
    request: SaveTranslationRequest,
) -> TranslationDocument:
    try:
        doc = llm_translation_service.save_translation(
            project_id,
            source_media_id,
            request.segments,
            request.metadata,
        )
        _export_translation_texts_safe(project_id, doc)
        return doc
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (TranslationDataError, TranslationApprovalError) as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.post(
    "/api/projects/{project_id}/source-media/{source_media_id}/translation/segments/{segment_id}/sync-ar",
    response_model=TranslationDocument,
)
def sync_arabic_translation_segment(
    project_id: UUID,
    source_media_id: UUID,
    segment_id: str,
    request: SyncArabicSegmentRequest,
) -> TranslationDocument:
    try:
        doc = llm_translation_service.sync_arabic_segment(
            project_id,
            source_media_id,
            segment_id,
            request.it,
        )
        _export_translation_texts_safe(project_id, doc)
        return doc
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except LLMConfigurationError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except LLMTimeoutError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except LLMRequestError as exc:
        if exc.status_code == status.HTTP_429_TOO_MANY_REQUESTS:
            response_status = status.HTTP_429_TOO_MANY_REQUESTS
        elif exc.status_code in {500, 502, 503, 504} or exc.retryable:
            response_status = status.HTTP_503_SERVICE_UNAVAILABLE
        else:
            response_status = status.HTTP_422_UNPROCESSABLE_CONTENT
        raise HTTPException(status_code=response_status, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (LLMTranslationError, TranslationDataError) as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.put(
    "/api/projects/{project_id}/source-media/{source_media_id}/translation/approvals",
    response_model=TranslationDocument,
)
def update_translation_approval(
    project_id: UUID,
    source_media_id: UUID,
    request: TranslationApprovalRequest,
) -> TranslationDocument:
    try:
        return llm_translation_service.set_approval(
            project_id,
            source_media_id,
            request.item,
            request.status,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationApprovalError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except TranslationDataError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/render-readiness",
    response_model=RenderReadiness,
)
def get_render_readiness(project_id: UUID, source_media_id: UUID) -> RenderReadiness:
    try:
        llm_translation_service.require_render_approvals(project_id, source_media_id)
        return RenderReadiness(ready=True, missing_approvals=[])
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationApprovalError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationDataError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get("/api/fonts", response_model=list[SubtitleFontOption])
def get_available_subtitle_fonts() -> list[SubtitleFontOption]:
    return [
        SubtitleFontOption.model_validate(option)
        for option in subtitle_service.list_fonts()
    ]


@app.get("/api/fonts/files/{filename}", include_in_schema=False)
def get_subtitle_font_file(filename: str) -> FileResponse:
    try:
        path, media_type = subtitle_service.resolve_font_file(filename)
    except FontNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    return FileResponse(
        path,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.post(
    "/api/fonts",
    response_model=SubtitleFontOption,
    status_code=status.HTTP_201_CREATED,
)
def upload_subtitle_font(file: UploadFile = File(...)) -> SubtitleFontOption:
    try:
        uploaded = subtitle_service.upload_font(file.filename or "", file.file)
        return SubtitleFontOption.model_validate(uploaded)
    except UnsupportedFontFormatError as exc:
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail=str(exc)) from exc
    except FontValidationError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc
    except SubtitleGenerationError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    finally:
        file.file.close()


@app.post(
    "/api/projects/{project_id}/shorts/jobs",
    response_model=ShortsFinderJob,
    status_code=status.HTTP_202_ACCEPTED,
)
def start_project_short_job(
    project_id: UUID,
    request: FindShortRequest,
) -> ShortsFinderJob:
    try:
        return shorts_finder_service.start_find_short_job(
            project_id,
            request.source_media_id,
            target_duration_seconds=request.target_duration_seconds,
            topic_hint=request.topic_hint,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranscriptNotReadyError, ShortsJobAlreadyRunningError, NoAvailableShortWindowError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except ShortsFinderError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/shorts/jobs/{job_id}",
    response_model=ShortsFinderJob,
)
def get_project_short_job(
    project_id: UUID,
    job_id: UUID,
) -> ShortsFinderJob:
    try:
        return shorts_finder_service.get_job(project_id, job_id)
    except ShortsJobNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@app.post(
    "/api/projects/{project_id}/shorts/find",
    response_model=ShortClipCandidate,
    status_code=status.HTTP_201_CREATED,
)
def find_project_short(
    project_id: UUID,
    request: FindShortRequest,
) -> ShortClipCandidate:
    try:
        return shorts_finder_service.find_short(
            project_id,
            request.source_media_id,
            target_duration_seconds=request.target_duration_seconds,
            topic_hint=request.topic_hint,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranscriptNotReadyError, NoAvailableShortWindowError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except ShortsFinderError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/shorts",
    response_model=list[ShortClipCandidate],
)
def list_project_shorts(
    project_id: UUID,
    source_media_id: UUID,
) -> list[ShortClipCandidate]:
    try:
        return shorts_finder_service.list_shorts(project_id, source_media_id)
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.delete("/api/projects/{project_id}/shorts/{clip_id}")
def delete_project_short(project_id: UUID, clip_id: UUID) -> dict[str, str]:
    try:
        shorts_finder_service.delete_short(project_id, clip_id)
    except ShortClipNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    return {"status": "deleted"}


@app.post(
    "/api/projects/{project_id}/source-media/{source_media_id}/subtitles",
)
def generate_subtitles(
    project_id: UUID,
    source_media_id: UUID,
    request: SubtitleGenerationRequest,
) -> dict[str, object]:
    try:
        return subtitle_service.generate(
            project_id,
            source_media_id,
            request.style_options,
            request.preview_at_seconds,
            request.preset,
            request.karaoke,
            title_overlay=request.title_overlay,
            trim_start_seconds=request.trim_start_seconds,
            trim_end_seconds=request.trim_end_seconds,
        )
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except SubtitleOutputNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationApprovalError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (TranslationDataError, TranscriptDataError) as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except SubtitleGenerationError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/source-media/{source_media_id}/subtitles/{output_name}",
    include_in_schema=False,
)
def get_subtitle_output(
    project_id: UUID,
    source_media_id: UUID,
    output_name: str,
) -> FileResponse:
    if output_name not in {"srt", "vtt", "ass", "preview"}:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File sottotitoli non trovato.")
    try:
        llm_translation_service.require_render_approvals(project_id, source_media_id)
        path = subtitle_service.output_path(project_id, source_media_id, output_name)
    except SubtitleOutputNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationApprovalError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationStaleSourceError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except TranslationDataError as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    media_type = {
        "srt": "application/x-subrip; charset=utf-8",
        "vtt": "text/vtt; charset=utf-8",
        "ass": "text/plain; charset=utf-8",
        "preview": "image/png",
    }[output_name]
    if output_name == "preview":
        return FileResponse(path, media_type=media_type)
    return FileResponse(path, media_type=media_type, filename=f"clipflow-subtitles.{output_name}")


@app.get("/api/music", response_model=list[MusicTrack])
def list_music_tracks() -> list[MusicTrack]:
    try:
        return music_service.list_tracks()
    except MusicServiceError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc


@app.post(
    "/api/music",
    response_model=MusicTrack,
    status_code=status.HTTP_201_CREATED,
)
def upload_music_track(file: UploadFile = File(...)) -> MusicTrack:
    try:
        return music_service.upload_track(file.filename or "", file.file)
    except UnsupportedAudioFormatError as exc:
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail=str(exc)) from exc
    except AudioValidationError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc
    except MusicServiceError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    finally:
        file.file.close()


@app.get("/api/music/{track_id}/stream", include_in_schema=False)
def stream_music_track(track_id: str) -> FileResponse:
    try:
        _, path = music_service.resolve_track_path(track_id)
    except MusicTrackNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except MusicServiceError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    return FileResponse(path, media_type=music_service.media_type_for(path))


@app.delete("/api/music/{track_id}")
def delete_music_track(track_id: str) -> dict[str, str]:
    try:
        music_service.delete_track(
            track_id,
            active_track_ids=render_service.active_music_track_ids(),
        )
    except MusicTrackNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except MusicTrackInUseError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except MusicServiceError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    return {"status": "deleted"}


@app.post(
    "/api/projects/{project_id}/renders/preview",
    include_in_schema=False,
)
def render_crop_preview(
    project_id: UUID,
    request: VideoRenderRequest,
) -> FileResponse:
    try:
        path = render_service.render_preview(project_id, request)
    except SourceMediaNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError, TranslationApprovalError,
            TranslationStaleSourceError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (RenderServiceError, SubtitleGenerationError) as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    return FileResponse(
        path,
        media_type="image/png",
        filename="render-preview.png",
        background=BackgroundTask(render_service.cleanup_preview, path),
    )


@app.post(
    "/api/projects/{project_id}/renders/music-preview",
    include_in_schema=False,
)
def render_music_mix_preview(
    project_id: UUID,
    request: MusicPreviewRequest,
) -> FileResponse:
    try:
        path = render_service.render_music_preview(project_id, request)
    except (SourceMediaNotFoundError, MusicTrackNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError, TranslationApprovalError,
            TranslationStaleSourceError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (RenderServiceError, MusicServiceError) as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    return FileResponse(
        path,
        media_type="audio/mp4",
        filename="music-mix-preview.m4a",
        background=BackgroundTask(render_service.cleanup_preview, path),
    )


@app.post(
    "/api/projects/{project_id}/renders",
    response_model=VideoRenderJob,
    status_code=status.HTTP_202_ACCEPTED,
)
def start_video_render(
    project_id: UUID,
    request: VideoRenderRequest,
) -> VideoRenderJob:
    try:
        return render_service.start_render(project_id, request)
    except (SourceMediaNotFoundError, MusicTrackNotFoundError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RenderAlreadyRunningError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError, TranslationApprovalError,
            TranslationStaleSourceError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (RenderServiceError, SubtitleGenerationError, MusicServiceError) as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.post(
    "/api/projects/{project_id}/renders/save-browser",
    response_model=RenderedVideoEntry,
    status_code=status.HTTP_201_CREATED,
)
def save_browser_rendered_video(
    project_id: UUID,
    file: UploadFile = File(...),
    aspect_ratio: str | None = Form(default=None),
    output_mode: str | None = Form(default=None),
    quality_preset: str | None = Form(default=None),
    source_media_id: str | None = Form(default=None),
    trim_start_seconds: float | None = Form(default=None),
    trim_end_seconds: float | None = Form(default=None),
) -> RenderedVideoEntry:
    try:
        return render_service.save_browser_render(
            project_id,
            file.filename,
            file.file,
            aspect_ratio=aspect_ratio,
            output_mode=output_mode,
            quality_preset=quality_preset,
            source_media_id=source_media_id,
            trim_start_seconds=trim_start_seconds,
            trim_end_seconds=trim_end_seconds,
        )
    except RenderServiceError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    finally:
        file.file.close()


@app.get(
    "/api/projects/{project_id}/renders",
    response_model=list[RenderedVideoEntry],
)
def list_project_renders(project_id: UUID) -> list[RenderedVideoEntry]:
    try:
        return render_service.list_rendered_videos(project_id)
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc


@app.get(
    "/api/projects/{project_id}/renders/files/{filename}",
    include_in_schema=False,
)
def stream_or_download_rendered_video(
    project_id: UUID,
    filename: str,
    download: bool = False,
) -> FileResponse:
    try:
        path = render_service.resolve_render_file(project_id, filename)
    except RenderJobNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    if download:
        return FileResponse(path, media_type="video/mp4", filename=path.name)
    return FileResponse(path, media_type="video/mp4")


@app.delete("/api/projects/{project_id}/renders/files/{filename}")
def delete_rendered_video(project_id: UUID, filename: str) -> dict[str, str]:
    try:
        render_service.delete_render_file(project_id, filename)
    except RenderJobNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RenderJobStateError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    return {"status": "deleted"}


@app.get(
    "/api/projects/{project_id}/renders/{job_id}",
    response_model=VideoRenderJob,
)
def get_video_render(project_id: UUID, job_id: UUID) -> VideoRenderJob:
    try:
        return render_service.get_job(project_id, job_id)
    except RenderJobNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@app.post(
    "/api/projects/{project_id}/renders/{job_id}/cancel",
    response_model=VideoRenderJob,
)
def cancel_video_render(project_id: UUID, job_id: UUID) -> VideoRenderJob:
    try:
        return render_service.cancel_render(project_id, job_id)
    except RenderJobNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RenderJobStateError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc


@app.get(
    "/api/projects/{project_id}/renders/{job_id}/download",
    include_in_schema=False,
)
def download_video_render(project_id: UUID, job_id: UUID) -> FileResponse:
    try:
        llm_translation_service.require_render_approvals(
            project_id,
            render_service.get_job(project_id, job_id).source_media_id,
        )
        path = render_service.output_path(project_id, job_id)
        job = render_service.get_job(project_id, job_id)
    except RenderJobNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except RenderJobStateError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (TranslationNotReadyError, TranscriptNotReadyError, TranslationApprovalError,
            TranslationStaleSourceError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except RenderServiceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (ProjectNotFoundError, ProjectConflictError, ProjectDataError) as exc:
        raise _project_http_error(exc) from exc
    return FileResponse(path, media_type="video/mp4", filename=job.output_filename)


@app.on_event("shutdown")
def stop_downloads_on_shutdown() -> None:
    youtube_downloader.shutdown()
    render_service.shutdown()
