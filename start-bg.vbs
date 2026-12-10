' start-bg.vbs - start the control server in a console whose window stays invisible.
'
' Why this file exists:
'   1) cmd's "start /B" makes node share the caller's console, so the console
'      window cannot be closed while node is alive - closing it kills node.
'   2) Starting node with no console at all (CREATE_NO_WINDOW) breaks the
'      danmaku window: the powershell child then exits with code 5, silently.
'   3) ShellExecute with SW_HIDE gives us a real console whose window is simply
'      hidden: node keeps a console to hand down to powershell, and the caller's
'      window is free to close.
'
' Usage: wscript //nologo start-bg.vbs <workDir>
' Kept pure ASCII on purpose - wscript reads this file as ANSI, so Chinese
' comments would be garbled depending on the code page.
Option Explicit

Dim sh, wd
If WScript.Arguments.Count < 1 Then WScript.Quit 2

wd = WScript.Arguments(0)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = wd
sh.Run "cmd /c node app\server.js --ui > runtime\server.log 2>&1", 0, False
