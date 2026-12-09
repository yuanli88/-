@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 弹幕叠加

echo ================================
echo   弹幕叠加：采集 + 透明覆盖层
echo ================================
echo.
echo   关闭方法：Ctrl + Alt + D
echo   （覆盖层是鼠标穿透的，点不到，只能用快捷键关）
echo.

start "dyget-server" /min cmd /c "node app\server.js"
timeout /t 2 >nul

powershell -NoProfile -STA -ExecutionPolicy Bypass -File "app\danmaku.ps1"

taskkill /FI "WINDOWTITLE eq dyget-server*" /T /F >nul 2>&1
echo.
echo 已退出
timeout /t 2 >nul
