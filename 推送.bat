@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 推送到 GitHub

rem git 没进系统 PATH：优先用系统装的，兜底用 WorkBuddy 自带的 PortableGit
set "GIT="
where git >nul 2>nul && set "GIT=git"
if not defined GIT for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\PortableGit\versions\*") do if exist "%%~D\cmd\git.exe" set "GIT=%%~D\cmd\git.exe"
if not defined GIT (
  echo [错误] 找不到 git.exe。装一个 Git，或用 WorkBuddy 自带的那份。
  pause
  exit /b 1
)

rem 清掉可能残留的代理变量：WorkBuddy 沙箱会设 HTTPS_PROXY，git 会去连一个不存在的代理
set "HTTPS_PROXY="
set "HTTP_PROXY="
set "ALL_PROXY="
set "https_proxy="
set "http_proxy="

echo 使用的 git: %GIT%
echo.
echo 待推送的提交:
"%GIT%" --no-pager log --oneline origin/main..HEAD
echo.
"%GIT%" push
if errorlevel 1 goto failed

echo.
echo [完成] 远端 main 现在指向:
"%GIT%" --no-pager log --oneline -1 origin/main
echo.
pause
exit /b 0

:failed
echo.
echo [失败] 上面是 git 的原始报错。常见原因:
echo   1. Connection was reset / 连不上
echo      Steam++ 加速器没开。它把 github.com 指到 127.0.0.1，靠本地代理转发；
echo      没开就等于在连本机一个空端口。
echo   2. 要账号密码
echo      密码那栏填 GitHub 的 Personal Access Token，不是登录密码。
echo   3. 证书吊销检查失败
echo      已经写进全局配置了（http.schannelCheckRevoke=false），还报就重启一次终端。
echo.
pause
exit /b 1
