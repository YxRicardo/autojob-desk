@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
rem A package missing from node_modules, or older than package-lock.json names, is installed first.
node ui\deps.mjs || (
  echo Installing dependencies...
  call npm install --no-audit --no-fund || (pause & exit /b 1)
)
node ui\server.mjs
if errorlevel 1 pause
