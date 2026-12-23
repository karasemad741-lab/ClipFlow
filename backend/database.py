from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator


ROOT_DIR = Path(__file__).resolve().parents[1]
DATABASE_PATH = ROOT_DIR / "data" / "clipflow.db"
DATABASE_SCHEMA_VERSION = 1


class Database:
    def __init__(self, path: Path = DATABASE_PATH) -> None:
        self.path = Path(path)

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 30000")
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            yield connection
        finally:
            connection.close()

    def initialize(self) -> None:
        with self._connection() as connection:
            connection.execute("PRAGMA journal_mode = WAL")
            version = connection.execute("PRAGMA user_version").fetchone()[0]
            if version > DATABASE_SCHEMA_VERSION:
                raise RuntimeError(
                    f"Schema SQLite {version} non supportato; "
                    f"questa versione dell'app supporta fino a {DATABASE_SCHEMA_VERSION}."
                )
            if version == 0:
                connection.execute("BEGIN IMMEDIATE")
                try:
                    connection.execute(
                        """
                        CREATE TABLE projects (
                            id TEXT PRIMARY KEY,
                            name TEXT NOT NULL,
                            folder_name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                            created_at TEXT NOT NULL,
                            updated_at TEXT NOT NULL,
                            last_opened_at TEXT NOT NULL,
                            schema_version INTEGER NOT NULL
                                CHECK (schema_version >= 1)
                        )
                        """
                    )
                    connection.execute(
                        """
                        CREATE INDEX idx_projects_recent
                        ON projects (last_opened_at DESC, updated_at DESC)
                        """
                    )
                    connection.execute(f"PRAGMA user_version = {DATABASE_SCHEMA_VERSION}")
                    connection.commit()
                except Exception:
                    connection.rollback()
                    raise

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        self.initialize()
        with self._connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                yield connection
                connection.commit()
            except Exception:
                connection.rollback()
                raise

    def insert_project(
        self,
        project_id: str,
        name: str,
        folder_name: str,
        created_at: str,
        updated_at: str,
        schema_version: int,
    ) -> None:
        with self.transaction() as connection:
            connection.execute(
                """
                INSERT INTO projects
                    (id, name, folder_name, created_at, updated_at, last_opened_at, schema_version)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    name,
                    folder_name,
                    created_at,
                    updated_at,
                    updated_at,
                    schema_version,
                ),
            )

    def get_project(self, project_id: str) -> dict[str, object] | None:
        self.initialize()
        with self._connection() as connection:
            row = connection.execute(
                "SELECT * FROM projects WHERE id = ?",
                (project_id,),
            ).fetchone()
        return dict(row) if row else None

    def list_recent_projects(self) -> list[dict[str, object]]:
        self.initialize()
        with self._connection() as connection:
            rows = connection.execute(
                """
                SELECT id, name, created_at, updated_at, last_opened_at
                FROM projects
                ORDER BY last_opened_at DESC, updated_at DESC, name COLLATE NOCASE
                """
            ).fetchall()
        return [dict(row) for row in rows]

    def sync_project(
        self,
        project_id: str,
        name: str,
        updated_at: str,
        schema_version: int,
        opened_at: str,
    ) -> None:
        with self.transaction() as connection:
            result = connection.execute(
                """
                UPDATE projects
                SET name = ?, updated_at = ?, schema_version = ?, last_opened_at = ?
                WHERE id = ?
                """,
                (name, updated_at, schema_version, opened_at, project_id),
            )
            if result.rowcount != 1:
                raise KeyError(project_id)
