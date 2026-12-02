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

rem Tools are called by their full path. A broken PATH entry (a stray quote, say) can stop
rem cmd's own lookup before it reaches the folder winget installed into, while where.exe
rem still finds the program. Calling the full path works either way.
set "UV="
for /f "delims=" %%i in ('where uv.exe 2^>nul') do if not defined UV set "UV=%%i"
if not defined UV if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\uv.exe" set "UV=%LOCALAPPDATA%\Microsoft\WinGet\Links\uv.exe"
if not defined UV if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV=%USERPROFILE%\.local\bin\uv.exe"
if not defined UV (
  echo uv is not installed. Run:  winget install astral-sh.uv
  echo then open a new terminal and run run.bat again.
  goto :fail
)
"%UV%" --version >nul 2>nul
if errorlevel 1 (
  echo uv was found but would not run. Reinstall it:  winget install astral-sh.uv
  goto :fail
)

set "FFMPEG="
for /f "delims=" %%i in ('where ffmpeg.exe 2^>nul') do if not defined FFMPEG set "FFMPEG=%%i"
if not defined FFMPEG if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe" set "FFMPEG=%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe"
if not defined FFMPEG (
  echo FFmpeg is not installed. Run:  winget install Gyan.FFmpeg
  echo then open a new terminal and run run.bat again.
  goto :fail
)
rem StemDeck reads these instead of searching PATH itself.
set "STEMDECK_FFMPEG=%FFMPEG%"
for %%G in ("%FFMPEG%") do set "STEMDECK_FFPROBE=%%~dpGffprobe.exe"

echo uv:     %UV%
echo FFmpeg: %FFMPEG%

set "USE_GPU=0"
set "SMI="
for /f "delims=" %%i in ('where nvidia-smi.exe 2^>nul') do if not defined SMI set "SMI=%%i"
if not defined SMI if exist "%SystemRoot%\System32\nvidia-smi.exe" set "SMI=%SystemRoot%\System32\nvidia-smi.exe"
if /i not "%~1"=="cpu" if defined SMI set "USE_GPU=1"

if "%USE_GPU%"=="1" goto :gpu

echo Using the CPU. Installing or updating Python packages; the first run takes a few minutes.
"%UV%" sync
if errorlevel 1 goto :fail
goto :start

:gpu
echo NVIDIA GPU found. Installing or updating Python packages; the first run takes a few minutes.
rem A plain "uv sync" would put the CPU torch from uv.lock back, so torch is left out of the sync
rem and the CUDA build is installed beside it, once.
"%UV%" sync %KEEP_TORCH%
if errorlevel 1 goto :fail
"%UV%" run --no-sync python -c "import sys, torch; sys.exit(0 if torch.version.cuda else 1)" >nul 2>nul
if errorlevel 1 (
  echo Installing the CUDA build of torch, about 2.5 GB. This happens once.
  "%UV%" pip install --reinstall --no-deps %CUDA_TORCH% --index-url %CUDA_INDEX%
  if errorlevel 1 goto :fail
)
"%UV%" run --no-sync python -c "import torch; ok = torch.cuda.is_available(); print('GPU:', torch.cuda.get_device_name(0) if ok else 'not usable, separation will run on the CPU')"

:start
echo.
echo StemDeck is starting. Open http://localhost:8000 in your browser.
echo Press Ctrl+C here to stop it.
echo.
"%UV%" run --no-sync uvicorn app.main:app --host 127.0.0.1 --port 8000 --timeout-graceful-shutdown 5
goto :eof

:fail
echo.
echo Setup did not finish. See the messages above.
pause
exit /b 1
