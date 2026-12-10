@echo off
chcp 65001 >nul
cd /d "%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -File "tools\pin.ps1" -List
echo.
set "KW="
set /p KW=Keyword from the title above (empty = exit):
if "%KW%"=="" exit /b
echo.
set "UN="
set /p UN=Unpin instead? (y/N):
if /i "%UN%"=="y" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "tools\pin.ps1" "%KW%" -Unpin
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "tools\pin.ps1" "%KW%"
)
echo.
pause >nul
