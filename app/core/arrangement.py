"""Remixes of a song: named arrangements of bar-aligned clips (docs/remix/PLAN.md).

A song's sections are labels on its own timeline. A remix is a separate, ordered
list of clips. Each clip names a range of the original song's bars and can be
repeated, skipped or reordered, and can mute stems or fade in and out. A remix
needs no audio of its own: the page plays it from the decoded stems, and the
server renders it from the stem files for export (app/pipeline/remix_render.py).

Bars, not seconds. A clip's edges are bar lines from the song's beat grid, so a
join between two clips lands on the beat and keeps the groove. The bar grid is a
steady count of `beats_per_bar` beats starting at beat `downbeat` of
stems/beats.json. Bar 0 also holds whatever comes before that beat (the pickup
and any silence), and the last bar runs to the end of the song. The detector's
own `bars` field is not used: on the test songs it claimed meter changes that
are not in the music (see PLAN.md, findings). static/js/remix/remixModel.js
computes the same grid for playback; tests/fixtures/remix_grid_cases.json keeps
the two in step.

A remix can also have a steady tempo (`bpm`) and a second song (`guest`). At a
steady tempo both songs play from stems conformed to it (app/pipeline/steady.py),
so every bar is the same length and the two stay in time. A clip's `over` says
which of the second song's stems play over it, and from where. Clips keep their
bar numbers either way: `steady_starts` counts the same bars as `bar_starts`.
A clip can also have sound loops (app/core/loops.py) going round under it, and
`shots`: sounds played once, each a number of beats after the clip starts.

Remixes are kept in `jobs/<id>/remixes.json`, not metadata.json: the pipeline
rewrites metadata.json whole when a run finishes, and only knows the fields it
was written for.

Everything read back goes through `clean_remixes`: a damaged or hand-edited file
loses only the entries that are not a remix, never the song.
"""

from __future__ import annotations

import bisect
import json
import logging
import math
import os
import re
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

from app.core.config import JOB_ID_RE, STEM_NAMES

logger = logging.getLogger("stemdeck.arrangement")

REMIXES_FILE = "remixes.json"
REMIX_ID_RE = re.compile(r"^[a-z0-9]{1,16}\Z")
CLIP_ID_RE = re.compile(r"^[a-zA-Z0-9_\-]{1,64}\Z")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,8}\Z")

MAX_REMIXES = 32
MAX_CLIPS = 1000
MAX_BAR = 10000
NAME_MAX_CHARS = 60
LABEL_MAX_CHARS = 64
DEFAULT_COLOR = "#8391a5"
MIN_GAIN_DB = -60.0
MAX_GAIN_DB = 12.0
MIN_BEATS_PER_BAR = 1
MAX_BEATS_PER_BAR = 12
DEFAULT_BEATS_PER_BAR = 4
# Used only for a song with no beat grid, so its bars still exist.
FALLBACK_BPM = 120.0
# The steady tempo a remix can be set to, and how far the second song's key moves.
MIN_STEADY_BPM = 40.0
MAX_STEADY_BPM = 300.0
MAX_SEMITONES = 6
# How far the second song can be slid against the first, either way.
MAX_NUDGE_MS = 500
# The longest blend from one clip into the next, in bars.
MAX_BLEND_BARS = 32.0
MAX_CLIP_LOOPS = 8
MAX_CLIP_SHOTS = 64
MAX_REMIX_LOOPS = 64
# How far the second song can be turned up or down to match the first.
MAX_MATCH_DB = 12.0
# A clip's place in the second song, in beats past `from_bar`.
MAX_SKIP_BEATS = 40000.0

# Held while remixes.json is read, changed and written back.
_lock = threading.Lock()


# ─── Small cleaners ───────────────────────────────────────────


def _finite(value: Any, default: float = 0.0) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    try:
        f = float(value)
    except OverflowError:
        return default
    return f if math.isfinite(f) else default


def _int(value: Any, default: int, lo: int, hi: int) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        value = int(value)
    if not isinstance(value, int):
        return default
    return max(lo, min(hi, value))


def clean_text(value: Any, limit: int) -> str | None:
    """Trimmed, control characters removed, at most `limit` long. None when
    nothing is left."""
    if not isinstance(value, str):
        return None
    text = "".join(" " if unicodedata.category(ch)[0] == "C" else ch for ch in value)
    text = " ".join(text.split())[:limit].strip()
    return text or None


def clean_stem_list(value: Any) -> list[str]:
    """Base stem names, in STEM_NAMES order, each once. Unknown names dropped."""
    if not isinstance(value, list):
        return []
    wanted = {s for s in value if isinstance(s, str)}
    return [s for s in STEM_NAMES if s in wanted]


def clean_gain_db(value: Any) -> float:
    return round(max(MIN_GAIN_DB, min(MAX_GAIN_DB, _finite(value, 0.0))), 2)


# ─── The bar grid ─────────────────────────────────────────────


def clean_grid(raw: Any) -> dict[str, int]:
    raw = raw if isinstance(raw, dict) else {}
    bpb = _int(
        raw.get("beats_per_bar"), DEFAULT_BEATS_PER_BAR, MIN_BEATS_PER_BAR, MAX_BEATS_PER_BAR
    )
    downbeat = _int(raw.get("downbeat"), 0, 0, bpb - 1)
    return {"beats_per_bar": bpb, "downbeat": downbeat}


def regular_beats(times: list[float]) -> list[float]:
    """The beats at the song's own pulse: a beat closer to the last one kept
    than 3/4 of the typical gap is dropped (a stretch the tracker heard in
    double time), and a gap of more than 1.5 typical gaps gets evenly spaced
    beats (a stretch it missed). Without this, a double-time intro makes its
    bars half as long and moves every bar line after it."""
    if len(times) < 4:
        return list(times)
    gaps = sorted(b - a for a, b in zip(times, times[1:], strict=False))
    typical = gaps[len(gaps) // 2]
    if typical <= 0:
        return list(times)
    out = [times[0]]
    for t in times[1:]:
        gap = t - out[-1]
        if gap < 0.75 * typical:
            continue
        if gap > 1.5 * typical:
            k = math.floor(gap / typical + 0.5)
            base = out[-1]
            out.extend(base + j * (gap / k) for j in range(1, k))
        out.append(t)
    return out


def grid_beats(beats: Any, duration: float, bpm: Any = None) -> list[float]:
    """The beats every bar is counted from: the song's own, evened out, or a
    steady count at `bpm` (or FALLBACK_BPM) from 0 when it has no usable ones."""
    times = sorted(
        t
        for t in (_finite(b, -1.0) for b in (beats if isinstance(beats, list) else []))
        if 0.0 <= t < duration
    )
    if len(times) < 2:
        tempo = _finite(bpm, 0.0)
        tempo = tempo if 20.0 <= tempo <= 400.0 else FALLBACK_BPM
        step = 60.0 / tempo
        times = [i * step for i in range(int(duration / step) + 1) if i * step < duration]
    return regular_beats(times)


def bar_starts(beats: Any, duration: float, grid: Any = None, bpm: Any = None) -> list[float]:
    """The start time of every bar, then the song's end: n + 1 times for n bars.

    Bar 0 starts at 0, so it also holds the audio before its downbeat. Bar k > 0
    starts on beat `downbeat + k * beats_per_bar` of `regular_beats`. The last bar runs to
    `duration`. With no usable beats the bars are a steady count at `bpm` (or
    FALLBACK_BPM) from 0, so every song can be arranged.
    """
    g = clean_grid(grid)
    bpb, down = g["beats_per_bar"], g["downbeat"]
    duration = max(0.0, _finite(duration, 0.0))
    if duration <= 0:
        return [0.0, 0.0]
    times = grid_beats(beats, duration, bpm)
    starts = [0.0]
    k = 1
    while True:
        idx = down + k * bpb
        if idx >= len(times):
            break
        t = round(times[idx], 6)
        if t > starts[-1] and t < duration:
            starts.append(t)
        k += 1
    starts.append(round(duration, 6))
    return starts


def suggest_grid(beats: Any, bars: Any, duration: float, bpm: Any = None) -> dict[str, int]:
    """The grid a new remix starts from: where the detector mostly heard bars begin.

    Its bars can change meter where the music does not (PLAN.md, findings), so
    they only get a vote: a beat becomes the downbeat when most of the detected
    bars start on it, and otherwise the count is from the first beat.
    """
    raw = [_finite(b, -1.0) for b in (beats if isinstance(beats, list) else [])]
    marks = sorted(
        (int(m["beat"]), int(m["beats_per_bar"]))
        for m in (bars if isinstance(bars, list) else [])
        if isinstance(m, dict)
        and _finite(m.get("beat"), -1.0) >= 0
        and _finite(m.get("beats_per_bar")) >= 1
    )
    times = grid_beats(beats, duration, bpm)
    if len(raw) < 2 or not marks or not times:
        return clean_grid(None)
    downs: list[int] = []  # beats of `times` that detected bars start on
    in_three = 0
    for i, (at, size) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(raw)
        in_three += max(0, end - at) if size == 3 else 0
        for t in raw[at:end:size]:
            j = bisect.bisect_left(times, t)
            near = [k for k in (j - 1, j) if 0 <= k < len(times)]
            downs.append(min(near, key=lambda k: abs(times[k] - t)))
    bpb = 3 if in_three >= 0.8 * len(raw) else DEFAULT_BEATS_PER_BAR
    votes = [sum(d % bpb == phase for d in downs) for phase in range(bpb)]
    best = max(range(bpb), key=lambda phase: votes[phase])
    agreed = votes[best] >= 0.6 * max(1, len(downs))
    return clean_grid({"beats_per_bar": bpb, "downbeat": best if agreed else 0})


def steady_starts(steady: dict[str, Any], grid: Any = None) -> list[float]:
    """`bar_starts` for stems conformed to a steady tempo (app/pipeline/steady.py).

    The same bars with the same numbers, but every edge is a whole number of
    bars from the next. So bar 0 can start before the file does (silence, to
    make the pickup up to a whole bar) and the last bar can end after it.
    `steady` has `period` (seconds a beat), `first` (the beat the song's first
    beat lands on), `beats` (how many there are) and `duration`.
    """
    g = clean_grid(grid)
    bpb, down = g["beats_per_bar"], g["downbeat"]
    period, count = float(steady["period"]), int(steady["beats"])
    lead = int(steady["first"]) + down
    beats = [-(-lead % bpb)]
    k = 1
    while down + k * bpb < count:
        beats.append(lead + k * bpb)
        k += 1
    tail = float(steady["duration"]) / period - beats[-1]
    beats.append(beats[-1] + bpb * max(1, math.ceil(tail / bpb - 1e-3)))
    return [b * period for b in beats]


# ─── Clips and remixes ────────────────────────────────────────


def clean_levels(raw: Any) -> dict[str, float]:
    """How far each stem is turned up or down within a clip, in dB. Only those that are."""
    raw = raw if isinstance(raw, dict) else {}
    levels = {name: clean_gain_db(raw.get(name)) for name in STEM_NAMES}
    return {name: db for name, db in levels.items() if db}


def clean_over(raw: Any) -> dict[str, Any] | None:
    """What a clip plays from the second song: `stems`, from `skip` beats past
    the start of its bar `from_bar`. Splitting or trimming a clip moves `skip`,
    so the second song stays where it was against the first."""
    if not isinstance(raw, dict):
        return None
    job_id = raw.get("job_id")
    stems = clean_stem_list(raw.get("stems"))
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id) or not stems:
        return None
    skip = max(-MAX_SKIP_BEATS, min(MAX_SKIP_BEATS, _finite(raw.get("skip"), 0.0)))
    return {
        "job_id": job_id,
        "from_bar": _int(raw.get("from_bar"), 0, 0, MAX_BAR),
        "skip": round(skip, 3),
        "stems": stems,
        "gain_db": clean_gain_db(raw.get("gain_db")),
        "levels": clean_levels(raw.get("levels")),
    }


def clean_loops(raw: Any) -> list[str]:
    """The sound loops (app/core/loops.py) playing under a clip, by id, each once."""
    ids = [x for x in raw if isinstance(x, str)] if isinstance(raw, list) else []
    return [x for x in dict.fromkeys(ids) if JOB_ID_RE.match(x)][:MAX_CLIP_LOOPS]


def clean_shots(raw: Any) -> list[dict[str, Any]]:
    """The sounds a clip plays once: which (app/core/loops.py), and how many
    beats after the clip starts. One outside the clip is kept but not heard, so
    trimming a clip and pulling it back out loses nothing."""
    out = []
    for shot in (raw if isinstance(raw, list) else [])[:MAX_CLIP_SHOTS]:
        if not isinstance(shot, dict) or not isinstance(shot.get("id"), str):
            continue
        if JOB_ID_RE.match(shot["id"]):
            at = max(-MAX_SKIP_BEATS, min(MAX_SKIP_BEATS, _finite(shot.get("at"), 0.0)))
            out.append({"id": shot["id"], "at": round(at, 3)})
    return out


def clean_loop_mix(raw: Any) -> dict[str, dict[str, Any]]:
    """`clean_mix` for loops, by the loop's id, with how far each is moved in
    key. A move of 0 is kept: it says the loop's own key was chosen."""
    out: dict[str, dict[str, Any]] = {}
    for key, entry in list(raw.items())[:MAX_REMIX_LOOPS] if isinstance(raw, dict) else []:
        if isinstance(entry, dict) and isinstance(key, str) and JOB_ID_RE.match(key):
            gain, mute = clean_gain_db(entry.get("gain_db")), entry.get("mute") is True
            semitones = entry.get("semitones")
            if gain or mute or semitones is not None:
                out[key] = {"gain_db": gain, "mute": mute}
            if semitones is not None:
                out[key]["semitones"] = _int(semitones, 0, -MAX_SEMITONES, MAX_SEMITONES)
    return out


def clean_clip(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    cid = raw.get("id")
    if not isinstance(cid, str) or not CLIP_ID_RE.match(cid):
        return None
    from_bar = _int(raw.get("from_bar"), -1, -1, MAX_BAR)
    to_bar = _int(raw.get("to_bar"), -1, -1, MAX_BAR)
    if from_bar < 0 or to_bar <= from_bar:
        return None
    color = raw.get("color")
    length = to_bar - from_bar
    fade_in = max(0.0, min(float(length), _finite(raw.get("fade_in"), 0.0)))
    fade_out = max(0.0, min(float(length) - fade_in, _finite(raw.get("fade_out"), 0.0)))
    return {
        "id": cid,
        "label": clean_text(raw.get("label"), LABEL_MAX_CHARS) or "Clip",
        "color": color if isinstance(color, str) and COLOR_RE.match(color) else DEFAULT_COLOR,
        "from_bar": from_bar,
        "to_bar": to_bar,
        "mute": clean_stem_list(raw.get("mute")),
        "gain_db": clean_gain_db(raw.get("gain_db")),
        "levels": clean_levels(raw.get("levels")),
        "fade_in": round(fade_in, 3),
        "fade_out": round(fade_out, 3),
        "blend": round(max(0.0, min(MAX_BLEND_BARS, _finite(raw.get("blend"), 0.0))), 3),
        "bass_swap": raw.get("bass_swap") is not False,
        "over": clean_over(raw.get("over")),
        "loops": clean_loops(raw.get("loops")),
        "shots": clean_shots(raw.get("shots")),
    }


def clean_mix(raw: Any) -> dict[str, dict[str, Any]]:
    """The remix's base mix: a level and a mute per stem. Only stems that
    differ from unity and unmuted are kept."""
    out: dict[str, dict[str, Any]] = {}
    if not isinstance(raw, dict):
        return out
    for name in STEM_NAMES:
        entry = raw.get(name)
        if not isinstance(entry, dict):
            continue
        gain = clean_gain_db(entry.get("gain_db"))
        mute = entry.get("mute") is True
        if gain != 0.0 or mute:
            out[name] = {"gain_db": gain, "mute": mute}
    return out


def clean_bpm(value: Any) -> float | None:
    bpm = _finite(value, 0.0)
    return round(bpm, 3) if MIN_STEADY_BPM <= bpm <= MAX_STEADY_BPM else None


def clean_guest(raw: Any) -> dict[str, Any] | None:
    """The second song: which, how its beats count into bars, its key change,
    how much later it plays than its beats say, how much it is turned up or
    down as a whole to match the first song, and its own mix."""
    if not isinstance(raw, dict):
        return None
    job_id = raw.get("job_id")
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        return None
    return {
        "job_id": job_id,
        "grid": clean_grid(raw.get("grid")),
        "semitones": _int(raw.get("semitones"), 0, -MAX_SEMITONES, MAX_SEMITONES),
        "nudge_ms": _int(raw.get("nudge_ms"), 0, -MAX_NUDGE_MS, MAX_NUDGE_MS),
        "gain_db": max(-MAX_MATCH_DB, min(MAX_MATCH_DB, clean_gain_db(raw.get("gain_db")))),
        "mix": clean_mix(raw.get("mix")),
    }


def clean_remix(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    rid = raw.get("id")
    if not isinstance(rid, str) or not REMIX_ID_RE.match(rid):
        return None
    clips: list[dict[str, Any]] = []
    seen: set[str] = set()
    raw_clips = raw.get("clips")
    for c in (raw_clips if isinstance(raw_clips, list) else [])[:MAX_CLIPS]:
        clip = clean_clip(c)
        if clip is None or clip["id"] in seen:
            continue
        seen.add(clip["id"])
        clips.append(clip)
    bpm = clean_bpm(raw.get("bpm"))
    if bpm is None:
        # Loops and one-shots are placed in whole beats, so they too need a steady tempo.
        clips = [{**c, "loops": [], "shots": []} for c in clips]
    return {
        "id": rid,
        "name": clean_text(raw.get("name"), NAME_MAX_CHARS) or "Remix",
        "grid": clean_grid(raw.get("grid")),
        "clips": clips,
        "mix": clean_mix(raw.get("mix")),
        "bpm": bpm,
        # Two songs only line up at a steady tempo, so without one there is no second song.
        "guest": clean_guest(raw.get("guest")) if bpm else None,
        "loop_mix": clean_loop_mix(raw.get("loop_mix")),
        "created_at": _finite(raw.get("created_at"), 0.0),
        "updated_at": _finite(raw.get("updated_at"), 0.0),
    }


def clean_remixes(value: Any) -> list[dict[str, Any]]:
    """The remixes recorded on a song, made safe. Never raises."""
    if not isinstance(value, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in value[:MAX_REMIXES]:
        remix = clean_remix(raw)
        if remix is None or remix["id"] in seen:
            logger.warning("dropping an unreadable remix entry")
            continue
        seen.add(remix["id"])
        out.append(remix)
    return out


def new_remix_id(existing: set[str]) -> str:
    while True:
        rid = uuid.uuid4().hex[:8]
        if rid not in existing:
            return rid


def clip_spans(clips: list[dict[str, Any]], starts: list[float]) -> list[tuple[float, float]]:
    """Each clip's (start, end) in the original song, in seconds. A clip whose
    bars run past the song's last bar is cut to it; one wholly past it keeps
    the last bar, so a grid edit never makes a clip vanish."""
    n = max(1, len(starts) - 1)
    spans = []
    for clip in clips:
        a = max(0, min(n - 1, int(clip["from_bar"])))
        b = max(a + 1, min(n, int(clip["to_bar"])))
        spans.append((starts[a], starts[b]))
    return spans


def remix_duration(remix: dict[str, Any], starts: list[float]) -> float:
    return sum(e - s for s, e in clip_spans(remix["clips"], starts))


def is_guest_clip(clip: dict[str, Any]) -> bool:
    """Whether a clip plays the second song and nothing of the first: a section
    brought in from it (remixModel.js, isGuestClip)."""
    over = clip.get("over")
    return bool(over) and len(over["stems"]) > 1 and set(STEM_NAMES) <= set(clip["mute"])


def cue_points(
    clips: list[dict[str, Any]],
    starts: list[float],
    downbeat: float,
    limit: int,
    bpm: float | None = None,
) -> list[tuple[float, dict[str, Any]]]:
    """Where each part of the remix starts, in seconds, and the clip it starts with.

    A clip split in two is still one part. A clip from bar 0 starts on the
    song's first `downbeat`, not in the silence or pickup before it. With more
    parts than `limit`, the first and then the longest are kept. `bpm` is the
    remix's steady tempo, to tell where a clip of the second song carries on.
    """

    def same_part(a: dict[str, Any], b: dict[str, Any], length: float) -> bool:
        if a["label"] != b["label"] or is_guest_clip(a) != is_guest_clip(b):
            return False
        if not is_guest_clip(a):
            return True
        x, y = a["over"], b["over"]
        ran = length * (bpm or 0.0) / 60.0
        return x["from_bar"] == y["from_bar"] and abs(x["skip"] + ran - y["skip"]) < 0.01

    spans = clip_spans(clips, starts)
    parts: list[tuple[float, float, dict[str, Any]]] = []  # start, length, clip
    at = 0.0
    for i, (clip, (a, b)) in enumerate(zip(clips, spans, strict=True)):
        before = spans[i - 1]
        # A second-song clip's own bars only set its length, so they needn't meet.
        meets = i > 0 and (abs(before[1] - a) < 1e-9 or is_guest_clip(clip))
        if meets and same_part(clips[i - 1], clip, before[1] - before[0]):
            start, length, first = parts[-1]
            parts[-1] = (start, length + b - a, first)
        else:
            pickup = a == starts[0] and downbeat < b and not is_guest_clip(clip)
            lead = max(0.0, downbeat - a) if pickup else 0.0
            parts.append((at + lead, b - a, clip))
        at += b - a
    rest = sorted(parts[1:], key=lambda p: p[1], reverse=True)[: limit - 1]
    return [(start, clip) for start, _, clip in sorted(parts[:1] + rest, key=lambda p: p[0])]


def remix_beats(
    clips: list[dict[str, Any]], starts: list[float], beats: list[tuple[float, bool]]
) -> list[tuple[float, bool]]:
    """The song's `beats`, (time, whether it starts a bar), where they fall in the remix."""
    out: list[tuple[float, bool]] = []
    at = 0.0
    for a, b in clip_spans(clips, starts):
        for t, strong in beats:
            when = max(at, at + t - a)
            if a - 1e-6 <= t < b - 1e-6 and (not out or when - out[-1][0] > 0.02):
                out.append((round(when, 6), strong))
        at += b - a
    return out


def bar_marks(beats: list[tuple[float, bool]], beats_per_bar: int) -> list[dict[str, int]]:
    """`beats` as the marks beats.json counts bars from: one wherever a bar
    starts that the count from the last mark would not have reached."""
    marks: list[dict[str, int]] = []
    due = None
    for i, (_, strong) in enumerate(beats):
        if strong:
            if i != due:
                marks.append({"beat": i, "beats_per_bar": beats_per_bar})
            due = i + beats_per_bar
    return marks


def loop_runs(clips: list[dict[str, Any]], loop_id: str) -> list[tuple[int, int]]:
    """Where a loop plays: runs [i, j) of neighbouring clips that have it. It
    starts from its beginning at each run and goes round until the run ends."""
    runs: list[tuple[int, int]] = []
    for i, clip in enumerate(clips):
        if loop_id not in clip.get("loops", []):
            continue
        if runs and runs[-1][1] == i:
            runs[-1] = (runs[-1][0], i + 1)
        else:
            runs.append((i, i + 1))
    return runs


# ─── Storage ──────────────────────────────────────────────────


def _path(job_dir: Path) -> Path:
    return job_dir / REMIXES_FILE


def load_remixes(job_dir: Path) -> list[dict[str, Any]]:
    path = _path(job_dir)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError, RecursionError):
        logger.warning("could not read %s", path, exc_info=True)
        return []
    return clean_remixes(raw.get("remixes") if isinstance(raw, dict) else None)


def _write(job_dir: Path, remixes: list[dict[str, Any]]) -> None:
    path = _path(job_dir)
    temp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    try:
        with temp.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps({"version": 1, "remixes": remixes}, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


class RemixLimitError(Exception):
    pass


def create_remix(job_dir: Path, body: dict[str, Any]) -> dict[str, Any]:
    with _lock:
        remixes = load_remixes(job_dir)
        if len(remixes) >= MAX_REMIXES:
            raise RemixLimitError
        now = time.time()
        remix = clean_remix(
            {
                **body,
                "id": new_remix_id({r["id"] for r in remixes}),
                "created_at": now,
                "updated_at": now,
            }
        )
        assert remix is not None
        remixes.append(remix)
        _write(job_dir, remixes)
        return remix


def save_remix(job_dir: Path, remix_id: str, body: dict[str, Any]) -> dict[str, Any] | None:
    """Replace remix `remix_id`. None when the song has no such remix."""
    with _lock:
        remixes = load_remixes(job_dir)
        for i, old in enumerate(remixes):
            if old["id"] != remix_id:
                continue
            remix = clean_remix(
                {
                    **body,
                    "id": remix_id,
                    "created_at": old["created_at"],
                    "updated_at": time.time(),
                }
            )
            assert remix is not None
            remixes[i] = remix
            _write(job_dir, remixes)
            return remix
        return None


def delete_remix(job_dir: Path, remix_id: str) -> bool:
    with _lock:
        remixes = load_remixes(job_dir)
        kept = [r for r in remixes if r["id"] != remix_id]
        if len(kept) == len(remixes):
            return False
        _write(job_dir, kept)
        return True


def get_remix(job_dir: Path, remix_id: str) -> dict[str, Any] | None:
    return next((r for r in load_remixes(job_dir) if r["id"] == remix_id), None)
