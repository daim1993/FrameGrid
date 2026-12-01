@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to build FrameGrid. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
echo Installing build tools...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail
echo Building the installer...
call npm run dist
if errorlevel 1 goto :fail
echo.
echo Done: dist\FrameGrid-Setup-2.2.0.exe
start "" "%~dp0dist"
exit /b 0
:fail
echo Build failed. See the messages above.
pause
exit /b 1
