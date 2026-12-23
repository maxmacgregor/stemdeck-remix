"""A sound loop at a remix's tempo (app/core/loops.py).

The loop is warped with the same beat-exact stretch as the songs
(app/pipeline/grid_lock.py), so its hits stay with theirs. It is warped three
times over in a row and the middle one is kept: its start and end are then cut
from continuous sound, and it repeats without a click. A key change is made on
the same three passes, for the same reason. A one-shot is only moved in key.
"""

from __future__ import annotations

import math
import os
import uuid
from pathlib import Path
from typing import Any

import numpy as np

from app.core import loops
from app.pipeline import remix_render
from app.pipeline.grid_lock import LockError, apply_lock, plan_lock
from app.pipeline.remix_render import SAMPLE_RATE, decode_stem

# Anchors per beat for the warp: a loop's sixteenths are as regular as its beats.
_PER_BEAT = 4
# Conformed copies kept per loop.
_KEEP = 4
# A loop is moved in key on its own only when its key is clear: this much of it
# has to be held notes and not hits, and the detector this sure, in percent.
_MIN_HARMONIC = 0.4
_MIN_CONFIDENCE = 15


def detect_key(audio: np.ndarray) -> tuple[str, str] | None:
    """The loop's key as (key, scale), or None for drums or when it isn't clear."""
    import librosa

    from app.pipeline.analyze import _detect_key, _key_evidence

    rate = 22050
    mono = librosa.resample(audio.mean(axis=1), orig_sr=SAMPLE_RATE, target_sr=rate)
    spectrum = np.abs(librosa.stft(mono))
    harmonic, _ = librosa.decompose.hpss(spectrum, margin=2.0)
    total = float((spectrum**2).sum())
    if total <= 0 or float((harmonic**2).sum()) < _MIN_HARMONIC * total:
        return None
    # The start and end of a loop say nothing about its key, unlike a song's, so
    # they are left out. A key and its relative stay hard to tell apart, which
    # doesn't matter here: they fit the same songs.
    chroma, _ = _key_evidence(mono, None, rate, whole_song=False)
    name, scale, sure = _detect_key(chroma)
    if sure < _MIN_CONFIDENCE:
        return None
    return name.split()[0], "Major" if scale == "Major" else "Natural Minor"


def length(loop: dict[str, Any], bpm: float) -> float:
    """How long one pass of the loop is at `bpm`, in seconds. 0 for a one-shot, which has none."""
    return loop["beats"] * 60.0 / bpm


def _shifted(audio: np.ndarray, semitones: int) -> np.ndarray:
    """The sound moved in key and not in length."""
    if not semitones:
        return audio
    return remix_render.filtered(audio, f"rubberband=pitch={2 ** (semitones / 12):.9f}")


def conform(audio: np.ndarray, loop: dict[str, Any], bpm: float, semitones: int = 0) -> np.ndarray:
    """One pass of the loop at `bpm`, a few samples long so it can be read past its end."""
    sr = SAMPLE_RATE
    n = int(round(loop["seconds"] * sr))
    once = np.zeros((n, 2), dtype=np.float32)
    once[: min(n, len(audio))] = audio[:n]
    thrice = np.zeros((3 * n, 2), dtype=np.float32)
    moved = _shifted(np.tile(once, (3, 1)), semitones)[: 3 * n]
    thrice[: len(moved)] = moved
    out_len = length(loop, bpm) * sr
    first = 0.0
    if abs(out_len - n) > 1:
        count = 3 * loop["beats"] * _PER_BEAT
        beats = [i * (3 * n / sr) / count for i in range(count)]
        try:
            plan = plan_lock(
                beats, [{"beat": 0, "beats_per_bar": 1}], bpm * _PER_BEAT, thrice.mean(axis=1), sr
            )
        except LockError as exc:
            own = loop["beats"] * 60.0 / loop["seconds"]
            raise LockError(
                f"“{loop['name']}” is {own:.0f} BPM counted as {loop['beats']} beats, "
                f"too far from {bpm:g}. Change how many beats it has"
            ) from exc
        first = plan.out_beats[0] * sr
        thrice = apply_lock(plan, thrice)
        # Half or double time would change how many beats the loop takes up.
        if plan.grid_per_beat != 1.0:
            raise LockError(f"“{loop['name']}” is too far from {bpm:g} BPM with this many beats")
    start = int(round(first + out_len))
    return np.clip(thrice[start : start + math.ceil(out_len) + 2], -1.0, 1.0)


def prepare(loop: dict[str, Any], bpm: float, semitones: int = 0) -> Path:
    """The loop at `bpm` and `semitones` from its key, as a FLAC, made if need be. Raises LockError when it can't be."""
    import soundfile as sf

    folder = loops.LOOPS_DIR / loop["id"]
    name = f"at-{bpm:g}-{loop['beats']}" if loop["beats"] else "at-once"
    path = folder / f"{name}-{semitones}.flac"
    if path.is_file():
        return path
    audio = decode_stem(folder / loops.AUDIO)
    if loop["beats"]:
        audio = conform(audio, loop, bpm, semitones)
    else:
        audio = np.clip(_shifted(audio, semitones), -1.0, 1.0)
    temp = folder / f".{uuid.uuid4().hex}.tmp"
    try:
        sf.write(str(temp), audio, SAMPLE_RATE, format="FLAC", subtype="PCM_16")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
    made = sorted(folder.glob("at-*.flac"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in made[_KEEP:]:
        old.unlink(missing_ok=True)
    return path
