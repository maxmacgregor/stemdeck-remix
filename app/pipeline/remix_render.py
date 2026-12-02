"""Render a remix (app/core/arrangement.py) from a song's stem files.

Each clip is cut from every stem it keeps, on the song's bar lines, and the
clips are laid end to end. A join is an equal-power crossfade CROSSFADE_SEC
long, centred on the join: the earlier clip plays on for half of it and the
later one starts half of it early. Where the music jumps to another place the
crossfade is equal power. Where the next clip carries straight on from this one
in the original it is linear, which on the same audio adds back to exactly the
original, so splitting a clip changes nothing until its halves differ. So the
remix is exactly as long as its clips added up, and the page's player
(static/js/remix/remixPlayer.js), which joins clips the same way, shows the same
length and the same times.

Stems are decoded and mixed one at a time, so memory holds one stem and the
result, not every stem at once.

The studio's EQ and master chain are not applied: a remix has its own base mix
(a level and a mute per stem), and that is what the page plays.
"""

from __future__ import annotations

import logging
import math
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np

from app.core.arrangement import bar_starts, clip_spans
from app.core.config import STEM_NAMES, TIMEOUT_FFMPEG, ffmpeg_executable
from app.core.stem_files import stem_path

logger = logging.getLogger("stemdeck.remix_render")

SAMPLE_RATE = 44100
CROSSFADE_SEC = 0.012
# Leaves a hair of room under full scale after the peak guard below.
PEAK_CEILING = 0.989


def _db_to_gain(db: float) -> float:
    return 0.0 if db <= -60.0 else 10.0 ** (db / 20.0)


def _fade_in_curve(n: int, cut: bool) -> np.ndarray:
    x = np.linspace(0.0, 1.0, n, dtype=np.float32)
    return np.sin(x * (math.pi / 2)) if cut else x


def _clip_envelope(
    clip: dict[str, Any],
    length: int,
    pre: int,
    post: int,
    bar_samples: float,
    cut_in: bool,
    cut_out: bool,
) -> np.ndarray:
    """The gain over one clip's piece: its own gain, its fades (in bars), and
    the halves of the crossfades at its joins (equal power where the music
    jumps, linear where it carries straight on)."""
    total = pre + length + post
    env = np.full(total, _db_to_gain(clip.get("gain_db", 0.0)), dtype=np.float32)
    fade_in = min(length, int(round(clip.get("fade_in", 0.0) * bar_samples)))
    fade_out = min(length - fade_in, int(round(clip.get("fade_out", 0.0) * bar_samples)))
    if fade_in > 0:
        env[pre : pre + fade_in] *= np.linspace(0.0, 1.0, fade_in, dtype=np.float32)
        env[:pre] = 0.0
    if fade_out > 0:
        end = pre + length
        env[end - fade_out : end] *= np.linspace(1.0, 0.0, fade_out, dtype=np.float32)
        env[end:] = 0.0
    if pre:
        env[: 2 * pre] *= _fade_in_curve(2 * pre, cut_in)
    if post:
        env[-2 * post :] *= _fade_in_curve(2 * post, cut_out)[::-1]
    return env


def render(
    load_stem: Callable[[str], np.ndarray | None],
    stems: list[str],
    starts: list[float],
    remix: dict[str, Any],
    sr: int = SAMPLE_RATE,
) -> np.ndarray:
    """The remix as float32 stereo, shape (samples, 2).

    `load_stem(name)` returns a stem as (samples, 2) float32 at `sr`, or None
    when the song has no such stem. `starts` is the bar grid from
    arrangement.bar_starts.
    """
    clips = remix["clips"]
    if not clips:
        return np.zeros((0, 2), dtype=np.float32)
    spans = clip_spans(clips, starts)
    half = max(1, int(round(CROSSFADE_SEC * sr / 2)))
    last = len(clips) - 1

    bounds = [(int(round(s * sr)), int(round(e * sr))) for s, e in spans]
    lengths = [max(1, b - a) for a, b in bounds]
    # Each join: how far either side it reaches, and whether the music jumps
    # there (a cut) or carries straight on in the original (a split clip played
    # back in order, perhaps with a stem muted from the split on).
    widths = [min(half, lengths[i] // 4, lengths[i + 1] // 4) for i in range(last)]
    cuts = [abs(spans[i][1] - spans[i + 1][0]) > 1e-9 for i in range(last)]

    # Lay the clips out once: where each starts in the remix and its envelope.
    layout = []
    cursor = 0
    for i, clip in enumerate(clips):
        a, length = bounds[i][0], lengths[i]
        pre = widths[i - 1] if i > 0 else 0
        post = widths[i] if i < last else 0
        bars = max(1, clip["to_bar"] - clip["from_bar"])
        env = _clip_envelope(
            clip,
            length,
            pre,
            post,
            length / bars,
            cut_in=i > 0 and cuts[i - 1],
            cut_out=i < last and cuts[i],
        )
        layout.append((clip, a, length, pre, post, cursor, env))
        cursor += length
    out = np.zeros((cursor, 2), dtype=np.float32)

    mix = remix.get("mix", {})
    for name in stems:
        setting = mix.get(name, {})
        if setting.get("mute"):
            continue
        level = _db_to_gain(setting.get("gain_db", 0.0))
        if level == 0.0:
            continue
        audio = load_stem(name)
        if audio is None or not len(audio):
            continue
        n = len(audio)
        for clip, a, length, pre, post, at, env in layout:
            if name in clip["mute"]:
                continue
            src_a, src_b = a - pre, a + length + post
            piece = np.zeros((src_b - src_a, 2), dtype=np.float32)
            lo, hi = max(0, src_a), min(n, src_b)
            if hi > lo:
                piece[lo - src_a : hi - src_a] = audio[lo:hi]
            dst_a = at - pre
            out[dst_a : dst_a + len(piece)] += piece * (env * level)[:, None]
        del audio

    peak = float(np.abs(out).max()) if len(out) else 0.0
    if peak > 1.0:
        out *= PEAK_CEILING / peak
    return out


def decode_stem(path: Path, sr: int = SAMPLE_RATE) -> np.ndarray:
    raw = subprocess.run(  # noqa: S603 -- list args, no shell, trusted ffmpeg
        [
            ffmpeg_executable(),
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(path),
            "-map",
            "0:a:0",
            "-ac",
            "2",
            "-ar",
            str(sr),
            "-f",
            "f32le",
            "-",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
        timeout=TIMEOUT_FFMPEG,
    ).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2)


def song_stems(stems_dir: Path) -> list[str]:
    """The base stems the song has on disk. The on-demand vocal split's lead
    and backing stems are left out: they add up to vocals, which is here."""
    return [s for s in STEM_NAMES if stem_path(stems_dir, s).is_file()]


def render_job(
    job_dir: Path, remix: dict[str, Any], beats: Any, duration: float, bpm: Any
) -> np.ndarray:
    stems_dir = job_dir / "stems"
    starts = bar_starts(beats, duration, remix.get("grid"), bpm)

    def load(name: str) -> np.ndarray | None:
        path = stem_path(stems_dir, name)
        return decode_stem(path) if path.is_file() else None

    return render(load, song_stems(stems_dir), starts, remix)


def encode(audio: np.ndarray, out_path: Path, fmt: str, sr: int = SAMPLE_RATE) -> None:
    """Write `audio` to `out_path` as "wav" (16-bit PCM) or "mp3" (320 kbps)."""
    codec = (
        ["-c:a", "pcm_s16le", "-f", "wav"]
        if fmt == "wav"
        else ["-c:a", "libmp3lame", "-b:a", "320k", "-f", "mp3"]
    )
    subprocess.run(  # noqa: S603 -- list args, no shell, trusted ffmpeg
        [
            ffmpeg_executable(),
            "-nostdin",
            "-v",
            "error",
            "-f",
            "f32le",
            "-ar",
            str(sr),
            "-ac",
            "2",
            "-i",
            "-",
            *codec,
            "-y",
            str(out_path),
        ],
        input=np.ascontiguousarray(audio, dtype=np.float32).tobytes(),
        capture_output=True,
        check=True,
        timeout=TIMEOUT_FFMPEG,
    )
