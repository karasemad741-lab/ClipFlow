from __future__ import annotations

import argparse
import ctypes
import logging
import sys
import threading
import webbrowser

import uvicorn

from backend.api import app, set_shutdown_trigger
from backend.services.cleanup_service import cleanup_temporary_files
from config import load_settings, resolve_workspace_paths

_POLLING_GET_PATHS = (
    "/translations/",
    "/transcriptions/",
    "/renders/",
    "/downloads/",
    "/shorts/jobs/",
)


class _PollingAccessLogFilter(logging.Filter):
    """Suppress repetitive 2xx/3xx polling GET access logs while keeping errors & mutations."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:
            return True
        if '"GET ' not in message:
            return True
        if any(segment in message for segment in _POLLING_GET_PATHS):
            # Keep 4xx / 5xx polling errors visible
            if '" 4' in message or '" 5' in message:
                return True
            return False
        return True


def _disable_windows_quick_edit() -> bool:
    """Disable Windows Console QuickEdit mode so clicking in CMD never freezes stdout."""
    if sys.platform != "win32":
        return False
    STD_INPUT_HANDLE = -10
    ENABLE_QUICK_EDIT_MODE = 0x0040
    ENABLE_EXTENDED_FLAGS = 0x0080
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.GetStdHandle(STD_INPUT_HANDLE)
        if not handle or handle == -1:
            return False
        mode = ctypes.c_uint32()
        if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            return False
        new_mode = (mode.value & ~ENABLE_QUICK_EDIT_MODE) | ENABLE_EXTENDED_FLAGS
        return bool(kernel32.SetConsoleMode(handle, new_mode))
    except (AttributeError, OSError, ValueError):
        return False


def configure_logging() -> None:
    log_dir = resolve_workspace_paths().logs_dir
    log_dir.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[
            logging.FileHandler(log_dir / "clipflow.log", encoding="utf-8"),
            logging.StreamHandler(),
        ],
        force=True,
    )
    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, _PollingAccessLogFilter) for f in access_logger.filters):
        access_logger.addFilter(_PollingAccessLogFilter())


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Avvia il server locale ClipFlow.")
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Non aprire automaticamente il browser all'avvio.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    _disable_windows_quick_edit()
    settings = load_settings()
    configure_logging()
    cleanup_temporary_files(resolve_workspace_paths())
    browser_host = "127.0.0.1"
    url = f"http://{browser_host}:{settings.app_port}"
    if not args.no_browser:
        threading.Timer(1.0, webbrowser.open, args=(url,)).start()
    config = uvicorn.Config(
        app,
        host="0.0.0.0",
        port=settings.app_port,
        log_config=None,
    )
    server = uvicorn.Server(config)
    set_shutdown_trigger(lambda: setattr(server, "should_exit", True))
    try:
        server.run()
    finally:
        set_shutdown_trigger(None)


if __name__ == "__main__":
    main()
