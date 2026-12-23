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

A clip's `blend` makes the join into it that many bars long instead. Each clip
then plays on past its own end, or starts before its own start, by half of it. With `bass_swap` the bass stems
keep the short crossfade, so one bassline takes over from the other on the join.

Stems are decoded and mixed one at a time, so memory holds one stem and the
result, not every stem at once.

A remix with a second song has a second set of stems, laid under the same clips
and joined by the same rules, each song judged on its own: where one carries
straight on and the other jumps, only the one that jumps gets a cut's crossfade.

The studio's EQ and master chain are not applied: a remix has its own base mix
(a level and a mute per stem), and that is what the page plays.
"""

from __future__ import annotations

import logging
import math
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from app.core.arrangement import clip_spans, loop_runs
from app.core.config import STEM_NAMES, TIMEOUT_FFMPEG, ffmpeg_executable
from app.core.stem_files import stem_path

logger = logging.getLogger("stemdeck.remix_render")

SAMPLE_RATE = 44100
CROSSFADE_SEC = 0.012
# Leaves a hair of room under full scale after the peak guard below.
PEAK_CEILING = 0.989
BASS = frozenset({"bass"})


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


@dataclass(frozen=True)
class Deck:
    """A song to render from: its stems, how to read one, and its bar grid."""

    load_stem: Callable[[str], np.ndarray | None]
    stems: list[str]
    starts: list[float]


@dataclass(frozen=True)
class _Piece:
    """One clip's stretch of one song: where it is read from and laid down."""

    stems: frozenset[str]
    src: int
    at: int
    env: np.ndarray
    levels: dict[str, float]  # dB, for the stems that have one


def _add_stems(
    out: np.ndarray,
    load_stem: Callable[[str], np.ndarray | None],
    stems: list[str],
    mix: dict[str, Any],
    pieces: list[_Piece],
) -> None:
    for name in stems:
        setting = mix.get(name, {})
        level = 0.0 if setting.get("mute") else _db_to_gain(setting.get("gain_db", 0.0))
        if level == 0.0 or not any(name in p.stems for p in pieces):
            continue
        audio = load_stem(name)
        if audio is None or not len(audio):
            continue
        n = len(audio)
        for p in pieces:
            if name not in p.stems:
                continue
            piece = np.zeros((len(p.env), 2), dtype=np.float32)
            lo, hi = max(0, p.src), min(n, p.src + len(p.env))
            if hi > lo:
                piece[lo - p.src : hi - p.src] = audio[lo:hi]
            out[p.at : p.at + len(piece)] += (
                piece * (p.env * level * _db_to_gain(p.levels.get(name, 0.0)))[:, None]
            )
        del audio


def over_start(over: dict[str, Any], starts: list[float], bpm: float, nudge_ms: int = 0) -> float:
    """Where in the second song (seconds) a clip's `over` starts. `nudge_ms`
    plays the song that much later against its own bar lines."""
    bar = max(0, min(len(starts) - 2, int(over["from_bar"])))
    return starts[bar] + over["skip"] * 60.0 / bpm - nudge_ms / 1000.0


def repeat(audio: np.ndarray, period: float, start: int, count: int) -> np.ndarray:
    """`count` samples of the loop going round every `period` samples, from
    sample `start` of its first pass (which can be before it)."""
    at = np.arange(start, start + count)
    turn = np.floor(at / period)
    return audio[np.clip(np.round(at - turn * period).astype(int), 0, len(audio) - 1)]


def _join_width(clips: list[dict[str, Any]], lengths: list[int], half: int) -> int:
    """Samples that the join between two clips reaches either side of it. A
    blend takes at most half of each clip, so a clip's two joins never meet,
    and gives way to a fade there. remixModel.blendWidth is the same."""
    before, after = clips
    if after.get("blend") and not before.get("fade_out") and not after.get("fade_in"):
        bar = lengths[1] / max(1, after["to_bar"] - after["from_bar"])
        wide = min(int(round(after["blend"] * bar / 2)), lengths[0] // 2, lengths[1] // 2)
        return max(1, wide)
    return _short_join(lengths, half)


def _short_join(lengths: list[int], half: int) -> int:
    return min(half, lengths[0] // 4, lengths[1] // 4)


def _add_shot(out: np.ndarray, audio: np.ndarray, at: int, level: float, fade: int) -> None:
    """A sound played once from sample `at`. It rings on over whatever follows,
    and is faded where the remix ends before it does."""
    count = min(len(audio), len(out) - at)
    piece = audio[:count] * level
    if count < len(audio):
        n = min(fade, count)
        piece[count - n :] *= np.linspace(1.0, 0.0, n, dtype=np.float32)[:, None]
    out[at : at + count] += piece


def render(
    load_stem: Callable[[str], np.ndarray | None],
    stems: list[str],
    starts: list[float],
    remix: dict[str, Any],
    sr: int = SAMPLE_RATE,
    guest: Deck | None = None,
    loops: dict[str, tuple[np.ndarray, float]] | None = None,
    guard: bool = True,
) -> np.ndarray:
    """The remix as float32 stereo, shape (samples, 2).

    `load_stem(name)` returns a stem as (samples, 2) float32 at `sr`, or None
    when the song has no such stem. `starts` is the bar grid from
    arrangement.bar_starts. `loops` maps a sound loop's id to one pass of it
    and how long that is in seconds, 0 for a one-shot. `guard` turns the whole
    remix down when it would clip.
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
    widths = [_join_width(clips[i : i + 2], lengths[i : i + 2], half) for i in range(last)]
    bass_widths = [
        min(widths[i], _short_join(lengths[i : i + 2], half))
        if clips[i + 1].get("bass_swap", True)
        else widths[i]
        for i in range(last)
    ]
    cuts = [abs(spans[i][1] - spans[i + 1][0]) > 1e-9 for i in range(last)]

    # The same for the second song: where each clip starts in it, or None.
    overs: list[float | None] = [None] * len(clips)
    if guest is not None:
        job_id = remix["guest"]["job_id"]
        for i, clip in enumerate(clips):
            over = clip.get("over")
            if over and over["job_id"] == job_id:
                overs[i] = over_start(
                    over, guest.starts, remix["bpm"], remix["guest"].get("nudge_ms", 0)
                )

    def over_cut(i: int) -> bool:
        a, b = overs[i], overs[i + 1]
        return a is None or b is None or abs(a + spans[i][1] - spans[i][0] - b) > 1e-6

    # Lay the clips out once: where each starts in the remix and its envelope.
    pieces: list[_Piece] = []
    over_pieces: list[_Piece] = []
    cursor = 0
    over_src = 0
    for i, clip in enumerate(clips):
        length = lengths[i]
        bar = length / max(1, clip["to_bar"] - clip["from_bar"])

        def lay(
            names: frozenset[str],
            src: int,
            cut_in: bool,
            cut_out: bool,
            gain: float,
            levels: dict[str, float],
            *,
            i: int = i,
            length: int = length,
            bar: float = bar,
            at: int = cursor,
        ) -> list[_Piece]:
            """The clip's stretch of one song, its bass apart where it joins on its own."""
            sides = [
                (w[i - 1] if i > 0 else 0, w[i] if i < last else 0) for w in (widths, bass_widths)
            ]
            groups = [(names, sides[0])]
            if sides[0] != sides[1]:
                groups = [(names - BASS, sides[0]), (names & BASS, sides[1])]
            return [
                _Piece(
                    group,
                    src - pre,
                    at - pre,
                    gain * _clip_envelope(clips[i], length, pre, post, bar, cut_in, cut_out),
                    levels,
                )
                for group, (pre, post) in groups
                if group
            ]

        kept = frozenset(stems) - frozenset(clip["mute"])
        cut_in, cut_out = i > 0 and cuts[i - 1], i < last and cuts[i]
        pieces += lay(kept, bounds[i][0], cut_in, cut_out, 1.0, clip.get("levels", {}))
        start = overs[i]
        if start is not None:
            over = clip["over"]
            gain = _db_to_gain(over["gain_db"]) * _db_to_gain(remix["guest"].get("gain_db", 0.0))
            cut_in, cut_out = i > 0 and over_cut(i - 1), i < last and over_cut(i)
            # Carrying on, it is read from the very next sample: rounding each
            # clip's start on its own could slip one, and comb the crossfade.
            if i == 0 or over_cut(i - 1):
                over_src = int(round(start * sr))
            names = frozenset(over["stems"])
            over_pieces += lay(names, over_src, cut_in, cut_out, gain, over.get("levels", {}))
        over_src += length
        cursor += length
    out = np.zeros((cursor, 2), dtype=np.float32)

    _add_stems(out, load_stem, stems, remix.get("mix", {}), pieces)
    if guest is not None and over_pieces:
        _add_stems(out, guest.load_stem, guest.stems, remix["guest"]["mix"], over_pieces)

    ats = [0, *np.cumsum(lengths).tolist()]
    for loop_id, (audio, seconds) in (loops or {}).items():
        setting = remix.get("loop_mix", {}).get(loop_id, {})
        level = 0.0 if setting.get("mute") else _db_to_gain(setting.get("gain_db", 0.0))
        for first, end in loop_runs(clips, loop_id) if seconds > 0 else ():
            for i in range(first, end):
                pre = widths[i - 1] if i > 0 else 0
                post = widths[i] if i < last else 0
                env = _clip_envelope(
                    clips[i],
                    lengths[i],
                    pre,
                    post,
                    lengths[i] / max(1, clips[i]["to_bar"] - clips[i]["from_bar"]),
                    cut_in=i == first,
                    cut_out=i == end - 1,
                )
                at = ats[i] - pre
                piece = repeat(audio, seconds * sr, at - ats[first], len(env))
                out[at : at + len(env)] += piece * (env * level)[:, None]

        for i, clip in enumerate(clips):
            for shot in clip.get("shots", ()):
                offset = int(round(shot["at"] * 60.0 / remix["bpm"] * sr))
                if shot["id"] == loop_id and 0 <= offset < lengths[i]:
                    _add_shot(out, audio, ats[i] + offset, level, half)

    peak = float(np.abs(out).max()) if guard and len(out) else 0.0
    if peak > 1.0:
        out *= PEAK_CEILING / peak
    return out


def decode_stem(path: Path, sr: int = SAMPLE_RATE, filters: str = "") -> np.ndarray:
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
            *(["-af", filters] if filters else []),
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


def filtered(audio: np.ndarray, filters: str, sr: int = SAMPLE_RATE) -> np.ndarray:
    """Audio put through ffmpeg `filters`, as decode_stem does with a file."""
    raw = ["-f", "f32le", "-ar", str(sr), "-ac", "2"]
    out = subprocess.run(  # noqa: S603 -- list args, no shell, trusted ffmpeg
        [
            ffmpeg_executable(),
            "-nostdin",
            "-v",
            "error",
            *raw,
            "-i",
            "-",
            "-af",
            filters,
            *raw,
            "-",
        ],
        input=np.ascontiguousarray(audio, dtype=np.float32).tobytes(),
        capture_output=True,
        check=True,
        timeout=TIMEOUT_FFMPEG,
    ).stdout
    return np.frombuffer(out, np.float32).reshape(-1, 2)


def song_stems(stems_dir: Path) -> list[str]:
    """The base stems the song has on disk. The on-demand vocal split's lead
    and backing stems are left out: they add up to vocals, which is here."""
    return [s for s in STEM_NAMES if stem_path(stems_dir, s).is_file()]


def original_deck(stems_dir: Path, starts: list[float]) -> Deck:
    """A song as it is, from its own stem files."""

    def load(name: str) -> np.ndarray:
        return decode_stem(stem_path(stems_dir, name))

    return Deck(load, song_stems(stems_dir), starts)


def encode(
    audio: np.ndarray,
    out_path: Path,
    fmt: str,
    sr: int = SAMPLE_RATE,
    tags: dict[str, str] | None = None,
) -> None:
    """Write `audio` to `out_path` as "wav" (16-bit PCM) or "mp3" (320 kbps).
    WAV has no place for a tempo or key, so of `tags` it keeps title and artist."""
    metadata = [arg for k, v in (tags or {}).items() for arg in ("-metadata", f"{k}={v}")]
    codec = (
        ["-c:a", "pcm_s16le", "-f", "wav"]
        if fmt == "wav"
        else ["-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3", "-f", "mp3"]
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
            *metadata,
            "-y",
            str(out_path),
        ],
        input=np.ascontiguousarray(audio, dtype=np.float32).tobytes(),
        capture_output=True,
        check=True,
        timeout=TIMEOUT_FFMPEG,
    )
