@echo off
setlocal
cd /d "%~dp0danmaku-overlay"
title 弹幕控制中心

rem 用官方 Node（已入系统 PATH）；兜底补 WorkBuddy 自带的
set "PATH=C:\Users\001\nodejs;%PATH%"
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%~D\node.exe" set "PATH=%%~D;%PATH%"
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node 命令。先确认 Node.js 装好了。
  pause
  exit /b 1
)

if not exist "app\server.js" goto nofiles
if not exist "app\control.html" goto nofiles

rem 已经在跑就不重复起服务，直接开控制网页
netstat -ano | findstr ":8787" | findstr "LISTENING" >nul
if not errorlevel 1 goto openui

rem 后台启动控制端：/B 不开新窗口，日志写到 runtime\server.log
if not exist "runtime" mkdir "runtime"
start "dyget-server" /B cmd /c "node app\server.js --ui > runtime\server.log 2>&1"

rem 等控制端起来（最多约 15 秒），轮询端口
set /a tries=0
:waitloop
set /a tries+=1
netstat -ano | findstr ":8787" | findstr "LISTENING" >nul
if not errorlevel 1 goto openui
if %tries% geq 30 goto failed
ping -n 1 127.0.0.1 >nul
goto waitloop

:failed
echo [错误] 控制端没起来，看日志：runtime\server.log
pause
exit /b 1

:openui
rem 优先 Edge app 模式开独立小窗；独立配置目录，不跟抓弹幕的浏览器混
set "EDGE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if defined EDGE (
  start "" "%EDGE%" --app=http://127.0.0.1:8787 --user-data-dir="..\ui-profile" --no-first-run --no-default-browser-check
) else (
  start "" http://127.0.0.1:8787
)

rem bat 到此结束，窗口关闭；Node 在后台继续跑
exit /b 0

:nofiles
echo [错误] 缺文件：app\server.js 或 app\control.html 不在本目录下。
echo        确认 danmaku-overlay\app 文件夹存在。
echo.
pause
exit /b 1
