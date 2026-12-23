from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import backend.api as api
from backend.file_manager import SourceFileManager
from backend.models import ProjectSettings, SubtitleStyleOptions, UserPreferences
from backend.project_manager import (
    CLEAN_MEDIA_DIR,
    CLEAN_META_DIR,
    CLEAN_RENDERS_DIR,
    CLEAN_TEXTS_DIR,
    ProjectManager,
)
from backend.services.cleanup_service import cleanup_temporary_files
from backend.services.groq_service import GroqTranscriptionService
from backend.services.llm_translation_service import LLMTranslationService
from backend.services.metadata_service import resolve_ffmpeg
from backend.services.music_service import MusicService
from backend.services.preferences_service import PreferencesService
from backend.services.render_service import RenderService
from backend.services.settings_service import SettingsService
from backend.services.subtitle_service import SubtitleService
from config import resolve_workspace_paths
from scripts.build_portable import (
    LAUNCH_CS_SOURCE,
    STOP_CS_SOURCE,
    build_portable_package,
    find_csc_exe,
)


async def _asgi_request(
    method: str,
    path: str,
    *,
    body: bytes = b"",
    headers: list[tuple[bytes, bytes]] | None = None,
    client: tuple[str, int] = ("127.0.0.1", 50000),
) -> tuple[int, dict[str, str], bytes]:
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": headers or [],
        "client": client,
        "server": ("127.0.0.1", 8765),
    }
    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    status_code = 500
    response_headers: dict[str, str] = {}
    chunks: list[bytes] = []

    async def send(message: dict[str, object]) -> None:
        nonlocal status_code, response_headers
        if message["type"] == "http.response.start":
            status_code = int(message["status"])  # type: ignore[arg-type]
            response_headers = {
                k.decode("latin1").lower(): v.decode("latin1")
                for k, v in message.get("headers", [])  # type: ignore[union-attr]
            }
        elif message["type"] == "http.response.body":
            chunks.append(bytes(message.get("body", b"")))  # type: ignore[arg-type]

    await api.app(scope, receive, send)
    return status_code, response_headers, b"".join(chunks)


def _build_multipart_upload(
    field_name: str,
    filename: str,
    file_bytes: bytes,
    extra_fields: dict[str, str] | None = None,
    content_type: str = "video/mp4",
) -> tuple[bytes, str]:
    boundary = "----ClipFlowTestBoundary987654321"
    parts: list[bytes] = []
    for key, value in (extra_fields or {}).items():
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{key}"\r\n\r\n'
            f"{value}\r\n".encode("utf-8")
        )
    parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n".encode("utf-8")
        + file_bytes
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def _make_tiny_mp4(destination: Path) -> Path:
    ffmpeg = resolve_ffmpeg()
    result = subprocess.run(
        [
            str(ffmpeg),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x224488:s=320x240:d=1.0:r=15",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=mono:d=1.0",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            str(destination),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
        shell=False,
    )
    if result.returncode != 0 or not destination.is_file():
        raise RuntimeError(f"Unable to generate synthetic MP4: {result.stderr}")
    return destination


class PortableAndFolderUXTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.sample_mp4 = _make_tiny_mp4(self.root / "ricetta_del_giorno.mp4")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_clean_project_layout_and_readable_texts_export(self) -> None:
        ws = resolve_workspace_paths(self.root / "PortableWS")
        pm = ProjectManager(
            ws.projects_dir,
            ws.database_path,
            legacy_projects_dir=ws.legacy_projects_dir,
            clean_layout=True,
        )
        sfm = SourceFileManager(pm)
        settings_svc = SettingsService(pm, last_settings_path=ws.last_settings_path)

        project = pm.create_project("Ricetta Nonna")
        pdir = ws.projects_dir / "Ricetta Nonna"
        for sub in (CLEAN_MEDIA_DIR, CLEAN_RENDERS_DIR, CLEAN_TEXTS_DIR, CLEAN_META_DIR):
            self.assertTrue((pdir / sub).is_dir(), f"Missing clean subdir: {sub}")
        self.assertTrue((pdir / CLEAN_META_DIR / "project.json").is_file())
        self.assertFalse((pdir / "project.json").exists())

        with self.sample_mp4.open("rb") as fh:
            updated = sfm.import_video(project.id, "Ricetta del Giorno.mp4", fh)

        self.assertEqual(len(updated.source_media), 1)
        media = updated.source_media[0]
        self.assertTrue(media.stored_path.startswith(f"{CLEAN_MEDIA_DIR}/"))
        self.assertIn("Ricetta_del_Giorno.mp4", media.stored_path)
        self.assertTrue((pdir / CLEAN_MEDIA_DIR / "Ricetta_del_Giorno.mp4").is_file())

        settings_svc.save_project_settings(
            project.id,
            ProjectSettings(subtitle_style=SubtitleStyleOptions(arabic_font_size=112)),
        )
        self.assertTrue((pdir / CLEAN_META_DIR / "settings.json").is_file())

        exported = pm.export_readable_texts(
            project.id,
            transcript_segments=[
                {"id": "seg-1", "start": 0.0, "end": 2.5, "text": "أهلاً بكم النهاردة"},
            ],
            translation_segments=[
                {
                    "id": "seg-1",
                    "start": 0.0,
                    "end": 2.5,
                    "ar": "أهلاً بكم النهاردة",
                    "it": "Benvenuti oggi",
                }
            ],
        )
        self.assertEqual(len(exported), 7)
        texts_dir = pdir / CLEAN_TEXTS_DIR
        self.assertIn("أهلاً بكم النهاردة", (texts_dir / "Trascrizione_Originale.txt").read_text(encoding="utf-8"))
        self.assertIn("00:00:00,000 --> 00:00:02,500", (texts_dir / "Trascrizione_Originale.srt").read_text(encoding="utf-8-sig"))
        self.assertIn("Benvenuti oggi", (texts_dir / "Traduzione_Italiano.txt").read_text(encoding="utf-8"))
        bilingual_srt = (texts_dir / "Sottotitoli_Bilingue.srt").read_text(encoding="utf-8-sig")
        self.assertIn("Benvenuti oggi\nأهلاً بكم النهاردة", bilingual_srt)

    def test_legacy_layout_backwards_compatibility_and_absolute_path_recovery(self) -> None:
        ws_root = self.root / "LegacyUpgradeWS"
        legacy_projects = ws_root / "data" / "Projects"
        db_path = ws_root / "data" / "clipflow.db"

        # 1. Create a legacy project under data/Projects/ using legacy layout
        legacy_pm = ProjectManager(legacy_projects, db_path, clean_layout=False)
        legacy_sfm = SourceFileManager(legacy_pm)
        old_proj = legacy_pm.create_project("Vecchio Progetto")
        with self.sample_mp4.open("rb") as fh:
            old_proj = legacy_sfm.import_video(old_proj.id, "vecchio.mp4", fh)
        legacy_media = old_proj.source_media[0]

        # Simulate a legacy project.json with a stale absolute path from another PC
        old_json_path = legacy_projects / "Vecchio Progetto" / "project.json"
        raw_doc = json.loads(old_json_path.read_text(encoding="utf-8"))
        raw_doc["source_media"][0]["stored_path"] = (
            rf"Z:\AltroPC\ClipFlow\data\Projects\Vecchio Progetto\source\{Path(legacy_media.stored_path).name}"
        )
        old_json_path.write_text(json.dumps(raw_doc, indent=2), encoding="utf-8")

        # 2. Open via new clean-layout ProjectManager pointing at I Miei Progetti + legacy fallback
        new_pm = ProjectManager(
            ws_root / "I Miei Progetti",
            db_path,
            legacy_projects_dir=legacy_projects,
            clean_layout=True,
        )
        reopened = new_pm.open_project(old_proj.id)
        self.assertEqual(reopened.id, old_proj.id)
        self.assertEqual(
            reopened.source_media[0].stored_path,
            f"source/{Path(legacy_media.stored_path).name}",
        )
        resolved = new_pm.resolve_media_file(old_proj.id, reopened.source_media[0].stored_path)
        self.assertTrue(resolved.is_file())
        self.assertEqual(new_pm.get_project_renders_dir(old_proj.id).name, "renders")
        self.assertEqual(len(new_pm.list_recent_projects()), 1)

    def test_usb_workspace_relocation_simulation(self) -> None:
        usb_a = self.root / "Drive_E_ClipFlow"
        usb_b = self.root / "Drive_F_NuovoPC" / "ClipFlow_USB"

        # Build workspace on simulated Drive E:
        ws_a = resolve_workspace_paths(usb_a)
        pm_a = ProjectManager(ws_a.projects_dir, ws_a.database_path, clean_layout=True)
        sfm_a = SourceFileManager(pm_a)
        tr_a = GroqTranscriptionService(pm_a)
        tl_a = LLMTranslationService(pm_a, tr_a)
        sub_a = SubtitleService(pm_a, tr_a, tl_a, frame_cache_dir=ws_a.frame_cache_dir)
        music_a = MusicService(ws_a.music_dir)
        settings_a = SettingsService(pm_a, last_settings_path=ws_a.last_settings_path)
        prefs_a = PreferencesService(ws_a.preferences_path)
        render_a = RenderService(
            pm_a,
            tr_a,
            sub_a,
            render_cache_dir=ws_a.render_cache_dir,
            music_service=music_a,
            settings_service=settings_a,
        )

        proj = pm_a.create_project("Video USB")
        with self.sample_mp4.open("rb") as fh:
            proj = sfm_a.import_video(proj.id, "clip_usb.mp4", fh)
        media = proj.source_media[0]
        settings_a.save_project_settings(
            proj.id,
            ProjectSettings(aspect_ratio="9:16", crop_offset_percent=35.0, output_mode="short"),
        )
        pm_a.export_readable_texts(
            proj.id,
            transcript_segments=[{"id": "s1", "start": 0.0, "end": 1.0, "text": "مرحبا"}],
        )

        # Save user preferences via API (PUT /api/preferences)
        # and browser render via API (POST /renders/save-browser)
        mp4_bytes = self.sample_mp4.read_bytes()
        with (
            patch.object(api, "project_manager", pm_a),
            patch.object(api, "render_service", render_a),
            patch.object(api, "preferences_service", prefs_a),
        ):
            pref_payload = json.dumps(
                {
                    "language": "it",
                    "custom_presets": [{"id": "cp-1", "name": "Viola USB", "style": {"box_color": "#B061FF"}}],
                    "last_view": "hub",
                }
            ).encode("utf-8")
            st_pref, _, _ = asyncio.run(
                _asgi_request(
                    "PUT",
                    "/api/preferences",
                    body=pref_payload,
                    headers=[(b"content-type", b"application/json")],
                )
            )
            self.assertEqual(st_pref, 200)

            mp_body, mp_ct = _build_multipart_upload(
                "file",
                "video-usb-9x16.mp4",
                mp4_bytes,
                extra_fields={
                    "aspect_ratio": "9:16",
                    "output_mode": "short",
                    "quality_preset": "balanced",
                    "source_media_id": str(media.id),
                },
            )
            st_save, _, save_body = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{proj.id}/renders/save-browser",
                    body=mp_body,
                    headers=[(b"content-type", mp_ct.encode("ascii"))],
                )
            )
            self.assertEqual(st_save, 201, f"save-browser failed: {save_body!r}")
            saved_entry = json.loads(save_body.decode("utf-8"))
            self.assertEqual(saved_entry["source"], "browser")
            self.assertIn("Short_9x16", saved_entry["filename"])

        # Assert NO absolute usb_a path leaked into SQLite or any JSON inside usb_a
        old_root_str = str(usb_a.resolve()).casefold()
        for json_file in usb_a.rglob("*.json"):
            content = json_file.read_text(encoding="utf-8").casefold()
            self.assertNotIn(old_root_str, content, f"Absolute path leaked into {json_file}")
        conn = sqlite3.connect(ws_a.database_path)
        try:
            rows = conn.execute("SELECT id, name, folder_name FROM projects").fetchall()
            for row in rows:
                for col in row:
                    self.assertNotIn(old_root_str, str(col).casefold())
        finally:
            conn.close()

        # Simulate physically moving USB directory to a completely different path (Drive F:)
        usb_b.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(usb_a), str(usb_b))
        self.assertFalse(usb_a.exists())

        # Re-instantiate EVERY service strictly against usb_b
        ws_b = resolve_workspace_paths(usb_b)
        pm_b = ProjectManager(ws_b.projects_dir, ws_b.database_path, clean_layout=True)
        tr_b = GroqTranscriptionService(pm_b)
        tl_b = LLMTranslationService(pm_b, tr_b)
        sub_b = SubtitleService(pm_b, tr_b, tl_b, frame_cache_dir=ws_b.frame_cache_dir)
        music_b = MusicService(ws_b.music_dir)
        settings_b = SettingsService(pm_b, last_settings_path=ws_b.last_settings_path)
        prefs_b = PreferencesService(ws_b.preferences_path)
        render_b = RenderService(
            pm_b,
            tr_b,
            sub_b,
            render_cache_dir=ws_b.render_cache_dir,
            music_service=music_b,
            settings_service=settings_b,
        )

        recent = pm_b.list_recent_projects()
        self.assertEqual(len(recent), 1)
        self.assertEqual(recent[0]["render_count"], 1)

        reopened = pm_b.open_project(proj.id)
        resolved_media = pm_b.resolve_media_file(proj.id, reopened.source_media[0].stored_path)
        self.assertTrue(resolved_media.is_file())
        self.assertTrue(str(resolved_media.resolve()).startswith(str(usb_b.resolve())))

        renders = render_b.list_rendered_videos(proj.id)
        self.assertEqual(len(renders), 1)
        self.assertEqual(renders[0].source, "browser")
        self.assertTrue(render_b.resolve_render_file(proj.id, renders[0].filename).is_file())

        loaded_settings = settings_b.get_project_settings(proj.id)
        self.assertEqual(loaded_settings.crop_offset_percent, 35.0)
        self.assertEqual(loaded_settings.output_mode, "short")

        loaded_prefs = prefs_b.get_preferences()
        self.assertEqual(loaded_prefs.language, "it")
        self.assertEqual(loaded_prefs.custom_presets[0]["name"], "Viola USB")

        texts_after = pm_b.get_project_texts_dir(proj.id, create=False)
        self.assertTrue((texts_after / "Trascrizione_Originale.txt").is_file())

    def test_cleanup_temporary_files_preserves_projects_and_prunes_cache(self) -> None:
        ws = resolve_workspace_paths(self.root / "CleanupWS")
        pm = ProjectManager(ws.projects_dir, ws.database_path, clean_layout=True)
        sfm = SourceFileManager(pm)
        proj = pm.create_project("Intatto")
        with self.sample_mp4.open("rb") as fh:
            sfm.import_video(proj.id, "keep.mp4", fh)
        keep_render = pm.get_project_renders_dir(proj.id) / "2026-12-23_12-00_Short_9x16.mp4"
        shutil.copy2(self.sample_mp4, keep_render)

        # Populate frame cache with 16 recent + 2 stale (>48h) PNGs + 1 orphan .tmp
        ws.frame_cache_dir.mkdir(parents=True, exist_ok=True)
        now = time.time()
        for i in range(16):
            png = ws.frame_cache_dir / f"frame_{i:02d}.png"
            png.write_bytes(b"PNGDATA")
            os.utime(png, (now - i * 10, now - i * 10))
        for j in range(2):
            stale = ws.frame_cache_dir / f"stale_{j}.png"
            stale.write_bytes(b"OLDPNG")
            os.utime(stale, (now - 48 * 3600, now - 48 * 3600))
        orphan_tmp = ws.frame_cache_dir / ".frame-orphan.tmp"
        orphan_tmp.write_bytes(b"orphan")

        # Populate render_cache with leftover temp folder and partial file
        stale_job_dir = ws.render_cache_dir / "aborted-job"
        stale_job_dir.mkdir(parents=True, exist_ok=True)
        (stale_job_dir / "output.partial.mp4").write_bytes(b"partial")
        (stale_job_dir / "subs.ass").write_text("[Script Info]\n", encoding="utf-8")

        stats = cleanup_temporary_files(ws, max_frame_cache_entries=12, max_frame_cache_age_hours=24)
        self.assertGreaterEqual(stats["removed_files"], 8)
        self.assertGreaterEqual(stats["removed_dirs"], 1)

        remaining_pngs = list(ws.frame_cache_dir.glob("*.png"))
        self.assertEqual(len(remaining_pngs), 12)
        self.assertFalse(orphan_tmp.exists())
        self.assertFalse(stale_job_dir.exists())

        # User assets must be 100% untouched
        self.assertTrue(keep_render.is_file())
        self.assertTrue((pm.get_project_media_dir(proj.id) / "keep.mp4").is_file())
        self.assertTrue(ws.database_path.is_file())

    def test_security_open_folder_save_browser_and_localhost_shutdown(self) -> None:
        ws = resolve_workspace_paths(self.root / "SecWS")
        pm = ProjectManager(ws.projects_dir, ws.database_path, clean_layout=True)
        tr = GroqTranscriptionService(pm)
        tl = LLMTranslationService(pm, tr)
        sub = SubtitleService(pm, tr, tl, frame_cache_dir=ws.frame_cache_dir)
        render_svc = RenderService(pm, tr, sub, render_cache_dir=ws.render_cache_dir)
        proj = pm.create_project("Sicurezza")

        opened_paths: list[Path] = []
        shutdown_called: list[bool] = []

        with (
            patch.object(api, "project_manager", pm),
            patch.object(api, "render_service", render_svc),
            patch.object(api, "folder_opener", side_effect=lambda p: opened_paths.append(p)),
            patch.object(api, "resolve_workspace_paths", return_value=ws),
        ):
            # 1. Valid open-folder calls
            for sub_key in ("root", "renders", "texts"):
                st, _, _ = asyncio.run(
                    _asgi_request(
                        "POST",
                        f"/api/projects/{proj.id}/open-folder",
                        body=json.dumps({"subfolder": sub_key}).encode("utf-8"),
                        headers=[(b"content-type", b"application/json")],
                    )
                )
                self.assertEqual(st, 200)
            self.assertEqual(len(opened_paths), 3)
            proj_root = pm.project_directory_for(proj.id).resolve()
            for p in opened_paths:
                p.relative_to(proj_root)

            # 2. Traversal subfolder rejected (422)
            st_bad_sub, _, _ = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{proj.id}/open-folder",
                    body=json.dumps({"subfolder": "../../Windows"}).encode("utf-8"),
                    headers=[(b"content-type", b"application/json")],
                )
            )
            self.assertEqual(st_bad_sub, 422)

            # 3. save-browser rejects path traversal filename & non-MP4 payload
            bad_body, bad_ct = _build_multipart_upload("file", "../../evil.mp4", self.sample_mp4.read_bytes())
            st_trav, _, _ = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{proj.id}/renders/save-browser",
                    body=bad_body,
                    headers=[(b"content-type", bad_ct.encode("ascii"))],
                )
            )
            self.assertEqual(st_trav, 422)

            junk_body, junk_ct = _build_multipart_upload("file", "fake.mp4", b"NOT_AN_MP4_PAYLOAD")
            st_junk, _, _ = asyncio.run(
                _asgi_request(
                    "POST",
                    f"/api/projects/{proj.id}/renders/save-browser",
                    body=junk_body,
                    headers=[(b"content-type", junk_ct.encode("ascii"))],
                )
            )
            self.assertEqual(st_junk, 422)

            # 4. Shutdown endpoint rejects remote IP (403) and accepts localhost (200)
            st_remote, _, _ = asyncio.run(
                _asgi_request("POST", "/api/system/shutdown", client=("192.168.1.42", 44444))
            )
            self.assertEqual(st_remote, 403)

            api.set_shutdown_trigger(lambda: shutdown_called.append(True))
            try:
                st_local, _, body_local = asyncio.run(
                    _asgi_request("POST", "/api/system/shutdown", client=("127.0.0.1", 44444))
                )
                self.assertEqual(st_local, 200)
                self.assertEqual(json.loads(body_local.decode("utf-8"))["status"], "shutting_down")
                time.sleep(0.25)
                self.assertEqual(shutdown_called, [True])
            finally:
                api.set_shutdown_trigger(None)

    def test_portable_builder_layout_and_csc_compilation(self) -> None:
        self.assertIn("AppDomain.CurrentDomain.BaseDirectory", LAUNCH_CS_SOURCE)
        self.assertIn("CLIPFLOW_WORKSPACE_DIR", LAUNCH_CS_SOURCE)
        self.assertIn("/api/system/shutdown", STOP_CS_SOURCE)

        out_dir = self.root / "ClipFlow_Portatile_Test"
        summary = build_portable_package(
            output_dir=out_dir,
            with_python_embed=False,
            include_ffmpeg=False,
            include_env=False,
        )
        for expected in (
            out_dir / "I Miei Progetti",
            out_dir / "La Mia Musica",
            out_dir / "I Miei Font",
            out_dir / "_Sistema" / "app" / "main.py",
            out_dir / "_Sistema" / "app" / "config.py",
            out_dir / "_Sistema" / "dati",
            out_dir / "_Sistema" / ".env.example",
            out_dir / "LEGGIMI.txt",
        ):
            self.assertTrue(expected.exists(), f"Missing expected portable artifact: {expected}")
        self.assertFalse((out_dir / "_Sistema" / ".env").exists())
        self.assertGreaterEqual(int(summary["fonts_copied"]), 1)
        self.assertTrue((out_dir / "I Miei Font" / "Cairo-Regular.ttf").is_file())

        csc = find_csc_exe()
        if csc is not None:
            self.assertEqual(summary["launcher_mode"], "exe")
            for exe_name in ("Avvia ClipFlow.exe", "Chiudi ClipFlow.exe"):
                exe_path = out_dir / exe_name
                self.assertTrue(exe_path.is_file(), f"Missing compiled launcher: {exe_name}")
                self.assertEqual(exe_path.read_bytes()[:2], b"MZ")
        else:
            self.assertEqual(summary["launcher_mode"], "vbs")
            self.assertTrue((out_dir / "Avvia ClipFlow.vbs").is_file())
            self.assertTrue((out_dir / "Chiudi ClipFlow.vbs").is_file())


if __name__ == "__main__":
    unittest.main()
