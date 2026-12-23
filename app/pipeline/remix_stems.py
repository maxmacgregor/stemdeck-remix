"""A remix as separate stems: a pack to export, or a new song in the library.

Every stem is the remix rendered with only that stem of both songs in it, so
the files line up to the sample and add up to the remix. When the remix would
clip they are all turned down by the same amount, which keeps that true.

Stems are rendered one at a time and parked on disk as float, since how far to
turn them down is only known once the last one is done.
"""

from __future__ import annotations

import json
import shutil
import uuid
from pathlib import Path
from typing import Any

import numpy as np

from app.core import arrangement
from app.core.config import STEM_NAMES
from app.core.models import LOUDNESS_VERSION, Job
from app.core.registry import keep_added_time, mark_stems_complete
from app.core.stem_files import stem_url
from app.pipeline.analyze import dynamic_range_db, measure_loudness
from app.pipeline.remix_render import PEAK_CEILING, SAMPLE_RATE, Deck, encode, render
from app.pipeline.runner import _write_metadata
from app.pipeline.stem_storage import store_stems

SOUNDS = "loops"
# Quieter than this all through is a stem that never plays in the remix.
_SILENT = 1e-4

Sounds = dict[str, tuple[np.ndarray, float]]


def _only(deck: Deck, name: str) -> Deck:
    return Deck(deck.load_stem, [s for s in deck.stems if s == name], deck.starts)


def write_stems(
    remix: dict[str, Any],
    host: Deck,
    guest: Deck | None,
    sounds: Sounds,
    folder: Path,
    sounds_in: str = SOUNDS,
) -> tuple[list[str], int]:
    """Write `<stem>.wav` for each stem heard in the remix, and return their
    names and length in samples. Loops and one-shots go in `sounds_in`: a file
    of their own, or a stem to add them to."""
    names = [*STEM_NAMES, SOUNDS]
    total: np.ndarray | None = None
    peak = 0.0
    heard = []
    for name in names:
        audio = render(
            host.load_stem,
            _only(host, name).stems,
            host.starts,
            remix,
            guest=guest and _only(guest, name),
            loops=sounds if name == sounds_in else None,
            guard=False,
        )
        top = float(np.abs(audio).max()) if len(audio) else 0.0
        if top < _SILENT:
            continue
        heard.append(name)
        peak = max(peak, top)
        total = audio.copy() if total is None else total + audio
        np.save(folder / f"{name}.npy", audio)
    if total is None:
        return [], 0
    peak = max(peak, float(np.abs(total).max()))
    gain = PEAK_CEILING / peak if peak > 1.0 else 1.0
    for name in heard:
        parked = folder / f"{name}.npy"
        encode(np.load(parked) * np.float32(gain), folder / f"{name}.wav", "wav")
        parked.unlink()
    return heard, len(total)


def _sections(remix: dict[str, Any], starts: list[float], seconds: float) -> list[dict[str, Any]]:
    clips = remix["clips"]
    parts = arrangement.cue_points(clips, starts, starts[0], len(clips), remix["bpm"])
    ends = [at for at, _ in parts[1:]] + [seconds]
    return [
        {
            "id": f"r{uuid.uuid4().hex[:12]}",
            "name": clip["label"],
            "color": clip["color"],
            "start": round(at, 3),
            "end": round(end, 3),
        }
        for (at, clip), end in zip(parts, ends, strict=True)
    ]


def save_song(
    source: Job,
    title: str,
    remix: dict[str, Any],
    host: Deck,
    guest: Deck | None,
    sounds: Sounds,
    beats: list[tuple[float, bool]],
    jobs_dir: Path,
) -> Job | None:
    """The remix as a finished song in a folder of its own, not yet registered.
    None when nothing in it makes a sound. `beats` are the first song's, on the
    clock of `host`: (time, whether it starts a bar). Leaves nothing behind
    when it fails."""
    job_id = uuid.uuid4().hex[:12]
    folder = jobs_dir / job_id
    stems_dir = folder / "stems"
    stems_dir.mkdir(parents=True)
    try:
        # The library has no stem for loops, so they join the one for everything else.
        names, frames = write_stems(remix, host, guest, sounds, stems_dir, sounds_in="other")
        if not names:
            shutil.rmtree(folder)
            return None
        seconds = frames / SAMPLE_RATE
        placed = arrangement.remix_beats(remix["clips"], host.starts, beats)
        grid = {
            "version": 1,
            "source": "remix",
            "beats": [t for t, _ in placed],
            "bars": arrangement.bar_marks(placed, remix["grid"]["beats_per_bar"]),
            "bpm": remix["bpm"] or source.bpm,
            "duration": round(seconds, 3),
        }
        (stems_dir / "beats.json").write_text(json.dumps(grid), encoding="utf-8")
        lufs, peak_db = measure_loudness([stems_dir / f"{n}.wav" for n in names])
        job = Job(
            id=job_id,
            status="done",
            progress=1.0,
            stage_message="Done",
            title=title,
            thumbnail=source.thumbnail,
            artist=source.artist,
            audio_tags={"artist": source.audio_tags["artist"]}
            if (source.audio_tags or {}).get("artist")
            else None,
            duration_sec=round(seconds, 3),
            bpm=round(grid["bpm"]) if grid["bpm"] else None,
            key=source.key,
            scale=source.scale,
            key_confidence=source.key_confidence,
            lufs=lufs,
            peak_db=peak_db,
            dynamic_range=dynamic_range_db(lufs, peak_db),
            loudness_version=LOUDNESS_VERSION if lufs is not None else None,
            sections=_sections(remix, host.starts, seconds),
            sections_source="manual",
            tags=source.tags,
            stems=[{"name": n, "url": stem_url(job_id, stems_dir, n)} for n in names],
            selected_stems=names,
            # A file of its own to the library, not a link it could import
            # again. Unique, because the library tells songs apart by it.
            source_url=f"local:{title} ({job_id[:6]})",
            source_format="wav",
            # Its lyrics would be timed to the source.
            auto_lyrics=False,
        )
        store_stems(job, folder)
        job.status, job.stage_message = "done", "Done"
        keep_added_time(job, folder)
        mark_stems_complete(folder)
        _write_metadata(job, folder)
        return job
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
