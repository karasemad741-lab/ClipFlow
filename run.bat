@echo off
cd /d "%~dp0"
set PYTHONUNBUFFERED=1
if not exist "venv\Scripts\python.exe" (
    echo Errore: non trovo il virtual environment in venv.
    pause
    exit /b 1
)
"venv\Scripts\python.exe" "main.py"
if errorlevel 1 (
    echo ClipFlow si e' chiuso con un errore. Controlla data\logs\clipflow.log.
    pause
)
