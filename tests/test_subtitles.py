from __future__ import annotations

import asyncio
import hashlib
import json
import re
import shutil
import tempfile
import subprocess
import unittest
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4
from unittest.mock import patch

from pydantic import ValidationError

from backend import api
from backend.models import (
    SourceMedia,
    SubtitleGenerationRequest,
    SubtitleStyleOptions,
    TranslationApprovals,
    TranslationDocument,
    TranslationMetadata,
    TranslationSegment,
    VideoRenderRequest,
)
from backend.project_manager import ProjectManager
from backend.services.llm_translation_service import TranslationApprovalError
from backend.services.groq_service import GroqTranscriptionService
from backend.services.metadata_service import resolve_ffmpeg
from backend.services.render_service import RenderService
from backend.services.subtitle_service import ROOT_DIR, SubtitleService


async def _asgi_response(
    method: str,
    path: str,
    payload: dict | None,
) -> tuple[int, bytes]:
    body = json.dumps(payload).encode("utf-8") if payload is not None else b""
    request_messages = [{"type": "http.request", "body": body, "more_body": False}]
    response_messages: list[dict] = []

    async def receive() -> dict:
        if request_messages:
            return request_messages.pop(0)
        return {"type": "http.disconnect"}

    async def send(message: dict) -> None:
        response_messages.append(message)

    await api.app(
        {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"host", b"clipflow.test"),
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("ascii")),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8765),
        },
        receive,
        send,
    )
    status_code = next(
        message["status"]
        for message in response_messages
        if message["type"] == "http.response.start"
    )
    response_body = b"".join(
        message.get("body", b"")
        for message in response_messages
        if message["type"] == "http.response.body"
    )
    return status_code, response_body


async def _asgi_request(method: str, path: str, payload: dict | None) -> int:
    status_code, _ = await _asgi_response(method, path, payload)
    return status_code


class FakeTranslationService:
    def __init__(self, translation: TranslationDocument, ready: bool = True) -> None:
        self.translation = translation
        self.ready = ready

    def require_render_approvals(self, project_id: object, source_media_id: object) -> None:
        if not self.ready:
            raise TranslationApprovalError("Operazione bloccata: approva prima i contenuti.")

    def get_translation(self, project_id: object, source_media_id: object) -> TranslationDocument:
        return self.translation


class SubtitleServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.projects_directory = self.root / "Projects"
        self.manager = ProjectManager(self.projects_directory, self.root / "clipflow.db")
        self.project = self.manager.create_project("Subtitle test")
        source_path = self.manager.source_directory_for(self.project.id) / "clip.mp4"
        ffmpeg_path = resolve_ffmpeg()
        generated_video = subprocess.run(
            [
                str(ffmpeg_path),
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=0x40b060:s=640x360:r=25:d=10",
                "-an",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-y",
                str(source_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if generated_video.returncode != 0:
            self.fail(f"Impossibile creare il video di test FFmpeg: {generated_video.stderr}")
        now = datetime.now(timezone.utc)
        self.media = SourceMedia(
            id=uuid4(),
            filename="clip.mp4",
            stored_path="source/clip.mp4",
            sha256=hashlib.sha256(source_path.read_bytes()).hexdigest(),
            size_bytes=source_path.stat().st_size,
            imported_at=now,
            duration_seconds=10,
            width=640,
            height=360,
            fps=25,
            video_codec="h264",
            audio_codec="aac",
            format_name="mp4",
        )
        self.manager.register_source_media(self.project.id, self.media)
        project_directory = self.manager.project_directory_for(self.project.id)
        self.transcript_path = (
            project_directory / "transcripts" / str(self.media.id) / "original.json"
        )
        self.transcript_path.parent.mkdir(parents=True, exist_ok=True)
        self.transcript_path.write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "source_media_id": str(self.media.id),
                    "model": "whisper-large-v3-turbo",
                    "language": "ar",
                    "detected_language": "ar",
                    "duration_seconds": 10,
                    "status": "completed",
                    "error": None,
                    "chunks": [],
                    "segments": [
                        {"id": "seg-1", "start": 1, "end": 3, "text": "السلام عليكم"}
                    ],
                    "words": [
                        {"id": "word-1", "start": 1, "end": 2, "word": "السلام"},
                        {"id": "word-2", "start": 1.9, "end": 3, "word": "عليكم"},
                    ],
                    "text": "السلام عليكم",
                    "updated_at": now.isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.transcript_service = GroqTranscriptionService(self.manager)
        self.translation = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint="a" * 64,
            model="gpt-oss-120b", provider="groq", models_used=["groq:openai/gpt-oss-120b"],
            metadata=TranslationMetadata(
                title="Titolo di prova",
                description="Descrizione di prova",
                tags=["prova"],
            ),
            segments=[
                TranslationSegment(
                    id="seg-1",
                    start=1,
                    end=3,
                    it="Ciao, come stai?",
                    ar="السلام عليكم؟",
                )
            ],
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            updated_at=now,
        )
        self.translation_service = FakeTranslationService(self.translation)
        self.service = SubtitleService(
            self.manager,
            self.transcript_service,
            self.translation_service,  # type: ignore[arg-type]
            resolve_ffmpeg(),
        )

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_generates_srt_vtt_ass_preview_and_word_karaoke(self) -> None:
        original_before = self.transcript_path.read_bytes()
        result = self.service.generate(
            self.project.id,
            self.media.id,
            preset="large",
            karaoke=True,
        )
        output_directory = (
            self.manager.project_directory_for(self.project.id)
            / "subtitles"
            / str(self.media.id)
        )
        srt = (output_directory / "captions.srt").read_text(encoding="utf-8-sig")
        vtt = (output_directory / "captions.vtt").read_text(encoding="utf-8-sig")
        ass = (output_directory / "captions.ass").read_text(encoding="utf-8")
        preview = output_directory / "preview.png"

        self.assertIn("00:00:01,000 --> 00:00:03,000", srt)
        self.assertIn("Ciao, come stai?\nالسلام عليكم؟", srt)
        self.assertTrue(vtt.startswith("WEBVTT"))
        self.assertIn("00:00:01.000 --> 00:00:03.000", vtt)
        self.assertIn("السلام", ass)
        self.assertIn("عليكم؟", ass)
        self.assertIn("\u202b", ass)
        self.assertIn("\u202c", ass)
        self.assertIn("\\1c&H", ass)
        self.assertEqual(ass.count("Dialogue: "), 2)
        self.assertTrue(preview.is_file())
        self.assertGreater(preview.stat().st_size, 1000)
        self.assertEqual(set(result["downloads"]), {"srt", "vtt", "ass"})
        self.assertTrue(result["preview_url"].endswith("/subtitles/preview"))
        self.assertEqual(result["preview_timestamp_seconds"], 2)
        self.assertEqual(self.transcript_path.read_bytes(), original_before)
        with patch.object(api, "subtitle_service", self.service), patch.object(
            api,
            "llm_translation_service",
            self.translation_service,
        ):
            output_statuses = [
                asyncio.run(_asgi_request("GET", url, None))
                for url in [
                    *result["downloads"].values(),
                    result["preview_url"],
                ]
            ]
        self.assertEqual(output_statuses, [200, 200, 200, 200])

    def test_word_cues_repair_overlaps_and_inversions_without_reordering(self) -> None:
        cues = SubtitleService.sanitize_word_cues(
            [
                {"word": "uno", "start": 0.1, "end": 1.0},
                {"word": "due", "start": 0.5, "end": 0.8},
                {"word": "tre", "start": 1.2, "end": 1.8},
            ],
            0,
            2,
        )

        self.assertEqual([cue.text for cue in cues], ["uno", "due", "tre"])
        self.assertTrue(all(cue.start <= cue.end for cue in cues))
        self.assertTrue(all(left.end <= right.start for left, right in zip(cues, cues[1:])))

    def test_ass_uses_wrapping_and_play_resolution_for_vertical_render(self) -> None:
        style = SubtitleStyleOptions(
            font_family="Cairo",
            arabic_font_size=60,
            italian_font_size=48,
        )
        ass = SubtitleService._to_ass(
            SubtitleService.build_subtitle_cues(
                self.translation.segments,
                {},
                style,
            ),
            style,
            play_resolution=(1080, 1920),
        )

        self.assertIn("WrapStyle: 0", ass)
        self.assertIn("PlayResX: 1080", ass)
        self.assertIn("PlayResY: 1920", ass)
        self.assertIn("Cairo,60,", ass)
        self.assertNotIn("\\q2", ass)
        self.assertNotIn("\\h", ass)
        self.assertIn("\\N", ass)
        self.assertIn("\u202b", ass)
        self.assertIn("\u202c", ass)
        self.assertIn("السلام", ass)
        self.assertIn("عليكم؟", ass)
        self.assertLess(ass.index("السلام"), ass.index("عليكم؟"))

    def test_alignment_preserves_matching_whisper_times_and_interpolates_added_words(self) -> None:
        original_words = [
            {"word": "السَّلَامُ،", "start": 1.0, "end": 1.3},
            {"word": "عليكم", "start": 1.3, "end": 1.6},
            {"word": "يا", "start": 1.6, "end": 1.9},
            {"word": "صديقي", "start": 1.9, "end": 2.2},
        ]

        aligned = SubtitleService.align_word_cues(
            "السلام عليكم يا صديقي جداً",
            original_words,
            1.0,
            2.5,
        )

        self.assertEqual([cue.text for cue in aligned], ["السلام", "عليكم", "يا", "صديقي", "جداً"])
        self.assertEqual(
            [(cue.start, cue.end) for cue in aligned[:4]],
            [(1.0, 1.3), (1.3, 1.6), (1.6, 1.9), (1.9, 2.2)],
        )
        self.assertAlmostEqual(aligned[4].start, 2.2)
        self.assertAlmostEqual(aligned[4].end, 2.5)

    def test_max_words_per_cue_chunks_with_increasing_whisper_timestamps(self) -> None:
        segment = TranslationSegment(
            id="seg-words",
            start=1,
            end=5,
            it="uno due tre quattro cinque sei sette",
            ar="واحد اثنان ثلاثة أربعة خمسة ستة سبعة",
        )
        words = [
            {"word": word, "start": 1 + index * 0.5, "end": 1.4 + index * 0.5}
            for index, word in enumerate(segment.ar.split())
        ]
        style = SubtitleStyleOptions(max_words_per_cue=3)

        cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, style)

        self.assertEqual([len(cue.arabic_words) for cue in cues], [3, 3, 1])
        self.assertTrue(all(left.end <= right.start for left, right in zip(cues, cues[1:])))
        self.assertEqual([cue.start for cue in cues], [1, 2.5, 4])
        self.assertEqual(
            [" ".join(cue.italian_words) for cue in cues],
            ["uno due", "tre quattro cinque", "sei sette"],
        )

    def test_active_word_ass_keeps_rtl_embedding_and_space_wrapping(self) -> None:
        segment = TranslationSegment(
            id="seg-active",
            start=1,
            end=3,
            it="Uno due tre quattro",
            ar="واحد اثنان ثلاثة أربعة",
        )
        words = [
            {"word": word, "start": 1 + index * 0.5, "end": 1.5 + index * 0.5}
            for index, word in enumerate(segment.ar.split())
        ]
        style = SubtitleStyleOptions(
            max_words_per_cue=3,
            highlight_mode="active_word",
            highlight_target="both",
            highlight_color="#FF0000",
        )
        cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, style)

        ass = SubtitleService._to_ass(cues, style, (1080, 1920))

        self.assertIn("\u202b", ass)
        self.assertIn("\u202c", ass)
        self.assertNotIn("\\h", ass)
        self.assertNotIn("\\q2", ass)
        self.assertIn("\\1c&H000000FF&", ass)
        self.assertEqual(ass.count("Dialogue: "), 4)

    def test_reels_type_highlight_reveals_and_highlights_prefix_per_chunk(self) -> None:
        segment = TranslationSegment(
            id="seg-reels",
            start=1,
            end=4,
            it="uno due tre quattro",
            ar="أهلاً، كيف حالك؟ نعم!",
        )
        words = [
            {"word": word, "start": 1 + index * 0.5, "end": 1.4 + index * 0.5}
            for index, word in enumerate(segment.ar.split())
        ]
        style = SubtitleStyleOptions(
            max_words_per_cue=3,
            highlight_mode="reels_type_highlight",
            highlight_target="ar",
            highlight_color="#FFE600",
        )
        cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, style)
        ass = SubtitleService._to_ass(cues, style, (1080, 1920))
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue: ")]
        highlight_tag = f"\\1c{SubtitleService._ass_color('#FFE600')}"

        self.assertEqual(len(dialogues), 4)
        self.assertEqual(
            [line.count(highlight_tag) for line in dialogues],
            [1, 2, 3, 1],
        )
        self.assertNotIn("كيف", dialogues[0])
        self.assertIn("كيف", dialogues[1])
        self.assertIn("حالك؟", dialogues[2])
        self.assertNotIn("حالك؟", dialogues[1])
        self.assertNotIn("نعم!", dialogues[2])

    def test_reels_type_active_highlights_only_last_word_without_internal_style_resets(self) -> None:
        segment = TranslationSegment(
            id="seg-reels-active",
            start=1,
            end=3,
            it="Ciao a tutti",
            ar="السلام عليكم يا",
        )
        words = [
            {"word": word, "start": 1 + index * 0.5, "end": 1.4 + index * 0.5}
            for index, word in enumerate(segment.ar.split())
        ]
        style = SubtitleStyleOptions(
            max_words_per_cue=3,
            highlight_mode="reels_type_active",
            highlight_target="ar",
            highlight_color="#FFE600",
        )
        cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, style)
        ass = SubtitleService._to_ass(cues, style, (1080, 1920))
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue: ")]
        highlight_tag = f"\\1c{SubtitleService._ass_color('#FFE600')}"

        self.assertEqual(len(dialogues), 3)
        self.assertNotIn("عليكم", dialogues[0])
        self.assertIn("عليكم", dialogues[1])
        self.assertIn("يا", dialogues[2])
        for dialogue in dialogues:
            self.assertEqual(dialogue.count(highlight_tag), 1)
            payload = dialogue.rsplit(",,", 1)[1]
            arabic_line = payload.split("\\N", 1)[1]
            self.assertEqual(arabic_line.count("\u202b"), 1)
            self.assertEqual(arabic_line.count("\u202c"), 1)
            embedded_line = arabic_line.split("\u202b", 1)[1].split("\u202c", 1)[0]
            self.assertNotIn("{\\r", embedded_line)
            self.assertNotIn("\\fs", embedded_line)
            self.assertNotIn("\\b", embedded_line)
            self.assertNotIn("\u202b", embedded_line)
            self.assertNotIn("\u202c", embedded_line)
            self.assertNotIn("\u200f", embedded_line)
            self.assertNotIn("\u2067", embedded_line)
            self.assertNotIn("\u2069", embedded_line)

    def test_strip_punctuation_changes_ass_only_and_keeps_attached_questions_and_exclamations(self) -> None:
        segment = TranslationSegment(
            id="seg-punctuation",
            start=1,
            end=4,
            it="Ciao , come: va... oggi!",
            ar="السلام ، عليكم... يا؟ نعم!",
        )
        style = SubtitleStyleOptions(strip_punctuation=True)
        cues = SubtitleService.build_subtitle_cues([segment], {}, style)
        ass = SubtitleService._to_ass(cues, style, (1280, 720))
        dialogue_text = "\n".join(
            line.rsplit(",,", 1)[1]
            for line in ass.splitlines()
            if line.startswith("Dialogue: ")
        )
        srt = SubtitleService._to_srt(cues, style.language_mode)

        self.assertFalse(any(mark in dialogue_text for mark in ",،.;؛:…"))
        self.assertIn("oggi!", dialogue_text)
        self.assertIn("يا؟", dialogue_text)
        self.assertIn("Ciao , come: va... oggi!", srt)
        self.assertIn("السلام ، عليكم... يا؟ نعم!", srt)

    def test_fonts_endpoint_returns_families_read_from_local_fonts(self) -> None:
        with patch.object(api, "subtitle_service", self.service):
            status_code, body = asyncio.run(_asgi_response("GET", "/api/fonts", None))

        self.assertEqual(status_code, 200)
        fonts = json.loads(body)
        self.assertTrue(any(font["family"] == "Cairo" for font in fonts))

    def test_reels_style_options_are_forwarded_to_real_video_preview(self) -> None:
        arabic_words = ["السلام،", "عليكم...", "يا", "صديقي", "اليوم؟"]
        self.translation.segments = [
            TranslationSegment(
                id="seg-1",
                start=1,
                end=3,
                it="Ciao, a tutti: ci vediamo... oggi!",
                ar=" ".join(arabic_words),
            )
        ]
        original_document = json.loads(self.transcript_path.read_text(encoding="utf-8"))
        original_document["words"] = [
            {
                "id": f"word-{index + 1}",
                "start": 1 + index * 0.35,
                "end": 1.3 + index * 0.35,
                "word": word,
            }
            for index, word in enumerate(arabic_words)
        ]
        self.transcript_path.write_text(
            json.dumps(original_document, ensure_ascii=False),
            encoding="utf-8",
        )
        style = SubtitleStyleOptions(
            font_family="Cairo",
            arabic_font_size=88,
            italian_font_size=64,
            max_words_per_cue=3,
            bold=True,
            highlight_color="#FFE600",
            outline_color="#000000",
            outline_width=4,
            background_enabled=False,
            highlight_mode="reels_type_highlight",
            strip_punctuation=True,
        )
        request = VideoRenderRequest(
            source_media_id=self.media.id,
            aspect_ratio="9:16",
            style_options=style,
            preview_at_seconds=2.6,
        )

        with patch.object(
            self.service,
            "write_render_ass",
            wraps=self.service.write_render_ass,
        ) as write_ass:
            render_service = RenderService(
                self.manager,
                self.transcript_service,
                self.service,
                ffmpeg_path=resolve_ffmpeg(),
                render_cache_dir=ROOT_DIR / "data" / "temp" / "render_cache",
            )
            preview = render_service.render_preview(self.project.id, request)
            ass_text = write_ass.call_args.args[2].read_text(encoding="utf-8")
            preview_copy = ROOT_DIR / "data" / "temp" / "previews" / "subtitle-config-active-word.png"
            preview_copy.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(preview, preview_copy)
            render_service.cleanup_preview(preview)

        self.assertEqual(write_ass.call_args.args[3], style)
        self.assertEqual(write_ass.call_args.args[4], (1080, 1920))
        self.assertIn("\u202b", ass_text)
        self.assertIn("\u202c", ass_text)
        self.assertIn("اليوم؟", ass_text)
        dialogue_text = "\n".join(
            line.rsplit(",,", 1)[1]
            for line in ass_text.splitlines()
            if line.startswith("Dialogue: ")
        )
        self.assertFalse(any(mark in dialogue_text for mark in ",،.;؛:…"))
        self.assertIn("oggi!", dialogue_text)
        self.assertIn("\\1c&H0000E6FF&", ass_text)
        self.assertTrue(preview_copy.is_file())
        self.assertGreater(preview_copy.stat().st_size, 1000)

    def test_generation_endpoint_returns_http_409_when_approvals_are_missing(self) -> None:
        self.translation_service.ready = False
        path = (
            f"/api/projects/{self.project.id}/source-media/{self.media.id}/subtitles"
        )
        with patch.object(api, "subtitle_service", self.service):
            status_code = asyncio.run(
                _asgi_request(
                    "POST",
                    path,
                    SubtitleGenerationRequest(
                        preset="classic",
                        karaoke=False,
                    ).model_dump(),
                )
            )

        self.assertEqual(status_code, 409)

    def test_existing_subtitle_downloads_are_blocked_after_approval_revocation(self) -> None:
        result = self.service.generate(self.project.id, self.media.id)
        self.translation_service.ready = False

        with patch.object(api, "subtitle_service", self.service), patch.object(
            api,
            "llm_translation_service",
            self.translation_service,
        ):
            status_code = asyncio.run(
                _asgi_request("GET", result["downloads"]["srt"], None)
            )

        self.assertEqual(status_code, 409)

    def test_ffmpeg_renders_cairo_preview_cases_including_rtl_and_punctuation(self) -> None:
        output_directory = ROOT_DIR / "data" / "temp" / "previews"
        previews = self.service.render_sample_previews(output_directory)

        self.assertEqual(
            {path.name for path in previews},
            {
                "subtitle-italiano.png",
                "subtitle-arabo.png",
                "subtitle-misto.png",
                "subtitle-numeri.png",
                "subtitle-punteggiatura.png",
            },
        )
        for preview in previews:
            self.assertTrue(preview.is_file())
            self.assertGreater(preview.stat().st_size, 1000)
            self.assertEqual(preview.read_bytes()[:8], b"\x89PNG\r\n\x1a\n")

    def test_subtitle_style_options_validates_box_and_shadow_fields(self) -> None:
        style = SubtitleStyleOptions(
            box_mode="full_plus_word",
            box_color="#b061ff",
            box_line_color="#14141a",
            box_opacity=95,
            box_padding_x=12,
            box_padding_y=6,
            box_radius=14,
            shadow_opacity=70,
            shadow_distance=3.5,
        )
        self.assertEqual(style.box_mode, "full_plus_word")
        self.assertEqual(style.box_color, "#B061FF")
        self.assertEqual(style.box_line_color, "#14141A")
        self.assertEqual(style.box_opacity, 95)
        self.assertEqual(style.box_padding_x, 12)
        self.assertEqual(style.box_padding_y, 6)
        self.assertEqual(style.box_radius, 14)
        self.assertEqual(style.shadow_opacity, 70)
        self.assertEqual(style.shadow_distance, 3.5)

        for invalid_kwargs in (
            {"box_mode": "invalid"},
            {"box_color": "purple"},
            {"box_line_color": "#12345"},
            {"box_opacity": 101},
            {"box_padding_x": 41},
            {"box_padding_y": 31},
            {"box_radius": 31},
            {"shadow_opacity": -1},
            {"shadow_distance": 13},
        ):
            with self.assertRaises(ValidationError):
                SubtitleStyleOptions(**invalid_kwargs)

    def test_reels_box_preset_sets_expected_word_pill_defaults(self) -> None:
        style = SubtitleService.preset_style_options("reels_box")
        self.assertEqual(style.box_mode, "per_word")
        self.assertEqual(style.box_color, "#B061FF")
        self.assertEqual(style.text_color, "#FFFFFF")
        self.assertTrue(style.bold)
        self.assertTrue(style.strip_punctuation)
        self.assertEqual(style.highlight_mode, "none")
        self.assertEqual(style.max_words_per_cue, 3)

    @staticmethod
    def _extract_box_bounds(dialogue_line: str) -> tuple[int, int, int, int]:
        drawing = dialogue_line.split("\\p1}", 1)[1].split("{\\p0}", 1)[0]
        coords = [int(value) for value in re.findall(r"-?\d+", drawing)]
        xs = coords[0::2]
        ys = coords[1::2]
        return min(xs), min(ys), max(xs), max(ys)

    def test_box_mode_per_word_ltr_and_rtl_coordinates_and_two_layer_ass(self) -> None:
        segment = TranslationSegment(
            id="seg-pill",
            start=0.0,
            end=3.0,
            it="oggi vi dico",
            ar="تعالوا النهاردة بقى",
        )
        words = [
            {"word": "تعالوا", "start": 0.0, "end": 1.0},
            {"word": "النهاردة", "start": 1.0, "end": 2.0},
            {"word": "بقى", "start": 2.0, "end": 3.0},
        ]

        # Italian LTR: word 0 X < word 1 X < word 2 X
        it_style = SubtitleService.preset_style_options("reels_box").model_copy(
            update={"language_mode": "it_only", "italian_font_size": 68}
        )
        it_cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, it_style)
        it_ass = SubtitleService._to_ass(it_cues, it_style, (1280, 720))
        it_layer0 = [line for line in it_ass.splitlines() if line.startswith("Dialogue: 0,")]
        it_layer1 = [line for line in it_ass.splitlines() if line.startswith("Dialogue: 1,")]

        self.assertEqual(len(it_layer0), 3)
        self.assertEqual(len(it_layer1), 1)
        self.assertIn("WrapStyle: 0", it_ass)
        self.assertNotIn("\\q2", it_ass)
        self.assertNotIn("\\h", it_ass)
        self.assertIn("\\1c&HFF61B0&", it_layer0[0])
        self.assertIn("\\p1}", it_layer0[0])
        self.assertIn("{\\p0}", it_layer0[0])
        self.assertIn("Style: Italian,", it_ass)
        # Ensure BorderStyle=1 (not 3) for text styles when box_mode is active
        italian_style_line = next(
            line for line in it_ass.splitlines() if line.startswith("Style: Italian,")
        )
        self.assertEqual(italian_style_line.split(",")[15], "1")
        it_centers = [
            (bounds[0] + bounds[2]) / 2
            for bounds in (self._extract_box_bounds(line) for line in it_layer0)
        ]
        self.assertLess(it_centers[0], it_centers[1])
        self.assertLess(it_centers[1], it_centers[2])

        # Arabic RTL: word 0 (rightmost) X > word 1 (middle) X > word 2 (leftmost) X
        ar_style = SubtitleService.preset_style_options("reels_box").model_copy(
            update={"language_mode": "ar_only", "arabic_font_size": 68}
        )
        ar_cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, ar_style)
        ar_ass = SubtitleService._to_ass(ar_cues, ar_style, (1280, 720))
        ar_layer0 = [line for line in ar_ass.splitlines() if line.startswith("Dialogue: 0,")]
        ar_layer1 = [line for line in ar_ass.splitlines() if line.startswith("Dialogue: 1,")]

        self.assertEqual(len(ar_layer0), 3)
        self.assertEqual(len(ar_layer1), 1)
        payload = ar_layer1[0].rsplit(",,", 1)[1]
        self.assertEqual(payload.count("\u202b"), 1)
        self.assertEqual(payload.count("\u202c"), 1)
        embedded = payload.split("\u202b", 1)[1].split("\u202c", 1)[0]
        self.assertNotIn("{\\r", embedded)
        self.assertNotIn("\u200f", embedded)
        ar_centers = [
            (bounds[0] + bounds[2]) / 2
            for bounds in (self._extract_box_bounds(line) for line in ar_layer0)
        ]
        self.assertGreater(ar_centers[0], ar_centers[1])
        self.assertGreater(ar_centers[1], ar_centers[2])

    def test_box_mode_full_line_and_full_plus_word_emit_layer0_vector_boxes(self) -> None:
        segment = TranslationSegment(
            id="seg-boxes",
            start=1.0,
            end=4.0,
            it="oggi vi dico",
            ar="تعالوا النهاردة بقى",
        )
        words = [
            {"word": "تعالوا", "start": 1.0, "end": 2.0},
            {"word": "النهاردة", "start": 2.0, "end": 3.0},
            {"word": "بقى", "start": 3.0, "end": 4.0},
        ]

        full_style = SubtitleStyleOptions(
            language_mode="ar_only",
            box_mode="full_line",
            box_color="#B061FF",
            box_opacity=90,
        )
        full_cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, full_style)
        full_ass = SubtitleService._to_ass(full_cues, full_style, (1280, 720))
        full_layer0 = [line for line in full_ass.splitlines() if line.startswith("Dialogue: 0,")]
        full_layer1 = [line for line in full_ass.splitlines() if line.startswith("Dialogue: 1,")]
        self.assertEqual(len(full_layer0), 1)
        self.assertEqual(len(full_layer1), 1)
        self.assertIn("\\1c&HFF61B0&", full_layer0[0])
        self.assertIn("\\p1}", full_layer0[0])

        combo_style = SubtitleStyleOptions(
            language_mode="ar_only",
            box_mode="full_plus_word",
            box_color="#B061FF",
            box_line_color="#14141A",
            box_opacity=100,
        )
        combo_cues = SubtitleService.build_subtitle_cues([segment], {segment.id: words}, combo_style)
        combo_ass = SubtitleService._to_ass(combo_cues, combo_style, (1280, 720))
        combo_layer0 = [line for line in combo_ass.splitlines() if line.startswith("Dialogue: 0,")]
        combo_layer1 = [line for line in combo_ass.splitlines() if line.startswith("Dialogue: 1,")]
        # 1 full-line background bar first + 3 per-word pills after it
        self.assertEqual(len(combo_layer0), 4)
        self.assertEqual(len(combo_layer1), 1)
        self.assertIn("\\1c&H1A1414&", combo_layer0[0])
        for word_pill in combo_layer0[1:]:
            self.assertIn("\\1c&HFF61B0&", word_pill)
            self.assertIn("\\p1}", word_pill)


if __name__ == "__main__":
    unittest.main()
