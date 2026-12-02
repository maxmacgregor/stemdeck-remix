@echo off
rem Windows launcher for the fork (run.sh is bash only). Double-click it, or run it in a terminal.
rem   run.bat        uses the NVIDIA GPU when one is found, else the CPU
rem   run.bat cpu    forces the CPU build of torch
setlocal
cd /d "%~dp0"

rem torch 2.6.0 built for CUDA 12.4 runs on any CUDA 12 driver: what the StemDeck
rem desktop app installs for RTX 20/30/40 cards. Must stay on 2.6.x (see pyproject.toml).
set "CUDA_INDEX=https://download.pytorch.org/whl/cu124"
set "CUDA_TORCH=torch==2.6.0+cu124 torchaudio==2.6.0+cu124 torchvision==0.21.0+cu124"
set "KEEP_TORCH=--inexact --no-install-package torch --no-install-package torchaudio --no-install-package torchvision"

where uv >/dev/null 2>nul
if errorlevel 1 (
  echo uv is not installed. Run:  winget install astral-sh.uv
  echo then open a new terminal and run run.bat again.
  goto :fail
)
where ffmpeg >/dev/null 2>nul
if errorlevel 1 (
  echo FFmpeg is not installed. Run:  winget install Gyan.FFmpeg
  echo then open a new terminal and run run.bat again.
  goto :fail
)

set "USE_GPU=0"
if /i not "%~1"=="cpu" (
  where nvidia-smi >/dev/null 2>nul
  if not errorlevel 1 set "USE_GPU=1"
)

if "%USE_GPU%"=="1" goto :gpu

echo Using the CPU. Installing or updating Python packages; the first run takes a few minutes.
uv sync
if errorlevel 1 goto :fail
goto :start

:gpu
echo NVIDIA GPU found. Installing or updating Python packages; the first run takes a few minutes.
rem A plain "uv sync" would put the CPU torch from uv.lock back, so torch is left out of the sync
rem and the CUDA build is installed beside it, once.
uv sync %KEEP_TORCH%
if errorlevel 1 goto :fail
uv run --no-sync python -c "import sys, torch; sys.exit(0 if torch.version.cuda else 1)" >/dev/null 2>nul
if errorlevel 1 (
  echo Installing the CUDA build of torch, about 2.5 GB. This happens once.
  uv pip install --reinstall --no-deps %CUDA_TORCH% --index-url %CUDA_INDEX%
  if errorlevel 1 goto :fail
)
uv run --no-sync python -c "import torch; ok = torch.cuda.is_available(); print('GPU:', torch.cuda.get_device_name(0) if ok else 'not usable, separation will run on the CPU')"

:start
echo.
echo StemDeck is starting. Open http://localhost:8000 in your browser.
echo Press Ctrl+C here to stop it.
echo.
uv run --no-sync uvicorn app.main:app --host 127.0.0.1 --port 8000 --timeout-graceful-shutdown 5
goto :eof

:fail
echo.
echo Setup did not finish. See the messages above.
pause
exit /b 1
