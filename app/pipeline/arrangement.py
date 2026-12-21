"""Rearranged edits of a song: its stems cut into blocks and played back in a
new order, rendered as a new song in the library.

An arrangement is a list of blocks, each a span of the source song in
seconds. The same span may appear any number of times (a doubled chorus) and
any span may be left out (a radio edit). The page snaps blocks to bar lines;
this module only requires that they lie inside the song.

Rendering cuts every stem file with the same sample positions, so the stems of
the edit stay in step with each other exactly as they were in the source. Each
seam gets a few milliseconds of fade on both sides, which is too short to hear
as a fade and long enough to stop the click a hard cut makes mid-waveform.
Blocks that follow on from each other in the source are rendered as one
segment, so a seam that is not a real cut gets no fade.

The beat grid and the sections are carried over to the edit's timeline, so
the click, the bar lines and the section bar work on it as they did on the
song it came from.

Everything here is blocking and runs in a thread (asyncio.to_thread) from
app/api/arrangement.py. The filter builder and the remapping are pure
functions so they can be tested without running ffmpeg.
"""

from __future__ import annotations

import json
import math
import subprocess
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import soundfile as sf

from app.core.config import TIMEOUT_FFMPEG, WAV_PLAIN_HEADER_ARGS, ffmpeg_executable

# An arrangement longer than this is a script, not a person.
MAX_BLOCKS = 256
# Shorter than a beat at 240 BPM: nothing the page offers is this short.
MIN_BLOCK_SEC = 0.25
# The edit's longest allowed length. The longest import StemDeck accepts is an
# hour; an edit may repeat parts, so it gets twice that.
MAX_EDIT_SEC = 7200.0
# Per side of a seam. Four milliseconds is 176 samples at 44.1 kHz.
SEAM_FADE_SEC = 0.004
# Two block edges closer than this are the same point in the source.
_SAME_POINT_SEC = 1e-3


class ArrangementError(ValueError):
    """An arrangement that cannot be rendered. The message is safe to show."""


class RenderError(RuntimeError):
    """ffmpeg failed while cutting a stem."""


@dataclass(frozen=True)
class Block:
    """A span of the source song, in seconds."""

    start: float
    end: float

    @property
    def length(self) -> float:
        return self.end - self.start


def clean_blocks(raw: Any, duration: float) -> list[Block]:
    """The blocks of a request body, checked against the song's length.

    Raises ArrangementError for anything that is not a list of 1 to MAX_BLOCKS
    spans inside the song, each at least MIN_BLOCK_SEC long. A block that runs
    up to a hair past the end (the page rounds) is clamped to the end."""
    if not isinstance(raw, list) or not raw:
        raise ArrangementError("an arrangement needs at least one block")
    if len(raw) > MAX_BLOCKS:
        raise ArrangementError(f"an arrangement holds at most {MAX_BLOCKS} blocks")
    blocks: list[Block] = []
    for item in raw:
        if not isinstance(item, dict):
            raise ArrangementError("each block needs a start and an end")
        start, end = item.get("start"), item.get("end")
        if not all(_is_finite_number(v) for v in (start, end)):
            raise ArrangementError("each block needs a start and an end")
        start, end = float(start), min(float(end), duration)
        if start < 0 or start >= duration:
            raise ArrangementError("a block starts outside the song")
        if end - start < MIN_BLOCK_SEC:
            raise ArrangementError("a block is too short")
        blocks.append(Block(start, end))
    if sum(b.length for b in blocks) > MAX_EDIT_SEC:
        raise ArrangementError("the edit would be too long")
    return blocks


def _is_finite_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and abs(value) <= 1e9
        and math.isfinite(value)
    )


def segments(blocks: list[Block]) -> list[Block]:
    """The blocks with each run that is continuous in the source joined into
    one, which is what gets cut: a join that is not a cut needs no fade."""
    out: list[Block] = []
    for block in blocks:
        if out and abs(out[-1].end - block.start) < _SAME_POINT_SEC:
            out[-1] = Block(out[-1].start, block.end)
        else:
            out.append(block)
    return out


def cut_filter(blocks: list[Block], rate: int) -> str:
    """The ffmpeg filter graph that cuts input 0 into `blocks`, in order, into
    [out]. Positions are in samples so every stem is cut at the same ones."""
    parts = segments(blocks)
    fade = max(1, round(SEAM_FADE_SEC * rate))
    chains = []
    for i, part in enumerate(parts):
        first = round(part.start * rate)
        last = round(part.end * rate)
        frames = last - first
        n = min(fade, frames // 2)
        chains.append(
            f"[s{i}]atrim=start_sample={first}:end_sample={last},asetpts=PTS-STARTPTS,"
            f"afade=t=in:ns={n},afade=t=out:ss={frames - n}:ns={n}[p{i}]"
        )
    split = f"[0:a]asplit={len(parts)}" + "".join(f"[s{i}]" for i in range(len(parts)))
    if len(parts) == 1:
        # asplit=1 is valid but pointless; keep the graph to what it does.
        split = "[0:a]anull[s0]"
    joined = "".join(f"[p{i}]" for i in range(len(parts)))
    return ";".join([split, *chains, f"{joined}concat=n={len(parts)}:v=0:a=1[out]"])


def _offsets(blocks: list[Block]) -> list[float]:
    """Where each block starts in the edit."""
    out, at = [], 0.0
    for block in blocks:
        out.append(at)
        at += block.length
    return out


def _placed_beats(beats: list[float], blocks: list[Block]) -> list[tuple[int, float]]:
    """Each beat of the edit, in order, as (index of the source beat it is,
    its time in the edit). A beat belongs to the block it falls in, from the
    block's start up to (not including) its end, so a beat exactly on a cut
    belongs to the block after it."""
    out: list[tuple[int, float]] = []
    for block, offset in zip(blocks, _offsets(blocks), strict=True):
        out.extend(
            (i, t - block.start + offset)
            for i, t in enumerate(beats)
            if block.start - _SAME_POINT_SEC <= t < block.end - _SAME_POINT_SEC
        )
    return out


def _downbeats(beat_count: int, bars: list[dict]) -> dict[int, int]:
    """Source beat index to bar length, for every downbeat the bar marks
    imply: each mark's bar repeats from its beat until the next mark."""
    marks = sorted(
        (int(m["beat"]), int(m["beats_per_bar"]))
        for m in bars
        if isinstance(m, dict) and int(m.get("beats_per_bar", 0)) > 0
    )
    out: dict[int, int] = {}
    for k, (beat, per) in enumerate(marks):
        stop = marks[k + 1][0] if k + 1 < len(marks) else beat_count
        for i in range(beat, stop, per):
            out[i] = per
    return out


def remap_grid(grid: dict, blocks: list[Block]) -> dict:
    """The beat grid of the edit: the source's beats moved to where their
    blocks land, with the bar marks it takes to keep every downbeat a
    downbeat. A mark goes wherever the bar before it does not lead straight
    into the next one, which is at each cut that is not on a whole bar.

    Keeps the grid's other fields (tempo, detector, confidence) as they were:
    an edit cut on bar lines has the source's tempo. Onsets are dropped; the
    grid editor only uses them to snap a dragged beat, and without them it
    snaps to nothing, as it does on a song whose analysis found none."""
    beats = [float(b) for b in grid.get("beats") or []]
    downbeats = _downbeats(len(beats), grid.get("bars") or [])
    new_beats: list[float] = []
    new_bars: list[dict] = []
    # Where the bars marked so far put the next downbeat, and its length.
    expected: tuple[int, int] | None = None
    for src, time in _placed_beats(beats, blocks):
        t = round(time, 6)
        # The click scheduler needs strictly increasing times; two blocks can
        # end and start on beats a hair apart.
        if new_beats and t <= new_beats[-1] + _SAME_POINT_SEC:
            continue
        index = len(new_beats)
        new_beats.append(t)
        per = downbeats.get(src)
        if per is None:
            continue
        if expected != (index, per):
            new_bars.append({"beat": index, "beats_per_bar": per})
        expected = (index + per, per)
    out = {key: value for key, value in grid.items() if key not in ("onsets", "beats", "bars")}
    out.update(beats=new_beats, bars=new_bars)
    out["duration"] = round(sum(b.length for b in blocks), 3)
    return out


def remap_sections(sections: list[dict], blocks: list[Block]) -> list[dict]:
    """The sections of the edit: each source section clipped to every block
    it overlaps and moved with it. A section split across two blocks that
    follow on from each other in the edit and in the source stays one."""
    out: list[dict] = []
    for block, offset in zip(blocks, _offsets(blocks), strict=True):
        for section in sections:
            start = max(float(section["start"]), block.start)
            end = min(float(section["end"]), block.end)
            if end - start < MIN_BLOCK_SEC:
                continue
            new_start = round(start - block.start + offset, 3)
            new_end = round(end - block.start + offset, 3)
            last = out[-1] if out else None
            if (
                last is not None
                and last["_source"] == section["id"]
                and abs(last["end"] - new_start) < _SAME_POINT_SEC
                and abs(last["_source_end"] - start) < _SAME_POINT_SEC
            ):
                last["end"] = new_end
                last["_source_end"] = end
                continue
            entry = {k: v for k, v in section.items() if k not in ("start", "end", "id", "locked")}
            entry.update(
                id=f"e{uuid.uuid4().hex[:12]}",
                start=new_start,
                end=new_end,
                _source=section["id"],
                _source_end=end,
            )
            out.append(entry)
    for entry in out:
        del entry["_source"], entry["_source_end"]
    return out


def render_stem(src: Path, dest: Path, blocks: list[Block]) -> None:
    """Cut one stem file into `blocks` and write it to `dest` as WAV, the
    stems' own format (16-bit, the source's rate and channels). Blocking;
    written to a temporary name and moved into place."""
    rate = sf.info(str(src)).samplerate
    tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex}.tmp.wav")
    cmd = [
        ffmpeg_executable(),
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        str(src),
        "-filter_complex",
        cut_filter(blocks, rate),
        "-map",
        "[out]",
        "-c:a",
        "pcm_s16le",
        *WAV_PLAIN_HEADER_ARGS,
        "-y",
        str(tmp),
    ]
    try:
        proc = subprocess.run(  # noqa: S603 -- list args, no shell, trusted ffmpeg
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=TIMEOUT_FFMPEG,
        )
        if proc.returncode != 0:
            tail = proc.stderr[-2000:].decode("utf-8", "replace")
            raise RenderError(f"ffmpeg failed cutting {src.name}: {tail}")
        tmp.replace(dest)
    finally:
        tmp.unlink(missing_ok=True)


def write_grid(grid: dict, stems_dir: Path) -> None:
    tmp = stems_dir / "beats.json.tmp"
    tmp.write_text(json.dumps(grid), encoding="utf-8")
    tmp.replace(stems_dir / "beats.json")
