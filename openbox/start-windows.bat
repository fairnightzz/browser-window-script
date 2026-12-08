@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS version from https://nodejs.org and run this again. & pause & exit /b 1)
rem mirror the windows browser-window-script opened with --openbox
node openbox.mjs --attach %*
pause
