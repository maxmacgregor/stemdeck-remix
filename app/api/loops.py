"""Sound loop routes (app/core/loops.py).

GET    /api/loops                       every loop, newest first
POST   /api/loops                       bring one in: multipart `file`, and `bpm`, the remix's tempo
PATCH  /api/loops/{id}                  rename it, or say how many beats it has (0: a one-shot) or its key
DELETE /api/loops/{id}
GET    /api/loops/{id}/at/{bpm}.flac    one pass of it at a tempo, `?semitones=` from its key
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.datastructures import UploadFile

from app.core import arrangement, loops
from app.pipeline import loop_audio
from app.pipeline.audio_encoders import transpose_export
from app.pipeline.grid_lock import LockError
from app.pipeline.remix_render import SAMPLE_RATE, decode_stem

logger = logging.getLogger("stemdeck.api.loops")

router = APIRouter()

MAX_UPLOAD_BYTES = 100 * 1024 * 1024


class LoopPatch(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    beats: int | None = Field(default=None, ge=0, le=loops.MAX_BEATS)
    key: Literal[loops.KEYS] | None = None
    scale: Literal[loops.SCALES] | None = None


def _loop(loop_id: str) -> dict[str, Any]:
    loop = loops.load(loop_id)
    if loop is None:
        raise HTTPException(status_code=404, detail="loop not found")
    return loop


@router.get("")
def list_loops() -> list[dict]:
    return loops.load_all()


@router.post("", status_code=201)
async def add_loop(request: Request) -> dict:
    # Checked before the form is read: reading it writes the whole file to disk.
    declared = request.headers.get("content-length", "")
    if not declared.isdigit() or int(declared) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="that file is too big for a loop")
    async with request.form(max_files=1, max_fields=1) as form:
        file, bpm = form.get("file"), _tempo(form.get("bpm"))
        if not isinstance(file, UploadFile):
            raise HTTPException(status_code=422, detail="no file was sent")
        return await asyncio.to_thread(_add, file, bpm)


def _tempo(value: Any) -> float:
    try:
        return arrangement.clean_bpm(float(value)) or arrangement.FALLBACK_BPM
    except (TypeError, ValueError):
        return arrangement.FALLBACK_BPM


def _add(file: UploadFile, bpm: float) -> dict:
    import soundfile as sf

    name = Path(file.filename or "Loop").stem
    with tempfile.TemporaryDirectory(prefix="stemdeck-loop-") as scratch:
        # Not the uploaded name: ffmpeg reads the format from the contents.
        source = Path(scratch) / "upload"
        with source.open("wb") as out:
            shutil.copyfileobj(file.file, out)
        try:
            audio = decode_stem(source)
        except subprocess.SubprocessError as exc:
            raise HTTPException(status_code=422, detail="that is not a sound file") from exc
    seconds = len(audio) / SAMPLE_RATE
    if not loops.MIN_SECONDS <= seconds <= loops.MAX_SECONDS:
        raise HTTPException(
            status_code=422, detail=f"a loop can be up to {loops.MAX_SECONDS / 60:g} minutes long"
        )
    beats, length = loops.guess_beats(name, seconds, bpm)
    key = loops.guess_key(name)
    if key is None and beats:
        try:
            key = loop_audio.detect_key(audio)
        except Exception:
            # Only a starting point: the loop plays in its own key without one.
            logger.warning("could not find a loop's key", exc_info=True)
    loop = loops.new(name, beats, length, key)
    folder = loops.LOOPS_DIR / loop["id"]
    try:
        sf.write(
            str(folder / loops.AUDIO),
            audio.clip(-1.0, 1.0),
            SAMPLE_RATE,
            format="FLAC",
            subtype="PCM_24",
        )
        loops.save(loop)
    except Exception as exc:
        shutil.rmtree(folder, ignore_errors=True)
        logger.exception("failed to save a loop")
        raise HTTPException(status_code=500, detail="failed to save the loop") from exc
    return loop


@router.patch("/{loop_id}")
def change_loop(loop_id: str, body: LoopPatch) -> dict:
    loop = _loop(loop_id)
    loop["name"] = arrangement.clean_text(body.name, loops.NAME_MAX_CHARS) or loop["name"]
    if body.beats is not None:
        loop["beats"] = body.beats
    if "key" in body.model_fields_set:
        loop["key"] = body.key
        loop["scale"] = (body.scale or "Major") if body.key else None
    loops.save(loop)
    return loop


@router.delete("/{loop_id}")
def delete_loop(loop_id: str) -> dict:
    if not loops.delete(loop_id):
        raise HTTPException(status_code=404, detail="loop not found")
    return {"deleted": loop_id}


@router.get("/{loop_id}/at/{bpm}.flac")
def get_loop_audio(loop_id: str, bpm: float, semitones: int = 0) -> FileResponse:
    loop = _loop(loop_id)
    if not arrangement.MIN_STEADY_BPM <= bpm <= arrangement.MAX_STEADY_BPM:
        raise HTTPException(status_code=422, detail="that tempo is out of range")
    if abs(semitones) > arrangement.MAX_SEMITONES:
        raise HTTPException(status_code=422, detail="that key change is out of range")
    if semitones and transpose_export() is not True:
        raise HTTPException(
            status_code=422, detail="this ffmpeg build cannot change key (no rubberband filter)"
        )
    try:
        path = loop_audio.prepare(loop, bpm, semitones)
    except LockError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    # The address stays the same when the loop's beats change, so ask each time.
    return FileResponse(path, media_type="audio/flac", headers={"Cache-Control": "no-cache"})
