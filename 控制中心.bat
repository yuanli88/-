@echo off
setlocal
cd /d "%~dp0danmaku-overlay"
title 弹幕控制中心

rem WorkBuddy 自带 Node 不在系统 PATH，Explorer 双击时补进去
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%~D\node.exe" set "PATH=%%~D;%PATH%"
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node 命令。先确认 Node.js 装好了，命令行敲 node -v 能出版本号。
  echo.
  pause
  exit /b 1
)

if not exist "app\server.js" goto nofiles
if not exist "app\control.html" goto nofiles

echo 启动控制端，最小化窗口，日志在那里面
start "dyget-server" /min cmd /c "chcp 65001 >nul & node app\server.js --ui"
ping -n 5 127.0.0.1 >nul

rem 优先用 Edge 的 app 模式开独立小窗；独立配置目录，别和抓弹幕那个浏览器混
set "EDGE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if defined EDGE (
  start "" "%EDGE%" --app=http://127.0.0.1:8787 --user-data-dir="..\ui-profile" --no-first-run --no-default-browser-check
) else (
  start "" http://127.0.0.1:8787
)

echo.
echo 控制中心已打开：http://127.0.0.1:8787
echo 网页里的按钮顺序：打开抖音 - 挑直播间 - 开始抓弹幕 - 打开弹幕窗
echo 要全停就点网页里的「全部停止」，再点「退出控制端」。
echo.
ping -n 4 127.0.0.1 >nul
exit /b 0

:nofiles
echo [错误] 缺文件：app\server.js 或 app\control.html 不在本目录下。
echo        确认 danmaku-overlay\app 文件夹存在。
echo.
pause
exit /b 1
