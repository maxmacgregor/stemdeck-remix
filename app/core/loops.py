"""Sound loops for remixes: short recordings the user brings in, such as a drum break.

A loop is a whole number of beats long, so it can be repeated under a remix's
clips at the remix's steady tempo (app/pipeline/loop_audio.py). One with 0 beats
is a one-shot, such as an air horn: it plays once, at its own speed. A loop's
`key` and `scale`, when it has them, are what it is moved from to fit a song.
Loops belong to the library, not to a song: `LOOPS_DIR/<id>/` holds `audio.flac` and
`loop.json`. A clip names the loops playing under it by id
(app/core/arrangement.py).
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import shutil
import time
import uuid
from pathlib import Path
from typing import Any

from app.core.arrangement import clean_text
from app.core.config import DATA_DIR, JOB_ID_RE

logger = logging.getLogger("stemdeck.loops")

LOOPS_DIR = Path(os.environ.get("STEMDECK_LOOPS_DIR", "").strip() or DATA_DIR / "loops")
AUDIO = "audio.flac"
MANIFEST = "loop.json"
MIN_SECONDS = 0.03
MAX_SECONDS = 120.0
MAX_BEATS = 256
NAME_MAX_CHARS = 80

_NAMED_BPM = re.compile(r"(?<![\d.])(\d{2,3}(?:\.\d+)?)[ _-]?bpm", re.IGNORECASE)
_NUMBER = re.compile(r"(?<![\d.])(\d{2,3})(?![\d.])")
_ONE_SHOT = re.compile(
    r"(?<![a-z])(one[ _-]?shots?|shot|fx|sfx|hit|stab|horn|airhorn|siren|impact|crash|riser"
    r"|sweep|downlifter|uplifter|boom|kick|snare|clap)(?![a-z])",
    re.IGNORECASE,
)
# Shorter than this and nothing in the name says otherwise: a hit, not a loop.
_ONE_SHOT_SECONDS = 0.9
# A key in a file name: "Am", "F#min", "Bb_major". A letter on its own is not
# one ("Loop B"), nor is one inside a word.
_NAMED_KEY = re.compile(r"(?<![A-Za-z#])([A-G])([#b]?)[ _-]?(major|maj|minor|min|m)?(?![A-Za-z#])")
KEYS = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
SCALES = ("Major", "Natural Minor")
_FLATS = {"Cb": "B", "Db": "C#", "Eb": "D#", "Fb": "E", "Gb": "F#", "Ab": "G#", "Bb": "A#"}
_SHARPS = {"E#": "F", "B#": "C"}


def guess_key(name: str) -> tuple[str, str] | None:
    """The key a loop pack put in the file name, as (key, scale)."""
    for letter, accidental, mode in _NAMED_KEY.findall(name):
        if not accidental and not mode:
            continue
        key = letter + accidental
        key = _FLATS.get(key) or _SHARPS.get(key) or key
        return key, "Natural Minor" if mode in ("m", "min", "minor") else "Major"
    return None


def guess_beats(name: str, seconds: float, bpm: float) -> tuple[int, float]:
    """How many beats a loop holds, and how long they last in seconds.

    Loop packs put the tempo in the file name; it counts when it makes the file
    about a whole number of beats, and then a tail past the last one is not part
    of the loop. Otherwise it is the power of two whose tempo is nearest `bpm`,
    the tempo of the remix it was brought into.

    0 beats is a one-shot: the name says so, or it is too short to be anything else.
    """
    if _ONE_SHOT.search(name) and "loop" not in name.lower():
        return 0, seconds
    for pattern in (_NAMED_BPM, _NUMBER):
        for text in pattern.findall(name):
            tempo = float(text)
            beats = round(seconds * tempo / 60.0)
            if not (60.0 <= tempo <= 200.0 and 1 <= beats <= MAX_BEATS):
                continue
            length = beats * 60.0 / tempo
            if abs(length - seconds) <= 0.03 * length and (pattern is _NAMED_BPM or beats % 4 == 0):
                # The rest is a little silence or tail; a short file is taken whole.
                return beats, min(length, seconds)
    if seconds < _ONE_SHOT_SECONDS:
        return 0, seconds
    exact = max(1.0, seconds * bpm / 60.0)
    return min(MAX_BEATS, 2 ** round(math.log2(exact))), seconds


def folder(loop_id: str) -> Path | None:
    """The loop's folder, or None when there is no such loop."""
    if not JOB_ID_RE.match(loop_id):
        return None
    path = LOOPS_DIR / loop_id
    return path if (path / MANIFEST).is_file() else None


def load(loop_id: str) -> dict[str, Any] | None:
    path = folder(loop_id)
    if path is None:
        return None
    try:
        raw = json.loads((path / MANIFEST).read_text(encoding="utf-8"))
        loop = {
            "id": loop_id,
            "name": clean_text(raw["name"], NAME_MAX_CHARS) or "Loop",
            "beats": max(0, min(MAX_BEATS, int(raw["beats"]))),
            "seconds": float(raw["seconds"]),
            "key": raw.get("key") if raw.get("key") in KEYS else None,
            "scale": raw.get("scale") if raw.get("scale") in SCALES else None,
            "created_at": float(raw["created_at"]),
        }
    except (OSError, ValueError, KeyError, TypeError):
        logger.warning("ignoring an unreadable loop %s", loop_id)
        return None
    return loop if loop["seconds"] > 0 and (path / AUDIO).is_file() else None


def load_all() -> list[dict[str, Any]]:
    """Every loop, newest first."""
    if not LOOPS_DIR.is_dir():
        return []
    found = [load(p.name) for p in LOOPS_DIR.iterdir() if p.is_dir()]
    return sorted((x for x in found if x), key=lambda x: x["created_at"], reverse=True)


def save(loop: dict[str, Any]) -> None:
    path = LOOPS_DIR / loop["id"] / MANIFEST
    temp = path.with_name(f".{MANIFEST}.{uuid.uuid4().hex}.tmp")
    temp.write_text(json.dumps(loop, indent=2) + "\n", encoding="utf-8")
    os.replace(temp, path)


def new(
    name: str, beats: int, seconds: float, key: tuple[str, str] | None = None
) -> dict[str, Any]:
    """A loop record with a folder to put its audio in. `save` makes it real."""
    loop_id = uuid.uuid4().hex[:12]
    (LOOPS_DIR / loop_id).mkdir(parents=True)
    return {
        "id": loop_id,
        "name": clean_text(name, NAME_MAX_CHARS) or "Loop",
        "beats": beats,
        "seconds": seconds,
        "key": key[0] if key else None,
        "scale": key[1] if key else None,
        "created_at": time.time(),
    }


def delete(loop_id: str) -> bool:
    path = folder(loop_id)
    if path is None:
        return False
    shutil.rmtree(path)
    return True
