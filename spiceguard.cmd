@echo off
rem SpiceGuard launcher for Windows (Spotify from the spotify.com installer, not the Store).
where node >nul 2>nul
if errorlevel 1 (
  echo SpiceGuard needs Node.js 20 or newer: https://nodejs.org
  exit /b 1
)
node "%~dp0src\spiceguard.mjs" %*
