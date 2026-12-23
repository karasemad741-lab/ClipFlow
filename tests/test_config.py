import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import config
from config import load_settings


class SettingsTests(unittest.TestCase):
    def test_defaults_and_localhost_binding(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            with patch.object(config, "ENV_FILE", Path(temporary_directory) / "missing.env"):
                with patch.dict(
                    os.environ,
                    {
                        "APP_HOST": "0.0.0.0",
                        "APP_PORT": "8765",
                        "GROQ_API_KEY": "",
                        "OPENROUTER_API_KEY": "",
                        "LLM_TRANSLATION_CHAIN": "",
                    },
                ):
                    settings = load_settings()

        self.assertEqual(settings.app_host, "0.0.0.0")
        self.assertEqual(settings.app_port, 8765)
        self.assertEqual(
            settings.llm_translation_chain,
            config.DEFAULT_LLM_TRANSLATION_CHAIN,
        )
        self.assertFalse(settings.openrouter_api_key)

    def test_rejects_non_local_bind_address(self) -> None:
        with patch.dict(os.environ, {"APP_HOST": "8.8.8.8"}):
            with self.assertRaisesRegex(ValueError, "APP_HOST must be 0.0.0.0 or 127.0.0.1"):
                load_settings()

    def test_rejects_invalid_port(self) -> None:
        with patch.dict(os.environ, {"APP_PORT": "70000"}):
            with self.assertRaisesRegex(ValueError, "APP_PORT must be an integer"):
                load_settings()

    def test_env_file_fills_empty_environment_and_cleans_quoted_api_key(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            env_file = Path(temporary_directory) / ".env"
            env_file.write_bytes(b'GROQ_API_KEY="  gsk_test_key  "\r\n')
            with patch.object(config, "ENV_FILE", env_file), patch.dict(
                os.environ,
                {"GROQ_API_KEY": " \r\n "},
            ):
                settings = load_settings()

        self.assertEqual(settings.groq_api_key, "gsk_test_key")

    def test_nonempty_environment_api_key_takes_precedence_over_env_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            env_file = Path(temporary_directory) / ".env"
            env_file.write_text("GROQ_API_KEY=file-value\n", encoding="utf-8")
            with patch.object(config, "ENV_FILE", env_file), patch.dict(
                os.environ,
                {"GROQ_API_KEY": "  environment-value  "},
            ):
                settings = load_settings()

        self.assertEqual(settings.groq_api_key, "environment-value")

if __name__ == "__main__":
    unittest.main()
