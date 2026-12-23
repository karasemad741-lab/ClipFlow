from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from pathlib import PurePosixPath
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


def compute_job_timing(
    created_at: datetime,
    progress: float,
    now: datetime | None = None,
) -> tuple[float, int | None]:
    """Compute elapsed_seconds and stable eta_seconds (only when 5 <= progress < 100)."""
    current = now or datetime.now(timezone.utc)
    if created_at.tzinfo is None:
        elapsed = max(0.0, (current.replace(tzinfo=None) - created_at).total_seconds())
    else:
        elapsed = max(0.0, (current - created_at).total_seconds())
    elapsed_rounded = round(elapsed, 2)
    pct = float(progress)
    if 5.0 <= pct < 100.0 and elapsed >= 0.5:
        remaining = elapsed * (100.0 - pct) / pct
        eta = max(0, int(round(remaining)))
    else:
        eta = None
    return elapsed_rounded, eta


_INVALID_WINDOWS_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED_WINDOWS_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{number}" for number in range(1, 10)),
    *(f"LPT{number}" for number in range(1, 10)),
}


def validate_project_name(value: str) -> str:
    name = value.strip()
    if not name:
        raise ValueError("Il nome del progetto è obbligatorio.")
    if len(name) > 100:
        raise ValueError("Il nome del progetto non può superare 100 caratteri.")
    if name in {".", ".."} or name != name.rstrip(" ."):
        raise ValueError("Il nome del progetto non può terminare con un punto o uno spazio.")
    if _INVALID_WINDOWS_NAME.search(name):
        raise ValueError("Il nome del progetto contiene caratteri non consentiti.")
    if name.split(".", 1)[0].upper() in _RESERVED_WINDOWS_NAMES:
        raise ValueError("Il nome del progetto è riservato da Windows.")
    return name


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class SourceMedia(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    filename: str = Field(min_length=1, max_length=255)
    stored_path: str
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size_bytes: int = Field(gt=0)
    imported_at: datetime
    duration_seconds: float = Field(gt=0)
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    fps: float | None = Field(default=None, gt=0)
    video_codec: str = Field(min_length=1)
    audio_codec: str | None = None
    format_name: str = Field(min_length=1)

    @field_validator("stored_path")
    @classmethod
    def validate_stored_path(cls, value: str) -> str:
        raw = (value or "").strip()
        if not raw or "\\" in raw or ":" in raw or raw.startswith("/"):
            raise ValueError("Il percorso del file sorgente non è valido.")
        path = PurePosixPath(raw)
        if (
            len(path.parts) != 2
            or path.parts[0] not in {"source", "1 - Video Originale"}
            or path.name in {".", ".."}
            or ".." in path.parts
        ):
            raise ValueError("Il percorso del file sorgente non è valido.")
        if path.suffix.lower() not in {".mp4", ".mov"}:
            raise ValueError("Il file sorgente deve essere MP4 o MOV.")
        return path.as_posix()


class ProjectDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[2] = 2
    id: UUID
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=5000)
    created_at: datetime
    updated_at: datetime
    source_media: list[SourceMedia] = Field(default_factory=list)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return validate_project_name(value)


class ProjectIndexEntry(BaseModel):
    id: UUID
    name: str
    created_at: datetime
    updated_at: datetime
    last_opened_at: datetime
    render_count: int = 0
    latest_render_at: datetime | None = None
    shorts_count: int = 0
    has_transcript: bool = False
    has_translation: bool = False
    active_media_duration: float | None = None
    last_output_mode: str | None = None


class CreateProjectRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return validate_project_name(value)


class RenameProjectRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return validate_project_name(value)


class SaveProjectRequest(BaseModel):
    description: str = Field(max_length=5000)


class DeleteProjectRequest(BaseModel):
    confirm: bool = False


class YouTubeDownloadRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2048)
    mode: Literal["video", "audio_mp3"] = "video"
    project_id: UUID | None = None
    save_to_library: bool = True


class StartTranscriptionRequest(BaseModel):
    source_media_id: UUID
    language: str | None = Field(default="ar", pattern=r"^[a-z]{2}$")


class TranscriptionJob(BaseModel):
    id: UUID
    source_media_id: UUID
    status: Literal["queued", "extracting_audio", "transcribing", "completed", "failed"]
    progress: float = Field(ge=0, le=100)
    message: str
    error: str | None = None
    transcript_path: str | None = None
    segment_count: int = Field(default=0, ge=0)
    elapsed_seconds: float | None = None
    eta_seconds: int | None = None
    created_at: datetime
    updated_at: datetime


class TranscriptSegment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=100)
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    text: str = Field(min_length=1, max_length=5000)

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("L'identificativo del segmento è obbligatorio.")
        return value

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Il testo del segmento non può essere vuoto.")
        return value

    @model_validator(mode="after")
    def validate_timestamp_order(self) -> "TranscriptSegment":
        if not math.isfinite(self.start) or not math.isfinite(self.end):
            raise ValueError("I timestamp devono essere numeri finiti.")
        if self.end <= self.start:
            raise ValueError("La fine del segmento deve essere successiva all'inizio.")
        return self


class SaveTranscriptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    segments: list[TranscriptSegment] = Field(max_length=10000)


class TranscriptDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_media_id: UUID
    duration_seconds: float = Field(gt=0)
    text: str
    segments: list[TranscriptSegment]


class StartTranslationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_media_id: UUID
    trim_start_seconds: float | None = Field(default=None, ge=0.0)
    trim_end_seconds: float | None = Field(default=None, gt=0.0)

    @model_validator(mode="after")
    def validate_trim_bounds(self) -> "StartTranslationRequest":
        if self.trim_start_seconds is not None and not math.isfinite(self.trim_start_seconds):
            raise ValueError("trim_start_seconds deve essere un numero finito.")
        if self.trim_end_seconds is not None and not math.isfinite(self.trim_end_seconds):
            raise ValueError("trim_end_seconds deve essere un numero finito.")
        if (
            self.trim_start_seconds is not None
            and self.trim_end_seconds is not None
            and self.trim_end_seconds <= self.trim_start_seconds
        ):
            raise ValueError("Il tempo di fine taglio deve essere maggiore del tempo di inizio.")
        return self


class TranslationJob(BaseModel):
    id: UUID
    source_media_id: UUID
    status: Literal["queued", "translating", "completed", "failed"]
    progress: float = Field(ge=0, le=100)
    message: str
    error: str | None = None
    translated_count: int = Field(default=0, ge=0)
    segment_count: int = Field(default=0, ge=0)
    active_provider: str | None = None
    active_model: str | None = None
    elapsed_seconds: float | None = None
    eta_seconds: int | None = None
    created_at: datetime
    updated_at: datetime


class TranslationSegment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=100)
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    it: str = Field(min_length=1, max_length=5000)
    ar: str = Field(min_length=1, max_length=5000)
    status: Literal["ai_draft"] = "ai_draft"

    @field_validator("id", "it", "ar")
    @classmethod
    def strip_required_text(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Il valore non può essere vuoto.")
        return value

    @model_validator(mode="after")
    def validate_finite_timestamps(self) -> "TranslationSegment":
        if not math.isfinite(self.start) or not math.isfinite(self.end):
            raise ValueError("I timestamp devono essere numeri finiti.")
        if self.end <= self.start:
            raise ValueError("La fine deve essere successiva all'inizio.")
        return self


class TranslationMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=2000)
    tags: list[str] = Field(min_length=1, max_length=20)

    @field_validator("title", "description")
    @classmethod
    def strip_metadata_text(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Il metadato non può essere vuoto.")
        return value

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, value: list[str]) -> list[str]:
        tags = [tag.strip() for tag in value]
        if any(not tag or len(tag) > 60 for tag in tags):
            raise ValueError("Ogni tag deve contenere da 1 a 60 caratteri.")
        if len(set(tag.casefold() for tag in tags)) != len(tags):
            raise ValueError("I tag non possono essere duplicati.")
        return tags


class TranslationApprovals(BaseModel):
    model_config = ConfigDict(extra="forbid")

    transcript: Literal["draft", "ai_draft", "reviewed", "approved"] = "draft"
    translation: Literal["draft", "ai_draft", "reviewed", "approved"] = "draft"
    metadata: Literal["draft", "ai_draft", "reviewed", "approved"] = "draft"


class TranslationDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    source_media_id: UUID
    source_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")
    model: str = Field(min_length=1, max_length=100)
    provider: str | None = Field(default=None, max_length=30)
    models_used: list[str] = Field(default_factory=list, max_length=100)
    status: Literal["ai_draft"] = "ai_draft"
    metadata: TranslationMetadata | None = None
    segments: list[TranslationSegment] = Field(max_length=10000)
    failed_segment_ids: list[str] = Field(default_factory=list, max_length=10000)
    approvals: TranslationApprovals = Field(default_factory=TranslationApprovals)
    updated_at: datetime


class EditableTranslationSegment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=100)
    it: str = Field(min_length=1, max_length=5000)
    ar: str = Field(min_length=1, max_length=5000)

    @field_validator("id", "it", "ar")
    @classmethod
    def strip_required_text(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Il valore non può essere vuoto.")
        return value


class SaveTranslationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    segments: list[EditableTranslationSegment] = Field(max_length=10000)
    metadata: TranslationMetadata


class SyncArabicSegmentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    it: str = Field(min_length=1, max_length=5000)

    @field_validator("it")
    @classmethod
    def strip_italian_text(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Il testo italiano non può essere vuoto.")
        return value


class TranslationApprovalRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    item: Literal["transcript", "translation", "metadata"]
    status: Literal["reviewed", "approved"]


class RenderReadiness(BaseModel):
    ready: bool
    missing_approvals: list[str]


class SubtitleStyleOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    font_family: str = Field(default="Cairo", min_length=1, max_length=80)
    arabic_font_size: int = Field(default=100, ge=20, le=180)
    italian_font_size: int = Field(default=100, ge=16, le=180)
    bold: bool = True
    text_color: str = "#FFFFFF"
    highlight_color: str = "#FFD400"
    outline_color: str = "#101010"
    outline_width: float = Field(default=2, ge=0, le=12)
    background_enabled: bool = False
    background_color: str = "#000000"
    background_opacity: int = Field(default=55, ge=0, le=100)
    vertical_position: int = Field(default=8, ge=0, le=80)
    language_mode: Literal[
        "both_it_top",
        "both_ar_top",
        "ar_only",
        "it_only",
    ] = "both_it_top"
    max_words_per_cue: int | None = Field(default=None, ge=1, le=12)
    highlight_mode: Literal[
        "none",
        "active_word",
        "progressive",
        "reels_type_highlight",
        "reels_type_active",
    ] = "none"
    highlight_target: Literal["ar", "both"] = "ar"
    strip_punctuation: bool = False
    box_mode: Literal["none", "per_word", "full_line", "full_plus_word"] = "none"
    box_color: str = "#B061FF"
    box_line_color: str = "#14141A"
    box_opacity: int = Field(default=100, ge=0, le=100)
    box_padding_x: int = Field(default=10, ge=0, le=40)
    box_padding_y: int = Field(default=4, ge=0, le=30)
    box_radius: int = Field(default=10, ge=0, le=30)
    shadow_opacity: int = Field(default=65, ge=0, le=100)
    shadow_distance: float = Field(default=2.0, ge=0, le=12)

    @field_validator("font_family")
    @classmethod
    def validate_font_family(cls, value: str) -> str:
        value = value.strip()
        if not value or any(char in value for char in ",{}\\\r\n"):
            raise ValueError("Il nome della famiglia font non è valido.")
        return value

    @field_validator(
        "text_color",
        "highlight_color",
        "outline_color",
        "background_color",
        "box_color",
        "box_line_color",
    )
    @classmethod
    def validate_color(cls, value: str) -> str:
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", value):
            raise ValueError("Il colore deve essere nel formato #RRGGBB.")
        return value.upper()


class SubtitleFontOption(BaseModel):
    filename: str
    family: str


class TitleOverlayOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool = False
    text: str = Field(default="", max_length=160)
    preset: Literal[
        "reels_pill",
        "top_banner",
        "yellow_impact",
        "dark_glass",
        "minimal_bold",
    ] = "top_banner"
    duration_seconds: float | None = Field(default=4.0, ge=0.5, le=600.0)
    top_margin_percent: int = Field(default=12, ge=5, le=35)
    title_font_size: int | None = Field(default=None, ge=28, le=130)

    @field_validator("text")
    @classmethod
    def normalize_text(cls, value: str) -> str:
        cleaned = " ".join(value.replace("\r", " ").replace("\n", " ").split()).strip()
        if any(ord(ch) < 32 for ch in cleaned):
            raise ValueError("Il testo del titolo contiene caratteri di controllo non validi.")
        if len(cleaned) > 160:
            raise ValueError("Il testo del titolo non può superare i 160 caratteri.")
        return cleaned

    @field_validator("duration_seconds")
    @classmethod
    def validate_duration_finite(cls, value: float | None) -> float | None:
        if value is not None and not math.isfinite(value):
            raise ValueError("La durata del titolo deve essere un numero finito.")
        return value


class SubtitleGenerationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    style_options: SubtitleStyleOptions = Field(default_factory=SubtitleStyleOptions)
    preview_at_seconds: float | None = Field(default=None, ge=0)
    preset: Literal["classic", "compact", "large", "reels_box"] | None = None
    karaoke: bool | None = None
    title_overlay: TitleOverlayOptions | None = None
    trim_start_seconds: float | None = Field(default=None, ge=0.0)
    trim_end_seconds: float | None = Field(default=None, gt=0.0)

    @model_validator(mode="after")
    def validate_trim_bounds(self) -> "SubtitleGenerationRequest":
        if self.trim_start_seconds is not None and not math.isfinite(self.trim_start_seconds):
            raise ValueError("trim_start_seconds deve essere un numero finito.")
        if self.trim_end_seconds is not None and not math.isfinite(self.trim_end_seconds):
            raise ValueError("trim_end_seconds deve essere un numero finito.")
        if (
            self.trim_start_seconds is not None
            and self.trim_end_seconds is not None
            and self.trim_end_seconds <= self.trim_start_seconds
        ):
            raise ValueError("Il tempo di fine taglio deve essere maggiore del tempo di inizio.")
        return self


class MusicTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=120)
    filename: str = Field(min_length=1, max_length=255)
    original_name: str = Field(min_length=1, max_length=255)
    duration_seconds: float = Field(gt=0)
    size_bytes: int = Field(gt=0)
    audio_codec: str = Field(min_length=1)
    sample_rate: int | None = Field(default=None, gt=0)
    channels: int | None = Field(default=None, gt=0)
    created_at: datetime


class BackgroundMusicOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool = False
    track_id: str | None = Field(default=None, min_length=1, max_length=120)
    music_volume: float = Field(default=0.25, ge=0.0, le=1.0)
    ducking_enabled: bool = True
    ducking_strength: Literal["light", "medium", "strong"] = "medium"
    fade_in_seconds: float = Field(default=1.0, ge=0.0, le=10.0)
    fade_out_seconds: float = Field(default=2.0, ge=0.0, le=10.0)

    @field_validator("track_id")
    @classmethod
    def validate_track_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if (
            not cleaned
            or "/" in cleaned
            or "\\" in cleaned
            or ":" in cleaned
            or ".." in cleaned
            or cleaned in {".", ".."}
        ):
            raise ValueError("L'identificativo della traccia musicale non è valido.")
        return cleaned

    @model_validator(mode="after")
    def validate_enabled_requires_track(self) -> "BackgroundMusicOptions":
        if not all(
            math.isfinite(val)
            for val in (self.music_volume, self.fade_in_seconds, self.fade_out_seconds)
        ):
            raise ValueError("I parametri numerici della musica devono essere finiti.")
        if self.enabled and not self.track_id:
            raise ValueError("Seleziona una traccia musicale quando la musica di sottofondo è attiva.")
        return self


class MusicPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_media_id: UUID
    start_seconds: float = Field(default=0.0, ge=0.0)
    duration_seconds: float = Field(default=12.0, ge=3.0, le=30.0)
    background_music: BackgroundMusicOptions


class VideoRenderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_media_id: UUID
    aspect_ratio: Literal["16:9", "9:16"] = "16:9"
    crop_position: Literal["center", "left", "right"] = "center"
    crop_offset_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    background_fill_mode: Literal["blur", "black"] = "blur"
    style_options: SubtitleStyleOptions = Field(default_factory=SubtitleStyleOptions)
    preview_at_seconds: float | None = Field(default=None, ge=0)
    subtitle_preset: Literal["classic", "compact", "large", "reels_box"] | None = None
    karaoke: bool | None = None
    quality_preset: Literal["preview", "balanced", "high"] = "balanced"
    output_mode: Literal["full", "short", "trim"] | None = None
    background_music: BackgroundMusicOptions | None = None
    title_overlay: TitleOverlayOptions | None = None
    trim_start_seconds: float | None = Field(default=None, ge=0.0)
    trim_end_seconds: float | None = Field(default=None, gt=0.0)

    @model_validator(mode="after")
    def validate_trim_bounds(self) -> "VideoRenderRequest":
        if self.crop_offset_percent is not None and not math.isfinite(self.crop_offset_percent):
            raise ValueError("crop_offset_percent deve essere un numero finito.")
        if self.trim_start_seconds is not None and not math.isfinite(self.trim_start_seconds):
            raise ValueError("trim_start_seconds deve essere un numero finito.")
        if self.trim_end_seconds is not None and not math.isfinite(self.trim_end_seconds):
            raise ValueError("trim_end_seconds deve essere un numero finito.")
        if (
            self.trim_start_seconds is not None
            and self.trim_end_seconds is not None
            and self.trim_end_seconds <= self.trim_start_seconds
        ):
            raise ValueError("Il tempo di fine taglio deve essere maggiore del tempo di inizio.")
        return self


class VideoRenderJob(BaseModel):
    id: UUID
    project_id: UUID
    source_media_id: UUID
    status: Literal[
        "queued",
        "running",
        "completed",
        "failed",
        "cancelled",
        "interrupted",
    ]
    progress: float = Field(ge=0, le=100)
    message: str
    error: str | None = None
    aspect_ratio: Literal["16:9", "9:16"]
    crop_position: Literal["center", "left", "right"]
    crop_offset_percent: float | None = None
    background_fill_mode: Literal["blur", "black"] = "blur"
    quality_preset: Literal["preview", "balanced", "high"]
    style_options: SubtitleStyleOptions = Field(default_factory=SubtitleStyleOptions)
    background_music: BackgroundMusicOptions | None = None
    title_overlay: TitleOverlayOptions | None = None
    trim_start_seconds: float | None = None
    trim_end_seconds: float | None = None
    encoder_used: str | None = None
    elapsed_seconds: float | None = None
    eta_seconds: int | None = None
    output_filename: str | None = None
    created_at: datetime
    updated_at: datetime


class RenderedVideoEntry(BaseModel):
    filename: str
    size_bytes: int = Field(ge=0)
    created_at: datetime
    aspect_ratio: str | None = None
    quality_preset: str | None = None
    source_media_id: UUID | None = None
    job_id: UUID | None = None
    trim_start_seconds: float | None = None
    trim_end_seconds: float | None = None
    source: Literal["server", "browser"] | None = None
    stream_url: str
    download_url: str


class FindShortRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_media_id: UUID
    target_duration_seconds: int = Field(default=60, ge=15, le=180)
    topic_hint: str | None = Field(default=None, max_length=200)

    @field_validator("topic_hint")
    @classmethod
    def clean_topic_hint(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = " ".join(value.split()).strip()
        return cleaned or None


class ShortClipCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    source_media_id: UUID
    start_seconds: float = Field(ge=0.0)
    end_seconds: float = Field(gt=0.0)
    duration_seconds: float = Field(gt=0.0)
    title_hook: str = Field(min_length=1, max_length=160)
    social_title: str = Field(default="", max_length=200)
    social_description: str = Field(default="", max_length=2000)
    hashtags: list[str] = Field(default_factory=list)
    youtube_tags: str = Field(default="", max_length=500)
    reason: str = Field(default="", max_length=500)
    created_at: datetime


class ShortsFinderJob(BaseModel):
    id: UUID
    project_id: UUID
    source_media_id: UUID
    status: Literal[
        "queued",
        "loading",
        "analyzing",
        "validating",
        "completed",
        "failed",
    ]
    progress: float = Field(ge=0, le=100)
    message: str
    error: str | None = None
    error_code: int | None = None
    active_provider: str | None = None
    active_model: str | None = None
    elapsed_seconds: float | None = None
    eta_seconds: int | None = None
    clip: ShortClipCandidate | None = None
    created_at: datetime
    updated_at: datetime


class ProjectSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subtitle_style: SubtitleStyleOptions = Field(default_factory=SubtitleStyleOptions)
    title_overlay: TitleOverlayOptions = Field(default_factory=TitleOverlayOptions)
    background_music: BackgroundMusicOptions = Field(default_factory=BackgroundMusicOptions)
    aspect_ratio: Literal["16:9", "9:16"] = "9:16"
    crop_position: Literal["left", "center", "right"] = "center"
    crop_offset_percent: float | None = Field(default=None, ge=0.0, le=100.0)
    background_fill_mode: Literal["blur", "black"] = "blur"
    quality_preset: Literal["preview", "balanced", "high"] = "balanced"
    output_mode: Literal["full", "short", "trim"] = "full"
    trim_start_seconds: float | None = Field(default=None, ge=0.0)
    trim_end_seconds: float | None = Field(default=None, gt=0.0)
    translate_enabled: bool = True
    inherited_from_last: bool = False
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

    @model_validator(mode="after")
    def validate_trim_bounds(self) -> "ProjectSettings":
        if self.crop_offset_percent is not None and not math.isfinite(self.crop_offset_percent):
            raise ValueError("crop_offset_percent deve essere un numero finito.")
        if self.trim_start_seconds is not None and not math.isfinite(self.trim_start_seconds):
            raise ValueError("trim_start_seconds deve essere un numero finito.")
        if self.trim_end_seconds is not None and not math.isfinite(self.trim_end_seconds):
            raise ValueError("trim_end_seconds deve essere un numero finito.")
        if (
            self.trim_start_seconds is not None
            and self.trim_end_seconds is not None
            and self.trim_end_seconds <= self.trim_start_seconds
        ):
            raise ValueError("Il tempo di fine taglio deve essere maggiore del tempo di inizio.")
        return self


class SystemCapabilities(BaseModel):
    video_encoder: str
    hardware_accelerated: bool
    available_encoders: list[str]


class UserPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")

    language: Literal["ar", "it", "en"] = "ar"
    theme: Literal["light", "dark"] = "light"
    custom_presets: list[dict[str, Any]] = Field(default_factory=list, max_length=30)
    default_preset_id: str | None = Field(default=None, max_length=80)
    channel_name: str | None = Field(default=None, max_length=80)
    last_view: str | None = Field(default=None, max_length=64)
    last_nav: dict[str, Any] | None = None
    updated_at: datetime = Field(default_factory=utc_now)


class OpenFolderRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subfolder: Literal["root", "renders", "texts"] = "root"
