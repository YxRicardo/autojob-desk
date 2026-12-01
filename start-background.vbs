' Starts Auto_Job in the background: no console window, and closing the browser does not stop it.
' Quit it from the page (the Quit button at the top right) or run the stop launcher.
' Keep this file ASCII-only: Windows Script Host reads it with the system code page.
Option Explicit

Dim fso, sh, root, port, stateUrl, logDir, logFile, ready, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = root

port = sh.ExpandEnvironmentStrings("%AUTO_JOB_PORT%")
If port = "%AUTO_JOB_PORT%" Or port = "" Then port = "4200"
stateUrl = "http://127.0.0.1:" & port & "/api/state"

If sh.Run("cmd /c where node >nul 2>nul", 0, True) <> 0 Then
  MsgBox "Node.js not found. Install it from https://nodejs.org and try again.", vbExclamation, "Auto_Job"
  WScript.Quit 1
End If

If Not DependenciesInstalled() Then
  ' First run: install in a visible window so progress and errors can be seen.
  sh.Run "cmd /c echo Installing dependencies... & npm install --no-audit --no-fund || pause", 1, True
  If Not DependenciesInstalled() Then
    MsgBox "Installing dependencies failed. Run npm install in the Auto_Job folder to see why.", vbExclamation, "Auto_Job"
    WScript.Quit 1
  End If
End If

logDir = root & "\logs"
If Not fso.FolderExists(logDir) Then fso.CreateFolder logDir
logFile = logDir & "\ui.log"
' Keep the log from growing without bound. A running server holds it open, which just skips the cleanup.
On Error Resume Next
If fso.FileExists(logFile) Then
  If fso.GetFile(logFile).Size > 1048576 Then fso.DeleteFile logFile, True
End If
On Error GoTo 0

' The server opens the page itself. stdin is NUL so it never waits for a keypress nobody can type.
sh.Run "cmd /c node ui\server.mjs <nul >>""" & logFile & """ 2>&1", 0, False

ready = False
For i = 1 To 40
  WScript.Sleep 500
  If IsUp(stateUrl) Then
    ready = True
    Exit For
  End If
Next
If Not ready Then
  MsgBox "Auto_Job did not start. See logs\ui.log for details.", vbExclamation, "Auto_Job"
  WScript.Quit 1
End If

Function DependenciesInstalled()
  ' ui\deps.mjs checks every package against package-lock.json: missing or older means npm install first.
  DependenciesInstalled = (sh.Run("cmd /c node ui\deps.mjs", 0, True) = 0)
End Function

Function IsUp(address)
  Dim request
  IsUp = False
  On Error Resume Next
  Set request = CreateObject("WinHttp.WinHttpRequest.5.1")
  request.SetProxy 1
  request.SetTimeouts 1000, 1000, 1000, 1000
  request.Open "GET", address, False
  request.Send
  If Err.Number = 0 Then IsUp = (request.Status = 200)
  On Error GoTo 0
End Function
