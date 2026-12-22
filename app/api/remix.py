"""Remix routes: a song's arrangements (app/core/arrangement.py) and their export.

GET    /api/jobs/{id}/remixes                 the song as the editor needs it, and its remixes
POST   /api/jobs/{id}/remixes                 make a remix
PUT    /api/jobs/{id}/remixes/{rid}           replace one (the editor autosaves through this)
DELETE /api/jobs/{id}/remixes/{rid}
GET    /api/jobs/{id}/remixes/{rid}/export.{wav,mp3}
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app.api.stems import _read_beat_grid
from app.core import arrangement
from app.core.config import JOB_ID_RE, JOBS_DIR
from app.core.registry import get as registry_get
from app.core.stem_files import stem_url
from app.pipeline import remix_render

logger = logging.getLogger("stemdeck.api.remix")

router = APIRouter()


class GridBody(BaseModel):
    beats_per_bar: int = Field(default=4, ge=1, le=12)
    downbeat: int = Field(default=0, ge=0, le=11)


class ClipBody(BaseModel):
    id: str = Field(pattern=r"^[a-zA-Z0-9_\-]{1,64}$")
    label: str = Field(default="Clip", max_length=200)
    color: str = Field(default=arrangement.DEFAULT_COLOR, pattern=r"^#[0-9a-fA-F]{3,8}$")
    from_bar: int = Field(ge=0, le=arrangement.MAX_BAR)
    to_bar: int = Field(ge=1, le=arrangement.MAX_BAR)
    mute: list[str] = Field(default_factory=list, max_length=16)
    gain_db: float = Field(default=0.0, ge=-120, le=24)
    fade_in: float = Field(default=0.0, ge=0, le=arrangement.MAX_BAR)
    fade_out: float = Field(default=0.0, ge=0, le=arrangement.MAX_BAR)


class StemMixBody(BaseModel):
    gain_db: float = Field(default=0.0, ge=-120, le=24)
    mute: bool = False


class RemixBody(BaseModel):
    name: str = Field(default="Remix", max_length=200)
    grid: GridBody = Field(default_factory=GridBody)
    clips: list[ClipBody] = Field(default_factory=list, max_length=arrangement.MAX_CLIPS)
    mix: dict[str, StemMixBody] = Field(default_factory=dict, max_length=16)


def _job_dir(job_id: str) -> tuple[Any, Path]:
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not found")
    job_dir = (JOBS_DIR / job_id).resolve()
    if not job_dir.is_relative_to(JOBS_DIR.resolve()) or not job_dir.is_dir():
        raise HTTPException(status_code=404, detail="job not found")
    return job, job_dir


def _check_remix_id(remix_id: str) -> None:
    if not arrangement.REMIX_ID_RE.match(remix_id):
        raise HTTPException(status_code=404, detail="remix not found")


def _beats(job_id: str) -> dict[str, Any]:
    """The song's grid, with the grid editor's corrections. The page gets its
    beats from here too, so it and the export always cut in the same places."""
    grid = _read_beat_grid(job_id)
    return grid if isinstance(grid, dict) else {}


def _duration(job: Any, beats: dict[str, Any]) -> float:
    for value in (getattr(job, "duration_sec", None), beats.get("duration")):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return float(value)
    return 0.0


def _body(body: RemixBody) -> dict[str, Any]:
    return body.model_dump()


@router.get("/{job_id}/remixes")
def list_remixes(job_id: str) -> dict:
    job, job_dir = _job_dir(job_id)
    beats = _beats(job_id)
    stems_dir = job_dir / "stems"
    return {
        "job_id": job_id,
        "song": {
            "title": job.title,
            "duration": _duration(job, beats),
            "bpm": job.bpm,
            "sections": job.sections or [],
            "stems": [
                {"name": name, "url": stem_url(job_id, stems_dir, name)}
                for name in remix_render.song_stems(stems_dir)
            ],
            "has_beats": bool(beats.get("beats")),
            "beats": beats.get("beats") or [],
        },
        "remixes": arrangement.load_remixes(job_dir),
    }


@router.post("/{job_id}/remixes", status_code=201)
def create_remix(job_id: str, body: RemixBody) -> dict:
    _, job_dir = _job_dir(job_id)
    try:
        return arrangement.create_remix(job_dir, _body(body))
    except arrangement.RemixLimitError as exc:
        raise HTTPException(
            status_code=409, detail=f"a song can have at most {arrangement.MAX_REMIXES} remixes"
        ) from exc
    except OSError as exc:
        logger.exception("failed to create a remix for %s", job_id)
        raise HTTPException(status_code=500, detail="failed to save the remix") from exc


@router.put("/{job_id}/remixes/{remix_id}")
def save_remix(job_id: str, remix_id: str, body: RemixBody) -> dict:
    _check_remix_id(remix_id)
    _, job_dir = _job_dir(job_id)
    try:
        saved = arrangement.save_remix(job_dir, remix_id, _body(body))
    except OSError as exc:
        logger.exception("failed to save remix %s of %s", remix_id, job_id)
        raise HTTPException(status_code=500, detail="failed to save the remix") from exc
    if saved is None:
        raise HTTPException(status_code=404, detail="remix not found")
    return saved


@router.delete("/{job_id}/remixes/{remix_id}")
def delete_remix(job_id: str, remix_id: str) -> dict:
    _check_remix_id(remix_id)
    _, job_dir = _job_dir(job_id)
    try:
        deleted = arrangement.delete_remix(job_dir, remix_id)
    except OSError as exc:
        logger.exception("failed to delete remix %s of %s", remix_id, job_id)
        raise HTTPException(status_code=500, detail="failed to delete the remix") from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="remix not found")
    return {"deleted": remix_id}


_UNSAFE_FILENAME = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


def _filename(title: str | None, name: str, ext: str) -> str:
    base = " - ".join(p for p in (title, name) if p)
    base = _UNSAFE_FILENAME.sub(" ", base).strip(" .") or "remix"
    return f"{base[:120]}.{ext}"


def _unlink(path: Path) -> None:
    path.unlink(missing_ok=True)


@router.get("/{job_id}/remixes/{remix_id}/export.{ext}")
async def export_remix(job_id: str, remix_id: str, ext: Literal["wav", "mp3"]) -> FileResponse:
    _check_remix_id(remix_id)
    job, job_dir = _job_dir(job_id)
    remix = arrangement.get_remix(job_dir, remix_id)
    if remix is None:
        raise HTTPException(status_code=404, detail="remix not found")
    if not remix["clips"]:
        raise HTTPException(status_code=422, detail="the remix has no clips")
    beats = _beats(job_id)

    fd, name = tempfile.mkstemp(prefix="stemdeck-remix-", suffix=f".{ext}")
    os.close(fd)
    out = Path(name)

    def work() -> None:
        audio = remix_render.render_job(
            job_dir, remix, beats.get("beats"), _duration(job, beats), job.bpm
        )
        remix_render.encode(audio, out, ext)

    try:
        await asyncio.to_thread(work)
    except Exception as exc:
        out.unlink(missing_ok=True)
        logger.exception("failed to render remix %s of %s", remix_id, job_id)
        raise HTTPException(status_code=500, detail="failed to render the remix") from exc
    return FileResponse(
        out,
        media_type="audio/wav" if ext == "wav" else "audio/mpeg",
        filename=_filename(job.title, remix["name"], ext),
        background=BackgroundTask(_unlink, out),
    )
