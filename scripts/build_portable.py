from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT_DIR = ROOT_DIR / "dist" / "ClipFlow_Portatile"
DEFAULT_EMBED_PYTHON_VERSION = "3.12.10"
CSC_CANDIDATES = (
    Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    Path(r"C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"),
)

LEGGIMI_TEXT = """ClipFlow Portatile — Guida Rapida / دليل سريع

1. Fai doppio clic su "Avvia ClipFlow.exe" per aprire l'app nel browser.
2. Tutti i tuoi progetti, video pronti e testi sono in "I Miei Progetti".
3. Quando hai finito, fai doppio clic su "Chiudi ClipFlow.exe" per liberare memoria.
4. Per spostare tutto su un altro PC o chiavetta USB, copia l'intera cartella.

١. اضغط مرتين على "Avvia ClipFlow.exe" لفتح البرنامج في المتصفح.
٢. كل مشاريعك وفيديوهاتك الجاهزة موجودة داخل "I Miei Progetti".
٣. عند الانتهاء، اضغط "Chiudi ClipFlow.exe" لإغلاق البرنامج وتوفير الذاكرة.
"""

LAUNCH_CS_SOURCE = r"""using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

namespace ClipFlowLauncher
{
    internal static class Program
    {
        private static int ResolvePort(string baseDir)
        {
            string[] envPaths = new[]
            {
                Path.Combine(baseDir, "_Sistema", ".env"),
                Path.Combine(baseDir, "_Sistema", "dati", ".env"),
                Path.Combine(baseDir, ".env")
            };
            foreach (string path in envPaths)
            {
                if (!File.Exists(path)) continue;
                try
                {
                    foreach (string rawLine in File.ReadAllLines(path))
                    {
                        string line = rawLine.Trim();
                        if (line.Length == 0 || line.StartsWith("#")) continue;
                        if (line.StartsWith("APP_PORT="))
                        {
                            string rawPort = line.Substring("APP_PORT=".Length).Trim().Trim('"', '\'');
                            int parsed;
                            if (int.TryParse(rawPort, out parsed) && parsed >= 1 && parsed <= 65535)
                            {
                                return parsed;
                            }
                        }
                    }
                }
                catch { }
            }
            return 8765;
        }

        private static bool IsHealthy(string healthUrl)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(healthUrl);
                req.Method = "GET";
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void OpenBrowser(string url)
        {
            ProcessStartInfo psi = new ProcessStartInfo(url);
            psi.UseShellExecute = true;
            Process.Start(psi);
        }

        [STAThread]
        private static int Main()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            int port = ResolvePort(baseDir);
            string baseUrl = "http://127.0.0.1:" + port;
            string healthUrl = baseUrl + "/health";

            if (IsHealthy(healthUrl))
            {
                OpenBrowser(baseUrl);
                return 0;
            }

            string appDir = Path.Combine(baseDir, "_Sistema", "app");
            string mainPy = Path.Combine(appDir, "main.py");
            if (!File.Exists(mainPy))
            {
                MessageBox.Show(
                    "File di sistema ClipFlow mancanti (_Sistema\\app\\main.py).\nملفات النظام غير موجودة.",
                    "ClipFlow",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            string[] pythonCandidates = new[]
            {
                Path.Combine(baseDir, "_Sistema", "python", "pythonw.exe"),
                Path.Combine(baseDir, "_Sistema", "python", "python.exe"),
                "pythonw.exe",
                "python.exe"
            };
            string pythonExe = null;
            foreach (string candidate in pythonCandidates)
            {
                if (!candidate.Contains("\\") || File.Exists(candidate))
                {
                    pythonExe = candidate;
                    break;
                }
            }
            if (pythonExe == null)
            {
                MessageBox.Show(
                    "Runtime Python non trovato in _Sistema\\python.\nلم يتم العثور على Python.",
                    "ClipFlow",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            ProcessStartInfo startInfo = new ProcessStartInfo();
            startInfo.FileName = pythonExe;
            startInfo.Arguments = "\"" + mainPy + "\" --no-browser";
            startInfo.WorkingDirectory = appDir;
            startInfo.UseShellExecute = false;
            startInfo.CreateNoWindow = true;
            startInfo.WindowStyle = ProcessWindowStyle.Hidden;
            startInfo.EnvironmentVariables["CLIPFLOW_WORKSPACE_DIR"] = baseDir;
            startInfo.EnvironmentVariables["PYTHONUNBUFFERED"] = "1";
            startInfo.EnvironmentVariables["PYTHONUTF8"] = "1";

            try
            {
                Process.Start(startInfo);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Impossibile avviare ClipFlow: " + ex.Message,
                    "ClipFlow",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            DateTime deadline = DateTime.UtcNow.AddSeconds(15);
            while (DateTime.UtcNow < deadline)
            {
                if (IsHealthy(healthUrl))
                {
                    OpenBrowser(baseUrl);
                    return 0;
                }
                Thread.Sleep(250);
            }

            MessageBox.Show(
                "ClipFlow sta impiegando più tempo del previsto ad avviarsi.\nControlla il log in _Sistema\\dati\\logs\\clipflow.log.\n\nتأخر تشغيل ClipFlow، يرجى مراجعة ملف السجل.",
                "ClipFlow",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning
            );
            return 1;
        }
    }
}
"""

STOP_CS_SOURCE = r"""using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

namespace ClipFlowStopper
{
    internal static class Program
    {
        private static int ResolvePort(string baseDir)
        {
            string[] envPaths = new[]
            {
                Path.Combine(baseDir, "_Sistema", ".env"),
                Path.Combine(baseDir, "_Sistema", "dati", ".env"),
                Path.Combine(baseDir, ".env")
            };
            foreach (string path in envPaths)
            {
                if (!File.Exists(path)) continue;
                try
                {
                    foreach (string rawLine in File.ReadAllLines(path))
                    {
                        string line = rawLine.Trim();
                        if (line.Length == 0 || line.StartsWith("#")) continue;
                        if (line.StartsWith("APP_PORT="))
                        {
                            string rawPort = line.Substring("APP_PORT=".Length).Trim().Trim('"', '\'');
                            int parsed;
                            if (int.TryParse(rawPort, out parsed) && parsed >= 1 && parsed <= 65535)
                            {
                                return parsed;
                            }
                        }
                    }
                }
                catch { }
            }
            return 8765;
        }

        private static bool IsHealthy(string healthUrl)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(healthUrl);
                req.Method = "GET";
                req.Timeout = 1000;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void TerminatePortablePythonFallback(string baseDir)
        {
            string portablePythonDir = Path.Combine(baseDir, "_Sistema", "python");
            string prefix = portablePythonDir.TrimEnd('\\') + "\\";
            foreach (string procName in new[] { "pythonw", "python" })
            {
                try
                {
                    foreach (Process proc in Process.GetProcessesByName(procName))
                    {
                        try
                        {
                            string exePath = proc.MainModule != null ? proc.MainModule.FileName : "";
                            if (exePath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                            {
                                proc.Kill();
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }
        }

        [STAThread]
        private static int Main()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            int port = ResolvePort(baseDir);
            string baseUrl = "http://127.0.0.1:" + port;
            string shutdownUrl = baseUrl + "/api/system/shutdown";
            string healthUrl = baseUrl + "/health";

            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(shutdownUrl);
                req.Method = "POST";
                req.ContentLength = 0;
                req.Timeout = 4000;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    // Clean shutdown triggered
                }
            }
            catch
            {
                // Server may already be stopped or unresponsive
            }

            DateTime deadline = DateTime.UtcNow.AddSeconds(3);
            while (DateTime.UtcNow < deadline && IsHealthy(healthUrl))
            {
                Thread.Sleep(200);
            }

            if (IsHealthy(healthUrl))
            {
                TerminatePortablePythonFallback(baseDir);
            }
            return 0;
        }
    }
}
"""

LAUNCH_VBS_FALLBACK = """Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
env = sh.Environment("PROCESS")
env("CLIPFLOW_WORKSPACE_DIR") = baseDir
env("PYTHONUNBUFFERED") = "1"
env("PYTHONUTF8") = "1"
pyw = baseDir & "\\_Sistema\\python\\pythonw.exe"
If Not fso.FileExists(pyw) Then pyw = "pythonw.exe"
cmd = Chr(34) & pyw & Chr(34) & " " & Chr(34) & baseDir & "\\_Sistema\\app\\main.py" & Chr(34)
sh.Run cmd, 0, False
"""

STOP_VBS_FALLBACK = """On Error Resume Next
Set http = CreateObject("MSXML2.XMLHTTP")
http.Open "POST", "http://127.0.0.1:8765/api/system/shutdown", False
http.Send ""
"""


def find_csc_exe() -> Path | None:
    for candidate in CSC_CANDIDATES:
        if candidate.is_file():
            return candidate
    found = shutil.which("csc.exe") or shutil.which("csc")
    return Path(found) if found else None


def compile_launcher_exe(
    cs_source: str,
    output_exe: Path,
    *,
    icon_path: Path | None = None,
    csc_path: Path | None = None,
) -> Path:
    """Compile a native C# WinExe launcher using Windows' built-in .NET csc.exe."""
    compiler = csc_path or find_csc_exe()
    if compiler is None or not compiler.is_file():
        raise FileNotFoundError("Compilatore C# (csc.exe) non trovato su questo sistema.")
    output_exe = Path(output_exe)
    output_exe.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="clipflow-csc-") as tmp_dir:
        source_file = Path(tmp_dir) / f"{output_exe.stem}.cs"
        source_file.write_text(cs_source, encoding="utf-8")
        cmd = [
            str(compiler),
            "/nologo",
            "/target:winexe",
            "/optimize+",
            "/reference:System.dll",
            "/reference:System.Windows.Forms.dll",
            f"/out:{output_exe}",
        ]
        if icon_path is not None and Path(icon_path).is_file():
            cmd.append(f"/win32icon:{Path(icon_path)}")
        cmd.append(str(source_file))
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
            shell=False,
        )
        if result.returncode != 0 or not output_exe.is_file():
            raise RuntimeError(
                f"Compilazione launcher fallita ({output_exe.name}): {result.stdout}\n{result.stderr}"
            )
    return output_exe


def _copy_app_tree(source_root: Path, app_dest: Path) -> None:
    if app_dest.exists():
        shutil.rmtree(app_dest)
    app_dest.mkdir(parents=True, exist_ok=True)
    ignore = shutil.ignore_patterns(
        "__pycache__",
        "*.pyc",
        "*.pyo",
        ".env",
        ".DS_Store",
        "Thumbs.db",
    )
    for filename in ("main.py", "config.py", "requirements.txt"):
        src_file = source_root / filename
        if src_file.is_file():
            shutil.copy2(src_file, app_dest / filename)
    for dirname in ("backend", "frontend"):
        src_dir = source_root / dirname
        if src_dir.is_dir():
            shutil.copytree(src_dir, app_dest / dirname, ignore=ignore)


def _copy_fonts(source_root: Path, fonts_dest: Path) -> int:
    fonts_dest.mkdir(parents=True, exist_ok=True)
    copied = 0
    src_fonts = source_root / "fonts"
    if src_fonts.is_dir():
        for item in src_fonts.iterdir():
            if item.is_file() and not item.is_symlink() and item.suffix.lower() in {".ttf", ".otf"}:
                shutil.copy2(item, fonts_dest / item.name)
                copied += 1
    return copied


def _copy_ffmpeg(ffmpeg_dest_bin: Path) -> bool:
    candidates = []
    which_ffmpeg = shutil.which("ffmpeg")
    if which_ffmpeg:
        candidates.append(Path(which_ffmpeg).parent)
    candidates.extend([Path(r"C:\ffmpeg\bin"), ROOT_DIR / "ffmpeg" / "bin"])
    source_bin = next(
        (d for d in candidates if (d / "ffmpeg.exe").is_file() and (d / "ffprobe.exe").is_file()),
        None,
    )
    if source_bin is None:
        return False
    ffmpeg_dest_bin.mkdir(parents=True, exist_ok=True)
    for item in source_bin.iterdir():
        if not item.is_file() or item.is_symlink():
            continue
        if item.name.lower() in {"ffmpeg.exe", "ffprobe.exe"} or item.suffix.lower() == ".dll":
            shutil.copy2(item, ffmpeg_dest_bin / item.name)
    return (ffmpeg_dest_bin / "ffmpeg.exe").is_file()


def _install_embedded_python(
    python_dest: Path,
    requirements_file: Path,
    *,
    python_version: str = DEFAULT_EMBED_PYTHON_VERSION,
) -> Path:
    """Download official Windows Python Embeddable zip, enable site-packages, and install runtime deps."""
    python_dest.mkdir(parents=True, exist_ok=True)
    python_exe = python_dest / "python.exe"
    if not python_exe.is_file():
        url = f"https://www.python.org/ftp/python/{python_version}/python-{python_version}-embed-amd64.zip"
        with tempfile.TemporaryDirectory(prefix="clipflow-pyembed-") as tmp_dir:
            zip_path = Path(tmp_dir) / f"python-{python_version}-embed-amd64.zip"
            print(f"[ClipFlow] Scarico Python Embeddable {python_version}...")
            req = urllib.request.Request(url, headers={"User-Agent": "ClipFlow-Portable-Builder/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp, zip_path.open("wb") as out:
                shutil.copyfileobj(resp, out)
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(python_dest)

    # Enable 'import site' and add ..\app & Lib\site-packages in python*._pth
    pth_files = list(python_dest.glob("python*._pth"))
    for pth in pth_files:
        lines = pth.read_text(encoding="utf-8").splitlines()
        updated: list[str] = []
        has_site = False
        has_app = False
        has_site_pkgs = False
        for line in lines:
            stripped = line.strip()
            if stripped in {"#import site", "import site"}:
                updated.append("import site")
                has_site = True
            else:
                if stripped == r"..\app":
                    has_app = True
                if stripped == r"Lib\site-packages":
                    has_site_pkgs = True
                updated.append(line)
        if not has_app:
            updated.insert(0, r"..\app")
        if not has_site_pkgs:
            updated.insert(1, r"Lib\site-packages")
        if not has_site:
            updated.append("import site")
        pth.write_text("\n".join(updated) + "\n", encoding="utf-8")

    site_packages = python_dest / "Lib" / "site-packages"
    site_packages.mkdir(parents=True, exist_ok=True)
    major_minor = ".".join(python_version.split(".")[:2])

    print(f"[ClipFlow] Installo dipendenze runtime in {site_packages} (Python {major_minor})...")
    pip_cmd = [
        sys.executable,
        "-m",
        "pip",
        "install",
        "--upgrade",
        "--target",
        str(site_packages),
        "--platform",
        "win_amd64",
        "--implementation",
        "cp",
        "--python-version",
        major_minor,
        "--only-binary=:all:",
        "-r",
        str(requirements_file),
    ]
    res = subprocess.run(pip_cmd, capture_output=True, text=True, check=False, shell=False)
    if res.returncode != 0:
        # Fallback: bootstrap pip inside the embedded python itself so pure-python packages install cleanly
        print("[ClipFlow] Avvio fallback get-pip nel runtime embeddable...")
        with tempfile.TemporaryDirectory(prefix="clipflow-getpip-") as tmp_dir:
            get_pip = Path(tmp_dir) / "get-pip.py"
            req = urllib.request.Request(
                "https://bootstrap.pypa.io/get-pip.py",
                headers={"User-Agent": "ClipFlow-Portable-Builder/1.0"},
            )
            with urllib.request.urlopen(req, timeout=120) as resp, get_pip.open("wb") as out:
                shutil.copyfileobj(resp, out)
            subprocess.run(
                [str(python_exe), str(get_pip), "--no-warn-script-location"],
                check=True,
                shell=False,
            )
        subprocess.run(
            [
                str(python_exe),
                "-m",
                "pip",
                "install",
                "--no-warn-script-location",
                "-r",
                str(requirements_file),
            ],
            check=True,
            shell=False,
        )

    # Dry-run import verification
    verify_cmd = [
        str(python_exe),
        "-c",
        "import fastapi, uvicorn, pydantic, fontTools, uharfbuzz; print('CLIPFLOW_EMBED_OK')",
    ]
    verify = subprocess.run(
        verify_cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
        check=False,
        shell=False,
    )
    if verify.returncode != 0 or "CLIPFLOW_EMBED_OK" not in verify.stdout:
        raise RuntimeError(
            f"Verifica dry-run del runtime Python embeddable fallita:\n{verify.stdout}\n{verify.stderr}"
        )
    return python_exe


def build_portable_package(
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    *,
    source_root: Path = ROOT_DIR,
    with_python_embed: bool = True,
    python_version: str = DEFAULT_EMBED_PYTHON_VERSION,
    include_ffmpeg: bool = True,
    include_env: bool = False,
) -> dict[str, object]:
    """Build an idempotent, USB-ready portable ClipFlow distribution folder."""
    output_dir = Path(output_dir).resolve()
    source_root = Path(source_root).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)

    # 1. Clean user-facing directories (preserved if already populated!)
    projects_dir = output_dir / "I Miei Progetti"
    music_dir = output_dir / "La Mia Musica"
    fonts_dir = output_dir / "I Miei Font"
    system_dir = output_dir / "_Sistema"
    app_dir = system_dir / "app"
    dati_dir = system_dir / "dati"
    ffmpeg_bin_dir = system_dir / "ffmpeg" / "bin"
    python_dir = system_dir / "python"

    for directory in (projects_dir, music_dir, fonts_dir, system_dir, dati_dir):
        directory.mkdir(parents=True, exist_ok=True)

    # 2. Copy app source & bundled fonts
    _copy_app_tree(source_root, app_dir)
    fonts_copied = _copy_fonts(source_root, fonts_dir)

    # 3. Copy .env.example (and optionally raw byte copy of .env WITHOUT reading/logging secrets)
    env_example_src = source_root / ".env.example"
    env_example_dst = system_dir / ".env.example"
    if env_example_src.is_file():
        shutil.copy2(env_example_src, env_example_dst)
    else:
        env_example_dst.write_text(
            "GROQ_API_KEY=\nOPENROUTER_API_KEY=\nAPP_HOST=0.0.0.0\nAPP_PORT=8765\n",
            encoding="utf-8",
        )
    env_copied = False
    if include_env:
        env_src = source_root / ".env"
        if env_src.is_file():
            shutil.copyfile(env_src, system_dir / ".env")
            env_copied = True

    # 4. Copy FFmpeg if requested and present on this machine
    ffmpeg_copied = _copy_ffmpeg(ffmpeg_bin_dir) if include_ffmpeg else False

    # 5. Embedded Python runtime (optional via --no-python-embed)
    python_embedded = False
    if with_python_embed:
        _install_embedded_python(
            python_dir,
            app_dir / "requirements.txt",
            python_version=python_version,
        )
        python_embedded = True

    # 6. Compile native C# WinExe launchers (or .vbs fallback if csc.exe missing)
    icon_file = source_root / "frontend" / "static" / "clipflow.ico"
    csc = find_csc_exe()
    launcher_mode = "vbs"
    if csc is not None:
        compile_launcher_exe(
            LAUNCH_CS_SOURCE,
            output_dir / "Avvia ClipFlow.exe",
            icon_path=icon_file if icon_file.is_file() else None,
            csc_path=csc,
        )
        compile_launcher_exe(
            STOP_CS_SOURCE,
            output_dir / "Chiudi ClipFlow.exe",
            icon_path=icon_file if icon_file.is_file() else None,
            csc_path=csc,
        )
        launcher_mode = "exe"
    else:
        (output_dir / "Avvia ClipFlow.vbs").write_text(LAUNCH_VBS_FALLBACK, encoding="utf-8")
        (output_dir / "Chiudi ClipFlow.vbs").write_text(STOP_VBS_FALLBACK, encoding="utf-8")

    # 7. Write concise bilingual LEGGIMI.txt
    (output_dir / "LEGGIMI.txt").write_text(LEGGIMI_TEXT, encoding="utf-8")

    return {
        "output_dir": str(output_dir),
        "launcher_mode": launcher_mode,
        "fonts_copied": fonts_copied,
        "ffmpeg_copied": ffmpeg_copied,
        "python_embedded": python_embedded,
        "env_copied": env_copied,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Crea la cartella portatile USB 1-clic di ClipFlow (Windows)."
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT_DIR,
        help="Cartella di destinazione del pacchetto portatile.",
    )
    parser.add_argument(
        "--with-python-embed",
        dest="with_python_embed",
        action="store_true",
        default=True,
        help="Scarica e configura il runtime Python Windows Embeddable (predefinito).",
    )
    parser.add_argument(
        "--no-python-embed",
        dest="with_python_embed",
        action="store_false",
        help="Salta il download di Python Embeddable (utile per test rapidi/CI).",
    )
    parser.add_argument(
        "--python-version",
        default=DEFAULT_EMBED_PYTHON_VERSION,
        help=f"Versione Python Embeddable Windows da scaricare (default: {DEFAULT_EMBED_PYTHON_VERSION}).",
    )
    parser.add_argument(
        "--no-ffmpeg",
        dest="include_ffmpeg",
        action="store_false",
        default=True,
        help="Non copiare ffmpeg.exe/ffprobe.exe dal PC corrente.",
    )
    parser.add_argument(
        "--include-env",
        action="store_true",
        default=False,
        help="Copia il file .env corrente in _Sistema/.env senza leggerne o stamparne i contenuti.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    summary = build_portable_package(
        output_dir=args.output,
        with_python_embed=args.with_python_embed,
        python_version=args.python_version,
        include_ffmpeg=args.include_ffmpeg,
        include_env=args.include_env,
    )
    print(f"Pacchetto portatile pronto in: {summary['output_dir']}")
    print(
        f"Launcher: {summary['launcher_mode']} | Font: {summary['fonts_copied']} | "
        f"FFmpeg: {summary['ffmpeg_copied']} | Python embed: {summary['python_embedded']} | "
        f".env incluso: {summary['env_copied']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
