"""A song's stems conformed to a steady tempo, for the remix editor.

Two songs can only be laid over each other when their beats stay together, and
a real recording's beats wander. So a remix with a second song plays both from
copies of their stems warped onto one exact tempo (app/pipeline/grid_lock.py):
beat i of a song lands at `(first + i) * period` seconds. The second song's
stems can also be moved a few semitones, to fit the first one's key.

The copies are kept in `jobs/<id>/steady/<key>/`, FLAC beside a `steady.json`
that says where the beats are. The key covers everything the audio depends on
(stem files, beats, tempo, key change), so an edit to the beat grid misses. How
the beats count into bars is not part of it: core.arrangement.steady_starts
works that out, so moving the downbeat costs nothing here.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np

from app.core.arrangement import grid_beats, steady_starts
from app.core.stem_files import stem_path
from app.pipeline.grid_lock import apply_lock, plan_lock
from app.pipeline.remix_render import SAMPLE_RATE, Deck, decode_stem, song_stems

logger = logging.getLogger("stemdeck.steady")

STEADY_DIR = "steady"
MANIFEST = "steady.json"
KEY_RE = re.compile(r"^[0-9a-f]{16}\Z")
_VERSION = 1
# Copies kept per song. Each is about as big as the song's stems, and trying a
# few keys or tempos in a row should not redo the ones just heard.
_KEEP = 3
# A build abandoned by a crash is cleared once it is this old.
_STALE_TEMP_SEC = 3600.0
# Stems worked on at once. Each holds a whole stem in memory a few times over.
_WORKERS = 3

# One build at a time: each holds a song's audio in memory.
_lock = threading.Lock()


def _key(stems_dir: Path, names: list[str], beats: list[float], bpm: float, semitones: int) -> str:
    files = []
    for name in names:
        path = stem_path(stems_dir, name)
        st = path.stat()
        files.append([path.name, st.st_size, st.st_mtime_ns])
    raw = json.dumps([_VERSION, files, beats, bpm, semitones], separators=(",", ":"))
    return hashlib.sha1(raw.encode("utf-8"), usedforsecurity=False).hexdigest()[:16]


def _load(folder: Path) -> dict[str, Any] | None:
    try:
        manifest = json.loads((folder / MANIFEST).read_text(encoding="utf-8"))
        ready = all((folder / f"{name}.flac").is_file() for name in manifest["stems"])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return manifest if ready else None


def _prune(root: Path, keep: Path) -> None:
    kept = []
    for folder in root.iterdir():
        try:
            age = folder.stat().st_mtime
        except OSError:
            continue
        if folder.name.startswith(".tmp-"):
            if time.time() - age > _STALE_TEMP_SEC:
                shutil.rmtree(folder, ignore_errors=True)
        elif folder != keep:
            kept.append((age, folder))
    kept.sort(key=lambda entry: entry[0], reverse=True)
    for _, folder in kept[_KEEP - 1 :]:
        shutil.rmtree(folder, ignore_errors=True)


def _build(
    stems_dir: Path,
    folder: Path,
    names: list[str],
    beats: list[float],
    bpm: float,
    semitones: int,
) -> dict[str, Any]:
    import soundfile as sf

    # Every stem is warped by one plan, made from the unshifted sum, so they
    # still add up to the song and line up whatever the key change.
    guide = np.zeros(0, dtype=np.float32)
    for name in names:
        mono = decode_stem(stem_path(stems_dir, name)).mean(axis=1)
        if len(mono) > len(guide):
            guide = np.pad(guide, (0, len(mono) - len(guide)))
        guide[: len(mono)] += mono
    # Bars of one beat: the first beat then lands on a whole beat from the
    # start of the file, wherever the bar lines are.
    plan = plan_lock(beats, [{"beat": 0, "beats_per_bar": 1}], bpm, guide, SAMPLE_RATE)
    period = 60.0 / (bpm * plan.grid_per_beat)

    def conform(name: str) -> None:
        # A key change would only make a different drum kit.
        shift = 0 if name == "drums" else semitones
        filters = f"rubberband=pitch={2 ** (shift / 12):.9f}" if shift else ""
        out = apply_lock(plan, decode_stem(stem_path(stems_dir, name), filters=filters))
        np.clip(out, -1.0, 1.0, out=out)
        sf.write(str(folder / f"{name}.flac"), out, SAMPLE_RATE, format="FLAC", subtype="PCM_16")

    # The key change is nearly all of the wait, and ffmpeg does it on one core.
    with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
        list(pool.map(conform, names))
    manifest = {
        "bpm": bpm,
        "period": period,
        "first": round(plan.out_beats[0] / period),
        "beats": len(plan.out_beats),
        "duration": plan.out_frames / SAMPLE_RATE,
        "stems": names,
    }
    (folder / MANIFEST).write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


def prepare(
    job_dir: Path, beats: Any, duration: float, song_bpm: Any, bpm: float, semitones: int = 0
) -> tuple[Path, dict[str, Any]]:
    """The folder of conformed stems, made if need be, and its manifest.

    Blocking, and several seconds for a whole song. Raises grid_lock.LockError,
    with a message for the user, when the song cannot be taken to `bpm`."""
    stems_dir = job_dir / "stems"
    names = song_stems(stems_dir)
    times = [round(t, 6) for t in grid_beats(beats, duration, song_bpm)]
    root = job_dir / STEADY_DIR
    with _lock:
        folder = root / _key(stems_dir, names, times, bpm, semitones)
        manifest = _load(folder)
        if manifest is not None:
            os.utime(folder)
            return folder, manifest
        temp = root / f".tmp-{uuid.uuid4().hex}"
        temp.mkdir(parents=True)
        try:
            manifest = _build(stems_dir, temp, names, times, bpm, semitones)
            shutil.rmtree(folder, ignore_errors=True)
            os.replace(temp, folder)
        finally:
            shutil.rmtree(temp, ignore_errors=True)
        _prune(root, folder)
        return folder, manifest


def deck(folder: Path, manifest: dict[str, Any], grid: Any) -> Deck:
    """Conformed stems to render from, their bars counted by `grid`."""

    def load(name: str) -> np.ndarray:
        return decode_stem(folder / f"{name}.flac")

    return Deck(load, manifest["stems"], steady_starts(manifest, grid))
