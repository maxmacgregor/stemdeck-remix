"""Rearranged edits of a finished song (the structure editor).

    POST /api/jobs/{id}/edits   {"blocks": [{"start", "end"}, ...], "title"?}

Renders the blocks, in order, from every stem the song has, and adds the
result to the library as a new song with the beat grid and sections moved to
its timeline (app/pipeline/arrangement.py). The source song is only read.
Answers with the new song's state once it is rendered: a five minute song cuts
in a few seconds, since nothing is separated again.
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.core.config import EXTRA_STEM_NAMES, JOB_ID_RE, JOBS_DIR, STEM_NAMES
from app.core.models import Job
from app.core.registry import get as registry_get
from app.core.registry import keep_added_time, mark_stems_complete
from app.core.registry import persist as registry_persist
from app.core.registry import register as registry_register
from app.core.stem_files import stem_exists, stem_path, stem_url
from app.core.versions import clean_name
from app.pipeline.arrangement import (
    MAX_BLOCKS,
    ArrangementError,
    Block,
    RenderError,
    clean_blocks,
    remap_grid,
    remap_sections,
    render_stem,
    write_grid,
)
from app.pipeline.beatgrid import read_effective_grid
from app.pipeline.runner import _write_metadata

logger = logging.getLogger("stemdeck.arrangement")

router = APIRouter()

# Every lane a song can have that is cut with it. "mix" is the selected
# stems' mixdown, kept when only some were extracted. Takes and video are the
# player's own recordings over the source's timeline, so they stay behind.
_CUT_NAMES = ("original", *STEM_NAMES, *EXTRA_STEM_NAMES, "mix")


class EditBody(BaseModel):
    # The bound is checked again by clean_blocks; here it keeps a hostile
    # body from being parsed in full first.
    blocks: list[dict[str, Any]] = Field(max_length=MAX_BLOCKS)
    title: str | None = None


def _edit_title(asked: str | None, source_title: str | None) -> str:
    return clean_name(asked) or f"{source_title or 'Untitled'} (Edit)"


def _render_edit(source: Job, new_id: str, blocks: list[Block], title: str) -> Job:
    """Cut every stem of `source` into a new song folder and write what makes
    it a finished song. Blocking. Leaves no folder behind when it fails."""
    src_stems = (JOBS_DIR / source.id / "stems").resolve()
    new_dir = JOBS_DIR / new_id
    stems_dir = new_dir / "stems"
    stems_dir.mkdir(parents=True)
    try:
        names = [n for n in _CUT_NAMES if stem_exists(src_stems, n)]
        for name in names:
            render_stem(stem_path(src_stems, name), stems_dir / f"{name}.wav", blocks)
        grid = read_effective_grid(src_stems)
        if grid is not None:
            write_grid(remap_grid(grid, blocks), stems_dir)
        job = Job(
            id=new_id,
            status="done",
            progress=1.0,
            stage_message="Done",
            title=title,
            thumbnail=source.thumbnail,
            artist=source.artist,
            duration_sec=round(sum(b.length for b in blocks), 3),
            bpm=source.bpm,
            key=source.key,
            scale=source.scale,
            key_confidence=source.key_confidence,
            tempo_stability=source.tempo_stability,
            stem_presence=source.stem_presence,
            sections=remap_sections(source.sections or [], blocks) or None,
            sections_source="manual" if source.sections else None,
            tags=source.tags,
            stems=[{"name": n, "url": stem_url(new_id, stems_dir, n)} for n in names],
            selected_stems=list(source.selected_stems),
            mix_url=stem_url(new_id, stems_dir, "mix") if "mix" in names else None,
            # A local: source, so the library treats it as a file of its own
            # rather than a link it could import again. Unique, because the
            # library keys its dedup on this string.
            source_url=f"local:{title} ({new_id[:6]})",
            source_format="wav",
            separation_model=source.separation_model,
            separation_quality=source.separation_quality,
            stem_format="wav",
            vocal_split="done" if all(n in names for n in EXTRA_STEM_NAMES) else "none",
            # The source's lyrics are timed to the source; the edit has none
            # and looks for none.
            auto_lyrics=False,
        )
        keep_added_time(job, new_dir)
        mark_stems_complete(new_dir)
        _write_metadata(job, new_dir)
        return job
    except BaseException:
        shutil.rmtree(new_dir, ignore_errors=True)
        raise


@router.post("/{job_id}/edits", status_code=201)
async def create_edit(job_id: str, body: EditBody) -> dict:
    """Render a rearrangement of a finished song as a new song."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    source = registry_get(job_id)
    if source is None:
        raise HTTPException(status_code=404, detail="job not found")
    if source.status != "done":
        raise HTTPException(status_code=409, detail="the song is not ready")
    if source.post_hoc_running():
        raise HTTPException(status_code=409, detail="the song is busy")
    src_dir: Path = (JOBS_DIR / job_id).resolve()
    if not (src_dir / "stems").is_dir() or not src_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    try:
        blocks = clean_blocks(body.blocks, float(source.duration_sec or 0))
    except ArrangementError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None

    title = _edit_title(body.title, source.title)
    new_id = uuid.uuid4().hex[:12]
    try:
        job = await asyncio.to_thread(_render_edit, source, new_id, blocks, title)
    except (RenderError, OSError):
        logger.exception("[%s] could not render an edit", job_id)
        raise HTTPException(status_code=500, detail="could not render the edit") from None
    registry_register(job)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    logger.info(
        "[%s] edit %s rendered: %d blocks, %.1fs", job_id, new_id, len(blocks), job.duration_sec
    )
    return job.to_state()
