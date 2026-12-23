import asyncio
import hashlib
import io
import json
import threading
import tempfile
import time
import urllib.error
import unittest
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

from backend import api

from backend.models import (
    EditableTranslationSegment,
    SaveTranslationRequest,
    SourceMedia,
    TranslationApprovals,
    TranslationDocument,
    TranslationMetadata,
    TranslationSegment,
    SyncArabicSegmentRequest,
)
from backend.project_manager import ProjectManager
from backend.services.llm_translation_service import (
    LLMCompletion,
    LLMConfigurationError,
    OpenAICompatibleClient,
    LLMRequestError,
    LLMResponseValidationError,
    LLMTranslationError,
    LLMTranslationService,
    ProviderModel,
)
from backend.services.groq_service import GroqTranscriptionService


def asgi_request(method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    async def execute() -> tuple[int, dict]:
        body = json.dumps(payload).encode("utf-8") if payload is not None else b""
        request_messages = [{
            "type": "http.request",
            "body": body,
            "more_body": False,
        }]
        response_messages = []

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
        return status_code, json.loads(response_body)

    return asyncio.run(execute())


class FakeHTTPResponse(io.BytesIO):
    status = 200

    def __enter__(self) -> "FakeHTTPResponse":
        return self

    def __exit__(self, exc_type: object, exc: object, traceback: object) -> None:
        self.close()


class OpenAICompatibleClientTests(unittest.TestCase):
    def test_groq_is_primary_and_uses_openai_chat_completions_headers(self) -> None:
        requests: list[urllib.request.Request] = []
        timeouts: list[float] = []

        def fake_sender(request: urllib.request.Request, timeout: float) -> FakeHTTPResponse:
            requests.append(request)
            timeouts.append(timeout)
            body = {"choices": [{"message": {"content": '{"ok": true}'}}]}
            return FakeHTTPResponse(json.dumps(body).encode("utf-8"))

        client = OpenAICompatibleClient(
            SimpleNamespace(
                groq_api_key="synthetic-groq",
                openrouter_api_key="",
                llm_translation_chain="groq:openai/gpt-oss-120b",
            ),
            request_sender=fake_sender,
        )
        completion = client.complete_json("test")

        self.assertEqual(
            completion,
            LLMCompletion('{"ok": true}', "groq", "openai/gpt-oss-120b"),
        )
        self.assertEqual(len(requests), 1)
        request = requests[0]
        self.assertEqual(request.full_url, OpenAICompatibleClient.ENDPOINTS["groq"])
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("User-agent"), "ClipFlow/1.0")
        self.assertEqual(request.get_header("Authorization"), "Bearer synthetic-groq")
        self.assertNotIn("synthetic-groq", request.full_url)
        self.assertEqual(timeouts, [30])
        request_body = json.loads(request.data)
        self.assertEqual(request_body["model"], "openai/gpt-oss-120b")
        self.assertNotIn("response_format", request_body)
        self.assertEqual(request_body["messages"][-1]["content"], "test")

    def test_falls_back_to_the_next_groq_model_after_http_429(self) -> None:
        requests: list[urllib.request.Request] = []

        def rate_limit_once(request: urllib.request.Request, timeout: float) -> FakeHTTPResponse:
            requests.append(request)
            if len(requests) == 1:
                raise urllib.error.HTTPError(
                    request.full_url, 429, "Rate limited", {}, io.BytesIO(b"{}")
                )
            return FakeHTTPResponse(
                b'{"choices":[{"message":{"content":"{\\"ok\\":true}"}}]}'
            )

        client = OpenAICompatibleClient(
            SimpleNamespace(
                groq_api_key="synthetic-groq",
                openrouter_api_key="",
                llm_translation_chain=(
                    "groq:openai/gpt-oss-120b,groq:qwen/qwen3.8-27b"
                ),
            ),
            request_sender=rate_limit_once,
        )
        result = client.complete_json("test")

        self.assertEqual(result.model, "qwen/qwen3.8-27b")
        self.assertEqual(len(requests), 2)

    def test_falls_back_from_groq_to_openrouter_and_sends_optional_headers(self) -> None:
        requests: list[urllib.request.Request] = []

        def fail_groq(request: urllib.request.Request, timeout: float) -> FakeHTTPResponse:
            requests.append(request)
            if "api.groq.com" in request.full_url:
                raise urllib.error.HTTPError(
                    request.full_url, 503, "Unavailable", {}, io.BytesIO(b"{}")
                )
            return FakeHTTPResponse(
                b'{"choices":[{"message":{"content":"{\\"ok\\":true}"}}]}'
            )

        client = OpenAICompatibleClient(
            SimpleNamespace(
                groq_api_key="synthetic-groq",
                openrouter_api_key="synthetic-openrouter",
                llm_translation_chain=(
                    "groq:openai/gpt-oss-120b,openrouter:openrouter/free"
                ),
            ),
            request_sender=fail_groq,
        )
        result = client.complete_json("test")

        self.assertEqual(result.provider, "openrouter")
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[1].get_header("Http-referer"), "http://127.0.0.1:8765")
        self.assertEqual(requests[1].get_header("X-title"), "ClipFlow")

    def test_skips_openrouter_when_its_key_is_missing(self) -> None:
        requests: list[urllib.request.Request] = []

        def fail_groq(request: urllib.request.Request, timeout: float) -> FakeHTTPResponse:
            requests.append(request)
            raise urllib.error.HTTPError(
                request.full_url, 503, "Unavailable", {}, io.BytesIO(b"{}")
            )

        client = OpenAICompatibleClient(
            SimpleNamespace(
                groq_api_key="synthetic-groq",
                openrouter_api_key="",
                llm_translation_chain=(
                    "groq:openai/gpt-oss-120b,openrouter:openrouter/free"
                ),
            ),
            request_sender=fail_groq,
        )
        with self.assertRaises(LLMRequestError):
            client.complete_json("test")

        self.assertEqual(
            client.available_targets(),
            [ProviderModel("groq", "openai/gpt-oss-120b")],
        )
        self.assertEqual(len(requests), 1)

    def test_requires_an_api_key_without_issuing_requests(self) -> None:
        client = OpenAICompatibleClient(
            SimpleNamespace(
                groq_api_key="",
                openrouter_api_key="",
                llm_translation_chain=(
                    "groq:openai/gpt-oss-120b,openrouter:openrouter/free"
                ),
            ),
            request_sender=lambda *args, **kwargs: self.fail("unexpected request"),
        )
        with self.assertRaises(LLMConfigurationError):
            client.complete_json("test")


class LLMTranslationTests(unittest.TestCase):
    MODEL = "openai/gpt-oss-120b"

    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.projects_dir = self.root / "Projects"
        self.manager = ProjectManager(self.projects_dir, self.root / "clipflow.db")
        self.project = self.manager.create_project("Traduzione mock")
        project_dir = self.projects_dir / self.project.name
        source_path = project_dir / "source" / "video.mp4"
        source_path.write_bytes(b"synthetic original video")
        self.media = SourceMedia(
            id=uuid4(),
            filename="video.mp4",
            stored_path="source/video.mp4",
            sha256=hashlib.sha256(source_path.read_bytes()).hexdigest(),
            size_bytes=source_path.stat().st_size,
            imported_at=self.project.created_at,
            duration_seconds=10,
            width=64,
            height=64,
            fps=10,
            video_codec="mpeg4",
            audio_codec="aac",
            format_name="mp4",
        )
        self.manager.register_source_media(self.project.id, self.media)
        self.original_path = (
            project_dir / "transcripts" / str(self.media.id) / "original.json"
        )
        self.original_path.parent.mkdir(parents=True, exist_ok=True)
        self.original_path.write_text(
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
                        {"id": "seg-1", "start": 1.125, "end": 2.25, "text": "السلام عليكم"},
                        {"id": "seg-2", "start": 4.5, "end": 6.75, "text": "كيف حالك؟"},
                    ],
                    "words": [],
                    "text": "السلام عليكم كيف حالك؟",
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.original_bytes = self.original_path.read_bytes()
        self.transcript_service = GroqTranscriptionService(self.manager)

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def _service(self, responses: list[str]):
        client = ScriptedLLMClient(responses)
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **options: client,
        )
        return service, client

    def _wait(self, service: LLMTranslationService, job_id: object):
        for _ in range(300):
            job = service.get_job(self.project.id, job_id)
            if job.status in {"completed", "failed"}:
                return job
            time.sleep(0.01)
        self.fail("La traduzione mock non ha raggiunto uno stato terminale.")

    @staticmethod
    def _metadata_response() -> str:
        return json.dumps({
            "title": "Saluto in arabo",
            "description": "Un breve saluto e una domanda in arabo.",
            "tags": ["arabo", "saluto"],
        })

    @staticmethod
    def _translations_response(
        values: list[dict[str, str]] | None = None,
    ) -> str:
        return json.dumps({
            "segments": values or [
                {"id": "seg-1", "it": "La pace sia con voi", "ar": "السلام عليكم"},
                {"id": "seg-2", "it": "Come stai?", "ar": "كيف حالك؟"},
            ],
        }, ensure_ascii=False)

    def test_saves_bilingual_draft_by_id_without_changing_original_timestamps(self) -> None:
        service, client = self._service([
            self._metadata_response(),
            self._translations_response(),
        ])

        started = service.start_translation(self.project.id, self.media.id)
        job = self._wait(service, started.id)

        translated_path = self.original_path.with_name("translated.json")
        saved = json.loads(translated_path.read_text(encoding="utf-8"))
        original = json.loads(self.original_bytes)
        document = service.get_translation(self.project.id, self.media.id)

        self.assertEqual(job.status, "completed")
        self.assertEqual(saved["status"], "ai_draft")
        self.assertEqual(saved["metadata"]["title"], "Saluto in arabo")
        self.assertEqual(
            [(item["id"], item["start"], item["end"]) for item in saved["segments"]],
            [(item["id"], item["start"], item["end"]) for item in original["segments"]],
        )
        self.assertEqual(document.segments[0].it, "La pace sia con voi")
        self.assertEqual(document.segments[1].ar, "كيف حالك؟")
        self.assertEqual(saved["provider"], "groq")
        self.assertEqual(saved["model"], self.MODEL)
        self.assertEqual(saved["models_used"], [f"groq:{self.MODEL}"])
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)
        self.assertNotIn('"start"', client.calls[1][1])
        self.assertNotIn('"end"', client.calls[1][1])
        self.assertNotIn("1.125", client.calls[1][1])
        self.assertIn("arabo egiziano (العامية المصرية)", client.calls[1][1])
        self.assertIn("Fusha/MSA", client.calls[1][1])

    def test_llm_settings_expose_provider_availability_but_never_api_keys(self) -> None:
        settings = SimpleNamespace(
            groq_api_key="synthetic-groq-secret",
            openrouter_api_key="",
            llm_translation_chain=f"groq:{self.MODEL},openrouter:openrouter/free",
        )
        with patch.object(api, "load_settings", return_value=settings):
            payload = api.get_llm_settings()

        self.assertEqual(payload["providers"], {"groq": True, "openrouter": False})
        self.assertEqual(payload["chain"], settings.llm_translation_chain.split(","))
        serialized = json.dumps(payload)
        self.assertNotIn("synthetic-groq-secret", serialized)
        self.assertNotIn("api_key", serialized)

    def test_initial_metadata_and_translation_requests_run_concurrently(self) -> None:
        barrier = threading.Barrier(2)
        calls: list[str] = []

        def complete_json(prompt: str) -> LLMCompletion:
            calls.append(prompt)
            barrier.wait(timeout=3)
            return LLMCompletion(
                self._metadata_response()
                if prompt.startswith("Genera metadati")
                else self._translations_response(),
                "groq",
                self.MODEL,
            )

        client = SimpleNamespace(
            supports_concurrent_requests=True,
            available_targets=lambda: [ProviderModel("groq", self.MODEL)],
            complete_json=complete_json,
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **options: client,
        )

        started = service.start_translation(self.project.id, self.media.id)
        job = self._wait(service, started.id)
        translated_path = self.original_path.with_name("translated.json")
        document = service.get_translation(self.project.id, self.media.id)

        self.assertEqual(job.status, "completed")
        self.assertEqual(len(calls), 2)
        self.assertEqual(document.metadata.title, "Saluto in arabo")
        self.assertEqual(len(document.segments), 2)
        self.assertTrue(translated_path.is_file())
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)

    def test_retries_only_missing_segments_from_saved_draft(self) -> None:
        first_segment = TranslationSegment(
            id="seg-1",
            start=1.125,
            end=2.25,
            it="La pace sia con voi",
            ar="السلام عليكم",
        )
        fingerprint = LLMTranslationService._fingerprint(
            self.transcript_service.get_transcript(self.project.id, self.media.id).segments
        )
        partial = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint=fingerprint,
            model=self.MODEL,
            metadata=TranslationMetadata(
                title="Saluto",
                description="Descrizione",
                tags=["arabo"],
            ),
            segments=[first_segment],
            failed_segment_ids=["seg-2"],
            updated_at=datetime.now(timezone.utc),
        )
        translated_path = self.original_path.with_name("translated.json")
        LLMTranslationService._write_translation(translated_path, partial)
        service, client = self._service([
            json.dumps({
                "segments": [
                    {"id": "seg-2", "it": "Come stai?", "ar": "كيف حالك؟"},
                ],
            }, ensure_ascii=False),
        ])

        started = service.start_translation(self.project.id, self.media.id)
        job = self._wait(service, started.id)

        prompt = client.calls[0][1]
        self.assertEqual(job.status, "completed")
        self.assertIn('"seg-2"', prompt)
        self.assertNotIn('"seg-1"', prompt)
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)
        self.assertEqual(fingerprint, partial.source_fingerprint)

    def test_duplicate_ids_fail_approval_and_preserve_original(self) -> None:
        duplicate_response = self._translations_response([
            {"id": "seg-1", "it": "A", "ar": "أ"},
            {"id": "seg-1", "it": "B", "ar": "ب"},
        ])
        service, _ = self._service([
            self._metadata_response(),
            duplicate_response,
            duplicate_response,
        ])

        started = service.start_translation(self.project.id, self.media.id)
        job = self._wait(service, started.id)

        translated_path = self.original_path.with_name("translated.json")
        saved = json.loads(translated_path.read_text(encoding="utf-8"))
        self.assertEqual(job.status, "failed")
        self.assertIn("ID mancanti, duplicati o non richiesti", job.error or "")
        self.assertEqual(saved["segments"], [])
        self.assertEqual(saved["failed_segment_ids"], ["seg-1", "seg-2"])
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)

    def test_missing_and_extra_ids_are_rejected_after_one_correction(self) -> None:
        for item, case in (
            ([{"id": "seg-1", "it": "A", "ar": "أ"}], "missing"),
            (
                [
                    {"id": "seg-1", "it": "A", "ar": "أ"},
                    {"id": "seg-extra", "it": "B", "ar": "ب"},
                ],
                "extra",
            ),
        ):
            with self.subTest(case=case):
                client = ScriptedLLMClient(
                    [
                        self._translations_response(item),
                        self._translations_response(item),
                    ]
                )
                service = LLMTranslationService(
                    self.manager,
                    self.transcript_service,
                    client_factory=lambda settings, **options: client,
                )

                with self.assertRaisesRegex(
                    LLMResponseValidationError,
                    "ID mancanti, duplicati o non richiesti",
                ):
                    service._generate_translations(
                        client,
                        [
                            {"id": "seg-1", "text": "السلام عليكم"},
                            {"id": "seg-2", "text": "كيف حالك؟"},
                        ],
                    )
                self.assertEqual(len(client.calls), 2)

    def test_invalid_metadata_json_gets_one_controlled_correction(self) -> None:
        service, client = self._service([
            "{not json",
            self._metadata_response(),
            self._translations_response(),
        ])

        started = service.start_translation(self.project.id, self.media.id)
        job = self._wait(service, started.id)

        self.assertEqual(job.status, "completed")
        self.assertEqual(len(client.calls), 3)
        self.assertIn("Correggila", client.calls[1][1])
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)

    def test_missing_api_keys_do_not_overwrite_original_or_create_translation(self) -> None:
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="",
                openrouter_api_key="",
                llm_translation_chain=(
                    f"groq:{self.MODEL},openrouter:openrouter/free"
                ),
            ),
        )
        with self.assertRaises(LLMConfigurationError):
            service.start_translation(self.project.id, self.media.id)
        self.assertFalse(self.original_path.with_name("translated.json").exists())
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)

    def test_llm_request_failure_keeps_original_and_a_retryable_checkpoint(self) -> None:
        client = ScriptedLLMClient(
            [LLMRequestError("Provider LLM non raggiungibile.")]
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **options: client,
        )

        started = service.start_translation(self.project.id, self.media.id)
        job = self._wait(service, started.id)

        saved = json.loads(
            self.original_path.with_name("translated.json").read_text(encoding="utf-8")
        )
        self.assertEqual(job.status, "failed")
        self.assertIn("non raggiungibile", job.error or "")
        self.assertEqual(saved["failed_segment_ids"], ["seg-1", "seg-2"])
        self.assertEqual(self.original_path.read_bytes(), self.original_bytes)

    def _write_complete_translation(self) -> Path:
        original_segments = self.transcript_service.get_transcript(
            self.project.id,
            self.media.id,
        ).segments
        document = TranslationDocument(
            source_media_id=self.media.id,
            source_fingerprint=LLMTranslationService._fingerprint(original_segments),
            model=self.MODEL,
            metadata=TranslationMetadata(
                title="Titolo iniziale",
                description="Descrizione iniziale",
                tags=["arabo", "test"],
            ),
            segments=[
                TranslationSegment(
                    id="seg-1",
                    start=1.125,
                    end=2.25,
                    it="La pace sia con voi",
                    ar="السلام عليكم؟",
                ),
                TranslationSegment(
                    id="seg-2",
                    start=4.5,
                    end=6.75,
                    it="Come stai?",
                    ar="كيف حالك؟",
                ),
            ],
            failed_segment_ids=[],
            approvals=TranslationApprovals(
                transcript="approved",
                translation="approved",
                metadata="approved",
            ),
            updated_at=datetime.now(timezone.utc),
        )
        path = self.original_path.with_name("translated.json")
        LLMTranslationService._write_translation(path, document)
        return path

    def _review_service(self) -> LLMTranslationService:
        return LLMTranslationService(self.manager, self.transcript_service)

    def test_editing_translation_invalidates_only_its_approval_and_preserves_times(self) -> None:
        translated_path = self._write_complete_translation()
        original_before = self.original_path.read_bytes()
        service = self._review_service()

        updated = service.save_translation(
            self.project.id,
            self.media.id,
            [
                EditableTranslationSegment(
                    id="seg-1",
                    it="Pace a voi",
                    ar="السلام عليكم،",
                ),
                EditableTranslationSegment(
                    id="seg-2",
                    it="Come va?",
                    ar="كيف حالك؟",
                ),
            ],
            TranslationMetadata(
                title="Titolo iniziale",
                description="Descrizione iniziale",
                tags=["arabo", "test"],
            ),
        )

        saved = json.loads(translated_path.read_text(encoding="utf-8"))
        original = json.loads(original_before)
        self.assertEqual(updated.approvals.transcript, "approved")
        self.assertEqual(updated.approvals.translation, "draft")
        self.assertEqual(updated.approvals.metadata, "approved")
        self.assertEqual(
            [(item["id"], item["start"], item["end"]) for item in saved["segments"]],
            [(item["id"], item["start"], item["end"]) for item in original["segments"]],
        )
        self.assertEqual(self.original_path.read_bytes(), original_before)
        self.assertEqual(saved["segments"][0]["ar"], "السلام عليكم،")

        metadata_updated = service.save_translation(
            self.project.id,
            self.media.id,
            [
                EditableTranslationSegment(
                    id="seg-1",
                    it="Pace a voi",
                    ar="السلام عليكم،",
                ),
                EditableTranslationSegment(
                    id="seg-2",
                    it="Come va?",
                    ar="كيف حالك؟",
                ),
            ],
            TranslationMetadata(
                title="Titolo corretto",
                description="Descrizione iniziale",
                tags=["arabo", "test"],
            ),
        )
        self.assertEqual(metadata_updated.approvals.translation, "draft")
        self.assertEqual(metadata_updated.approvals.metadata, "draft")
        self.assertEqual(metadata_updated.approvals.transcript, "approved")
        self.assertEqual(self.original_path.read_bytes(), original_before)

    def test_api_edit_persists_draft_and_blocks_render_after_translation_approval(self) -> None:
        translated_path = self._write_complete_translation()
        original_before = self.original_path.read_bytes()
        service = self._review_service()
        service.set_approval(self.project.id, self.media.id, "translation", "reviewed")
        service.set_approval(self.project.id, self.media.id, "translation", "approved")

        request = SaveTranslationRequest(
            segments=[
                EditableTranslationSegment(
                    id="seg-1",
                    it="La pace arrivi a voi",
                    ar="السلام عليكم؟",
                ),
                EditableTranslationSegment(
                    id="seg-2",
                    it="Come stai?",
                    ar="كيف حالك؟",
                ),
            ],
            metadata=TranslationMetadata(
                title="Titolo iniziale",
                description="Descrizione iniziale",
                tags=["arabo", "test"],
            ),
        )
        with patch.object(api, "llm_translation_service", service):
            status_code, response = asgi_request(
                "PUT",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/translation",
                request.model_dump(mode="json"),
            )

        saved = json.loads(translated_path.read_text(encoding="utf-8"))
        self.assertEqual(status_code, 200)
        self.assertEqual(response["approvals"]["translation"], "draft")
        self.assertEqual(saved["approvals"]["translation"], "draft")
        self.assertEqual(response["approvals"]["metadata"], "approved")
        self.assertEqual(self.original_path.read_bytes(), original_before)
        with patch.object(api, "llm_translation_service", service):
            status_code, _ = asgi_request(
                "GET",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/render-readiness",
            )
        self.assertEqual(status_code, 409)

        service.set_approval(self.project.id, self.media.id, "translation", "reviewed")
        service.set_approval(self.project.id, self.media.id, "translation", "approved")
        metadata_request = SaveTranslationRequest(
            segments=request.segments,
            metadata=TranslationMetadata(
                title="Titolo aggiornato",
                description="Descrizione iniziale",
                tags=["arabo", "test"],
            ),
        )
        with patch.object(api, "llm_translation_service", service):
            metadata_status, metadata_response = asgi_request(
                "PUT",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/translation",
                metadata_request.model_dump(mode="json"),
            )
        saved = json.loads(translated_path.read_text(encoding="utf-8"))
        self.assertEqual(metadata_status, 200)
        self.assertEqual(metadata_response["approvals"]["translation"], "approved")
        self.assertEqual(metadata_response["approvals"]["metadata"], "draft")
        self.assertEqual(saved["approvals"]["metadata"], "draft")
        with patch.object(api, "llm_translation_service", service):
            status_code, _ = asgi_request(
                "GET",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/render-readiness",
            )
        self.assertEqual(status_code, 409)

    def test_sync_arabic_from_italian_uses_only_segment_and_preserves_original_times(self) -> None:
        translated_path = self._write_complete_translation()
        service, client = self._service([
            json.dumps({"ar": "السلام عليكم يا جماعة"}, ensure_ascii=False),
        ])
        original_before = self.original_path.read_bytes()
        request = SyncArabicSegmentRequest(it="Ciao a tutti")

        with patch.object(api, "llm_translation_service", service):
            status_code, response = asgi_request(
                "POST",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/translation/segments/seg-1/sync-ar",
                request.model_dump(mode="json"),
            )

        saved = json.loads(translated_path.read_text(encoding="utf-8"))
        self.assertEqual(status_code, 200)
        self.assertEqual(response["segments"][0]["it"], "Ciao a tutti")
        self.assertEqual(response["segments"][0]["ar"], "السلام عليكم يا جماعة")
        self.assertEqual(response["approvals"]["translation"], "draft")
        self.assertEqual(saved["approvals"]["translation"], "draft")
        self.assertEqual(saved["segments"][0]["start"], 1.125)
        self.assertEqual(saved["segments"][0]["end"], 2.25)
        self.assertEqual(self.original_path.read_bytes(), original_before)
        self.assertIn("Ciao a tutti", client.calls[0][1])
        self.assertNotIn("Come stai?", client.calls[0][1])
        self.assertIn("العامية المصرية", client.calls[0][1])

    def test_sync_errors_are_bounded_and_do_not_overwrite_translation(self) -> None:
        cases = (
            ("timeout", 503, TimeoutError("simulated timeout")),
            ("http-503", 503, 503),
            ("http-429", 429, 429),
            ("invalid-json", 503, None),
        )
        for case_name, expected_status, failure in cases:
            with self.subTest(case=case_name):
                translated_path = self._write_complete_translation()
                saved_before = translated_path.read_bytes()
                request_timeouts: list[float] = []

                def fake_sender(
                    request: urllib.request.Request,
                    timeout: float,
                ) -> FakeHTTPResponse:
                    request_timeouts.append(timeout)
                    if isinstance(failure, TimeoutError):
                        raise failure
                    if isinstance(failure, int):
                        raise urllib.error.HTTPError(
                            request.full_url,
                            failure,
                            "Synthetic failure",
                            {},
                            io.BytesIO(b'{"error":{"message":"synthetic failure"}}'),
                        )
                    return FakeHTTPResponse(b"not-json")

                def client_factory(settings: object, **options: object) -> OpenAICompatibleClient:
                    return OpenAICompatibleClient(
                        settings,
                        request_sender=fake_sender,
                        **options,
                    )

                service = LLMTranslationService(
                    self.manager,
                    self.transcript_service,
                    settings_provider=lambda: SimpleNamespace(
                        groq_api_key="synthetic-key",
                        openrouter_api_key="",
                        llm_translation_chain=f"groq:{self.MODEL}",
                    ),
                    client_factory=client_factory,
                )
                with patch.object(api, "llm_translation_service", service):
                    status_code, response = asgi_request(
                        "POST",
                        f"/api/projects/{self.project.id}/source-media/{self.media.id}/translation/segments/seg-1/sync-ar",
                        {"it": "Testo aggiornato"},
                    )

                self.assertEqual(status_code, expected_status)
                self.assertIsInstance(response["detail"], str)
                self.assertTrue(response["detail"])
                self.assertEqual(request_timeouts, [30])
                self.assertEqual(translated_path.read_bytes(), saved_before)

    def test_sync_that_does_not_change_translation_keeps_approval(self) -> None:
        self._write_complete_translation()
        service, _ = self._service([
            json.dumps({"ar": "السلام عليكم؟"}, ensure_ascii=False),
        ])

        updated = service.sync_arabic_segment(
            self.project.id,
            self.media.id,
            "seg-1",
            "La pace sia con voi",
        )

        self.assertEqual(updated.approvals.translation, "approved")

    def test_manual_review_approval_is_sequential_and_render_is_blocked_until_all_approved(self) -> None:
        self._write_complete_translation()
        service = self._review_service()
        service.set_approval(self.project.id, self.media.id, "transcript", "reviewed")

        with self.assertRaisesRegex(LLMTranslationError, "revisionato"):
            service.set_approval(self.project.id, self.media.id, "translation", "approved")
        with self.assertRaisesRegex(LLMTranslationError, "approva prima"):
            service.require_render_approvals(self.project.id, self.media.id)
        with patch.object(api, "llm_translation_service", service):
            with self.assertRaises(HTTPException) as blocked:
                api.get_render_readiness(self.project.id, self.media.id)
        self.assertEqual(blocked.exception.status_code, 409)

        reviewed = service.set_approval(
            self.project.id,
            self.media.id,
            "translation",
            "reviewed",
        )
        self.assertEqual(reviewed.approvals.translation, "reviewed")
        approved = service.set_approval(
            self.project.id,
            self.media.id,
            "translation",
            "approved",
        )
        self.assertEqual(approved.approvals.translation, "approved")

        for item in ("transcript", "metadata"):
            service.set_approval(self.project.id, self.media.id, item, "reviewed")
            service.set_approval(self.project.id, self.media.id, item, "approved")

        self.assertTrue(service.render_readiness(self.project.id, self.media.id).ready)
        service.require_render_approvals(self.project.id, self.media.id)
        with patch.object(api, "llm_translation_service", service):
            self.assertTrue(api.get_render_readiness(self.project.id, self.media.id).ready)

    def test_save_rejects_missing_or_extra_ids_and_timestamp_fields(self) -> None:
        self._write_complete_translation()
        service = self._review_service()
        metadata = TranslationMetadata(
            title="Titolo",
            description="Descrizione",
            tags=["test"],
        )

        with self.assertRaisesRegex(LLMTranslationError, "una sola traduzione"):
            service.save_translation(
                self.project.id,
                self.media.id,
                [EditableTranslationSegment(id="seg-1", it="Uno", ar="واحد")],
                metadata,
            )
        with self.assertRaises(ValueError):
            EditableTranslationSegment(
                id="seg-1",
                it="Uno",
                ar="واحد",
                start=0,
            )

    def test_original_fingerprint_mismatch_preserves_translation_and_blocks_approval(self) -> None:
        translated_path = self._write_complete_translation()
        original_before = self.original_path.read_bytes()
        translation_before = translated_path.read_bytes()
        raw = json.loads(original_before)
        raw["segments"][0]["text"] = "نص معدّل"
        self.original_path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        service = self._review_service()

        with self.assertRaisesRegex(LLMTranslationError, "trascrizione originale è cambiata"):
            service.set_approval(self.project.id, self.media.id, "transcript", "reviewed")

        self.assertEqual(translated_path.read_bytes(), translation_before)
        self.assertNotEqual(self.original_path.read_bytes(), original_before)

    def test_existing_translation_without_review_fields_loads_as_unapproved_draft(self) -> None:
        translated_path = self._write_complete_translation()
        payload = json.loads(translated_path.read_text(encoding="utf-8"))
        payload.pop("approvals")
        translated_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        saved_before = translated_path.read_bytes()

        document = self._review_service().get_translation(self.project.id, self.media.id)

        self.assertEqual(document.approvals.transcript, "draft")
        self.assertEqual(document.approvals.translation, "draft")
        self.assertEqual(document.approvals.metadata, "draft")
        self.assertNotIn("approvals", json.loads(saved_before))
        self.assertEqual(translated_path.read_bytes(), saved_before)


class ScriptedLLMClient:
    supports_concurrent_requests = True

    def __init__(self, responses: list[str | Exception]) -> None:
        self.responses = list(responses)
        self.calls: list[tuple[str, str, dict]] = []

    def available_targets(self) -> list[ProviderModel]:
        return [ProviderModel("groq", "openai/gpt-oss-120b")]

    def complete_json(self, prompt: str) -> LLMCompletion:
        self.calls.append(("groq:openai/gpt-oss-120b", prompt, {}))
        if not self.responses:
            raise AssertionError("Nessuna risposta LLM mock disponibile.")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return LLMCompletion(response, "groq", "openai/gpt-oss-120b")


if __name__ == "__main__":
    unittest.main()
