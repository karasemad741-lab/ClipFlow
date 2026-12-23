import hashlib
import io
import json
import subprocess
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

from backend.models import SourceMedia, TranscriptSegment
from backend.project_manager import ProjectManager
from backend.services.audio_service import AudioChunk, AudioProcessingError, AudioService
from backend.services.groq_service import (
    GroqAPIClient,
    GroqRequestError,
    GroqTranscriptionService,
    TranscriptAudioNotFoundError,
    TranscriptEditError,
    TranscriptNotReadyError,
)
from backend.services.metadata_service import VideoAnalysisError, resolve_ffmpeg, resolve_ffprobe


class FakeHTTPResponse(io.BytesIO):
    def __enter__(self) -> "FakeHTTPResponse":
        return self

    def __exit__(self, exc_type: object, exc: object, traceback: object) -> None:
        self.close()


class GroqAPIClientTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.audio_path = Path(self.temporary_directory.name) / "chunk.flac"
        self.audio_path.write_bytes(b"synthetic flac bytes")

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_sends_verbose_json_timestamps_and_parses_transcript(self) -> None:
        calls: list[tuple[object, float]] = []
        payload = {
            "text": "Ciao",
            "language": "it",
            "segments": [{"start": 0.1, "end": 0.8, "text": "Ciao"}],
            "words": [{"word": "Ciao", "start": 0.1, "end": 0.8}],
        }

        def fake_sender(request: object, timeout: float) -> FakeHTTPResponse:
            calls.append((request, timeout))
            return FakeHTTPResponse(json.dumps(payload).encode())

        result = GroqAPIClient(
            "test-key",
            request_sender=fake_sender,
        ).transcribe(self.audio_path, "it")

        request = calls[0][0]
        body = request.data
        self.assertEqual(request.full_url, "https://api.groq.com/openai/v1/audio/transcriptions")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.headers["Authorization"], "Bearer test-key")
        self.assertEqual(request.get_header("User-agent"), "ClipFlow/1.0")
        self.assertIn(b'name="response_format"\r\n\r\nverbose_json', body)
        self.assertIn(b'name="timestamp_granularities[]"\r\n\r\nsegment', body)
        self.assertIn(b'name="timestamp_granularities[]"\r\n\r\nword', body)
        self.assertIn(b'name="language"\r\n\r\nit', body)
        self.assertIn(b'filename="audio.flac"', body)
        self.assertEqual(result["segments"][0]["text"], "Ciao")

    def test_retries_rate_limit_and_rejects_multipart_over_limit(self) -> None:
        calls = 0
        delays: list[float] = []

        def fake_sender(request: object, timeout: float) -> FakeHTTPResponse:
            nonlocal calls
            calls += 1
            if calls == 1:
                raise urllib.error.HTTPError(
                    request.full_url,
                    429,
                    "Too Many Requests",
                    {"Retry-After": "1"},
                    io.BytesIO(b'{"error":{"message":"rate limited"}}'),
                )
            return FakeHTTPResponse(
                json.dumps({"text": "", "segments": [], "words": []}).encode()
            )

        client = GroqAPIClient(
            "test-key",
            request_sender=fake_sender,
            sleep=delays.append,
        )
        self.assertEqual(client.transcribe(self.audio_path)["segments"], [])
        self.assertEqual(calls, 2)
        self.assertEqual(delays, [1.0])

        oversized = Path(self.temporary_directory.name) / "large.flac"
        oversized.write_bytes(b"x" * 7000)
        limited_client = GroqAPIClient(
            "test-key",
            max_request_bytes=70_000,
            request_sender=fake_sender,
        )
        with self.assertRaisesRegex(GroqRequestError, "25 MB"):
            limited_client.transcribe(oversized)

    def test_distinguishes_authentication_cloudflare_and_permission_errors(self) -> None:
        cases = [
            (
                401,
                b'{"error":{"message":"invalid key"}}',
                "HTTP 401",
            ),
            (
                403,
                b"error code: 1010",
                "Cloudflare (HTTP 403)",
            ),
            (
                403,
                b'{"error":{"message":"project access denied"}}',
                "permessi della richiesta (HTTP 403)",
            ),
            (
                400,
                b'{"error":{"message":"invalid request"}}',
                "HTTP 400",
            ),
        ]
        for status_code, body, expected_message in cases:
            with self.subTest(status_code=status_code, body=body):
                def fake_sender(request: object, timeout: float) -> FakeHTTPResponse:
                    raise urllib.error.HTTPError(
                        request.full_url,
                        status_code,
                        "Diagnostic error",
                        {},
                        io.BytesIO(body),
                    )

                client = GroqAPIClient(
                    "test-key",
                    request_sender=fake_sender,
                    max_attempts=1,
                )
                with self.assertRaises(GroqRequestError) as error:
                    client.transcribe(self.audio_path)
                self.assertIn(expected_message, str(error.exception))


class AudioServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        try:
            self.ffmpeg = resolve_ffmpeg()
            self.ffprobe = resolve_ffprobe()
        except VideoAnalysisError as exc:
            self.skipTest(str(exc))

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_compresses_to_mono_16khz_and_chunks_under_limit_with_five_second_overlap(self) -> None:
        source = self.root / "long-video.mp4"
        result = subprocess.run(
            [
                str(self.ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:r=10:d=15",
                "-f",
                "lavfi",
                "-i",
                "anoisesrc=color=white:sample_rate=48000:duration=15:seed=42",
                "-shortest",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                "-b:a",
                "256k",
                str(source),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.skipTest(f"FFmpeg non ha creato l'audio sintetico: {result.stderr}")
        source_hash = hashlib.sha256(source.read_bytes()).hexdigest()

        service = AudioService(
            ffmpeg_path=self.ffmpeg,
            max_chunk_bytes=400_000,
            max_chunk_seconds=10,
            overlap_seconds=5,
        )
        audio_directory = self.root / "audio"
        chunks = service.prepare_audio(source, audio_directory, 15)

        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(chunk.path.stat().st_size <= 400_000 for chunk in chunks))
        self.assertFalse((audio_directory / "chunk-source.wav").exists())
        for previous, current in zip(chunks, chunks[1:]):
            self.assertAlmostEqual(previous.end_seconds - current.start_seconds, 5)
        probe = subprocess.run(
            [
                str(self.ffprobe),
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=sample_rate,channels",
                "-of",
                "json",
                str(self.root / "audio" / "original.flac"),
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        stream = json.loads(probe.stdout)["streams"][0]
        self.assertEqual(stream["sample_rate"], "16000")
        self.assertEqual(stream["channels"], 1)
        self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), source_hash)

    def test_short_video_produces_one_compressed_audio_chunk(self) -> None:
        source = self.root / "short-video.mp4"
        result = subprocess.run(
            [
                str(self.ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:r=10:d=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=2",
                "-shortest",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                str(source),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.skipTest(f"FFmpeg non ha creato il video breve: {result.stderr}")

        chunks = AudioService(ffmpeg_path=self.ffmpeg).prepare_audio(
            source,
            self.root / "short-audio",
            2,
        )

        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0].start_seconds, 0)
        self.assertAlmostEqual(chunks[0].end_seconds, 2)
        self.assertLess(chunks[0].path.stat().st_size, 25_000_000)

    def test_silent_video_with_audio_track_produces_valid_audio_chunk(self) -> None:
        source = self.root / "silent-audio-video.mp4"
        result = subprocess.run(
            [
                str(self.ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:r=10:d=2",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=channel_layout=stereo:sample_rate=48000:d=2",
                "-shortest",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                str(source),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.skipTest(f"FFmpeg non ha creato il video silenzioso: {result.stderr}")

        chunks = AudioService(ffmpeg_path=self.ffmpeg).prepare_audio(
            source,
            self.root / "silent-audio",
            2,
        )

        self.assertEqual(len(chunks), 1)
        self.assertGreater(chunks[0].path.stat().st_size, 0)

    def test_reports_video_without_audio_track(self) -> None:
        source = self.root / "silent-video.mp4"
        result = subprocess.run(
            [
                str(self.ffmpeg),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:r=10:d=1",
                "-an",
                "-c:v",
                "mpeg4",
                str(source),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            self.skipTest(f"FFmpeg non ha creato il video senza audio: {result.stderr}")

        service = AudioService(ffmpeg_path=self.ffmpeg)
        with self.assertRaisesRegex(AudioProcessingError, "non contiene una traccia audio"):
            service.prepare_audio(source, self.root / "audio", 1)


class FakeAudioService:
    def __init__(self, chunks: list[AudioChunk]) -> None:
        self.chunks = chunks

    def prepare_audio(
        self,
        source_path: Path,
        audio_directory: Path,
        duration_seconds: float,
    ) -> list[AudioChunk]:
        return self.chunks


class TranscriptionResumeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.manager = ProjectManager(self.root / "Projects", self.root / "clipflow.db")
        self.project = self.manager.create_project("Ripresa trascrizione")
        project_dir = self.root / "Projects" / self.project.name
        source_path = project_dir / "source" / "audio-source.mp4"
        source_path.write_bytes(b"synthetic original video")
        self.source_hash = hashlib.sha256(source_path.read_bytes()).hexdigest()
        self.media = SourceMedia(
            id=uuid4(),
            filename="audio-source.mp4",
            stored_path="source/audio-source.mp4",
            sha256=self.source_hash,
            size_bytes=source_path.stat().st_size,
            imported_at=self.project.created_at,
            duration_seconds=15,
            width=64,
            height=64,
            fps=10,
            video_codec="mpeg4",
            audio_codec="aac",
            format_name="mov,mp4,m4a,3gp,3g2,mj2",
        )
        self.manager.register_source_media(self.project.id, self.media)
        self.audio_chunks_dir = self.root / "mock-chunks"
        self.audio_chunks_dir.mkdir()
        self.chunk_paths = []
        for index in range(2):
            path = self.audio_chunks_dir / f"chunk-{index}.flac"
            path.write_bytes(f"chunk-{index}".encode())
            self.chunk_paths.append(path)
        self.audio_service = FakeAudioService(
            [
                AudioChunk(0, 0, 10, self.chunk_paths[0]),
                AudioChunk(1, 5, 15, self.chunk_paths[1]),
            ]
        )
        self.calls: list[str] = []
        self.fail_second_chunk = True

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def _client_factory(self, api_key: str, model: str) -> SimpleNamespace:
        def transcribe(path: Path, language: str | None) -> dict[str, object]:
            self.calls.append(path.name)
            if path.name == "chunk-1.flac" and self.fail_second_chunk:
                raise GroqRequestError("Interruzione di rete simulata.")
            if path.name == "chunk-0.flac":
                return {
                    "text": "Ciao",
                    "language": "it",
                    "segments": [{"start": 2, "end": 7, "text": "Ciao"}],
                    "words": [{"start": 2, "end": 7, "word": "Ciao"}],
                }
            return {
                "text": "Ciao, mondo",
                "language": "it",
                "segments": [
                    {"start": 0, "end": 2, "text": "Ciao"},
                    {"start": 4, "end": 5, "text": "mondo"},
                ],
                "words": [
                    {"start": 0, "end": 2, "word": "Ciao"},
                    {"start": 4, "end": 5, "word": "mondo"},
                ],
            }

        return SimpleNamespace(transcribe=transcribe)

    def _service(self) -> GroqTranscriptionService:
        return GroqTranscriptionService(
            self.manager,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="test-key",
                groq_model="whisper-large-v3-turbo",
            ),
            audio_service=self.audio_service,
            client_factory=self._client_factory,
        )

    def _wait_for_terminal(self, service: GroqTranscriptionService, job_id: object):
        for _ in range(200):
            job = service.get_job(self.project.id, job_id)
            if job.status in {"completed", "failed"}:
                return job
            time.sleep(0.01)
        self.fail("La trascrizione mock non ha raggiunto uno stato terminale.")

    def test_saves_each_chunk_and_resumes_after_network_interruption_with_offsets_and_dedup(self) -> None:
        service = self._service()
        first_job = service.start_transcription(self.project.id, self.media.id, "it")
        first_result = self._wait_for_terminal(service, first_job.id)
        self.assertEqual(first_result.status, "failed")
        self.assertEqual(self.calls, ["chunk-0.flac", "chunk-1.flac"])

        transcript_path = (
            self.root
            / "Projects"
            / self.project.name
            / "transcripts"
            / str(self.media.id)
            / "original.json"
        )
        checkpoint = json.loads(transcript_path.read_text(encoding="utf-8"))
        self.assertEqual(checkpoint["status"], "failed")
        self.assertEqual([chunk["status"] for chunk in checkpoint["chunks"]], ["completed", "pending"])
        self.assertEqual(checkpoint["segments"][0]["start"], 2)

        self.fail_second_chunk = False
        resumed_job = service.start_transcription(self.project.id, self.media.id, "it")
        result = self._wait_for_terminal(service, resumed_job.id)

        self.assertEqual(result.status, "completed")
        self.assertEqual(result.segment_count, 2)
        self.assertEqual(self.calls, ["chunk-0.flac", "chunk-1.flac", "chunk-1.flac"])
        self.assertEqual(hashlib.sha256(
            (self.root / "Projects" / self.project.name / "source" / "audio-source.mp4").read_bytes()
        ).hexdigest(), self.source_hash)
        final_transcript = json.loads(transcript_path.read_text(encoding="utf-8"))
        self.assertEqual(final_transcript["status"], "completed")
        self.assertEqual(final_transcript["segments"][0]["start"], 2)
        self.assertEqual(final_transcript["segments"][1]["start"], 9)
        self.assertEqual(final_transcript["words"][1]["start"], 9)
        self.assertEqual(final_transcript["text"], "Ciao mondo")

    def test_silence_completes_with_empty_segments(self) -> None:
        service = GroqTranscriptionService(
            self.manager,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="test-key",
                groq_model="whisper-large-v3-turbo",
            ),
            audio_service=FakeAudioService([self.audio_service.chunks[0]]),
            client_factory=lambda api_key, model: SimpleNamespace(
                transcribe=lambda path, language: {
                    "text": "",
                    "language": "it",
                    "segments": [],
                    "words": [],
                }
            ),
        )
        job = service.start_transcription(self.project.id, self.media.id, "it")
        result = self._wait_for_terminal(service, job.id)
        self.assertEqual(result.status, "completed")
        self.assertEqual(result.segment_count, 0)

    def test_completed_checkpoint_is_not_overwritten_for_different_model(self) -> None:
        self.fail_second_chunk = False
        service = self._service()
        job = service.start_transcription(self.project.id, self.media.id, "it")
        result = self._wait_for_terminal(service, job.id)
        self.assertEqual(result.status, "completed")

        transcript_path = (
            self.root
            / "Projects"
            / self.project.name
            / "transcripts"
            / str(self.media.id)
            / "original.json"
        )
        original_checkpoint = transcript_path.read_bytes()
        mismatched_service = GroqTranscriptionService(
            self.manager,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="test-key",
                groq_model="different-model",
            ),
            audio_service=self.audio_service,
            client_factory=lambda api_key, model: self.fail(
                "Un checkpoint completato non deve inviare di nuovo l'audio."
            ),
        )

        retry = mismatched_service.start_transcription(
            self.project.id,
            self.media.id,
            "it",
        )
        retry_result = self._wait_for_terminal(mismatched_service, retry.id)

        self.assertEqual(retry_result.status, "failed")
        self.assertIn("lingua o modello diversi", retry_result.error or "")
        self.assertEqual(transcript_path.read_bytes(), original_checkpoint)

    def test_editor_saves_text_and_timestamps_to_persistent_original_json(self) -> None:
        self.fail_second_chunk = False
        service = self._service()
        job = service.start_transcription(self.project.id, self.media.id, "it")
        self.assertEqual(self._wait_for_terminal(service, job.id).status, "completed")

        transcript = service.get_transcript(self.project.id, self.media.id)
        edited_segments = [
            TranscriptSegment(
                id=transcript.segments[0].id,
                start=1.5,
                end=6.5,
                text="Testo corretto",
            ),
            TranscriptSegment(
                id=transcript.segments[1].id,
                start=9,
                end=10,
                text="seconda frase",
            ),
        ]
        saved = service.save_transcript(self.project.id, self.media.id, edited_segments)

        restarted_manager = ProjectManager(
            self.root / "Projects",
            self.root / "clipflow.db",
        )
        reloaded = self._service_for_manager(restarted_manager).get_transcript(
            self.project.id,
            self.media.id,
        )
        transcript_path = (
            self.root
            / "Projects"
            / self.project.name
            / "transcripts"
            / str(self.media.id)
            / "original.json"
        )
        checkpoint = json.loads(transcript_path.read_text(encoding="utf-8"))

        self.assertEqual(saved.text, "Testo corretto seconda frase")
        self.assertEqual(reloaded.segments, edited_segments)
        self.assertEqual(reloaded.segments[0].start, 1.5)
        self.assertEqual(reloaded.segments[0].end, 6.5)
        self.assertEqual(checkpoint["status"], "completed")
        self.assertEqual(checkpoint["words"], [])
        self.assertEqual(checkpoint["text"], "Testo corretto seconda frase")

    def test_editor_rejects_duplicate_ids_out_of_range_times_and_incomplete_transcript(self) -> None:
        service = self._service()
        failed_job = service.start_transcription(self.project.id, self.media.id, "it")
        self.assertEqual(self._wait_for_terminal(service, failed_job.id).status, "failed")
        with self.assertRaises(TranscriptNotReadyError):
            service.get_transcript(self.project.id, self.media.id)

        self.fail_second_chunk = False
        completed_service = self._service()
        complete_job = completed_service.start_transcription(
            self.project.id,
            self.media.id,
            "it",
        )
        self.assertEqual(self._wait_for_terminal(completed_service, complete_job.id).status, "completed")
        transcript = completed_service.get_transcript(self.project.id, self.media.id)
        valid = transcript.segments
        original_checkpoint = (
            self.root
            / "Projects"
            / self.project.name
            / "transcripts"
            / str(self.media.id)
            / "original.json"
        ).read_bytes()

        duplicate_ids = [
            valid[0],
            TranscriptSegment.model_validate(
                {**valid[1].model_dump(), "id": valid[0].id},
            ),
        ]
        with self.assertRaises(TranscriptEditError):
            completed_service.save_transcript(self.project.id, self.media.id, duplicate_ids)
        out_of_range = [
            valid[0],
            TranscriptSegment.model_validate(
                {**valid[1].model_dump(), "end": self.media.duration_seconds + 1},
            ),
        ]
        with self.assertRaises(TranscriptEditError):
            completed_service.save_transcript(self.project.id, self.media.id, out_of_range)
        self.assertEqual(
            (
                self.root
                / "Projects"
                / self.project.name
                / "transcripts"
                / str(self.media.id)
                / "original.json"
            ).read_bytes(),
            original_checkpoint,
        )

    def test_audio_path_is_limited_to_the_selected_source_media(self) -> None:
        service = self._service()
        audio_directory = (
            self.root
            / "Projects"
            / self.project.name
            / "audio"
            / str(self.media.id)
        )
        audio_directory.mkdir(parents=True)
        audio_file = audio_directory / "original.flac"
        audio_file.write_bytes(b"synthetic audio")

        self.assertEqual(service.audio_path(self.project.id, self.media.id), audio_file)
        audio_file.unlink()
        with self.assertRaises(TranscriptAudioNotFoundError):
            service.audio_path(self.project.id, self.media.id)

    def _service_for_manager(self, manager: ProjectManager) -> GroqTranscriptionService:
        return GroqTranscriptionService(
            manager,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="test-key",
                groq_model="whisper-large-v3-turbo",
            ),
            audio_service=self.audio_service,
            client_factory=self._client_factory,
        )

    def test_missing_api_key_is_reported_without_calling_groq(self) -> None:
        source_path = (
            self.root
            / "Projects"
            / self.project.name
            / "source"
            / "second-source.mp4"
        )
        source_path.write_bytes(b"second synthetic source")
        digest = hashlib.sha256(source_path.read_bytes()).hexdigest()
        second_media = SourceMedia(
            id=uuid4(),
            filename=source_path.name,
            stored_path="source/second-source.mp4",
            sha256=digest,
            size_bytes=source_path.stat().st_size,
            imported_at=self.project.created_at,
            duration_seconds=15,
            width=64,
            height=64,
            fps=10,
            video_codec="mpeg4",
            audio_codec="aac",
            format_name="mov,mp4,m4a,3gp,3g2,mj2",
        )
        self.manager.register_source_media(self.project.id, second_media)
        missing_key_service = GroqTranscriptionService(
            self.manager,
            settings_provider=lambda: SimpleNamespace(
                groq_api_key="",
                groq_model="whisper-large-v3-turbo",
            ),
            audio_service=self.audio_service,
            client_factory=self._client_factory,
        )
        missing_job = missing_key_service.start_transcription(
            self.project.id,
            second_media.id,
            "ar",
        )
        missing_result = self._wait_for_terminal(missing_key_service, missing_job.id)
        self.assertEqual(missing_result.status, "failed")
        self.assertIn("GROQ_API_KEY", missing_result.error or "")


if __name__ == "__main__":
    unittest.main()
