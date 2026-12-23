"""Remix routes: a song's arrangements (app/core/arrangement.py) and their export.

GET    /api/jobs/{id}/remixes                 the song as the editor needs it, and its remixes
POST   /api/jobs/{id}/remixes                 make a remix
PUT    /api/jobs/{id}/remixes/{rid}           replace one (the editor autosaves through this)
DELETE /api/jobs/{id}/remixes/{rid}
GET    /api/jobs/{id}/remixes/{rid}/export.{wav,mp3}
POST   /api/jobs/{id}/remixes/{rid}/rekordbox  the same, into the rekordbox folder on this computer
GET    /api/jobs/{id}/remixes/{rid}/stems.zip  a WAV of each stem, all in line
POST   /api/jobs/{id}/remixes/{rid}/song      the remix as a new song in the library
POST   /api/jobs/{id}/tempo                   the library's BPM, from the corrected beats
POST   /api/jobs/{id}/steady                  the song's stems at a steady tempo (app/pipeline/steady.py)
GET    /api/jobs/{id}/steady/{key}/{stem}.flac
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import subprocess
import tempfile
import zipfile
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any, Literal

import numpy as np
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app.api.stems import _read_beat_grid
from app.core import arrangement, loops
from app.core.config import JOB_ID_RE, JOBS_DIR, STEM_NAMES
from app.core.models import LOUDNESS_VERSION
from app.core.registry import get as registry_get
from app.core.registry import persist as registry_persist
from app.core.registry import register as registry_register
from app.core.stem_files import stem_path, stem_url
from app.core.stems_location import is_relocating
from app.pipeline import loop_audio, rekordbox, remix_render, remix_stems, serato_tags, steady
from app.pipeline.analyze import measure_loudness
from app.pipeline.audio_encoders import transpose_export
from app.pipeline.grid_lock import LockError, grid_bpm

logger = logging.getLogger("stemdeck.api.remix")

router = APIRouter()


class GridBody(BaseModel):
    beats_per_bar: int = Field(default=4, ge=1, le=12)
    downbeat: int = Field(default=0, ge=0, le=11)


# A level for each stem, by name.
Levels = dict[str, Annotated[float, Field(ge=-120, le=24)]]


class OverBody(BaseModel):
    job_id: str = Field(pattern=r"^[a-f0-9]{12}$")
    from_bar: int = Field(default=0, ge=0, le=arrangement.MAX_BAR)
    skip: float = Field(default=0.0, ge=-arrangement.MAX_SKIP_BEATS, le=arrangement.MAX_SKIP_BEATS)
    stems: list[str] = Field(default_factory=list, max_length=16)
    gain_db: float = Field(default=0.0, ge=-120, le=24)
    levels: Levels = Field(default_factory=dict, max_length=16)


class ShotBody(BaseModel):
    id: str = Field(pattern=r"^[a-f0-9]{12}$")
    at: float = Field(default=0.0, ge=-arrangement.MAX_SKIP_BEATS, le=arrangement.MAX_SKIP_BEATS)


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
    levels: Levels = Field(default_factory=dict, max_length=16)
    blend: float = Field(default=0.0, ge=0, le=arrangement.MAX_BLEND_BARS)
    bass_swap: bool = True
    over: OverBody | None = None
    loops: list[str] = Field(default_factory=list, max_length=arrangement.MAX_CLIP_LOOPS)
    shots: list[ShotBody] = Field(default_factory=list, max_length=arrangement.MAX_CLIP_SHOTS)


class StemMixBody(BaseModel):
    gain_db: float = Field(default=0.0, ge=-120, le=24)
    mute: bool = False


class LoopMixBody(StemMixBody):
    semitones: int | None = Field(
        default=None, ge=-arrangement.MAX_SEMITONES, le=arrangement.MAX_SEMITONES
    )


class GuestBody(BaseModel):
    job_id: str = Field(pattern=r"^[a-f0-9]{12}$")
    grid: GridBody = Field(default_factory=GridBody)
    semitones: int = Field(default=0, ge=-arrangement.MAX_SEMITONES, le=arrangement.MAX_SEMITONES)
    nudge_ms: int = Field(default=0, ge=-arrangement.MAX_NUDGE_MS, le=arrangement.MAX_NUDGE_MS)
    gain_db: float = Field(default=0.0, ge=-arrangement.MAX_MATCH_DB, le=arrangement.MAX_MATCH_DB)
    mix: dict[str, StemMixBody] = Field(default_factory=dict, max_length=16)


class SteadyBody(BaseModel):
    bpm: float = Field(ge=arrangement.MIN_STEADY_BPM, le=arrangement.MAX_STEADY_BPM)
    semitones: int = Field(default=0, ge=-arrangement.MAX_SEMITONES, le=arrangement.MAX_SEMITONES)


class RemixBody(BaseModel):
    name: str = Field(default="Remix", max_length=200)
    grid: GridBody = Field(default_factory=GridBody)
    clips: list[ClipBody] = Field(default_factory=list, max_length=arrangement.MAX_CLIPS)
    mix: dict[str, StemMixBody] = Field(default_factory=dict, max_length=16)
    bpm: float | None = Field(
        default=None, ge=arrangement.MIN_STEADY_BPM, le=arrangement.MAX_STEADY_BPM
    )
    guest: GuestBody | None = None
    loop_mix: dict[str, LoopMixBody] = Field(
        default_factory=dict, max_length=arrangement.MAX_REMIX_LOOPS
    )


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
            "key": job.key,
            "scale": job.scale,
            "sections": job.sections or [],
            "stems": [
                {"name": name, "url": stem_url(job_id, stems_dir, name)}
                for name in remix_render.song_stems(stems_dir)
            ],
            "has_beats": bool(beats.get("beats")),
            "beats": beats.get("beats") or [],
            "grid": arrangement.suggest_grid(
                beats.get("beats"), beats.get("bars"), _duration(job, beats), job.bpm
            ),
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


def _check_transpose(semitones: int) -> None:
    if semitones and transpose_export() is not True:
        raise HTTPException(
            status_code=422, detail="this ffmpeg build cannot change key (no rubberband filter)"
        )


def _prepare(
    job_id: str, job: Any, job_dir: Path, bpm: float, semitones: int = 0
) -> tuple[Path, dict[str, Any]]:
    """The song at a steady tempo, or a 422 saying why it can't be. Blocking."""
    _check_transpose(semitones)
    beats = _beats(job_id)
    try:
        return steady.prepare(
            job_dir, beats.get("beats"), _duration(job, beats), job.bpm, bpm, semitones
        )
    except LockError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/{job_id}/tempo")
def sync_tempo(job_id: str) -> dict:
    """Make the library's BPM the one the song's beats run at, after they were
    corrected or put back. The beat editor saves beats only."""
    job, job_dir = _job_dir(job_id)
    beats = _beats(job_id)
    bpm = beats.get("bpm")
    edited = (job_dir / "stems" / "beats.user.json").is_file()
    if edited or not isinstance(bpm, (int, float)) or bpm <= 0:
        try:
            bpm = grid_bpm(beats.get("beats") or [])
        except LockError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    job.bpm = round(bpm)
    registry_persist(JOBS_DIR)
    return {"bpm": job.bpm}


@lru_cache(maxsize=64)
def _measured(files: tuple[tuple[Path, int], ...]) -> float | None:
    return measure_loudness([path for path, _ in files])[0]


def _loudness(job: Any, stems_dir: Path) -> float | None:
    """How loud the song is, in LUFS: as it was analysed, or measured from its
    stems when that was done an older way (LOUDNESS_VERSION)."""
    if job.lufs is not None and job.loudness_version == LOUDNESS_VERSION:
        return job.lufs
    paths = [stem_path(stems_dir, name) for name in remix_render.song_stems(stems_dir)]
    return _measured(tuple((p, p.stat().st_mtime_ns) for p in paths))


@router.post("/{job_id}/steady")
def make_steady(job_id: str, body: SteadyBody) -> dict:
    job, job_dir = _job_dir(job_id)
    try:
        folder, manifest = _prepare(job_id, job, job_dir, body.bpm, body.semitones)
    except (OSError, subprocess.SubprocessError) as exc:
        logger.exception("failed to set the tempo of %s", job_id)
        raise HTTPException(status_code=500, detail="failed to set the song's tempo") from exc
    base = f"/api/jobs/{job_id}/steady/{folder.name}"
    return {
        **manifest,
        "lufs": _loudness(job, job_dir / "stems"),
        "stems": [{"name": n, "url": f"{base}/{n}.flac"} for n in manifest["stems"]],
    }


@router.get("/{job_id}/steady/{key}/{name}.flac")
def get_steady_stem(job_id: str, key: str, name: str) -> FileResponse:
    _, job_dir = _job_dir(job_id)
    path = job_dir / steady.STEADY_DIR / key / f"{name}.flac"
    if not steady.KEY_RE.match(key) or name not in STEM_NAMES or not path.is_file():
        raise HTTPException(status_code=404, detail="stem not found")
    return FileResponse(path, media_type="audio/flac")


def _loops(remix: dict[str, Any]) -> dict[str, tuple[np.ndarray, float]]:
    """The loops and one-shots the remix plays, each at its tempo and in its key."""
    out = {}
    used = [x for clip in remix["clips"] for x in clip["loops"]]
    used += [shot["id"] for clip in remix["clips"] for shot in clip["shots"]]
    for loop_id in dict.fromkeys(used):
        loop = loops.load(loop_id)
        if loop is None:
            continue  # Deleted from the library: the page plays the remix without it too.
        try:
            semitones = remix["loop_mix"].get(loop_id, {}).get("semitones", 0)
            _check_transpose(semitones)
            path = loop_audio.prepare(loop, remix["bpm"], semitones)
        except LockError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        out[loop_id] = (remix_render.decode_stem(path), loop_audio.length(loop, remix["bpm"]))
    return out


@dataclass(frozen=True)
class _Sources:
    """Everything a remix is rendered from, on its own clock."""

    host: remix_render.Deck
    guest: remix_render.Deck | None
    sounds: dict[str, tuple[np.ndarray, float]]
    beats: list[tuple[float, bool]]  # the first song's: (time, whether it starts a bar)
    downbeat: float  # the first one in the recording, after any silence or pickup


def _sources(job_id: str, job: Any, job_dir: Path, remix: dict[str, Any]) -> _Sources:
    """Open what the remix plays from. Blocking."""
    bpm, guest = remix["bpm"], remix["guest"]
    bpb, down = remix["grid"]["beats_per_bar"], remix["grid"]["downbeat"]
    if bpm is None:
        beats = _beats(job_id)
        starts = arrangement.bar_starts(
            beats.get("beats"), _duration(job, beats), remix["grid"], job.bpm
        )
        host = remix_render.original_deck(job_dir / "stems", starts)
        times = arrangement.grid_beats(beats.get("beats"), _duration(job, beats), job.bpm)
        first = min(down, len(times) - 1)
        downbeat = times[first]
    else:
        folder, manifest = _prepare(job_id, job, job_dir, bpm)
        host = steady.deck(folder, manifest, remix["grid"])
        period = manifest["period"]
        # Every beat of every bar, also where bar 1 starts before the recording does.
        times = [k * period for k in range(*(round(host.starts[i] / period) for i in (0, -1)))]
        first = 0
        downbeat = (manifest["first"] + down) * period
    marked = [(t, i >= first and (i - first) % bpb == 0) for i, t in enumerate(times)]
    second = None
    if guest is not None:
        try:
            guest_job, guest_dir = _job_dir(guest["job_id"])
        except HTTPException as exc:
            raise HTTPException(
                status_code=409, detail="the second song is no longer in the library"
            ) from exc
        prepared = _prepare(guest["job_id"], guest_job, guest_dir, bpm, guest["semitones"])
        second = steady.deck(*prepared, guest["grid"])
    return _Sources(host, second, _loops(remix), marked, downbeat)


def _render(
    job_id: str, job: Any, job_dir: Path, remix: dict[str, Any]
) -> tuple[np.ndarray, list[serato_tags.Cue]]:
    """The remix as audio, and a cue at the start of each part. Blocking."""
    src = _sources(job_id, job, job_dir, remix)
    host = src.host
    audio = remix_render.render(
        host.load_stem, host.stems, host.starts, remix, guest=src.guest, loops=src.sounds
    )
    parts = arrangement.cue_points(
        remix["clips"], host.starts, src.downbeat, serato_tags.MAX_CUES, remix["bpm"]
    )
    return audio, [serato_tags.Cue(at, clip["label"], clip["color"]) for at, clip in parts]


def _tags(job: Any, remix: dict[str, Any]) -> dict[str, str]:
    """What DJ software reads off the file: who, what, the tempo and the key.
    The second song is moved to the first one's key, so that is the key."""
    tags = {"title": " - ".join(p for p in (job.title, remix["name"]) if p)}
    if artist := (job.audio_tags or {}).get("artist"):
        tags["artist"] = artist
    if bpm := remix["bpm"] or job.bpm:
        tags["TBPM"] = f"{bpm:g}"
    if job.key:
        # ID3's own spelling: "Am", "F#".
        tags["TKEY"] = job.key + ("m" if "minor" in (job.scale or "").lower() else "")
    return tags


_UNSAFE_FILENAME = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


def _filename(title: str | None, name: str, ext: str) -> str:
    base = " - ".join(p for p in (title, name) if p)
    base = _UNSAFE_FILENAME.sub(" ", base).strip(" .") or "remix"
    return f"{base[:120]}.{ext}"


def _unlink(path: Path) -> None:
    path.unlink(missing_ok=True)


def _exportable(job_id: str, remix_id: str) -> tuple[Any, Path, dict[str, Any]]:
    _check_remix_id(remix_id)
    job, job_dir = _job_dir(job_id)
    remix = arrangement.get_remix(job_dir, remix_id)
    if remix is None:
        raise HTTPException(status_code=404, detail="remix not found")
    if not remix["clips"]:
        raise HTTPException(status_code=422, detail="the remix has no clips")
    return job, job_dir, remix


@router.post("/{job_id}/remixes/{remix_id}/rekordbox")
def export_to_rekordbox(job_id: str, remix_id: str) -> dict:
    """Render into the rekordbox folder on this computer, with cues and beat grid."""
    job, job_dir, remix = _exportable(job_id, remix_id)
    # The ids keep two remixes with one name apart, and a second export in place of the first.
    stem = Path(_filename(job.title, remix["name"], "wav")).stem
    out = rekordbox.FOLDER / f"{stem} ({job_id[:4]}{remix_id[:4]}).wav"
    temp = out.with_name(f".{remix_id}.tmp")
    tags = _tags(job, remix)
    try:
        audio, cues = _render(job_id, job, job_dir, remix)
        out.parent.mkdir(parents=True, exist_ok=True)
        remix_render.encode(audio, temp, "wav", tags=tags)
        os.replace(temp, out)
        library = rekordbox.add(
            rekordbox.Song(
                path=out,
                name=tags["title"],
                artist=tags.get("artist", ""),
                key=tags.get("TKEY", ""),
                seconds=len(audio) / remix_render.SAMPLE_RATE,
                bpm=remix["bpm"],
                beats_per_bar=remix["grid"]["beats_per_bar"],
                cues=cues,
            )
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.exception("failed to export remix %s of %s for rekordbox", remix_id, job_id)
        raise HTTPException(status_code=500, detail="failed to render the remix") from exc
    finally:
        temp.unlink(missing_ok=True)
    return {"file": str(out), "library": str(library)}


class SongBody(BaseModel):
    title: str | None = Field(default=None, max_length=300)


@router.post("/{job_id}/remixes/{remix_id}/song", status_code=201)
def save_as_song(job_id: str, remix_id: str, body: SongBody) -> dict:
    """The remix as a song of its own, stems and all, to remix or mash up again."""
    job, job_dir, remix = _exportable(job_id, remix_id)
    if is_relocating():
        raise HTTPException(status_code=409, detail="the library is being moved")
    title = arrangement.clean_text(body.title, 200) or _tags(job, remix)["title"]
    src = _sources(job_id, job, job_dir, remix)
    try:
        made = remix_stems.save_song(
            job, title, remix, src.host, src.guest, src.sounds, src.beats, JOBS_DIR
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.exception("failed to save remix %s of %s as a song", remix_id, job_id)
        raise HTTPException(status_code=500, detail="failed to save the song") from exc
    if made is None:
        raise HTTPException(status_code=422, detail="nothing in the remix makes a sound")
    registry_register(made)
    registry_persist(JOBS_DIR)
    return {"job_id": made.id, "title": made.title}


@router.get("/{job_id}/remixes/{remix_id}/stems.zip")
def export_stems(job_id: str, remix_id: str) -> FileResponse:
    job, job_dir, remix = _exportable(job_id, remix_id)
    src = _sources(job_id, job, job_dir, remix)
    # Cut short, so a long title never costs a file the end of its name.
    base = Path(_filename(job.title, remix["name"], "zip")).stem[:90].strip()
    fd, name = tempfile.mkstemp(prefix="stemdeck-remix-", suffix=".zip")
    os.close(fd)
    out = Path(name)
    try:
        with tempfile.TemporaryDirectory(prefix="stemdeck-stems-") as scratch:
            folder = Path(scratch)
            names, _ = remix_stems.write_stems(remix, src.host, src.guest, src.sounds, folder)
            with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as pack:
                for stem in names:
                    pack.write(folder / f"{stem}.wav", f"{base} - {stem.capitalize()}.wav")
        if not names:
            raise HTTPException(status_code=422, detail="nothing in the remix makes a sound")
    except HTTPException:
        out.unlink(missing_ok=True)
        raise
    except Exception as exc:
        out.unlink(missing_ok=True)
        logger.exception("failed to export the stems of remix %s of %s", remix_id, job_id)
        raise HTTPException(status_code=500, detail="failed to render the stems") from exc
    tags = _tags(job, remix)
    tempo = f"{tags['TBPM']} BPM" if "TBPM" in tags else ""
    facts = " ".join(x for x in (tempo, tags.get("TKEY")) if x)
    return FileResponse(
        out,
        media_type="application/zip",
        filename=f"{base} stems ({facts}).zip" if facts else f"{base} stems.zip",
        background=BackgroundTask(_unlink, out),
    )


@router.get("/{job_id}/remixes/{remix_id}/export.{ext}")
async def export_remix(job_id: str, remix_id: str, ext: Literal["wav", "mp3"]) -> FileResponse:
    job, job_dir, remix = _exportable(job_id, remix_id)

    fd, name = tempfile.mkstemp(prefix="stemdeck-remix-", suffix=f".{ext}")
    os.close(fd)
    out = Path(name)

    def work() -> None:
        audio, cues = _render(job_id, job, job_dir, remix)
        remix_render.encode(audio, out, ext, tags=_tags(job, remix))
        if ext == "mp3":
            serato_tags.write(out, cues, remix["bpm"])

    try:
        await asyncio.to_thread(work)
    except HTTPException:
        out.unlink(missing_ok=True)
        raise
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
