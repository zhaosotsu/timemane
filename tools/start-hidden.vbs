' TimeMane hidden launcher
' Starts the bell server without a console window and appends output to data\server.log
' Used by the Windows Startup shortcut created by tools\autostart.bat
Option Explicit

Dim fso, shell, root, dataDir, logFile, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = root

dataDir = root & "\data"
If Not fso.FolderExists(dataDir) Then fso.CreateFolder dataDir
logFile = dataDir & "\server.log"

cmd = "cmd /c echo. >> """ & logFile & """ & echo [TimeMane] server start >> """ & logFile & """ & node src\server.js >> """ & logFile & """ 2>&1"
shell.Run cmd, 0, False
