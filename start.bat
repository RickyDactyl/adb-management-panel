@echo off
title ADB Farm Panel
cd /d "%~dp0"

rem Optional settings. Remove "rem" to use them.
rem set PORT=8420
rem set HOST=0.0.0.0
rem set TOKEN=change-me

where node >nul 2>nul || (echo Node.js not found. Install it from nodejs.org & pause & exit /b 1)
where adb >nul 2>nul || (echo adb not found on PATH. Set ADB=C:\path\to\adb.exe in this file. & pause & exit /b 1)

if not defined PORT set PORT=8420
start "" http://127.0.0.1:%PORT%
node server.js
pause
