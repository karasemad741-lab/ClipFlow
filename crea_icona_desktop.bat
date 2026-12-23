@echo off
setlocal
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
set "VBS_TARGET=%APP_DIR%\start_clipflow_silent.vbs"
set "ICO_PATH=%APP_DIR%\frontend\static\clipflow.ico"

if not exist "%VBS_TARGET%" (
    echo ERRORE: start_clipflow_silent.vbs non trovato in "%APP_DIR%".
    pause
    exit /b 1
)

if not exist "%ICO_PATH%" (
    echo ATTENZIONE: icona "%ICO_PATH%" non trovata, uso icona di sistema.
    set "ICO_PATH=%SystemRoot%\System32\shell32.dll,115"
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$desktop = [Environment]::GetFolderPath('Desktop');" ^
    "$lnkPath = Join-Path $desktop 'ClipFlow.lnk';" ^
    "$ws = New-Object -ComObject WScript.Shell;" ^
    "$sc = $ws.CreateShortcut($lnkPath);" ^
    "$sc.TargetPath = '%SystemRoot%\System32\wscript.exe';" ^
    "$sc.Arguments = '\"%VBS_TARGET%\"';" ^
    "$sc.WorkingDirectory = '%APP_DIR%';" ^
    "$sc.Description = 'ClipFlow — Studio Sottotitoli e Montaggio (avvio silenzioso)';" ^
    "$sc.IconLocation = '%ICO_PATH%';" ^
    "$sc.Save();" ^
    "Write-Host ('Collegamento creato sul Desktop: ' + $lnkPath)"

if errorlevel 1 (
    echo Impossibile creare l'icona sul Desktop.
    pause
    exit /b 1
)

echo.
echo Icona "ClipFlow" creata con successo sul Desktop!
echo Per arrestare ClipFlow in qualsiasi momento puoi eseguire stop_clipflow.vbs.
pause
endlocal
