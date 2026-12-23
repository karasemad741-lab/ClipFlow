from __future__ import annotations

import json
import re
import shutil
import sys
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_OUTPUT_DIR = ROOT_DIR / "public"
ALLOWED_FONT_SUFFIXES = {".ttf", ".otf"}
ALLOWED_FONT_EXTRAS = {"OFL.txt"}
IGNORED_STATIC_NAMES = {".DS_Store", "Thumbs.db", "__pycache__"}

MODE_SNIPPET = '  <script>window.CLIPFLOW_MODE = "web-vercel";</script>\n'
FIRST_SCRIPT_RE = re.compile(r'([ \t]*<script\s+src="/static/js/)', re.IGNORECASE)
WEIGHT_SUFFIX_RE = re.compile(
    r"[-_ ]+(?:regular|bold|italic|bolditalic|medium|semibold|extrabold|light|thin|black|heavy|variablefont.*)$",
    re.IGNORECASE,
)


def _infer_font_family(filename: str) -> str:
    stem = Path(filename).stem
    family = WEIGHT_SUFFIX_RE.sub("", stem).strip(" -_")
    return family or stem or "Cairo"


def _is_bold_font(filename: str) -> bool:
    return bool(re.search(r"bold|700|800|heavy|black", filename, re.IGNORECASE))


def _inject_web_vercel_mode(html_text: str) -> str:
    if 'window.CLIPFLOW_MODE = "web-vercel"' in html_text:
        return html_text
    if FIRST_SCRIPT_RE.search(html_text):
        return FIRST_SCRIPT_RE.sub(lambda m: MODE_SNIPPET + m.group(1), html_text, count=1)
    if "</head>" in html_text:
        return html_text.replace("</head>", f"{MODE_SNIPPET}</head>", 1)
    return MODE_SNIPPET + html_text


def _copy_static_tree(src_dir: Path, dst_dir: Path) -> int:
    copied = 0
    for item in sorted(src_dir.rglob("*")):
        rel = item.relative_to(src_dir)
        if any(
            part in IGNORED_STATIC_NAMES or part.startswith(".") or part.endswith(".pyc")
            for part in rel.parts
        ):
            continue
        target = dst_dir / rel
        if item.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)
        copied += 1
    return copied


def build_vercel_public(
    *,
    source_root: Path = ROOT_DIR,
    output_dir: Path | None = None,
) -> dict[str, Any]:
    """Assemble the static Vercel output directory (public/) with zero private/backend files."""
    root = Path(source_root).resolve()
    out = Path(output_dir).resolve() if output_dir is not None else (root / "public")

    template_html = root / "frontend" / "templates" / "index.html"
    static_src = root / "frontend" / "static"
    fonts_src = root / "fonts"

    if not template_html.is_file():
        raise FileNotFoundError(f"Template frontend mancante: {template_html}")
    if not static_src.is_dir():
        raise FileNotFoundError(f"Cartella static mancante: {static_src}")

    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    # 1. Copy index.html injecting window.CLIPFLOW_MODE = "web-vercel" without touching template
    raw_html = template_html.read_text(encoding="utf-8")
    web_html = _inject_web_vercel_mode(raw_html)
    (out / "index.html").write_text(web_html, encoding="utf-8")

    # 2. Copy frontend/static -> public/static
    static_count = _copy_static_tree(static_src, out / "static")

    # 3. Copy fonts -> public/api/fonts/files/ + manifest public/api/fonts/index.json
    fonts_files_dst = out / "api" / "fonts" / "files"
    fonts_files_dst.mkdir(parents=True, exist_ok=True)
    font_entries: list[dict[str, Any]] = []
    if fonts_src.is_dir():
        for entry in sorted(fonts_src.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_file() or entry.name.startswith("."):
                continue
            if entry.suffix.lower() in ALLOWED_FONT_SUFFIXES:
                shutil.copy2(entry, fonts_files_dst / entry.name)
                font_entries.append(
                    {
                        "filename": entry.name,
                        "family": _infer_font_family(entry.name),
                        "bold": _is_bold_font(entry.name),
                    }
                )
            elif entry.name in ALLOWED_FONT_EXTRAS:
                shutil.copy2(entry, fonts_files_dst / entry.name)

    (out / "api" / "fonts" / "index.json").write_text(
        json.dumps(font_entries, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    return {
        "output_dir": str(out),
        "static_files": static_count,
        "font_files": len(font_entries),
        "fonts": font_entries,
    }


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    out = Path(args[0]) if args else DEFAULT_OUTPUT_DIR
    summary = build_vercel_public(source_root=ROOT_DIR, output_dir=out)
    print(
        f"Built Vercel public directory at {summary['output_dir']}: "
        f"{summary['static_files']} static files, {summary['font_files']} font files."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
