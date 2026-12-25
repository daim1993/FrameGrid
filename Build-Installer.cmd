@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto :nonode
echo Installing build tools...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail
echo Building the installer...
call npm run dist
if errorlevel 1 goto :fail
start "" "%~dp0dist"
exit /b 0
:nonode
echo Node.js is required to build FrameGrid. Install the LTS version from https://nodejs.org and run this again.
:fail
echo Build failed. See the messages above.
pause
exit /b 1
