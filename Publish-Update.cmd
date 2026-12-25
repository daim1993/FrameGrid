@echo off
title Publish a FrameGrid update
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto :nonode
node build\publish.mjs %*
goto :end
:nonode
echo Node.js is needed to publish. Install the LTS version from https://nodejs.org and run this again.
:end
echo.
pause
