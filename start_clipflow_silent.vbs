' ClipFlow — Avvio silenzioso senza finestra terminale su Windows
Option Explicit

Dim fso, shell, scriptDir, pythonwPath, mainPyPath, serverUrl, ready, attempt
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
pythonwPath = fso.BuildPath(scriptDir, "venv\Scripts\pythonw.exe")
mainPyPath = fso.BuildPath(scriptDir, "main.py")
serverUrl = "http://127.0.0.1:8765"

Function IsServerHealthy(url)
    Dim http
    IsServerHealthy = False
    On Error Resume Next
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    If Err.Number <> 0 Then
        Err.Clear
        Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    End If
    If Err.Number = 0 Then
        http.SetTimeouts 600, 600, 600, 600
        http.Open "GET", url & "/health", False
        http.Send
        If Err.Number = 0 And http.Status = 200 Then
            IsServerHealthy = True
        End If
    End If
    On Error GoTo 0
End Function

' Se il server risponde gia, apri una scheda nel browser senza duplicare il processo
If IsServerHealthy(serverUrl) Then
    shell.Run serverUrl, 1, False
    WScript.Quit 0
End If

If Not fso.FileExists(pythonwPath) Then
    MsgBox "Virtual environment non trovato:" & vbCrLf & pythonwPath, vbCritical, "ClipFlow"
    WScript.Quit 1
End If

If Not fso.FileExists(mainPyPath) Then
    MsgBox "File principale non trovato:" & vbCrLf & mainPyPath, vbCritical, "ClipFlow"
    WScript.Quit 1
End If

shell.CurrentDirectory = scriptDir
' Avvia in background invisibile con --no-browser (una sola scheda aperta quando /health risponde 200)
shell.Run """" & pythonwPath & """ """ & mainPyPath & """ --no-browser", 0, False

ready = False
For attempt = 1 To 50
    WScript.Sleep 300
    If IsServerHealthy(serverUrl) Then
        ready = True
        Exit For
    End If
Next

If ready Then
    shell.Run serverUrl, 1, False
Else
    MsgBox "ClipFlow sta impiegando troppo tempo ad avviarsi." & vbCrLf & _
           "Controlla data\logs\clipflow.log o prova ad avviare run.bat per vedere il dettaglio.", _
           vbExclamation, "ClipFlow"
End If
