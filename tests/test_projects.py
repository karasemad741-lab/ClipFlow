import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend.project_manager import (
    ProjectConfirmationRequiredError,
    ProjectConflictError,
    ProjectDataError,
    ProjectManager,
)


class ProjectManagerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.projects_dir = self.root / "Projects"
        self.database_path = self.root / "clipflow.db"
        self.manager = ProjectManager(self.projects_dir, self.database_path)

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def test_create_project_writes_versioned_json_and_sqlite_index(self) -> None:
        project = self.manager.create_project("Primo progetto")
        project_dir = self.projects_dir / "Primo progetto"
        saved = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))

        self.assertEqual(saved["schema_version"], 2)
        self.assertEqual(saved["id"], str(project.id))
        self.assertEqual(saved["name"], "Primo progetto")
        for directory in ("source", "audio", "transcripts", "metadata", "drafts", "renders", "logs"):
            self.assertTrue((project_dir / directory).is_dir())
        self.assertEqual(self.manager.list_recent_projects()[0]["id"], str(project.id))

        connection = sqlite3.connect(self.database_path)
        try:
            journal_mode = connection.execute("PRAGMA journal_mode").fetchone()[0]
            columns = {
                row[1] for row in connection.execute("PRAGMA table_info(projects)").fetchall()
            }
        finally:
            connection.close()
        self.assertEqual(journal_mode.lower(), "wal")
        self.assertNotIn("description", columns)

    def test_open_after_manager_restart_and_autosave_preserve_project_data(self) -> None:
        created = self.manager.create_project("Ripresa")
        restarted_manager = ProjectManager(self.projects_dir, self.database_path)
        opened = restarted_manager.open_project(created.id)
        saved = restarted_manager.save_description(opened.id, "Note da conservare.")
        reopened = ProjectManager(self.projects_dir, self.database_path).open_project(saved.id)

        self.assertEqual(reopened.description, "Note da conservare.")
        self.assertEqual(reopened.id, created.id)

    def test_migrates_schema_zero_project_json_atomically(self) -> None:
        created = self.manager.create_project("Migrazione")
        project_file = self.projects_dir / "Migrazione" / "project.json"
        legacy_document = {
            "schema_version": 0,
            "id": str(created.id),
            "name": created.name,
            "created_at": created.created_at.isoformat(),
        }
        project_file.write_text(json.dumps(legacy_document), encoding="utf-8")

        migrated = self.manager.open_project(created.id)
        saved = json.loads(project_file.read_text(encoding="utf-8"))

        self.assertEqual(migrated.schema_version, 2)
        self.assertEqual(migrated.created_at, created.created_at)
        self.assertEqual(migrated.updated_at, created.created_at)
        self.assertEqual(saved["schema_version"], 2)
        self.assertEqual(saved["description"], "")
        self.assertEqual(saved["source_media"], [])
        self.assertEqual(list(project_file.parent.glob(".project.json.*.tmp")), [])

    def test_migrates_schema_one_project_json_and_preserves_notes(self) -> None:
        created = self.manager.create_project("Schema uno")
        project_file = self.projects_dir / created.name / "project.json"
        legacy_document = {
            "schema_version": 1,
            "id": str(created.id),
            "name": created.name,
            "description": "Nota già presente.",
            "created_at": created.created_at.isoformat(),
            "updated_at": created.updated_at.isoformat(),
        }
        project_file.write_text(json.dumps(legacy_document), encoding="utf-8")

        migrated = self.manager.open_project(created.id)
        saved = json.loads(project_file.read_text(encoding="utf-8"))

        self.assertEqual(migrated.schema_version, 2)
        self.assertEqual(migrated.description, "Nota già presente.")
        self.assertEqual(migrated.source_media, [])
        self.assertEqual(saved["schema_version"], 2)

    def test_rename_moves_project_without_losing_files(self) -> None:
        project = self.manager.create_project("Prima")
        source_file = self.projects_dir / "Prima" / "source" / "original.mp4"
        source_file.write_bytes(b"video")

        renamed = self.manager.rename_project(project.id, "Dopo")

        self.assertEqual(renamed.name, "Dopo")
        self.assertFalse((self.projects_dir / "Prima").exists())
        self.assertEqual(
            (self.projects_dir / "Dopo" / "source" / "original.mp4").read_bytes(),
            b"video",
        )
        self.assertEqual(self.manager.open_project(project.id).name, "Dopo")

    def test_delete_requires_confirmation_and_removes_only_selected_project(self) -> None:
        project = self.manager.create_project("Da eliminare")
        keep = self.manager.create_project("Da conservare")
        project_dir = self.projects_dir / "Da eliminare"

        with self.assertRaises(ProjectConfirmationRequiredError):
            self.manager.delete_project(project.id)
        self.assertTrue(project_dir.is_dir())

        self.manager.delete_project(project.id, confirmed=True)

        self.assertFalse(project_dir.exists())
        self.assertEqual([item["id"] for item in self.manager.list_recent_projects()], [str(keep.id)])

    def test_rejects_duplicate_and_unsafe_names_without_overwriting(self) -> None:
        project = self.manager.create_project("Sicuro")
        with self.assertRaises(ProjectConflictError):
            self.manager.create_project("Sicuro")
        with self.assertRaises(ValueError):
            self.manager.create_project("..\\fuori")
        self.assertTrue((self.projects_dir / "Sicuro" / "project.json").is_file())

    def test_rejects_unsupported_project_schema_without_rewriting_it(self) -> None:
        project = self.manager.create_project("Versione futura")
        project_file = self.projects_dir / project.name / "project.json"
        unsupported = {"schema_version": 99, "id": str(project.id)}
        project_file.write_text(json.dumps(unsupported), encoding="utf-8")

        with self.assertRaises(ProjectDataError):
            self.manager.open_project(project.id)
        self.assertEqual(json.loads(project_file.read_text(encoding="utf-8")), unsupported)

    def test_rejects_project_index_path_traversal(self) -> None:
        project = self.manager.create_project("Collegamento")
        connection = sqlite3.connect(self.database_path)
        try:
            connection.execute(
                "UPDATE projects SET folder_name = ? WHERE id = ?",
                ("..", str(project.id)),
            )
            connection.commit()
        finally:
            connection.close()

        with self.assertRaises(ProjectDataError):
            self.manager.open_project(project.id)


if __name__ == "__main__":
    unittest.main()
