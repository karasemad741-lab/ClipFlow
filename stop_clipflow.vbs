' ClipFlow — Arresto pulito del server locale in ascolto sulla porta 8765
Option Explicit

Dim shell, psCmd, exitCode
Set shell = CreateObject("WScript.Shell")

psCmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command """ & _
        "$conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue; " & _
        "$pids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique); " & _
        "if (-not $pids) { exit 2 }; " & _
        "$stopped = 0; " & _
        "foreach ($p in $pids) { " & _
        "  $proc = Get-Process -Id $p -ErrorAction SilentlyContinue; " & _
        "  if ($proc -and $proc.ProcessName -match '^pythonw?$') { " & _
        "    Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; $stopped++ " & _
        "  } " & _
        "}; " & _
        "if ($stopped -gt 0) { exit 0 } else { exit 2 }"""

exitCode = shell.Run(psCmd, 0, True)

If exitCode = 0 Then
    MsgBox "ClipFlow è stato arrestato correttamente.", vbInformation, "ClipFlow"
Else
    MsgBox "ClipFlow non era in esecuzione sulla porta 8765.", vbInformation, "ClipFlow"
End If
