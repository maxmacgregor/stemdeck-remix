@echo off
rem Windows launcher for the fork (run.sh is bash only). Double-click it, or run "run.bat" in a terminal.
cd /d "%~dp0"

where uv >/dev/null 2>nul
if errorlevel 1 (
  echo uv is not installed. Run:  winget install astral-sh.uv
  echo then open a new terminal and run run.bat again.
  pause
  exit /b 1
)
where ffmpeg >/dev/null 2>nul
if errorlevel 1 (
  echo FFmpeg is not installed. Run:  winget install Gyan.FFmpeg
  echo then open a new terminal and run run.bat again.
  pause
  exit /b 1
)

echo Installing or updating Python packages. The first run takes a few minutes.
uv sync
if errorlevel 1 (
  pause
  exit /b 1
)

echo.
echo StemDeck is starting. Open http://localhost:8000 in your browser.
echo Press Ctrl+C here to stop it.
echo.
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --timeout-graceful-shutdown 5
