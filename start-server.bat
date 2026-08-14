@echo off
cd /d "%~dp0"

echo Starting server...
node server.js

echo.
echo Server stopped.
pause
