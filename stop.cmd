@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
node ui\stop.mjs
if errorlevel 1 (pause) else (ping -n 3 127.0.0.1 >nul)
