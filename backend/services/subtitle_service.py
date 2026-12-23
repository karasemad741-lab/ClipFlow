from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import subprocess
import tempfile
import unicodedata
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, BinaryIO, Literal
from uuid import UUID, uuid4

from fontTools.ttLib import TTFont, TTLibError
import uharfbuzz as hb

from backend.models import (
    SourceMedia,
    SubtitleStyleOptions,
    TitleOverlayOptions,
    TranslationSegment,
)
from backend.project_manager import ProjectDataError, ProjectManager
from backend.services.llm_translation_service import LLMTranslationService
from backend.services.groq_service import AudioProcessingError, GroqTranscriptionService
from backend.services.metadata_service import VideoAnalysisError, resolve_ffmpeg
from config import resolve_workspace_paths


ROOT_DIR = Path(__file__).resolve().parents[2]
FONTS_DIR = ROOT_DIR / "fonts"
FRAME_CACHE_DIR = ROOT_DIR / "data" / "temp" / "frame_cache"
FRAME_CACHE_MAX_ENTRIES = 12
PRESETS: dict[str, dict[str, Any]] = {
    "classic": {"font_size": 40, "outline": 2.5, "shadow": 0.7, "margin": 42},
    "compact": {"font_size": 32, "outline": 2, "shadow": 0.5, "margin": 32},
    "large": {"font_size": 52, "outline": 3.5, "shadow": 1, "margin": 54},
    "reels_box": {
        "arabic_font_size": 100,
        "italian_font_size": 100,
        "bold": True,
        "text_color": "#FFFFFF",
        "outline_color": "#101010",
        "outline_width": 2.0,
        "shadow_opacity": 65,
        "shadow_distance": 2.0,
        "background_enabled": False,
        "vertical_position": 10,
        "max_words_per_cue": 3,
        "highlight_mode": "none",
        "strip_punctuation": True,
        "box_mode": "per_word",
        "box_color": "#B061FF",
        "box_line_color": "#14141A",
        "box_opacity": 100,
        "box_padding_x": 10,
        "box_padding_y": 4,
        "box_radius": 10,
    },
}
SubtitlePreset = Literal["classic", "compact", "large", "reels_box"]
_ASS_TIME = re.compile(r"[\r\n]+")
_ASS_STRIP_PUNCTUATION = str.maketrans("", "", ",،.;؛:…")
_ARABIC_CHAR_RE = re.compile(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]")
_BEZIER_CIRCLE_KAPPA = 0.55228475
TITLE_OVERLAY_PRESETS: dict[str, dict[str, Any]] = {
    "top_banner": {
        "has_box": True,
        "box_color": "#FFFFFF",
        "box_opacity": 100,
        "box_radius": 18,
        "pad_x": 28,
        "pad_y": 14,
        "text_color": "#111111",
        "outline_color": "#111111",
        "outline_width": 0.0,
        "shadow_opacity": 0,
        "shadow_distance": 0.0,
        "size_ratio": 0.056,
    },
    "reels_pill": {
        "has_box": True,
        "box_color": "#B061FF",
        "box_opacity": 100,
        "box_radius": 22,
        "pad_x": 30,
        "pad_y": 14,
        "text_color": "#FFFFFF",
        "outline_color": "#101010",
        "outline_width": 0.0,
        "shadow_opacity": 0,
        "shadow_distance": 0.0,
        "size_ratio": 0.056,
    },
    "yellow_impact": {
        "has_box": False,
        "text_color": "#FFE600",
        "outline_color": "#101010",
        "outline_width": 4.0,
        "shadow_opacity": 78,
        "shadow_distance": 3.0,
        "size_ratio": 0.066,
    },
    "dark_glass": {
        "has_box": True,
        "box_color": "#0E1015",
        "box_opacity": 78,
        "box_radius": 18,
        "pad_x": 28,
        "pad_y": 14,
        "text_color": "#FFFFFF",
        "outline_color": "#000000",
        "outline_width": 0.0,
        "shadow_opacity": 0,
        "shadow_distance": 0.0,
        "size_ratio": 0.056,
    },
    "minimal_bold": {
        "has_box": False,
        "text_color": "#FFFFFF",
        "outline_color": "#101010",
        "outline_width": 2.2,
        "shadow_opacity": 65,
        "shadow_distance": 2.5,
        "size_ratio": 0.058,
    },
}
LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class _FontMetrics:
    path: Path
    upm: int
    ascender: int
    descender: int  # positive magnitude below baseline
    hb_font: hb.Font


@dataclass(frozen=True)
class _MeasuredLine:
    words: tuple[str, ...]
    word_indices: tuple[int, ...]
    total_width: float
    line_height: float
    descender_px: float
    ink_top_px: float
    ink_bottom_px: float
    word_spans: tuple[tuple[float, float], ...]
    word_ink_spans: tuple[tuple[float, float], ...]


_FONT_METRICS_CACHE: dict[tuple[str, int], _FontMetrics] = {}


class SubtitleGenerationError(Exception):
    pass


class SubtitleOutputNotFoundError(Exception):
    pass


class UnsupportedFontFormatError(SubtitleGenerationError):
    pass


class FontValidationError(SubtitleGenerationError):
    pass


class FontNotFoundError(SubtitleGenerationError):
    pass


MAX_FONT_BYTES = 15 * 1024 * 1024
_SAFE_FONT_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


@dataclass(frozen=True)
class WordCue:
    start: float
    end: float
    text: str


@dataclass(frozen=True)
class SubtitleCue:
    start: float
    end: float
    italian_words: tuple[str, ...]
    arabic_words: tuple[str, ...]
    word_cues: tuple[WordCue, ...]


class SubtitleService:
    def __init__(
        self,
        project_manager: ProjectManager,
        transcription_service: GroqTranscriptionService,
        translation_service: LLMTranslationService,
        ffmpeg_path: Path | None = None,
        frame_cache_dir: Path | None = None,
    ) -> None:
        self.project_manager = project_manager
        self.transcription_service = transcription_service
        self.translation_service = translation_service
        self.ffmpeg_path = Path(ffmpeg_path) if ffmpeg_path else None
        self.frame_cache_dir = (
            Path(frame_cache_dir)
            if frame_cache_dir is not None
            else resolve_workspace_paths().frame_cache_dir
        )

    @staticmethod
    def _font_search_directories(fonts_directory: Path | None = None) -> list[Path]:
        if fonts_directory is not None:
            return [Path(fonts_directory)]
        ws = resolve_workspace_paths()
        candidates = [ws.fonts_dir]
        if ws.legacy_fonts_dir is not None:
            candidates.append(ws.legacy_fonts_dir)
        if FONTS_DIR not in candidates:
            candidates.append(FONTS_DIR)
        unique: list[Path] = []
        seen: set[Path] = set()
        for item in candidates:
            resolved = item.resolve()
            if resolved not in seen:
                seen.add(resolved)
                unique.append(item)
        return unique

    @classmethod
    def primary_fonts_dir(cls) -> Path:
        ws = resolve_workspace_paths()
        if ws.portable or ws.fonts_dir.is_dir():
            return ws.fonts_dir
        return FONTS_DIR

    @classmethod
    def resolve_fonts_dir_for_family(cls, font_family: str | None = None) -> Path:
        if font_family:
            target = font_family.casefold()
            for directory in cls._font_search_directories():
                if directory.is_symlink() or not directory.is_dir():
                    continue
                for opt in cls.list_fonts(directory):
                    if opt["family"].casefold() == target:
                        return directory
        for directory in cls._font_search_directories():
            if not directory.is_symlink() and directory.is_dir():
                return directory
        return FONTS_DIR

    @classmethod
    def list_fonts(cls, fonts_directory: Path | None = None) -> list[dict[str, str]]:
        directories = cls._font_search_directories(fonts_directory)
        options: list[dict[str, str]] = []
        seen_files: set[str] = set()
        for directory in directories:
            if directory.is_symlink() or not directory.is_dir():
                continue
            for path in sorted(directory.iterdir(), key=lambda item: item.name.casefold()):
                if (
                    path.name.casefold() in seen_files
                    or path.suffix.casefold() not in {".ttf", ".otf"}
                    or path.is_symlink()
                    or not path.is_file()
                    or path.resolve().parent != directory.resolve()
                    or path.stat().st_size > 50 * 1024 * 1024
                ):
                    continue
                font: TTFont | None = None
                try:
                    font = TTFont(path, lazy=True)
                    name_table = font["name"]
                    family_names = [
                        record.toUnicode().strip()
                        for preferred_id in (16, 1)
                        for record in name_table.names
                        if record.nameID == preferred_id
                        and record.toUnicode().strip()
                    ]
                    if family_names:
                        seen_files.add(path.name.casefold())
                        options.append({"filename": path.name, "family": family_names[0]})
                    else:
                        LOGGER.warning("Il font %s non dichiara un nome famiglia.", path.name)
                except (OSError, TTLibError, KeyError, ValueError, IndexError) as exc:
                    LOGGER.warning("Impossibile leggere il font %s: %s", path.name, exc)
                finally:
                    if font is not None:
                        font.close()
        options.sort(key=lambda item: item["filename"].casefold())
        return options

    @classmethod
    def resolve_font_file(
        cls,
        filename: str,
        fonts_directory: Path | None = None,
    ) -> tuple[Path, str]:
        clean_name = (filename or "").strip()
        if (
            not clean_name
            or clean_name.startswith(".")
            or "/" in clean_name
            or "\\" in clean_name
            or ":" in clean_name
            or ".." in clean_name
            or Path(clean_name).name != clean_name
            or Path(clean_name).suffix.lower() not in {".ttf", ".otf"}
        ):
            raise FontNotFoundError("File font non valido o non trovato.")
        directories = cls._font_search_directories(fonts_directory)
        any_dir = False
        for fonts_dir in directories:
            if fonts_dir.is_symlink() or not fonts_dir.is_dir():
                continue
            any_dir = True
            candidate = fonts_dir / clean_name
            if (
                not candidate.is_symlink()
                and candidate.is_file()
                and candidate.resolve().parent == fonts_dir.resolve()
            ):
                media_type = "font/otf" if candidate.suffix.lower() == ".otf" else "font/ttf"
                return candidate, media_type
        if not any_dir:
            raise FontNotFoundError("Cartella font non disponibile.")
        raise FontNotFoundError("File font non trovato.")

    @classmethod
    def upload_font(
        cls,
        filename: str,
        stream: BinaryIO,
        fonts_directory: Path | None = None,
        max_bytes: int = MAX_FONT_BYTES,
    ) -> dict[str, str]:
        raw_name = Path(filename or "").name.strip()
        suffix = Path(raw_name).suffix.casefold()
        if not raw_name or suffix not in {".ttf", ".otf"}:
            raise UnsupportedFontFormatError(
                "Formato font non supportato: carica solo file .ttf o .otf."
            )
        stem = _SAFE_FONT_NAME_RE.sub("-", Path(raw_name).stem).strip("-._") or f"font-{uuid4().hex[:8]}"
        stem = stem[:80]
        fonts_dir = Path(fonts_directory) if fonts_directory is not None else cls.primary_fonts_dir()
        if fonts_dir.is_symlink():
            raise FontValidationError("La cartella fonts non è valida.")
        fonts_dir.mkdir(parents=True, exist_ok=True)

        temp_path = fonts_dir / f".upload-{uuid4().hex}{suffix}"
        total = 0
        try:
            with temp_path.open("wb") as handle:
                while True:
                    chunk = stream.read(64 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise FontValidationError(
                            f"Il file font supera il limite massimo di {max_bytes // (1024 * 1024)} MB."
                        )
                    handle.write(chunk)
                handle.flush()
                os.fsync(handle.fileno())
            if total == 0:
                raise FontValidationError("Il file font è vuoto.")

            font: TTFont | None = None
            try:
                font = TTFont(temp_path)
                # Force reading essential tables to reject corrupted / non-font files
                _ = font["head"].unitsPerEm
                name_table = font["name"]
                family_names = [
                    record.toUnicode().strip()
                    for preferred_id in (16, 1)
                    for record in name_table.names
                    if record.nameID == preferred_id and record.toUnicode().strip()
                ]
                if not family_names:
                    raise FontValidationError("Il font non dichiara un nome famiglia valido.")
                family = family_names[0]
            except FontValidationError:
                raise
            except (OSError, TTLibError, KeyError, ValueError, IndexError, AssertionError) as exc:
                raise FontValidationError("Il file caricato non è un font TTF/OTF valido.") from exc
            finally:
                if font is not None:
                    font.close()

            candidate = fonts_dir / f"{stem}{suffix}"
            counter = 1
            while candidate.exists() or candidate.is_symlink():
                candidate = fonts_dir / f"{stem}-{counter}{suffix}"
                counter += 1
            if candidate.resolve().parent != fonts_dir.resolve():
                raise FontValidationError("Percorso di destinazione font non valido.")
            os.replace(temp_path, candidate)
            _FONT_METRICS_CACHE.clear()
            return {"filename": candidate.name, "family": family}
        except Exception:
            if temp_path.exists():
                try:
                    temp_path.unlink()
                except OSError:
                    pass
            raise

    def _validate_style(self, style_options: SubtitleStyleOptions) -> None:
        available_families = {
            option["family"] for option in self.list_fonts()
        }
        if style_options.font_family not in available_families:
            raise SubtitleGenerationError(
                "La famiglia font selezionata non è disponibile nella cartella fonts."
            )

    @staticmethod
    def preset_style_options(preset: SubtitlePreset) -> SubtitleStyleOptions:
        return SubtitleService._apply_legacy_options(
            SubtitleStyleOptions(),
            preset,
            None,
        )

    @staticmethod
    def _apply_legacy_options(
        style_options: SubtitleStyleOptions,
        preset: SubtitlePreset | None,
        karaoke: bool | None,
    ) -> SubtitleStyleOptions:
        updates: dict[str, object] = {}
        if preset is not None:
            preset_values = PRESETS[preset]
            if preset == "reels_box":
                updates.update(preset_values)
            else:
                updates.update(
                    arabic_font_size=preset_values["font_size"],
                    italian_font_size=preset_values["font_size"],
                    outline_width=preset_values["outline"],
                    vertical_position=round(
                        preset_values["margin"] / 720 * 100
                    ),
                )
        if karaoke is not None:
            updates["highlight_mode"] = "progressive" if karaoke else "none"
        return style_options.model_copy(update=updates) if updates else style_options

    @staticmethod
    def resolve_trim_window(
        media_duration: float,
        trim_start_seconds: float | None,
        trim_end_seconds: float | None,
    ) -> tuple[float, float, bool]:
        total = max(0.0, float(media_duration))
        if trim_start_seconds is None and trim_end_seconds is None:
            return 0.0, total, False
        start = max(0.0, float(trim_start_seconds or 0.0))
        end = total if trim_end_seconds is None else min(total, float(trim_end_seconds))
        if total > 0 and start >= total - 0.05:
            raise SubtitleGenerationError(
                "Il punto di inizio taglio supera la durata del video."
            )
        if end <= start + 0.05:
            raise SubtitleGenerationError(
                "L'intervallo di taglio selezionato è troppo breve o non valido."
            )
        return start, end, True

    @staticmethod
    def trim_cues(
        cues: list[SubtitleCue],
        trim_start: float,
        trim_end: float,
    ) -> list[SubtitleCue]:
        clip_duration = max(0.0, trim_end - trim_start)
        trimmed: list[SubtitleCue] = []
        for cue in cues:
            if cue.end <= trim_start + 0.01 or cue.start >= trim_end - 0.01:
                continue
            clipped_start = max(cue.start, trim_start)
            clipped_end = min(cue.end, trim_end)
            new_start = max(0.0, clipped_start - trim_start)
            new_end = min(clip_duration, max(new_start + 0.02, clipped_end - trim_start))
            shifted_words: list[WordCue] = []
            for word in cue.word_cues:
                w_start = max(0.0, min(new_end, max(word.start, clipped_start) - trim_start))
                w_end = max(w_start, min(new_end, min(word.end, clipped_end) - trim_start))
                shifted_words.append(WordCue(w_start, w_end, word.text))
            trimmed.append(
                SubtitleCue(
                    start=new_start,
                    end=new_end,
                    italian_words=cue.italian_words,
                    arabic_words=cue.arabic_words,
                    word_cues=tuple(shifted_words),
                )
            )
        return trimmed

    def generate(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        style_options: SubtitleStyleOptions | None = None,
        preview_at_seconds: float | None = None,
        preset: SubtitlePreset | None = None,
        karaoke: bool | None = None,
        title_overlay: TitleOverlayOptions | None = None,
        trim_start_seconds: float | None = None,
        trim_end_seconds: float | None = None,
    ) -> dict[str, Any]:
        self.translation_service.require_render_approvals(project_id, source_media_id)
        if preset is not None and preset not in PRESETS:
            raise SubtitleGenerationError("Preset sottotitoli non valido.")
        style = self._apply_legacy_options(
            style_options or SubtitleStyleOptions(),
            preset,
            karaoke,
        )
        self._validate_style(style)

        transcript = self.transcription_service.get_transcript(project_id, source_media_id)
        translation = self.translation_service.get_translation(project_id, source_media_id)
        source_path, media = self._source_video_path(project_id, source_media_id)
        original_words = self._read_original_words(project_id, source_media_id)
        segment_words = self._words_by_segment(
            original_words,
            transcript.segments,
        )
        entries = translation.segments
        if not entries:
            raise SubtitleGenerationError("Non ci sono segmenti approvati da esportare.")
        cues = self.build_subtitle_cues(entries, segment_words, style)
        eff_start, eff_end, is_trimmed = self.resolve_trim_window(
            media.duration_seconds,
            trim_start_seconds,
            trim_end_seconds,
        )
        clip_duration = max(0.1, eff_end - eff_start)
        if is_trimmed:
            cues = self.trim_cues(cues, eff_start, eff_end)
            if preview_at_seconds is None:
                clip_preview_ts = (
                    (cues[0].start + cues[0].end) / 2.0 if cues else min(1.0, clip_duration / 2.0)
                )
            elif eff_start <= preview_at_seconds <= eff_end:
                clip_preview_ts = preview_at_seconds - eff_start
            else:
                clip_preview_ts = preview_at_seconds
            clip_preview_ts = min(max(clip_preview_ts, 0.0), max(clip_duration - 0.05, 0.0))
            source_preview_ts = eff_start + clip_preview_ts
            preview_timestamp = source_preview_ts
        else:
            preview_timestamp = (
                preview_at_seconds
                if preview_at_seconds is not None
                else (entries[0].start + entries[0].end) / 2
            )
            preview_timestamp = min(
                max(preview_timestamp, 0),
                max(transcript.duration_seconds - 0.05, 0),
            )
            source_preview_ts = preview_timestamp
            clip_preview_ts = preview_timestamp

        output_directory = self._output_directory(project_id, source_media_id)
        output_directory.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".subtitles-", dir=output_directory) as staging:
            staging_directory = Path(staging)
            srt_path = staging_directory / "captions.srt"
            vtt_path = staging_directory / "captions.vtt"
            ass_path = staging_directory / "captions.ass"
            preview_ass_path = staging_directory / "preview.ass"
            preview_path = staging_directory / "preview.png"

            srt_path.write_text(self._to_srt(cues, style.language_mode), encoding="utf-8-sig")
            vtt_path.write_text(self._to_vtt(cues, style.language_mode), encoding="utf-8")
            ass_path.write_text(
                self._to_ass(
                    cues,
                    style,
                    (media.width, media.height),
                    title_overlay=title_overlay,
                    video_duration=clip_duration,
                ),
                encoding="utf-8",
            )
            preview_ass_path.write_text(
                self._to_ass(
                    cues,
                    style,
                    (media.width, media.height),
                    title_overlay=title_overlay,
                    video_duration=clip_duration,
                ),
                encoding="utf-8",
            )
            cache_key = self.build_frame_cache_key(
                media_id=media.id,
                media_fingerprint=media.sha256,
                source_timestamp=source_preview_ts,
                aspect_ratio=f"{media.width}x{media.height}",
                crop_position="native",
                trim_start_seconds=eff_start if is_trimmed else None,
            )
            cached_frame = self.extract_cached_frame(
                source_path,
                source_preview_ts,
                cache_key,
            )
            self.render_ass_on_cached_frame(
                cached_frame,
                preview_ass_path,
                preview_path,
                ass_timestamp=clip_preview_ts,
                font_family=style.font_family,
            )

            for name in ("captions.srt", "captions.vtt", "captions.ass", "preview.png"):
                os.replace(staging_directory / name, output_directory / name)

        return {
            "downloads": {
                subtitle_format: (
                    f"/api/projects/{project_id}/source-media/{source_media_id}"
                    f"/subtitles/{subtitle_format}"
                )
                for subtitle_format in ("srt", "vtt", "ass")
            },
            "preview_url": (
                f"/api/projects/{project_id}/source-media/{source_media_id}/subtitles/preview"
            ),
            "preview_timestamp_seconds": preview_timestamp,
        }

    def write_render_ass(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        destination: Path,
        style_options: SubtitleStyleOptions,
        play_resolution: tuple[int, int],
        title_overlay: TitleOverlayOptions | None = None,
        video_duration: float | None = None,
        trim_start_seconds: float | None = None,
        trim_end_seconds: float | None = None,
    ) -> Path:
        if not all(isinstance(value, int) and value > 0 for value in play_resolution):
            raise SubtitleGenerationError("La risoluzione ASS non è valida.")
        self.translation_service.require_render_approvals(project_id, source_media_id)
        self._validate_style(style_options)
        transcript = self.transcription_service.get_transcript(project_id, source_media_id)
        translation = self.translation_service.get_translation(project_id, source_media_id)
        words = self._read_original_words(project_id, source_media_id)
        segment_words = self._words_by_segment(words, transcript.segments)
        cues = self.build_subtitle_cues(translation.segments, segment_words, style_options)
        total_duration = (
            video_duration
            if video_duration is not None and video_duration > 0
            else transcript.duration_seconds
        )
        eff_start, eff_end, is_trimmed = self.resolve_trim_window(
            total_duration,
            trim_start_seconds,
            trim_end_seconds,
        )
        resolved_duration = max(0.1, eff_end - eff_start) if is_trimmed else total_duration
        if is_trimmed:
            cues = self.trim_cues(cues, eff_start, eff_end)
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(
            self._to_ass(
                cues,
                style_options,
                play_resolution,
                title_overlay=title_overlay,
                video_duration=resolved_duration,
            ),
            encoding="utf-8",
        )
        return destination

    def output_path(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
        output_name: Literal["srt", "vtt", "ass", "preview"],
    ) -> Path:
        output_directory = self._output_directory(project_id, source_media_id)
        filename = "preview.png" if output_name == "preview" else f"captions.{output_name}"
        path = output_directory / filename
        if path.is_symlink() or not path.is_file() or path.resolve().parent != output_directory.resolve():
            raise SubtitleOutputNotFoundError("Il file sottotitoli richiesto non è disponibile.")
        return path

    def render_sample_previews(self, output_directory: Path) -> list[Path]:
        samples = {
            "italiano": ("Ciao, come stai? Questa è una prova.",),
            "arabo": ("السلام عليكم، كيف حالك؟",),
            "misto": ("Ciao, يا صديقي!",),
            "numeri": ("Nel 2025, il totale è 42,5% (circa 1.234).",),
            "punteggiatura": ("أهلاً، كيف حالك؟ نعم!",),
        }
        output_directory = Path(output_directory)
        output_directory.mkdir(parents=True, exist_ok=True)
        created: list[Path] = []
        with tempfile.TemporaryDirectory(prefix=".subtitle-samples-", dir=output_directory) as staging:
            staging_directory = Path(staging)
            for name, (line,) in samples.items():
                ass_path = staging_directory / f"{name}.ass"
                image_path = staging_directory / f"{name}.png"
                sample = TranslationSegment(
                    id=f"sample-{name}",
                    start=0,
                    end=5,
                    it=line if name != "arabo" and name != "punteggiatura" else "Prova",
                    ar=line if name != "italiano" and name != "numeri" else "اختبار",
                )
                ass_path.write_text(
                    self._to_ass(
                        self.build_subtitle_cues(
                            [sample],
                            {},
                            SubtitleStyleOptions(),
                        ),
                        SubtitleStyleOptions(),
                        (1280, 720),
                    ),
                    encoding="utf-8",
                )
                self._render_preview(ass_path, image_path)
                destination = output_directory / f"subtitle-{name}.png"
                os.replace(image_path, destination)
                created.append(destination)
        return created

    def _read_original_words(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> list[dict[str, Any]]:
        try:
            media_id = UUID(str(source_media_id))
        except ValueError:
            return []
        transcript_root = self.project_manager.get_project_transcripts_dir(project_id)
        transcript_directory = transcript_root / str(media_id)
        if (
            transcript_directory.is_symlink()
            or transcript_directory.resolve().parent != transcript_root.resolve()
        ):
            raise ProjectDataError("Il percorso della trascrizione non è valido.")
        transcript_path = transcript_directory / "original.json"
        if transcript_path.is_symlink() or not transcript_path.is_file():
            return []
        try:
            document = json.loads(transcript_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise SubtitleGenerationError("original.json non è leggibile per il karaoke.") from exc
        words = document.get("words", []) if isinstance(document, dict) else []
        if not isinstance(words, list):
            raise SubtitleGenerationError("I timestamp parola in original.json non sono validi.")
        return [word for word in words if isinstance(word, dict)]

    def _output_directory(self, project_id: UUID | str, source_media_id: UUID | str) -> Path:
        project = self.project_manager.open_project(project_id)
        try:
            media_id = UUID(str(source_media_id))
        except ValueError as exc:
            raise SubtitleOutputNotFoundError("Video sorgente non trovato nel progetto.") from exc
        if not any(item.id == media_id for item in project.source_media):
            raise SubtitleOutputNotFoundError("Video sorgente non trovato nel progetto.")
        subtitles_root = self.project_manager.get_project_subtitles_dir(project.id)
        output_directory = subtitles_root / str(media_id)
        if output_directory.is_symlink() or output_directory.resolve().parent != subtitles_root.resolve():
            raise ProjectDataError("Il percorso dei sottotitoli non è valido.")
        return output_directory

    def _source_video_path(
        self,
        project_id: UUID | str,
        source_media_id: UUID | str,
    ) -> tuple[Path, SourceMedia]:
        project = self.project_manager.open_project(project_id)
        media_id = UUID(str(source_media_id))
        media = next((item for item in project.source_media if item.id == media_id), None)
        if media is None:
            raise SubtitleOutputNotFoundError("Video sorgente non trovato nel progetto.")
        try:
            source_path, _ = self.transcription_service._source_path(project.id, media)
            self.transcription_service._verify_source_hash(source_path, media.sha256)
        except AudioProcessingError as exc:
            raise SubtitleGenerationError(str(exc)) from exc
        return source_path, media

    @staticmethod
    def build_frame_cache_key(
        media_id: UUID | str,
        media_fingerprint: str,
        source_timestamp: float,
        aspect_ratio: str,
        crop_position: str,
        trim_start_seconds: float | None = None,
        crop_offset_percent: float | None = None,
        background_fill_mode: str = "blur",
    ) -> str:
        rounded_ts = round(max(0.0, float(source_timestamp)), 1)
        rounded_trim = round(float(trim_start_seconds), 1) if trim_start_seconds is not None else 0.0
        offset_token = (
            f"{round(float(crop_offset_percent), 1):.1f}"
            if crop_offset_percent is not None
            else crop_position
        )
        payload = (
            f"{media_id}|{media_fingerprint}|{rounded_ts:.1f}|{aspect_ratio}|"
            f"{offset_token}|{background_fill_mode}|{rounded_trim:.1f}"
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]

    @staticmethod
    def _prune_frame_cache(cache_dir: Path, max_entries: int = FRAME_CACHE_MAX_ENTRIES) -> None:
        try:
            entries = [
                p for p in cache_dir.iterdir()
                if p.is_file() and not p.is_symlink() and p.suffix.lower() == ".png" and not p.name.startswith(".")
            ]
            if len(entries) <= max_entries:
                return
            entries.sort(key=lambda p: p.stat().st_mtime, reverse=True)
            for stale in entries[max_entries:]:
                try:
                    stale.unlink(missing_ok=True)
                except OSError:
                    pass
        except OSError:
            pass

    def extract_cached_frame(
        self,
        source_path: Path,
        timestamp: float,
        cache_key: str,
        *,
        pre_filter: str | None = None,
        cache_dir: Path | None = None,
        max_entries: int = FRAME_CACHE_MAX_ENTRIES,
    ) -> Path:
        cache_dir = Path(cache_dir) if cache_dir is not None else self.frame_cache_dir
        cache_dir.mkdir(parents=True, exist_ok=True)
        cached_path = cache_dir / f"{cache_key}.png"
        if cached_path.is_file() and not cached_path.is_symlink() and cached_path.stat().st_size > 0:
            try:
                os.utime(cached_path, None)
            except OSError:
                pass
            return cached_path

        try:
            ffmpeg = self.ffmpeg_path or resolve_ffmpeg()
        except VideoAnalysisError as exc:
            raise SubtitleGenerationError(str(exc)) from exc

        temp_path = cache_dir / f".frame-{uuid4().hex}.png"

        def _build_extract(accurate_seek: bool) -> list[str]:
            cmd = [str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y"]
            if accurate_seek:
                cmd.extend([
                    "-err_detect",
                    "ignore_err",
                    "-max_error_rate",
                    "1.0",
                    "-i",
                    str(source_path),
                    "-ss",
                    f"{timestamp:.3f}",
                ])
            else:
                cmd.extend(["-ss", f"{timestamp:.3f}", "-i", str(source_path)])
            if pre_filter:
                cmd.extend(["-vf", pre_filter])
            cmd.extend(["-frames:v", "1", str(temp_path)])
            return cmd

        try:
            res = self._run_ffmpeg_frame_command(_build_extract(accurate_seek=False))
            if (
                res.returncode != 0
                or not temp_path.is_file()
                or temp_path.stat().st_size == 0
            ):
                if temp_path.exists():
                    try:
                        temp_path.unlink()
                    except OSError:
                        pass
                res = self._run_ffmpeg_frame_command(_build_extract(accurate_seek=True))
            if res.returncode != 0 or not temp_path.is_file() or temp_path.stat().st_size == 0:
                raise SubtitleGenerationError(
                    f"FFmpeg non è riuscito a estrarre il frame di anteprima: {res.stderr[-800:]}"
                )
            os.replace(temp_path, cached_path)
            self._prune_frame_cache(cache_dir, max_entries=max_entries)
            return cached_path
        except Exception:
            if temp_path.exists():
                try:
                    temp_path.unlink()
                except OSError:
                    pass
            raise

    @staticmethod
    def _run_ffmpeg_frame_command(cmd: list[str]) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                cmd,
                cwd=ROOT_DIR,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise SubtitleGenerationError("L'estrazione del frame di anteprima ha superato il tempo massimo.") from exc
        except OSError as exc:
            raise SubtitleGenerationError("Impossibile avviare FFmpeg per l'estrazione del frame.") from exc

    def render_ass_on_cached_frame(
        self,
        cached_frame: Path,
        ass_path: Path,
        image_path: Path,
        *,
        ass_timestamp: float = 0.0,
        font_family: str | None = None,
    ) -> None:
        fonts_dir = self.resolve_fonts_dir_for_family(font_family)
        if fonts_dir.is_symlink() or not fonts_dir.is_dir():
            raise SubtitleGenerationError("La cartella fonts non è disponibile.")
        try:
            ffmpeg = self.ffmpeg_path or resolve_ffmpeg()
        except VideoAnalysisError as exc:
            raise SubtitleGenerationError(str(exc)) from exc
        ass_filter = (
            f"setpts=PTS+{max(0.0, float(ass_timestamp)):.3f}/TB,"
            f"ass=filename='{self._escape_filter_path(ass_path)}':"
            f"fontsdir='{self._escape_filter_path(fonts_dir)}'"
        )
        command = [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(cached_frame),
            "-vf",
            ass_filter,
            "-frames:v",
            "1",
            str(image_path),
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
            )
        except subprocess.TimeoutExpired as exc:
            raise SubtitleGenerationError("La resa ASS sull'anteprima ha superato il tempo massimo.") from exc
        except OSError as exc:
            raise SubtitleGenerationError("Impossibile avviare FFmpeg per l'anteprima ASS.") from exc
        if result.returncode != 0:
            raise SubtitleGenerationError(
                f"FFmpeg non è riuscito a renderizzare i sottotitoli sull'anteprima: {result.stderr[-800:]}"
            )
        if not image_path.is_file() or image_path.stat().st_size == 0:
            raise SubtitleGenerationError("FFmpeg non ha prodotto un'anteprima valida.")

    @staticmethod
    def _is_decode_error(stderr: str) -> bool:
        lowered = (stderr or "").lower()
        return any(
            marker in lowered
            for marker in (
                "invalid nal unit size",
                "decode error rate",
                "invalid data found",
                "error splitting the input into nal units",
                "corrupt",
            )
        )

    def _render_preview(
        self,
        ass_path: Path,
        image_path: Path,
        source_path: Path | None = None,
        timestamp: float = 0,
        ass_timestamp: float | None = None,
        font_family: str | None = None,
    ) -> None:
        fonts_dir = self.resolve_fonts_dir_for_family(font_family)
        if fonts_dir.is_symlink() or not fonts_dir.is_dir():
            raise SubtitleGenerationError("La cartella fonts non è disponibile.")
        try:
            ffmpeg = self.ffmpeg_path or resolve_ffmpeg()
        except VideoAnalysisError as exc:
            raise SubtitleGenerationError(str(exc)) from exc
        base_ass_filter = (
            f"ass=filename='{self._escape_filter_path(ass_path)}':"
            f"fontsdir='{self._escape_filter_path(fonts_dir)}'"
        )
        pts_ts = timestamp if ass_timestamp is None else ass_timestamp

        def _build_cmd(accurate_seek: bool) -> list[str]:
            cmd = [
                str(ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
            ]
            if source_path is None:
                cmd.extend(["-f", "lavfi", "-i", "color=c=0x202530:s=1280x720:d=5"])
                filt = base_ass_filter
            elif accurate_seek:
                cmd.extend([
                    "-err_detect",
                    "ignore_err",
                    "-max_error_rate",
                    "1.0",
                    "-i",
                    str(source_path),
                    "-ss",
                    f"{timestamp:.3f}",
                ])
                filt = f"setpts=PTS+{pts_ts:.3f}/TB,{base_ass_filter}"
            else:
                cmd.extend(["-ss", f"{timestamp:.3f}", "-i", str(source_path)])
                filt = f"setpts=PTS+{pts_ts:.3f}/TB,{base_ass_filter}"
            cmd.extend(["-vf", filt, "-frames:v", "1", str(image_path)])
            return cmd

        def _exec(cmd: list[str]) -> subprocess.CompletedProcess[str]:
            try:
                return subprocess.run(
                    cmd,
                    cwd=ROOT_DIR,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=60,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                raise SubtitleGenerationError("La generazione dell'anteprima ha superato il tempo massimo.") from exc
            except OSError as exc:
                raise SubtitleGenerationError("Impossibile avviare FFmpeg per l'anteprima.") from exc

        result = _exec(_build_cmd(accurate_seek=False))
        failed_decode = (
            result.returncode != 0
            or not image_path.is_file()
            or image_path.stat().st_size == 0
        )
        if failed_decode and source_path is not None and (
            self._is_decode_error(result.stderr) or not image_path.is_file() or image_path.stat().st_size == 0
        ):
            LOGGER.warning(
                "Anteprima fast-seek fallita per errore decodifica H.264; riprovo con accurate-seek."
            )
            if image_path.exists():
                try:
                    image_path.unlink()
                except OSError:
                    pass
            result = _exec(_build_cmd(accurate_seek=True))

        if result.returncode != 0:
            raise SubtitleGenerationError(
                f"FFmpeg non è riuscito a renderizzare l'anteprima: {result.stderr[-1000:]}"
            )
        if not image_path.is_file() or image_path.stat().st_size == 0:
            raise SubtitleGenerationError("FFmpeg non ha prodotto un'anteprima valida.")

    @staticmethod
    def sanitize_word_cues(
        words: list[dict[str, Any]],
        segment_start: float,
        segment_end: float,
    ) -> list[WordCue]:
        parsed: list[WordCue] = []
        for word in words:
            text = word.get("word")
            try:
                start = float(word.get("start"))
                end = float(word.get("end"))
            except (TypeError, ValueError):
                continue
            if not isinstance(text, str) or not text.strip():
                continue
            if not math.isfinite(start) or not math.isfinite(end):
                continue
            start = min(max(start, segment_start), segment_end)
            end = min(max(end, segment_start), segment_end)
            if end < start:
                start, end = end, start
            parsed.append(WordCue(start, end, text.strip()))
        if not parsed:
            return []

        boundaries = [segment_start]
        for previous, following in zip(parsed, parsed[1:]):
            boundary = (previous.end + following.start) / 2
            boundaries.append(min(segment_end, max(boundaries[-1], boundary)))
        boundaries.append(segment_end)
        return [
            WordCue(boundaries[index], boundaries[index + 1], word.text)
            for index, word in enumerate(parsed)
        ]

    @classmethod
    def build_subtitle_cues(
        cls,
        segments: list[TranslationSegment],
        words_by_segment: dict[str, list[dict[str, Any]]],
        style_options: SubtitleStyleOptions,
    ) -> list[SubtitleCue]:
        result: list[SubtitleCue] = []
        for segment in segments:
            arabic_words = segment.ar.split()
            aligned_words = cls.align_word_cues(
                segment.ar,
                words_by_segment.get(segment.id, []),
                segment.start,
                segment.end,
            )
            if not arabic_words:
                arabic_words = [segment.ar]
                aligned_words = [WordCue(segment.start, segment.end, segment.ar)]
            limit = style_options.max_words_per_cue or len(arabic_words)
            chunks = [
                (start, min(start + limit, len(arabic_words)))
                for start in range(0, len(arabic_words), limit)
            ]
            italian_words = segment.it.split()
            for chunk_index, (start, end) in enumerate(chunks):
                cue_words = tuple(aligned_words[start:end])
                if style_options.max_words_per_cue is None:
                    cue_start, cue_end = segment.start, segment.end
                else:
                    cue_start = cue_words[0].start
                    cue_end = cue_words[-1].end
                    if cue_end <= cue_start:
                        cue_start, cue_end = segment.start, segment.end
                italian_start = round(chunk_index * len(italian_words) / len(chunks))
                italian_end = round((chunk_index + 1) * len(italian_words) / len(chunks))
                result.append(
                    SubtitleCue(
                        start=cue_start,
                        end=cue_end,
                        italian_words=tuple(italian_words[italian_start:italian_end]),
                        arabic_words=tuple(arabic_words[start:end]),
                        word_cues=cue_words,
                    )
                )
        return result

    @classmethod
    def align_word_cues(
        cls,
        arabic_text: str,
        original_words: list[dict[str, Any]],
        segment_start: float,
        segment_end: float,
    ) -> list[WordCue]:
        translated_words = arabic_text.split()
        if not translated_words:
            return []
        original: list[tuple[str, WordCue]] = []
        for raw_word in original_words:
            text = raw_word.get("word")
            try:
                start = float(raw_word.get("start"))
                end = float(raw_word.get("end"))
            except (TypeError, ValueError):
                continue
            if (
                not isinstance(text, str)
                or not text.strip()
                or not math.isfinite(start)
                or not math.isfinite(end)
                or end < start
            ):
                continue
            start = min(max(start, segment_start), segment_end)
            end = min(max(end, start), segment_end)
            normalized = cls._normalize_arabic_word(text)
            if normalized:
                original.append((normalized, WordCue(start, end, text.strip())))

        anchors: dict[int, WordCue] = {}
        if original:
            matcher = SequenceMatcher(
                a=[word for word, _ in original],
                b=[cls._normalize_arabic_word(word) for word in translated_words],
                autojunk=False,
            )
            for original_index, translated_index, size in matcher.get_matching_blocks():
                for offset in range(size):
                    anchors[translated_index + offset] = WordCue(
                        original[original_index + offset][1].start,
                        original[original_index + offset][1].end,
                        translated_words[translated_index + offset],
                    )

        if not anchors:
            duration = (segment_end - segment_start) / len(translated_words)
            return cls._make_cues_monotonic([
                WordCue(
                    segment_start + duration * index,
                    segment_start + duration * (index + 1),
                    word,
                )
                for index, word in enumerate(translated_words)
            ])

        aligned: list[WordCue | None] = [None] * len(translated_words)
        for index, cue in anchors.items():
            aligned[index] = cue
        index = 0
        while index < len(aligned):
            if aligned[index] is not None:
                index += 1
                continue
            run_start = index
            while index < len(aligned) and aligned[index] is None:
                index += 1
            run_end = index
            previous = next(
                (position for position in range(run_start - 1, -1, -1) if aligned[position]),
                None,
            )
            following = next(
                (position for position in range(run_end, len(aligned)) if aligned[position]),
                None,
            )
            start_time = aligned[previous].end if previous is not None else segment_start
            end_time = aligned[following].start if following is not None else segment_end
            end_time = max(start_time, end_time)
            count = run_end - run_start
            duration = (end_time - start_time) / count
            for offset, target_index in enumerate(range(run_start, run_end)):
                aligned[target_index] = WordCue(
                    start_time + duration * offset,
                    start_time + duration * (offset + 1),
                    translated_words[target_index],
                )
        return cls._make_cues_monotonic([cue for cue in aligned if cue is not None])

    @staticmethod
    def _normalize_arabic_word(value: str) -> str:
        normalized = unicodedata.normalize("NFKC", value).casefold()
        return "".join(
            character
            for character in normalized
            if unicodedata.category(character)[0] not in {"M", "P"}
            and character != "\u0640"
        )

    @staticmethod
    def _make_cues_monotonic(cues: list[WordCue]) -> list[WordCue]:
        result = list(cues)
        for index in range(1, len(result)):
            previous = result[index - 1]
            current = result[index]
            if current.start < previous.start:
                current = WordCue(previous.start, max(previous.start, current.end), current.text)
            if current.start < previous.end:
                boundary = min(
                    current.end,
                    max(previous.start, (previous.end + current.start) / 2),
                )
                result[index - 1] = WordCue(previous.start, boundary, previous.text)
                current = WordCue(boundary, max(boundary, current.end), current.text)
            result[index] = current
        return result

    @classmethod
    def _to_srt(
        cls,
        subtitle_cues: list[SubtitleCue],
        language_mode: str,
    ) -> str:
        output = []
        for index, cue in enumerate(subtitle_cues, start=1):
            output.extend(
                [
                    str(index),
                    f"{cls._time(cue.start, ',')} --> {cls._time(cue.end, ',')}",
                    cls._plain_text(cls._cue_plain_text(cue, language_mode)),
                    "",
                ]
            )
        return "\n".join(output)

    @classmethod
    def _to_vtt(
        cls,
        subtitle_cues: list[SubtitleCue],
        language_mode: str,
    ) -> str:
        output = ["WEBVTT", ""]
        for cue in subtitle_cues:
            output.extend(
                [
                    f"{cls._time(cue.start, '.')} --> {cls._time(cue.end, '.')}",
                    cls._plain_text(cls._cue_plain_text(cue, language_mode)),
                    "",
                ]
            )
        return "\n".join(output)

    @staticmethod
    def _cue_plain_text(cue: SubtitleCue, language_mode: str) -> str:
        italian = " ".join(cue.italian_words)
        arabic = " ".join(cue.arabic_words)
        if language_mode == "ar_only":
            return arabic
        if language_mode == "it_only":
            return italian
        return (
            f"{italian}\n{arabic}"
            if language_mode == "both_it_top"
            else f"{arabic}\n{italian}"
        )

    @staticmethod
    def _ass_word_text(value: str, strip_punctuation: bool) -> str:
        if not strip_punctuation:
            return value
        cleaned = value.translate(_ASS_STRIP_PUNCTUATION)
        if cleaned and not any(character.isalnum() for character in cleaned):
            return ""
        return cleaned

    @classmethod
    def _ass_cue(
        cls,
        cue: SubtitleCue,
        strip_punctuation: bool,
    ) -> SubtitleCue:
        if not strip_punctuation:
            return cue
        arabic_words = []
        word_cues = []
        for index, word in enumerate(cue.arabic_words):
            cleaned = cls._ass_word_text(word, True)
            if not cleaned:
                continue
            arabic_words.append(cleaned)
            if index < len(cue.word_cues):
                original_cue = cue.word_cues[index]
                word_cues.append(
                    WordCue(original_cue.start, original_cue.end, cleaned)
                )
        italian_words = tuple(
            cleaned
            for word in cue.italian_words
            if (cleaned := cls._ass_word_text(word, True))
        )
        return SubtitleCue(
            cue.start,
            cue.end,
            italian_words,
            tuple(arabic_words),
            tuple(word_cues),
        )

    @classmethod
    def _to_ass(
        cls,
        cues: list[SubtitleCue],
        style_options: SubtitleStyleOptions,
        play_resolution: tuple[int, int],
        title_overlay: TitleOverlayOptions | None = None,
        video_duration: float | None = None,
    ) -> str:
        width, height = play_resolution
        margin_v = min(height - 1, round(height * style_options.vertical_position / 100))
        margin_side = max(1, round(width * 0.045))
        use_vector_box = style_options.box_mode != "none"
        has_title = bool(
            title_overlay is not None
            and title_overlay.enabled
            and title_overlay.text.strip()
        )
        border_style = 3 if (style_options.background_enabled and not use_vector_box) else 1
        if border_style == 3:
            background_alpha = round((100 - style_options.background_opacity) * 255 / 100)
            back_colour = cls._ass_color(style_options.background_color, background_alpha)
            shadow_distance = 0.5
        else:
            shadow_alpha = round((100 - style_options.shadow_opacity) * 255 / 100)
            back_colour = cls._ass_color("#000000", shadow_alpha)
            shadow_distance = style_options.shadow_distance
        bold_value = -1 if style_options.bold else 0
        primary_colour = cls._ass_color(style_options.text_color)
        highlight_colour = cls._ass_color(style_options.highlight_color)
        outline_colour = cls._ass_color(style_options.outline_color)
        styles = [
            "Style: Italian,{font},{size},{primary},{highlight},{outline_colour},{background},{bold},0,0,0,100,100,0,0,{border},{outline_width},{shadow},2,{margin_side},{margin_side},{margin_v},1".format(
                font=style_options.font_family,
                size=style_options.italian_font_size,
                primary=primary_colour,
                highlight=highlight_colour,
                outline_colour=outline_colour,
                background=back_colour,
                bold=bold_value,
                border=border_style,
                outline_width=style_options.outline_width,
                shadow=shadow_distance,
                margin_side=margin_side,
                margin_v=margin_v,
            ),
            "Style: Arabic,{font},{size},{primary},{highlight},{outline_colour},{background},{bold},0,0,0,100,100,0,0,{border},{outline_width},{shadow},2,{margin_side},{margin_side},{margin_v},1".format(
                font=style_options.font_family,
                size=style_options.arabic_font_size,
                primary=primary_colour,
                highlight=highlight_colour,
                outline_colour=outline_colour,
                background=back_colour,
                bold=bold_value,
                border=border_style,
                outline_width=style_options.outline_width,
                shadow=shadow_distance,
                margin_side=margin_side,
                margin_v=margin_v,
            ),
        ]
        if use_vector_box:
            styles.append(
                f"Style: Box,{style_options.font_family},20,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1"
            )
        title_font_size = 0
        title_margin_side = 0
        title_margin_v = 0
        if has_title and title_overlay is not None:
            preset_cfg = TITLE_OVERLAY_PRESETS[title_overlay.preset]
            base_dim = min(width, height)
            if title_overlay.title_font_size is not None:
                title_font_size = max(
                    24,
                    round(title_overlay.title_font_size * (base_dim / 1080.0)),
                )
            else:
                title_font_size = max(24, round(base_dim * preset_cfg["size_ratio"]))
            title_margin_side = max(48, round(width * 0.08))
            title_margin_v = min(
                height - 1,
                max(10, round(height * title_overlay.top_margin_percent / 100)),
            )
            title_primary = cls._ass_color(preset_cfg["text_color"])
            title_outline = cls._ass_color(preset_cfg["outline_color"])
            title_shadow_alpha = round((100 - preset_cfg["shadow_opacity"]) * 255 / 100)
            title_back = cls._ass_color("#000000", title_shadow_alpha)
            if preset_cfg["has_box"]:
                styles.append(
                    f"Style: TitleBox,{style_options.font_family},20,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1"
                )
            styles.append(
                "Style: TitleText,{font},{size},{primary},{primary},{outline_colour},{background},-1,0,0,0,100,100,0,0,1,{outline_width},{shadow},8,{margin_side},{margin_side},{margin_v},1".format(
                    font=style_options.font_family,
                    size=title_font_size,
                    primary=title_primary,
                    outline_colour=title_outline,
                    background=title_back,
                    outline_width=preset_cfg["outline_width"],
                    shadow=preset_cfg["shadow_distance"],
                    margin_side=title_margin_side,
                    margin_v=title_margin_v,
                )
            )
        lines = [
            "[Script Info]",
            "ScriptType: v4.00+",
            "WrapStyle: 0",
            "ScaledBorderAndShadow: yes",
            "YCbCr Matrix: TV.709",
            f"PlayResX: {width}",
            f"PlayResY: {height}",
            "",
            "[V4+ Styles]",
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
            *styles,
            "",
            "[Events]",
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ]
        text_layer = 1 if use_vector_box else 0
        font_metrics = (
            cls._load_font_metrics(style_options.font_family, style_options.bold)
            if use_vector_box
            else None
        )
        for cue in cues:
            cue = cls._ass_cue(cue, style_options.strip_punctuation)
            if not cue.italian_words and not cue.arabic_words:
                continue
            if use_vector_box and font_metrics is not None:
                cls._append_vector_boxes(
                    lines,
                    cue,
                    style_options,
                    play_resolution,
                    margin_side,
                    margin_v,
                    font_metrics,
                )
            has_visible_highlight = (
                style_options.highlight_target == "both"
                and style_options.language_mode in {"both_it_top", "both_ar_top", "it_only"}
            ) or (
                style_options.highlight_target == "ar"
                and style_options.language_mode in {"both_it_top", "both_ar_top", "ar_only"}
            )
            if (
                style_options.highlight_mode == "none"
                or not has_visible_highlight
                or not cue.word_cues
            ):
                cls._append_dialogue(
                    lines,
                    cue.start,
                    cue.end,
                    cue,
                    style_options,
                    layer=text_layer,
                )
                continue
            typewriter_mode = style_options.highlight_mode in {
                "reels_type_highlight",
                "reels_type_active",
            }
            for index, word_cue in enumerate(cue.word_cues):
                event_end = (
                    word_cue.end
                    if style_options.highlight_mode == "active_word"
                    else cue.word_cues[index + 1].start
                    if index + 1 < len(cue.word_cues)
                    else cue.end
                )
                event_start = max(cue.start, word_cue.start)
                event_end = min(cue.end, max(event_start, event_end))
                if event_end <= event_start:
                    continue
                event_cue = cue
                highlighted_arabic: set[int] = set()
                highlighted_italian: set[int] = set()
                if typewriter_mode:
                    arabic_count = min(index + 1, len(cue.arabic_words))
                    italian_count = (
                        min(
                            len(cue.italian_words),
                            math.ceil(
                                (index + 1)
                                * len(cue.italian_words)
                                / max(1, len(cue.arabic_words))
                            ),
                        )
                        if style_options.highlight_target == "both"
                        else len(cue.italian_words)
                    )
                    event_cue = SubtitleCue(
                        cue.start,
                        cue.end,
                        cue.italian_words[:italian_count],
                        cue.arabic_words[:arabic_count],
                        cue.word_cues[:arabic_count],
                    )
                    if style_options.highlight_target in {"ar", "both"}:
                        if style_options.highlight_mode == "reels_type_highlight":
                            highlighted_arabic = set(range(arabic_count))
                        elif arabic_count:
                            highlighted_arabic = {arabic_count - 1}
                    if style_options.highlight_target == "both" and italian_count:
                        if style_options.highlight_mode == "reels_type_highlight":
                            highlighted_italian = set(range(italian_count))
                        else:
                            highlighted_italian = {italian_count - 1}
                else:
                    if style_options.highlight_target in {"ar", "both"}:
                        highlighted_arabic = (
                            {index}
                            if style_options.highlight_mode == "active_word"
                            else set(range(index + 1))
                        )
                    if style_options.highlight_target == "both" and cue.italian_words:
                        italian_index = min(
                            len(cue.italian_words) - 1,
                            int(index * len(cue.italian_words) / max(1, len(cue.arabic_words))),
                        )
                        highlighted_italian = (
                            {italian_index}
                            if style_options.highlight_mode == "active_word"
                            else set(range(italian_index + 1))
                        )
                cls._append_dialogue(
                    lines,
                    event_start,
                    event_end,
                    event_cue,
                    style_options,
                    highlighted_arabic,
                    highlighted_italian,
                    layer=text_layer,
                )
        if has_title and title_overlay is not None:
            cls._append_title_overlay(
                lines,
                title_overlay,
                style_options.font_family,
                play_resolution,
                title_font_size,
                title_margin_side,
                title_margin_v,
                video_duration=video_duration,
                fallback_duration=max((cue.end for cue in cues), default=5.0),
            )
        return "\n".join(lines) + "\n"

    @classmethod
    def _append_title_overlay(
        cls,
        lines: list[str],
        title_overlay: TitleOverlayOptions,
        font_family: str,
        play_resolution: tuple[int, int],
        font_size: int,
        margin_side: int,
        margin_v: int,
        *,
        video_duration: float | None = None,
        fallback_duration: float = 5.0,
    ) -> None:
        raw_text = title_overlay.text.strip()
        if not raw_text:
            return
        width, height = play_resolution
        preset_cfg = TITLE_OVERLAY_PRESETS[title_overlay.preset]
        effective_total = (
            float(video_duration)
            if video_duration is not None and video_duration > 0
            else max(0.5, float(fallback_duration))
        )
        if title_overlay.duration_seconds is None:
            end_time = effective_total
        else:
            end_time = min(float(title_overlay.duration_seconds), effective_total)
        if end_time <= 0.05:
            return

        is_rtl = bool(_ARABIC_CHAR_RE.search(raw_text))
        direction: Literal["ltr", "rtl"] = "rtl" if is_rtl else "ltr"
        scale_factor = min(width, height) / 1080.0
        has_box = bool(preset_cfg["has_box"])
        pad_x = max(12.0, float(preset_cfg.get("pad_x", 0)) * scale_factor) if has_box else 0.0
        pad_y = max(6.0, float(preset_cfg.get("pad_y", 0)) * scale_factor) if has_box else 0.0
        radius = max(4.0, float(preset_cfg.get("box_radius", 0)) * scale_factor) if has_box else 0.0
        usable_text_width = max(80.0, float(width - 2 * margin_side) - (2.0 * pad_x if has_box else 0.0))

        words = tuple(raw_text.split())
        title_metrics = cls._load_font_metrics(font_family, True)
        measured_lines: list[_MeasuredLine] = []
        if title_metrics is not None and words:
            measured_lines = cls._layout_wrapped_lines(
                words,
                font_size,
                direction,
                usable_text_width,
                title_metrics,
            )

        if measured_lines:
            rendered_lines: list[str] = []
            for measured in measured_lines:
                line_text = cls._ass_escape(" ".join(measured.words))
                if is_rtl:
                    line_text = f"\u202B{line_text}\u202C"
                rendered_lines.append(line_text)
            ass_text = r"\N".join(rendered_lines)
        else:
            escaped = cls._ass_escape(raw_text)
            ass_text = f"\u202B{escaped}\u202C" if is_rtl else escaped

        start_str = cls._ass_time(0.0)
        end_str = cls._ass_time(end_time)

        if has_box and measured_lines:
            max_line_w = max(m.total_width for m in measured_lines)
            if max_line_w > 0:
                center_x = width / 2.0
                x0 = max(12.0, center_x - max_line_w / 2.0 - pad_x)
                x1 = min(width - 12.0, center_x + max_line_w / 2.0 + pad_x)
                first = measured_lines[0]
                last = measured_lines[-1]
                baseline_first = float(margin_v) + (first.line_height - first.descender_px)
                baseline_last = (
                    float(margin_v)
                    + (len(measured_lines) - 1) * last.line_height
                    + (last.line_height - last.descender_px)
                )
                y0 = max(4.0, baseline_first - first.ink_top_px - pad_y)
                y1 = min(height - 4.0, baseline_last + last.ink_bottom_px + pad_y)
                drawing = cls._rounded_rect_drawing(x0, y0, x1, y1, radius)
                if drawing:
                    color_bgr = cls._ass_color_bgr(preset_cfg["box_color"])
                    alpha_tag = cls._ass_alpha(int(preset_cfg["box_opacity"]))
                    lines.append(
                        f"Dialogue: 2,{start_str},{end_str},"
                        f"TitleBox,,0,0,0,,{{\\an7\\pos(0,0)\\bord0\\shad0\\1c{color_bgr}\\1a{alpha_tag}\\fad(150,250)\\p1}}{drawing}{{\\p0}}"
                    )

        lines.append(
            f"Dialogue: 3,{start_str},{end_str},TitleText,,0,0,0,,{{\\fad(150,250)}}{ass_text}"
        )

    @classmethod
    def _load_font_metrics(
        cls,
        font_family: str,
        bold: bool,
        fonts_directory: Path | None = None,
    ) -> _FontMetrics | None:
        directories = cls._font_search_directories(fonts_directory)
        target_family = font_family.casefold()
        candidates: list[tuple[int, Path]] = []
        for directory in directories:
            if directory.is_symlink() or not directory.is_dir():
                continue
            for path in sorted(directory.iterdir(), key=lambda item: item.name.casefold()):
                if (
                    path.suffix.casefold() not in {".ttf", ".otf"}
                    or path.is_symlink()
                    or not path.is_file()
                    or path.resolve().parent != directory.resolve()
                ):
                    continue
                font: TTFont | None = None
                try:
                    font = TTFont(path, lazy=True)
                    name_table = font["name"]
                    families = [
                        record.toUnicode().strip()
                        for preferred_id in (16, 1)
                        for record in name_table.names
                        if record.nameID == preferred_id and record.toUnicode().strip()
                    ]
                    if not any(family.casefold() == target_family for family in families):
                        continue
                    is_bold_font = False
                    if "OS/2" in font:
                        is_bold_font = font["OS/2"].usWeightClass >= 600
                    elif "head" in font:
                        is_bold_font = bool(font["head"].macStyle & 1)
                    score = 2 if is_bold_font == bold else 1
                    candidates.append((score, path))
                except (OSError, TTLibError, KeyError, ValueError, IndexError):
                    continue
                finally:
                    if font is not None:
                        font.close()
        if not candidates:
            return None
        candidates.sort(key=lambda item: (-item[0], item[1].name.casefold()))
        chosen = candidates[0][1]
        cache_key = (str(chosen.resolve()), chosen.stat().st_mtime_ns)
        cached = _FONT_METRICS_CACHE.get(cache_key)
        if cached is not None:
            return cached
        font = TTFont(chosen, lazy=True)
        try:
            upm = int(font["head"].unitsPerEm)
            os2 = font["OS/2"] if "OS/2" in font else None
            hhea = font["hhea"] if "hhea" in font else None
            if os2 is not None and (os2.usWinAscent or os2.usWinDescent):
                ascender = int(os2.usWinAscent)
                descender = int(os2.usWinDescent)
            elif hhea is not None:
                ascender = int(hhea.ascender)
                descender = int(-hhea.descender)
            else:
                ascender = upm
                descender = 0
        finally:
            font.close()
        blob = hb.Blob.from_file_path(str(chosen))
        face = hb.Face(blob)
        hb_font = hb.Font(face)
        hb_font.scale = (upm, upm)
        metrics = _FontMetrics(
            path=chosen,
            upm=upm,
            ascender=ascender,
            descender=descender,
            hb_font=hb_font,
        )
        _FONT_METRICS_CACHE[cache_key] = metrics
        return metrics

    @staticmethod
    def _measure_single_line(
        words: tuple[str, ...],
        word_indices: tuple[int, ...],
        font_size: int,
        direction: Literal["ltr", "rtl"],
        metrics: _FontMetrics,
    ) -> _MeasuredLine:
        text = " ".join(words)
        denom = max(1, metrics.ascender + metrics.descender)
        scale = font_size / denom
        line_height = float(font_size)
        descender_px = metrics.descender * scale
        if not text:
            empty_spans = tuple((0.0, 0.0) for _ in words)
            return _MeasuredLine(
                words=words,
                word_indices=word_indices,
                total_width=0.0,
                line_height=line_height,
                descender_px=descender_px,
                ink_top_px=font_size * 0.4,
                ink_bottom_px=font_size * 0.1,
                word_spans=empty_spans,
                word_ink_spans=empty_spans,
            )
        char_ranges: list[tuple[int, int]] = []
        cursor = 0
        for index, word in enumerate(words):
            start_char = cursor
            end_char = cursor + len(word)
            char_ranges.append((start_char, end_char))
            cursor = end_char + 1  # space separator

        buf = hb.Buffer()
        buf.add_str(text)
        buf.guess_segment_properties()
        buf.direction = direction
        hb.shape(metrics.hb_font, buf)

        word_min_x: list[float | None] = [None] * len(words)
        word_max_x: list[float | None] = [None] * len(words)
        word_ink_min_x: list[float | None] = [None] * len(words)
        word_ink_max_x: list[float | None] = [None] * len(words)
        max_ink_top = 0.0
        min_ink_bottom = 0.0
        has_ink = False
        x_pen = 0.0
        for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
            g_x0 = x_pen
            g_x1 = x_pen + pos.x_advance
            ext = metrics.hb_font.get_glyph_extents(info.codepoint)
            glyph_ink_x0: float | None = None
            glyph_ink_x1: float | None = None
            if ext is not None and ext.width != 0 and ext.height != 0:
                glyph_ink_x0 = x_pen + pos.x_offset + ext.x_bearing
                glyph_ink_x1 = glyph_ink_x0 + ext.width
                top_u = pos.y_offset + ext.y_bearing
                bottom_u = pos.y_offset + ext.y_bearing + ext.height
                if not has_ink:
                    max_ink_top = float(top_u)
                    min_ink_bottom = float(bottom_u)
                    has_ink = True
                else:
                    max_ink_top = max(max_ink_top, float(top_u))
                    min_ink_bottom = min(min_ink_bottom, float(bottom_u))
            cluster = info.cluster
            for w_idx, (c_start, c_end) in enumerate(char_ranges):
                if c_start <= cluster < c_end:
                    if word_min_x[w_idx] is None or g_x0 < word_min_x[w_idx]:
                        word_min_x[w_idx] = g_x0
                    if word_max_x[w_idx] is None or g_x1 > word_max_x[w_idx]:
                        word_max_x[w_idx] = g_x1
                    if glyph_ink_x0 is not None and glyph_ink_x1 is not None:
                        if word_ink_min_x[w_idx] is None or glyph_ink_x0 < word_ink_min_x[w_idx]:
                            word_ink_min_x[w_idx] = glyph_ink_x0
                        if word_ink_max_x[w_idx] is None or glyph_ink_x1 > word_ink_max_x[w_idx]:
                            word_ink_max_x[w_idx] = glyph_ink_x1
                    break
            x_pen = g_x1

        total_width = x_pen * scale
        if not has_ink:
            ink_top_px = metrics.ascender * 0.55 * scale
            ink_bottom_px = metrics.descender * 0.35 * scale
        else:
            ink_top_px = max(0.0, max_ink_top * scale)
            ink_bottom_px = max(0.0, -min_ink_bottom * scale)
        spans = tuple(
            (
                (word_min_x[i] or 0.0) * scale,
                (word_max_x[i] or 0.0) * scale,
            )
            for i in range(len(words))
        )
        ink_spans = tuple(
            (
                (word_ink_min_x[i] if word_ink_min_x[i] is not None else (word_min_x[i] or 0.0)) * scale,
                (word_ink_max_x[i] if word_ink_max_x[i] is not None else (word_max_x[i] or 0.0)) * scale,
            )
            for i in range(len(words))
        )
        return _MeasuredLine(
            words=words,
            word_indices=word_indices,
            total_width=total_width,
            line_height=line_height,
            descender_px=descender_px,
            ink_top_px=ink_top_px,
            ink_bottom_px=ink_bottom_px,
            word_spans=spans,
            word_ink_spans=ink_spans,
        )

    @classmethod
    def _layout_wrapped_lines(
        cls,
        words: tuple[str, ...],
        font_size: int,
        direction: Literal["ltr", "rtl"],
        max_line_width: float,
        metrics: _FontMetrics,
    ) -> list[_MeasuredLine]:
        if not words:
            return []
        all_indices = tuple(range(len(words)))
        full = cls._measure_single_line(words, all_indices, font_size, direction, metrics)
        if len(words) == 1 or full.total_width <= max_line_width:
            return [full]
        # Smart wrap (WrapStyle: 0): minimum number of lines, balanced with top line wider.
        word_widths = [max(1.0, x1 - x0) for x0, x1 in full.word_spans]
        space_width = max(
            1.0,
            (full.total_width - sum(word_widths)) / max(1, len(words) - 1),
        )
        # First find greedy line count.
        line_count = 1
        current_width = 0.0
        for width in word_widths:
            added = width if current_width == 0.0 else space_width + width
            if current_width > 0.0 and current_width + added > max_line_width:
                line_count += 1
                current_width = width
            else:
                current_width += added
        if line_count == 2:
            best_split = 1
            best_score = float("inf")
            for split in range(1, len(words)):
                top_w = sum(word_widths[:split]) + space_width * max(0, split - 1)
                bot_w = sum(word_widths[split:]) + space_width * max(0, len(words) - split - 1)
                if top_w > max_line_width or bot_w > max_line_width:
                    continue
                # Prefer top slightly wider than bottom, minimizing imbalance
                imbalance = abs(top_w - bot_w) + (1.0 if bot_w > top_w else 0.0)
                if imbalance < best_score:
                    best_score = imbalance
                    best_split = split
            groups = [list(range(0, best_split)), list(range(best_split, len(words)))]
        else:
            groups = []
            current_group: list[int] = []
            current_width = 0.0
            for idx, width in enumerate(word_widths):
                added = width if not current_group else space_width + width
                if current_group and current_width + added > max_line_width:
                    groups.append(current_group)
                    current_group = [idx]
                    current_width = width
                else:
                    current_group.append(idx)
                    current_width += added
            if current_group:
                groups.append(current_group)
        return [
            cls._measure_single_line(
                tuple(words[i] for i in group),
                tuple(group),
                font_size,
                direction,
                metrics,
            )
            for group in groups
            if group
        ]

    @staticmethod
    def _rounded_rect_drawing(
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        radius: float,
    ) -> str:
        rx0 = round(x0)
        ry0 = round(y0)
        rx1 = round(x1)
        ry1 = round(y1)
        if rx1 <= rx0 or ry1 <= ry0:
            return ""
        r = max(0.0, min(float(radius), (rx1 - rx0) / 2.0, (ry1 - ry0) / 2.0))
        if r < 1.0:
            return f"m {rx0} {ry0} l {rx1} {ry0} l {rx1} {ry1} l {rx0} {ry1}"
        ri = round(r)
        k = round(r * _BEZIER_CIRCLE_KAPPA)
        return (
            f"m {rx0 + ri} {ry0} "
            f"l {rx1 - ri} {ry0} "
            f"b {rx1 - ri + k} {ry0} {rx1} {ry0 + ri - k} {rx1} {ry0 + ri} "
            f"l {rx1} {ry1 - ri} "
            f"b {rx1} {ry1 - ri + k} {rx1 - ri + k} {ry1} {rx1 - ri} {ry1} "
            f"l {rx0 + ri} {ry1} "
            f"b {rx0 + ri - k} {ry1} {rx0} {ry1 - ri + k} {rx0} {ry1 - ri} "
            f"l {rx0} {ry0 + ri} "
            f"b {rx0} {ry0 + ri - k} {rx0 + ri - k} {ry0} {rx0 + ri} {ry0}"
        )

    @classmethod
    def _append_box_event(
        cls,
        lines: list[str],
        start: float,
        end: float,
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        radius: float,
        color_hex: str,
        opacity: int,
    ) -> None:
        if end <= start or opacity <= 0:
            return
        drawing = cls._rounded_rect_drawing(x0, y0, x1, y1, radius)
        if not drawing:
            return
        color_bgr = cls._ass_color_bgr(color_hex)
        alpha_tag = cls._ass_alpha(opacity)
        lines.append(
            f"Dialogue: 0,{cls._ass_time(start)},{cls._ass_time(end)},"
            f"Box,,0,0,0,,{{\\an7\\pos(0,0)\\bord0\\shad0\\1c{color_bgr}\\1a{alpha_tag}\\p1}}{drawing}{{\\p0}}"
        )

    @staticmethod
    def _word_intervals_for_line(
        cue: SubtitleCue,
        words: tuple[str, ...],
        is_arabic: bool,
    ) -> list[tuple[int, float, float]]:
        if not words:
            return []
        if is_arabic and cue.word_cues:
            intervals: list[tuple[int, float, float]] = []
            count = min(len(words), len(cue.word_cues))
            for idx in range(count):
                w_start = max(cue.start, cue.word_cues[idx].start)
                w_end = (
                    cue.word_cues[idx + 1].start
                    if idx + 1 < count
                    else cue.end
                )
                w_end = min(cue.end, max(w_start, w_end))
                if w_end > w_start:
                    intervals.append((idx, w_start, w_end))
            return intervals
        if (not is_arabic) and cue.word_cues and len(words) == len(cue.word_cues):
            intervals = []
            for idx in range(len(words)):
                w_start = max(cue.start, cue.word_cues[idx].start)
                w_end = (
                    cue.word_cues[idx + 1].start
                    if idx + 1 < len(words)
                    else cue.end
                )
                w_end = min(cue.end, max(w_start, w_end))
                if w_end > w_start:
                    intervals.append((idx, w_start, w_end))
            return intervals
        duration = max(0.0, cue.end - cue.start)
        if duration <= 0.0:
            return []
        step = duration / len(words)
        return [
            (idx, cue.start + step * idx, cue.start + step * (idx + 1))
            for idx in range(len(words))
        ]

    @classmethod
    def _append_vector_boxes(
        cls,
        lines: list[str],
        cue: SubtitleCue,
        style_options: SubtitleStyleOptions,
        play_resolution: tuple[int, int],
        margin_side: int,
        margin_v: int,
        metrics: _FontMetrics,
    ) -> None:
        width, height = play_resolution
        max_line_width = max(40.0, float(width - 2 * margin_side))
        center_x = width / 2.0
        mode = style_options.language_mode

        # Build ordered visual blocks top-to-bottom matching _append_dialogue:
        # Each entry: (lang_key, words, font_size, direction)
        blocks: list[tuple[Literal["it", "ar"], tuple[str, ...], int, Literal["ltr", "rtl"]]] = []
        if mode == "ar_only":
            if cue.arabic_words:
                blocks.append(("ar", cue.arabic_words, style_options.arabic_font_size, "rtl"))
        elif mode == "it_only":
            if cue.italian_words:
                blocks.append(("it", cue.italian_words, style_options.italian_font_size, "ltr"))
        elif mode == "both_ar_top":
            if cue.arabic_words:
                blocks.append(("ar", cue.arabic_words, style_options.arabic_font_size, "rtl"))
            if cue.italian_words:
                blocks.append(("it", cue.italian_words, style_options.italian_font_size, "ltr"))
        else:  # both_it_top
            if cue.italian_words:
                blocks.append(("it", cue.italian_words, style_options.italian_font_size, "ltr"))
            if cue.arabic_words:
                blocks.append(("ar", cue.arabic_words, style_options.arabic_font_size, "rtl"))

        # Layout wrapped visual lines for every block (top-to-bottom)
        visual_rows: list[tuple[Literal["it", "ar"], _MeasuredLine]] = []
        for lang_key, words, font_size, direction in blocks:
            for measured in cls._layout_wrapped_lines(
                words,
                font_size,
                direction,
                max_line_width,
                metrics,
            ):
                visual_rows.append((lang_key, measured))

        if not visual_rows:
            return

        # Compute bottom_y for each visual row (libass Alignment=2 stacks from PlayResY - margin_v upward)
        row_positions: list[tuple[Literal["it", "ar"], _MeasuredLine, float]] = []
        current_bottom = float(height - margin_v)
        for lang_key, measured in reversed(visual_rows):
            baseline_y = current_bottom - measured.descender_px
            row_positions.append((lang_key, measured, baseline_y))
            current_bottom -= measured.line_height
        row_positions.reverse()

        pad_x = float(style_options.box_padding_x)
        pad_y = float(style_options.box_padding_y)
        outline_pad = min(float(style_options.outline_width), 3.0)
        radius = float(style_options.box_radius)
        box_mode = style_options.box_mode

        # 1) Full-line boxes (for full_line and full_plus_word) — emitted FIRST on Layer 0
        if box_mode in {"full_line", "full_plus_word"}:
            line_color = (
                style_options.box_line_color
                if box_mode == "full_plus_word"
                else style_options.box_color
            )
            line_opacity = (
                min(style_options.box_opacity, 85)
                if box_mode == "full_plus_word"
                else style_options.box_opacity
            )
            for _lang_key, measured, baseline_y in row_positions:
                if measured.total_width <= 0:
                    continue
                line_left = center_x - measured.total_width / 2.0
                line_right = center_x + measured.total_width / 2.0
                y0 = baseline_y - measured.ink_top_px - pad_y - outline_pad
                y1 = baseline_y + measured.ink_bottom_px + pad_y + outline_pad
                cls._append_box_event(
                    lines,
                    cue.start,
                    cue.end,
                    line_left - pad_x,
                    y0,
                    line_right + pad_x,
                    y1,
                    radius,
                    line_color,
                    line_opacity,
                )

        # 2) Per-word pill boxes (for per_word and full_plus_word) — emitted AFTER on Layer 0 so they draw on top
        if box_mode in {"per_word", "full_plus_word"}:
            active_langs: set[str]
            if mode == "ar_only":
                active_langs = {"ar"}
            elif mode == "it_only":
                active_langs = {"it"}
            elif style_options.highlight_target == "both":
                active_langs = {"ar", "it"}
            else:
                active_langs = {"ar"}

            for lang_key in ("ar", "it"):
                if lang_key not in active_langs:
                    continue
                words = cue.arabic_words if lang_key == "ar" else cue.italian_words
                intervals = cls._word_intervals_for_line(cue, words, lang_key == "ar")
                if not intervals:
                    continue
                # Build lookup: original word_index -> (x0, y0, x1, y1)
                word_rects: dict[int, tuple[float, float, float, float]] = {}
                for r_lang, measured, baseline_y in row_positions:
                    if r_lang != lang_key:
                        continue
                    line_left = center_x - measured.total_width / 2.0
                    y0 = baseline_y - measured.ink_top_px - pad_y - outline_pad
                    y1 = baseline_y + measured.ink_bottom_px + pad_y + outline_pad
                    visual_order = sorted(
                        range(len(measured.word_indices)),
                        key=lambda idx: measured.word_ink_spans[idx][0],
                    )
                    for pos_in_row, local_i in enumerate(visual_order):
                        orig_idx = measured.word_indices[local_i]
                        ix0, ix1 = measured.word_ink_spans[local_i]
                        if ix1 <= ix0:
                            continue
                        left_limit = pad_x
                        right_limit = pad_x
                        if pos_in_row > 0:
                            prev_local = visual_order[pos_in_row - 1]
                            gap_left = ix0 - measured.word_ink_spans[prev_local][1]
                            left_limit = min(pad_x, max(2.0, gap_left - outline_pad - 1.5))
                        if pos_in_row + 1 < len(visual_order):
                            next_local = visual_order[pos_in_row + 1]
                            gap_right = measured.word_ink_spans[next_local][0] - ix1
                            right_limit = min(pad_x, max(2.0, gap_right - outline_pad - 1.5))
                        eff_pad_x = min(left_limit, right_limit)
                        word_rects[orig_idx] = (
                            line_left + ix0 - eff_pad_x,
                            y0,
                            line_left + ix1 + eff_pad_x,
                            y1,
                        )
                for word_idx, w_start, w_end in intervals:
                    rect = word_rects.get(word_idx)
                    if rect is None:
                        continue
                    cls._append_box_event(
                        lines,
                        w_start,
                        w_end,
                        rect[0],
                        rect[1],
                        rect[2],
                        rect[3],
                        radius,
                        style_options.box_color,
                        style_options.box_opacity,
                    )

    @classmethod
    def _append_dialogue(
        cls,
        lines: list[str],
        start: float,
        end: float,
        cue: SubtitleCue,
        style_options: SubtitleStyleOptions,
        highlighted_arabic: set[int] | None = None,
        highlighted_italian: set[int] | None = None,
        layer: int = 0,
    ) -> None:
        highlighted_arabic = highlighted_arabic or set()
        highlighted_italian = highlighted_italian or set()
        primary_colour = cls._ass_color(style_options.text_color)
        highlight_colour = cls._ass_color(style_options.highlight_color)
        italian_line = " ".join(
            cls._format_ass_word(
                word,
                index in highlighted_italian,
                primary_colour,
                highlight_colour,
            )
            for index, word in enumerate(cue.italian_words)
        )
        arabic_indices = (
            reversed(range(len(cue.arabic_words)))
            if highlighted_arabic
            else range(len(cue.arabic_words))
        )
        arabic_words = " ".join(
            cls._format_ass_word(
                cue.arabic_words[index],
                index in highlighted_arabic,
                primary_colour,
                highlight_colour,
            )
            for index in arabic_indices
        )
        arabic_line = f"\u202b{arabic_words}\u202c"
        mode = style_options.language_mode
        if mode == "ar_only":
            style_name = "Arabic"
            text = arabic_line
        elif mode == "it_only":
            style_name = "Italian"
            text = italian_line
        elif mode == "both_ar_top":
            style_name = "Arabic"
            text = f"{arabic_line}\\N{{\\rItalian}}{italian_line}"
        else:
            style_name = "Italian"
            text = f"{italian_line}\\N{{\\rArabic}}{arabic_line}"
        lines.append(
            f"Dialogue: {layer},{cls._ass_time(start)},{cls._ass_time(end)},"
            f"{style_name},,0,0,0,,{text}"
        )

    @classmethod
    def _format_ass_word(
        cls,
        word: str,
        highlighted: bool,
        primary_colour: str,
        highlight_colour: str,
    ) -> str:
        escaped_word = cls._ass_escape(word)
        if not highlighted:
            return escaped_word
        return f"{{\\1c{highlight_colour}}}{escaped_word}{{\\1c{primary_colour}}}"

    @staticmethod
    def _ass_color(value: str, alpha: int = 0) -> str:
        red, green, blue = (int(value[index:index + 2], 16) for index in (1, 3, 5))
        return f"&H{max(0, min(255, alpha)):02X}{blue:02X}{green:02X}{red:02X}&"

    @staticmethod
    def _ass_color_bgr(value: str) -> str:
        red, green, blue = (int(value[index:index + 2], 16) for index in (1, 3, 5))
        return f"&H{blue:02X}{green:02X}{red:02X}&"

    @staticmethod
    def _ass_alpha(opacity: int) -> str:
        alpha = round((100 - max(0, min(100, opacity))) * 255 / 100)
        return f"&H{alpha:02X}&"

    @staticmethod
    def _words_by_segment(
        words: list[dict[str, Any]],
        segments: list[Any],
    ) -> dict[str, list[dict[str, Any]]]:
        result: dict[str, list[dict[str, Any]]] = {}
        for segment in segments:
            matching = []
            for word in words:
                try:
                    start = float(word.get("start"))
                    end = float(word.get("end"))
                except (TypeError, ValueError):
                    continue
                if math.isfinite(start) and math.isfinite(end) and end >= segment.start and start <= segment.end:
                    matching.append(word)
            result[segment.id] = matching
        return result

    @staticmethod
    def _plain_text(value: str) -> str:
        return "\n".join(" ".join(line.split()) for line in value.splitlines()).strip()

    @staticmethod
    def _ass_escape(value: str) -> str:
        return (
            _ASS_TIME.sub(" ", value)
            .replace("\\", "\\\\")
            .replace("{", "\\{")
            .replace("}", "\\}")
        )

    @staticmethod
    def _time(value: float, decimal_separator: str) -> str:
        milliseconds = max(0, round(value * 1000))
        hours, remainder = divmod(milliseconds, 3_600_000)
        minutes, remainder = divmod(remainder, 60_000)
        seconds, millis = divmod(remainder, 1000)
        return f"{hours:02}:{minutes:02}:{seconds:02}{decimal_separator}{millis:03}"

    @staticmethod
    def _ass_time(value: float) -> str:
        centiseconds = max(0, round(value * 100))
        hours, remainder = divmod(centiseconds, 360_000)
        minutes, remainder = divmod(remainder, 6_000)
        seconds, fraction = divmod(remainder, 100)
        return f"{hours}:{minutes:02}:{seconds:02}.{fraction:02}"

    @staticmethod
    def _escape_filter_path(path: Path) -> str:
        value = path.resolve().as_posix()
        return (
            value.replace("\\", "\\\\")
            .replace(":", "\\:")
            .replace("'", "\\'")
            .replace(",", "\\,")
            .replace("[", "\\[")
            .replace("]", "\\]")
        )
