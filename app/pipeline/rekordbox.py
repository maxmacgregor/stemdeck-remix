"""A finished remix for rekordbox: a WAV in a folder, and the library file that describes it.

rekordbox takes cues and beat grids from outside only through its XML library
file, which names each song by its full path. So the server writes both, on the
computer it runs on: the remixes and `stemdeck.xml` in one folder. rekordbox is
pointed at the XML once, and shows every remix exported since.

WAV, not MP3: programs disagree about the silence an MP3 encoder adds at the
start, which moves a beat grid by a few hundredths of a second.

The format: https://pyrekordbox.readthedocs.io/en/latest/formats/xml.html
"""

from __future__ import annotations

import logging
import os
import threading
import uuid
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

from app.core.config import DATA_DIR
from app.pipeline.serato_tags import MAX_CUES, Cue

logger = logging.getLogger("stemdeck.rekordbox")

FOLDER = DATA_DIR / "rekordbox"
LIBRARY = "stemdeck.xml"
PLAYLIST = "StemDeck remixes"

_lock = threading.Lock()


@dataclass(frozen=True)
class Song:
    path: Path
    name: str
    artist: str
    key: str
    seconds: float
    bpm: float | None  # the steady tempo, whose first bar starts with the file
    beats_per_bar: int
    cues: list[Cue]


def location(path: Path) -> str:
    """The path as rekordbox writes it: file://localhost/C:/Music/a%20b.wav"""
    return "file://localhost/" + quote(path.absolute().as_posix().lstrip("/"), safe="/:")


def _track(song: Song) -> ET.Element:
    track = ET.Element(
        "TRACK",
        Name=song.name,
        Artist=song.artist,
        Kind="WAV File",
        Size=str(song.path.stat().st_size),
        TotalTime=str(round(song.seconds)),
        SampleRate="44100",
        Tonality=song.key,
        Location=location(song.path),
    )
    if song.bpm:
        track.set("AverageBpm", f"{song.bpm:.2f}")
        ET.SubElement(
            track,
            "TEMPO",
            Inizio="0.000",
            Bpm=f"{song.bpm:.2f}",
            Metro=f"{song.beats_per_bar}/4",
            Battito="1",
        )
    for i, cue in enumerate(song.cues[:MAX_CUES]):
        rgb = cue.color.lstrip("#")
        rgb = rgb[:6] if len(rgb) >= 6 else "".join(c * 2 for c in rgb[:3])
        red, green, blue = (str(x) for x in bytes.fromhex(rgb))
        # A hot cue, and a memory cue in the same place for players without pads.
        for num in (i, -1):
            mark = ET.SubElement(
                track,
                "POSITION_MARK",
                Name=cue.name,
                Type="0",
                Start=f"{cue.seconds:.3f}",
                Num=str(num),
            )
            if num >= 0:
                mark.attrib.update(Red=red, Green=green, Blue=blue)
    return track


def _known(path: Path) -> list[ET.Element]:
    """The songs already in the library file whose audio is still in the folder."""
    try:
        found = ET.parse(path).getroot().findall("COLLECTION/TRACK")  # noqa: S314 -- our own file
    except FileNotFoundError:
        return []
    except (OSError, ET.ParseError):
        logger.warning("starting %s again: it could not be read", path)
        return []
    here = {location(p) for p in path.parent.glob("*.wav")}
    return [t for t in found if t.get("Location") in here]


def add(song: Song) -> Path:
    """Put `song` in the library file beside it, in place of an earlier export of
    the same file. Returns the library file."""
    library = song.path.parent / LIBRARY
    with _lock:
        new = _track(song)
        tracks = [t for t in _known(library) if t.get("Location") != new.get("Location")] + [new]
        root = ET.Element("DJ_PLAYLISTS", Version="1.0.0")
        ET.SubElement(root, "PRODUCT", Name="StemDeck", Version="1.0.0", Company="")
        collection = ET.SubElement(root, "COLLECTION", Entries=str(len(tracks)))
        folder = ET.SubElement(ET.SubElement(root, "PLAYLISTS"), "NODE", Type="0", Name="ROOT")
        folder.set("Count", "1")
        playlist = ET.SubElement(
            folder, "NODE", Name=PLAYLIST, Type="1", KeyType="0", Entries=str(len(tracks))
        )
        for i, track in enumerate(tracks, 1):
            track.set("TrackID", str(i))
            collection.append(track)
            ET.SubElement(playlist, "TRACK", Key=str(i))
        ET.indent(root)
        temp = library.with_name(f".{uuid.uuid4().hex}.tmp")
        try:
            ET.ElementTree(root).write(temp, encoding="utf-8", xml_declaration=True)
            os.replace(temp, library)
        finally:
            temp.unlink(missing_ok=True)
    return library
