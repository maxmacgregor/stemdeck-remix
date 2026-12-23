"""Hot cues and a beat grid inside an MP3, as Serato DJ stores them.

They are ID3 GEOB frames: "Serato Markers2" holds the cues and "Serato BeatGrid"
the grid. Mixxx reads them too. Serato does not publish the format; this follows
https://github.com/Holzhaus/serato-tags.
"""

from __future__ import annotations

import base64
import struct
from dataclasses import dataclass
from pathlib import Path

MAX_CUES = 8


@dataclass(frozen=True)
class Cue:
    seconds: float
    name: str
    color: str  # "#rrggbb"


def _rgb(color: str) -> bytes:
    digits = color.lstrip("#")
    if len(digits) < 6:
        digits = "".join(c * 2 for c in digits[:3])
    return bytes.fromhex(digits[:6])


def _markers(cues: list[Cue]) -> bytes:
    blob = b"\x01\x01"
    for i, cue in enumerate(cues[:MAX_CUES]):
        body = struct.pack(">BBIB", 0, i, max(0, round(cue.seconds * 1000)), 0)
        body += _rgb(cue.color) + b"\0\0" + cue.name.encode("utf-8") + b"\0"
        blob += b"CUE\0" + struct.pack(">I", len(body)) + body
    blob += b"\0"
    # Serato's base64 has no "=" padding, so make a length that needs none.
    blob += b"\0" * (-len(blob) % 3)
    text = base64.b64encode(blob)
    lines = b"\n".join(text[i : i + 72] for i in range(0, len(text), 72))
    return (b"\x01\x01" + lines).ljust(470, b"\0")


def _beat_grid(bpm: float) -> bytes:
    """One steady tempo, with a bar line at the very start of the file."""
    return b"\x01\x00" + struct.pack(">Iff", 1, 0.0, bpm) + b"\0"


def _geob(description: bytes, data: bytes) -> bytes:
    body = b"\0application/octet-stream\0\0" + description + b"\0" + data
    return b"GEOB" + struct.pack(">IH", len(body), 0) + body


def write(path: Path, cues: list[Cue], bpm: float | None) -> None:
    """Add the cues, and a grid when the file is at one steady `bpm`, to an MP3
    that already starts with an ID3v2.3 tag."""
    raw = path.read_bytes()
    if raw[:4] != b"ID3\x03":
        raise ValueError("expected an ID3v2.3 tag")
    frames = _geob(b"Serato Markers2", _markers(cues))
    if bpm:
        frames += _geob(b"Serato BeatGrid", _beat_grid(bpm))
    size = 0
    for byte in raw[6:10]:
        size = size << 7 | byte
    size += len(frames)
    header = raw[:6] + bytes(size >> shift & 0x7F for shift in (21, 14, 7, 0))
    path.write_bytes(header + frames + raw[10:])
