@echo off
chcp 65001 >nul
title Tarot - public tunnel
cd /d "%~dp0"

if not exist "bin\cloudflared.exe" (
  echo.
  echo   [ERROR] bin\cloudflared.exe not found.
  echo   Download it from:
  echo   https://github.com/cloudflare/cloudflared/releases/latest
  echo   Save it as bin\cloudflared.exe and run this again.
  echo.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js not found in PATH.
  echo.
  pause
  exit /b 1
)

rem Start the game server if it is not running yet
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',8787); $c.Close(); exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo   Game server is not running, starting it in background ...
  start "tarot-server" /min cmd /c "node server\server.js"
  timeout /t 3 >nul
)

echo.
echo   Requesting a public URL from Cloudflare  (about 3-5 seconds) ...
echo   The URL will be copied to your clipboard automatically.
echo.
node tunnel.mjs

echo.
pause
