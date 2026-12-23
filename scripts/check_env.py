from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PHASE_DIR = ROOT / "data" / "temp" / "phase0"


def run(args: list[str], timeout: int = 30) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def find_executable(name: str, candidates: list[Path]) -> tuple[Path | None, str | None]:
    found = shutil.which(name)
    if found:
        return Path(found), found
    for candidate in candidates:
        if candidate.is_file():
            return candidate, str(candidate)
    return None, None


def first_line(output: str) -> str:
    for line in output.splitlines():
        if line.strip():
            return line.strip()
    return ""


def main() -> int:
    PHASE_DIR.mkdir(parents=True, exist_ok=True)

    venv_python = ROOT / "venv" / "Scripts" / "python.exe"
    python_info = "MISSING"
    if venv_python.is_file():
        result = run([str(venv_python), "--version"])
        python_info = first_line(result.stdout or result.stderr) or "UNKNOWN"

    ffmpeg, ffmpeg_path = find_executable(
        "ffmpeg",
        [Path(r"C:\ffmpeg\bin\ffmpeg.exe"), ROOT.parent / "ffmpeg" / "bin" / "ffmpeg.exe"],
    )
    ffprobe, ffprobe_path = find_executable(
        "ffprobe",
        [Path(r"C:\ffmpeg\bin\ffprobe.exe"), ROOT.parent / "ffmpeg" / "bin" / "ffprobe.exe"],
    )
    node, node_path = find_executable("node", [Path(r"C:\Program Files\nodejs\node.exe")])
    ytdlp, ytdlp_path = find_executable("yt-dlp", [ROOT / "venv" / "Scripts" / "yt-dlp.exe"])

    ffmpeg_version = "MISSING"
    ffprobe_version = "MISSING"
    filter_status: dict[str, bool] = {}
    encoder_status: dict[str, bool] = {}

    if ffmpeg:
        result = run([str(ffmpeg), "-version"])
        ffmpeg_version = first_line(result.stdout or result.stderr)
        filters = run([str(ffmpeg), "-hide_banner", "-filters"]).stdout
        for name in ("subtitles", "ass", "sidechaincompress", "amix"):
            filter_status[name] = name in filters
        encoders = run([str(ffmpeg), "-hide_banner", "-encoders"]).stdout
        encoder_status["libx264"] = "libx264" in encoders
        encoder_status["aac"] = "aac" in encoders

    if ffprobe:
        result = run([str(ffprobe), "-version"])
        ffprobe_version = first_line(result.stdout or result.stderr)

    node_version = "MISSING"
    if node:
        result = run([str(node), "--version"])
        node_version = first_line(result.stdout or result.stderr)

    ytdlp_version = "MISSING"
    if ytdlp:
        result = run([str(ytdlp), "--version"])
        ytdlp_version = first_line(result.stdout or result.stderr)

    font_candidates = [
        ROOT / "fonts" / "Cairo-Regular.ttf",
        ROOT / "fonts" / "NotoSansArabic-Regular.ttf",
        Path(r"C:\Windows\Fonts\tahoma.ttf"),
        Path(r"C:\Windows\Fonts\arial.ttf"),
    ]
    font_file = next((path for path in font_candidates if path.is_file()), None)
    font_name = "Tahoma" if font_file and font_file.name.lower() == "tahoma.ttf" else (
        "Arial" if font_file and font_file.name.lower() == "arial.ttf" else (
            "Cairo" if font_file and "cairo" in font_file.name.lower() else (
                "Noto Sans Arabic" if font_file and "noto" in font_file.name.lower() else "DejaVu Sans"
            )
        )
    )

    ass_path = PHASE_DIR / "test.ass"
    frame_path = PHASE_DIR / "frame.png"
    ass_path.write_text(
        "\n".join(
            [
                "[Script Info]",
                "ScriptType: v4.00+",
                "PlayResX: 640",
                "PlayResY: 360",
                "",
                "[V4+ Styles]",
                "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
                f"Style: IT,{font_name},32,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,40,40,40,1",
                f"Style: AR,{font_name},32,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,3,40,40,80,1",
                "",
                "[Events]",
                "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
                "Dialogue: 0,0:00:00.00,0:00:05.00,IT,,0,0,0,,Hello ClipFlow 2026",
                "Dialogue: 0,0:00:00.00,0:00:05.00,AR,,0,0,0,,السلام عليكم ورحمة الله 2026",
                "",
            ]
        ),
        encoding="utf-8",
    )

    render_status = "NOT RUN"
    if ffmpeg:
        ass_arg = ass_path.relative_to(ROOT).as_posix()
        result = run(
            [
                str(ffmpeg),
                "-hide_banner",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=navy:s=640x360:d=5",
                "-vf",
                f"subtitles=filename={ass_arg}",
                "-frames:v",
                "1",
                str(frame_path),
            ],
            timeout=60,
        )
        render_status = "OK" if result.returncode == 0 and frame_path.is_file() else f"FAILED ({result.returncode})"
        if result.returncode != 0:
            (PHASE_DIR / "render.log").write_text(result.stderr, encoding="utf-8")

    print("CLIPFLOW FASE 0 - VERIFICA AMBIENTE")
    print(f"ROOT={ROOT}")
    print(f"VENV_PYTHON={python_info}")
    print(f"PYTHON_PATH={venv_python}")
    print(f"FFMPEG_PATH={ffmpeg_path or 'MISSING'}")
    print(f"FFMPEG_VERSION={ffmpeg_version}")
    print(f"FFPROBE_PATH={ffprobe_path or 'MISSING'}")
    print(f"FFPROBE_VERSION={ffprobe_version}")
    for name, available in filter_status.items():
        print(f"FILTER_{name.upper()}={'OK' if available else 'MISSING'}")
    for name, available in encoder_status.items():
        print(f"ENCODER_{name.upper()}={'OK' if available else 'MISSING'}")
    print(f"NODE_PATH={node_path or 'MISSING'}")
    print(f"NODE_VERSION={node_version}")
    print(f"YTDLP_PATH={ytdlp_path or 'MISSING'}")
    print(f"YTDLP_VERSION={ytdlp_version}")
    print(f"FONTS_DIR={(ROOT / 'fonts').is_dir()}")
    print(f"FONT_FILE={font_file or 'MISSING'}")
    print(f"ASS_PATH={ass_path}")
    print(f"RENDER_STATUS={render_status}")
    print(f"FRAME_PATH={frame_path}")

    return 0 if render_status == "OK" else 1


if __name__ == "__main__":
    sys.exit(main())
