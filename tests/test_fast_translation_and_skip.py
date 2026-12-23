from __future__ import annotations

import asyncio
import hashlib
import json
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from backend import api
from backend.models import SourceMedia, StartTranslationRequest
from backend.project_manager import ProjectManager
from backend.services.groq_service import GroqTranscriptionService
from backend.services.llm_translation_service import (
    LLMCompletion,
    LLMTranslationService,
    ProviderModel,
)


def _asgi_request(method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    async def execute() -> tuple[int, dict]:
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
            m["status"] for m in response_messages if m["type"] == "http.response.start"
        )
        raw = b"".join(
            m.get("body", b"") for m in response_messages if m["type"] == "http.response.body"
        )
        return status_code, json.loads(raw.decode("utf-8")) if raw else {}

    return asyncio.run(execute())


class FastTranslationAndSkipTests(unittest.TestCase):
    MODEL = "openai/gpt-oss-120b"

    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.projects_dir = self.root / "Projects"
        self.manager = ProjectManager(self.projects_dir, self.root / "clipflow.db")
        self.project = self.manager.create_project("Fast Translation Test")
        project_dir = self.projects_dir / self.project.name
        source_path = project_dir / "source" / "video.mp4"
        source_path.write_bytes(b"synthetic video content")
        self.media = SourceMedia(
            id=uuid4(),
            filename="video.mp4",
            stored_path="source/video.mp4",
            sha256=hashlib.sha256(source_path.read_bytes()).hexdigest(),
            size_bytes=source_path.stat().st_size,
            imported_at=self.project.created_at,
            duration_seconds=120.0,
            width=1280,
            height=720,
            fps=30.0,
            video_codec="h264",
            audio_codec="aac",
            format_name="mp4",
        )
        self.manager.register_source_media(self.project.id, self.media)
        self.transcript_service = GroqTranscriptionService(self.manager)
        self.original_path = project_dir / "transcripts" / str(self.media.id) / "original.json"
        self.original_path.parent.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def _write_transcript(self, count: int) -> bytes:
        segments = [
            {
                "id": f"seg-{i + 1}",
                "start": float(i * 2),
                "end": float(i * 2 + 1.8),
                "text": f"جملة رقم {i + 1}",
            }
            for i in range(count)
        ]
        payload = {
            "schema_version": 1,
            "source_media_id": str(self.media.id),
            "model": "whisper-large-v3-turbo",
            "language": "ar",
            "detected_language": "ar",
            "duration_seconds": 120.0,
            "status": "completed",
            "error": None,
            "chunks": [],
            "segments": segments,
            "words": [],
            "text": " ".join(s["text"] for s in segments),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        self.original_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return self.original_path.read_bytes()

    def _wait_job(self, service: LLMTranslationService, job_id) -> object:
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            job = service.get_job(self.project.id, job_id)
            if job.status in {"completed", "failed"}:
                return job
            time.sleep(0.02)
        self.fail("Translation job timed out")

    # ---------- 1. Skip-Translation Endpoint (0 LLM calls, Instant 200 readiness) ----------

    def test_skip_translation_endpoint_approves_instantly_without_llm_calls(self) -> None:
        original_bytes = self._write_transcript(4)

        def fail_if_called(*args, **kwargs):
            raise AssertionError("LLM client MUST NOT be invoked during skip-translation!")

        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=fail_if_called,
        )

        with patch.object(api, "llm_translation_service", service):
            st_skip, doc_json = _asgi_request(
                "POST",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/skip-translation",
                {},
            )
            self.assertEqual(st_skip, 200)
            self.assertEqual(doc_json["model"], LLMTranslationService.PASSTHROUGH_MODEL)
            self.assertEqual(len(doc_json["segments"]), 4)
            self.assertEqual(doc_json["failed_segment_ids"], [])
            self.assertEqual(
                doc_json["approvals"],
                {"transcript": "approved", "translation": "approved", "metadata": "approved"},
            )

            st_ready, ready_json = _asgi_request(
                "GET",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/render-readiness",
            )
            self.assertEqual(st_ready, 200)
            self.assertTrue(ready_json["ready"])
            self.assertEqual(ready_json["missing_approvals"], [])

        self.assertEqual(self.original_path.read_bytes(), original_bytes)

    def test_skip_translation_returns_409_when_transcript_missing(self) -> None:
        service = LLMTranslationService(self.manager, self.transcript_service)
        with patch.object(api, "llm_translation_service", service):
            st, _ = _asgi_request(
                "POST",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/skip-translation",
                {},
            )
            self.assertEqual(st, 409)

    def test_real_translation_replaces_passthrough_and_skip_preserves_real_translation(self) -> None:
        self._write_transcript(2)
        calls: list[str] = []

        def fake_complete(prompt: str) -> LLMCompletion:
            calls.append(prompt)
            if prompt.startswith("Genera metadati"):
                return LLMCompletion(
                    json.dumps({"title": "Titolo Reale", "description": "Desc", "tags": ["ar"]}),
                    "groq",
                    self.MODEL,
                )
            return LLMCompletion(
                json.dumps(
                    {
                        "segments": [
                            {"id": "seg-1", "it": "Frase uno", "ar": "جملة رقم 1"},
                            {"id": "seg-2", "it": "Frase due", "ar": "جملة رقم 2"},
                        ]
                    },
                    ensure_ascii=False,
                ),
                "groq",
                self.MODEL,
            )

        fake_client = SimpleNamespace(
            supports_concurrent_requests=True,
            available_targets=lambda: [ProviderModel("groq", self.MODEL)],
            complete_json=fake_complete,
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **opts: fake_client,
        )

        # First skip -> passthrough
        skipped = service.skip_translation(self.project.id, self.media.id)
        self.assertEqual(skipped.model, LLMTranslationService.PASSTHROUGH_MODEL)
        self.assertEqual(len(calls), 0)

        # Then user chooses "Yes translate" -> replaces passthrough with real LLM translation!
        job = service.start_translation(self.project.id, self.media.id)
        done = self._wait_job(service, job.id)
        self.assertEqual(done.status, "completed")
        translated = service.get_translation(self.project.id, self.media.id)
        self.assertEqual(translated.model, self.MODEL)
        self.assertEqual(translated.segments[0].it, "Frase uno")

        # Calling skip_translation afterwards preserves real Italian translation and approves it!
        after_skip = service.skip_translation(self.project.id, self.media.id)
        self.assertEqual(after_skip.model, self.MODEL)
        self.assertEqual(after_skip.segments[0].it, "Frase uno")
        self.assertTrue(service.render_readiness(self.project.id, self.media.id).ready)

    # ---------- 2. Parallel Batch Execution (max_workers=3), Order Preservation & Split-Fallback ----------

    def test_parallel_batches_preserve_exact_order_and_execute_concurrently(self) -> None:
        # 36 segments with BATCH_SIZE=16 -> 3 batches + 1 metadata task (4 tasks, max_workers=3)
        self._write_transcript(36)
        self.assertEqual(LLMTranslationService.BATCH_SIZE, 16)
        self.assertEqual(LLMTranslationService.MAX_PARALLEL_WORKERS, 3)

        lock = threading.Lock()
        in_flight = 0
        peak_in_flight = 0

        def fake_complete(prompt: str) -> LLMCompletion:
            nonlocal in_flight, peak_in_flight
            with lock:
                in_flight += 1
                peak_in_flight = max(peak_in_flight, in_flight)
            try:
                # Delay earlier batches slightly more so later batches finish FIRST (tests order preservation!)
                if prompt.startswith("Genera metadati"):
                    time.sleep(0.08)
                    return LLMCompletion(
                        json.dumps({"title": "Titolo", "description": "Desc", "tags": ["video"]}),
                        "groq",
                        self.MODEL,
                    )
                marker = "Segmenti originali:\n"
                raw_list = json.loads(prompt.split(marker, 1)[1])
                first_num = int(raw_list[0]["id"].split("-")[1])
                time.sleep(0.14 if first_num == 1 else 0.05)
                out = [
                    {"id": item["id"], "it": f"IT {item['id']}", "ar": item["text"]}
                    for item in raw_list
                ]
                return LLMCompletion(json.dumps({"segments": out}, ensure_ascii=False), "groq", self.MODEL)
            finally:
                with lock:
                    in_flight -= 1

        fake_client = SimpleNamespace(
            supports_concurrent_requests=True,
            available_targets=lambda: [ProviderModel("groq", self.MODEL)],
            complete_json=fake_complete,
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **opts: fake_client,
        )

        started = service.start_translation(self.project.id, self.media.id)
        done = self._wait_job(service, started.id)
        self.assertEqual(done.status, "completed")
        self.assertGreaterEqual(peak_in_flight, 2, "Batches must execute concurrently in ThreadPoolExecutor.")
        self.assertLessEqual(peak_in_flight, 3, "Concurrency must not exceed MAX_PARALLEL_WORKERS=3.")

        doc = service.get_translation(self.project.id, self.media.id)
        self.assertEqual([s.id for s in doc.segments], [f"seg-{i + 1}" for i in range(36)])
        self.assertEqual(doc.segments[0].it, "IT seg-1")
        self.assertEqual(doc.segments[-1].it, "IT seg-36")

    def test_large_batch_splits_automatically_into_subbatches_of_8_on_truncated_json(self) -> None:
        self._write_transcript(16)
        batch_sizes_requested: list[int] = []

        def fake_complete(prompt: str) -> LLMCompletion:
            if prompt.startswith("Genera metadati"):
                return LLMCompletion(
                    json.dumps({"title": "Split Test", "description": "Desc", "tags": ["split"]}),
                    "groq",
                    self.MODEL,
                )
            marker = "Segmenti originali:\n"
            raw_part = prompt.split(marker, 1)[1].split("\nCorrezione controllata:", 1)[0]
            raw_list = json.loads(raw_part)
            batch_sizes_requested.append(len(raw_list))
            if len(raw_list) > 8:
                # Simulate truncated JSON response on large 16-segment batch
                return LLMCompletion('{"segments": [{"id": "seg-1"', "groq", self.MODEL)
            out = [
                {"id": item["id"], "it": f"IT {item['id']}", "ar": item["text"]}
                for item in raw_list
            ]
            return LLMCompletion(json.dumps({"segments": out}, ensure_ascii=False), "groq", self.MODEL)

        fake_client = SimpleNamespace(
            supports_concurrent_requests=False,
            available_targets=lambda: [ProviderModel("groq", self.MODEL)],
            complete_json=fake_complete,
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **opts: fake_client,
        )

        started = service.start_translation(self.project.id, self.media.id)
        done = self._wait_job(service, started.id)
        self.assertEqual(done.status, "completed")
        # 2 attempts on batch of 16 -> split fallback into two sub-batches of 8!
        self.assertEqual(batch_sizes_requested, [16, 16, 8, 8])
        doc = service.get_translation(self.project.id, self.media.id)
        self.assertEqual(len(doc.segments), 16)
        self.assertEqual(doc.segments[15].it, "IT seg-16")

    # ---------- 3. Trim Fast-Path (Short / Trim translates ONLY window segments) ----------

    def test_trim_fast_path_translates_only_window_and_keeps_valid_document(self) -> None:
        # 30 segments from 0..60s (2s each); trim [20, 30] -> window [18, 32]
        self._write_transcript(30)
        sent_ids: list[str] = []

        def fake_complete(prompt: str) -> LLMCompletion:
            if prompt.startswith("Genera metadati"):
                return LLMCompletion(
                    json.dumps({"title": "Short Title", "description": "Short Desc", "tags": ["short"]}),
                    "groq",
                    self.MODEL,
                )
            marker = "Segmenti originali:\n"
            raw_list = json.loads(prompt.split(marker, 1)[1])
            for item in raw_list:
                sent_ids.append(item["id"])
            out = [
                {"id": item["id"], "it": f"IT {item['id']}", "ar": item["text"]}
                for item in raw_list
            ]
            return LLMCompletion(json.dumps({"segments": out}, ensure_ascii=False), "groq", self.MODEL)

        fake_client = SimpleNamespace(
            supports_concurrent_requests=True,
            available_targets=lambda: [ProviderModel("groq", self.MODEL)],
            complete_json=fake_complete,
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **opts: fake_client,
        )

        # Verify StartTranslationRequest accepts optional trim bounds
        req = StartTranslationRequest(
            source_media_id=self.media.id,
            trim_start_seconds=20.0,
            trim_end_seconds=30.0,
        )
        with patch.object(api, "llm_translation_service", service):
            st, job_json = _asgi_request(
                "POST",
                f"/api/projects/{self.project.id}/translations",
                req.model_dump(mode="json"),
            )
            self.assertEqual(st, 202)
            done = self._wait_job(service, job_json["id"])
            self.assertEqual(done.status, "completed")

        # Segments far outside [18, 32] must NOT have been sent to LLM!
        self.assertNotIn("seg-1", sent_ids)
        self.assertNotIn("seg-2", sent_ids)
        self.assertNotIn("seg-28", sent_ids)
        self.assertNotIn("seg-30", sent_ids)
        self.assertIn("seg-12", sent_ids)  # 22.0..23.8s inside trim window
        self.assertLess(len(sent_ids), 12)

        # Document still contains all 30 segments with exact timestamps and empty failed_segment_ids
        doc = service.get_translation(self.project.id, self.media.id)
        self.assertEqual(len(doc.segments), 30)
        self.assertEqual(doc.failed_segment_ids, [])
        by_id = {s.id: s for s in doc.segments}
        self.assertEqual(by_id["seg-12"].it, "IT seg-12")
        self.assertEqual(by_id["seg-1"].it, "جملة رقم 1")  # passthrough outside window

        # Later full-video translation translates only remaining passthrough segments!
        sent_ids.clear()
        full_job = service.start_translation(self.project.id, self.media.id)
        done_full = self._wait_job(service, full_job.id)
        self.assertEqual(done_full.status, "completed")
        self.assertIn("seg-1", sent_ids)
        self.assertIn("seg-30", sent_ids)
        self.assertNotIn("seg-12", sent_ids)  # already translated!

    # ---------- 4. Active Jobs Discovery Endpoint (Refresh Recovery) ----------

    def test_active_jobs_endpoint_returns_running_jobs_and_clears_after_completion(self) -> None:
        self._write_transcript(2)
        gate = threading.Event()

        def blocking_complete(prompt: str) -> LLMCompletion:
            gate.wait(timeout=5)
            if prompt.startswith("Genera metadati"):
                return LLMCompletion(
                    json.dumps({"title": "Active", "description": "Desc", "tags": ["a"]}),
                    "groq",
                    self.MODEL,
                )
            return LLMCompletion(
                json.dumps(
                    {
                        "segments": [
                            {"id": "seg-1", "it": "Uno", "ar": "جملة رقم 1"},
                            {"id": "seg-2", "it": "Due", "ar": "جملة رقم 2"},
                        ]
                    },
                    ensure_ascii=False,
                ),
                "groq",
                self.MODEL,
            )

        fake_client = SimpleNamespace(
            supports_concurrent_requests=True,
            available_targets=lambda: [ProviderModel("groq", self.MODEL)],
            complete_json=blocking_complete,
        )
        service = LLMTranslationService(
            self.manager,
            self.transcript_service,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="synthetic-key",
                openrouter_api_key="",
                llm_translation_chain=f"groq:{self.MODEL}",
            ),
            client_factory=lambda settings, **opts: fake_client,
        )

        with (
            patch.object(api, "llm_translation_service", service),
            patch.object(api, "groq_transcription_service", self.transcript_service),
        ):
            job = service.start_translation(self.project.id, self.media.id)
            st, active = _asgi_request(
                "GET",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/active-jobs",
            )
            self.assertEqual(st, 200)
            self.assertIsNone(active["transcription"])
            self.assertIsNotNone(active["translation"])
            self.assertEqual(active["translation"]["id"], str(job.id))

            gate.set()
            self._wait_job(service, job.id)

            st2, after = _asgi_request(
                "GET",
                f"/api/projects/{self.project.id}/source-media/{self.media.id}/active-jobs",
            )
            self.assertEqual(st2, 200)
            self.assertIsNone(after["translation"])


if __name__ == "__main__":
    unittest.main()
