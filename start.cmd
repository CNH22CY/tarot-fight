@echo off
chcp 65001 >nul
title Tarot - local server
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js not found in PATH.
  echo   Install Node.js 18+ from https://nodejs.org/ and try again.
  echo.
  pause
  exit /b 1
)

echo.
echo   Starting Tarot web server ...
echo   Keep this window open. Close it to stop the server.
echo.
node server\server.js

echo.
echo   [server stopped]  If it exited immediately, port 8787 may be in use.
pause
