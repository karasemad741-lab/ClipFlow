from __future__ import annotations

import json
import re
import shutil
import sys
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_OUTPUT_DIR = ROOT_DIR / "public"
ALLOWED_FONT_SUFFIXES = {".ttf", ".otf", ".woff2"}
ALLOWED_FONT_EXTRAS = {"OFL.txt"}
IGNORED_STATIC_NAMES = {".DS_Store", "Thumbs.db", "__pycache__"}

MODE_SNIPPET = '  <script>window.CLIPFLOW_MODE = "web-vercel";</script>\n'
FIRST_SCRIPT_RE = re.compile(r'([ \t]*<script\s+src="/static/js/)', re.IGNORECASE)
WEIGHT_SUFFIX_RE = re.compile(
    r"[-_ ]+(?:regular|bold|italic|bolditalic|medium|semibold|extrabold|light|thin|black|heavy|variablefont.*)$",
    re.IGNORECASE,
)

# Curated open-source OFL font metadata (100% stdlib, zero external build dependencies)
CURATED_FONT_META: dict[str, dict[str, str]] = {
    "cairo": {"name": "Cairo", "family": "Cairo", "category": "bilingual"},
    "tajawal": {"name": "Tajawal", "family": "Tajawal", "category": "bilingual"},
    "almarai": {"name": "Almarai", "family": "Almarai", "category": "bilingual"},
    "alexandria": {"name": "Alexandria", "family": "Alexandria", "category": "bilingual"},
    "ibmplexsansarabic": {
        "name": "IBM Plex Sans Arabic",
        "family": "IBM Plex Sans Arabic",
        "category": "bilingual",
    },
    "readexpro": {"name": "Readex Pro", "family": "Readex Pro", "category": "bilingual"},
    "rubik": {"name": "Rubik", "family": "Rubik", "category": "bilingual"},
    "montserrat": {"name": "Montserrat", "family": "Montserrat", "category": "latin"},
    "poppins": {"name": "Poppins", "family": "Poppins", "category": "latin"},
    "bebasneue": {"name": "Bebas Neue", "family": "Bebas Neue", "category": "latin"},
    "anton": {"name": "Anton", "family": "Anton", "category": "latin"},
}


CURATED_PICKER_KEYS = {"cairo", "tajawal"}
STATIC_FONTS_MANIFEST_REL = Path("fonts") / "manifest.json"
STATIC_AUDIO_PRESETS_MANIFEST_REL = Path("audio") / "presets" / "manifest.json"


def _load_static_audio_presets(static_src: Path) -> list[dict[str, Any]]:
    """Loads verified CC0/PD audio presets from frontend/static/audio/presets/manifest.json."""
    manifest_path = static_src / STATIC_AUDIO_PRESETS_MANIFEST_REL
    if not manifest_path.is_file():
        return []
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    presets: list[dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or not item.get("id") or not item.get("file"):
            continue
        mp3_path = static_src / "audio" / "presets" / str(item["file"])
        if not mp3_path.is_file():
            continue
        presets.append(item)
    return presets


def _load_static_font_manifest(static_src: Path) -> list[dict[str, Any]]:
    """Loads distinct curated Arabic + Latin OFL fonts from frontend/static/fonts/manifest.json."""
    manifest_path = static_src / STATIC_FONTS_MANIFEST_REL
    if not manifest_path.is_file():
        return []
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    entries: list[dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or not item.get("filename") or not item.get("family"):
            continue
        font_file = static_src / "fonts" / str(item["filename"])
        if not font_file.is_file():
            continue
        script = "ar" if item.get("script") == "ar" else "latin"
        cat = item.get("category")
        if cat not in {"arabic", "latin", "bilingual"}:
            cat = "arabic" if script == "ar" else "latin"
        entries.append(
            {
                "filename": str(item["filename"]),
                "name": str(item.get("name") or item["family"]),
                "family": str(item["family"]),
                "bold": bool(item.get("bold")),
                "category": cat,
                "script": script,
                "kind": str(item.get("kind") or "clean"),
                "weight": str(item.get("weight") or ("700" if item.get("bold") else "400")),
                "url": f"/static/fonts/{item['filename']}",
                "legacy": False,
            }
        )
    return entries


def _infer_font_meta(filename: str) -> dict[str, Any]:
    stem = Path(filename).stem
    raw_family = WEIGHT_SUFFIX_RE.sub("", stem).strip(" -_") or stem or "Cairo"
    key = re.sub(r"[^a-z0-9]+", "", raw_family.lower())
    curated = CURATED_FONT_META.get(key)
    if curated:
        name = curated["name"]
        family = curated["family"]
        category = curated["category"]
    else:
        spaced = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", raw_family).strip()
        name = spaced or raw_family
        family = name
        category = "arabic" if "arabic" in key or "arabi" in key else "latin"
    legacy = key not in CURATED_PICKER_KEYS
    return {
        "filename": filename,
        "name": name,
        "family": family,
        "bold": _is_bold_font(filename),
        "category": category,
        "script": "ar" if category in {"bilingual", "arabic"} else "latin",
        "kind": "clean" if not legacy else "legacy",
        "legacy": legacy,
    }


def _infer_font_family(filename: str) -> str:
    return str(_infer_font_meta(filename)["family"])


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
                font_entries.append(_infer_font_meta(entry.name))
            elif entry.name in ALLOWED_FONT_EXTRAS:
                shutil.copy2(entry, fonts_files_dst / entry.name)

    # Include distinct curated Arabic + Latin OFL fonts from frontend/static/fonts/manifest.json
    known_files = {str(f["filename"]).lower() for f in font_entries}
    for extra in _load_static_font_manifest(static_src):
        if str(extra["filename"]).lower() not in known_files:
            known_files.add(str(extra["filename"]).lower())
            font_entries.append(extra)

    category_order = {"bilingual": 0, "arabic": 1, "latin": 2}
    font_entries.sort(
        key=lambda f: (
            1 if f.get("legacy") else 0,
            0 if f["family"].lower() == "cairo" else 1,
            category_order.get(str(f.get("category") or ""), 3),
            str(f.get("name") or "").lower(),
            bool(f.get("bold")),
        )
    )

    (out / "api" / "fonts" / "index.json").write_text(
        json.dumps(font_entries, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    # 4. Verify bundled CC0/PD audio presets copied into public/static/audio/presets/
    audio_presets = _load_static_audio_presets(static_src)

    return {
        "output_dir": str(out),
        "static_files": static_count,
        "font_files": len(font_entries),
        "fonts": font_entries,
        "audio_presets": len(audio_presets),
    }


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    out = Path(args[0]) if args else DEFAULT_OUTPUT_DIR
    summary = build_vercel_public(source_root=ROOT_DIR, output_dir=out)
    print(
        f"Built Vercel public directory at {summary['output_dir']}: "
        f"{summary['static_files']} static files, {summary['font_files']} font files, "
        f"{summary['audio_presets']} audio presets."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
