"""Throwaway prototype: render an arrangement of bar-aligned clips from a song's stems.

Proves the remix idea before any real code exists (see docs/remix/PLAN.md). Milestone 1
replaces this with app/core/arrangement.py and app/pipeline/remix_render.py.

    uv run python scripts/remix/prototype_render.py <job_id> docs/remix/examples/sweeeet-extended.json out.mp3

The arrangement file is a JSON list of clips:
    {"from_bar": 0, "to_bar": 4, "mute": ["vocals"], "fade_out": false}
Bars count 4 beats from the first beat in stems/beats.json. Bar 0 also keeps the audio
before the first beat. "to_bar": null means the end of the song.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np

SR = 44100
BEATS_PER_BAR = 4
STEMS = ["vocals", "drums", "bass", "guitar", "piano", "other"]
CROSSFADE_SEC = 0.012  # equal-power crossfade at every join


def load_stem(path: Path) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2)


def render(job_dir: Path, clips: list[dict]) -> np.ndarray:
    beats = json.loads((job_dir / "stems" / "beats.json").read_text())["beats"]
    audio = {s: load_stem(job_dir / "stems" / f"{s}.mp3") for s in STEMS}
    length = min(len(a) for a in audio.values())

    def bar_sample(bar: int | None) -> int:
        if bar is None:
            return length
        return 0 if bar == 0 else int(beats[bar * BEATS_PER_BAR] * SR)

    pieces = []
    for clip in clips:
        a, b = bar_sample(clip["from_bar"]), bar_sample(clip.get("to_bar"))
        muted = set(clip.get("mute", []))
        piece = sum(audio[s][a:b] for s in STEMS if s not in muted).copy()
        if clip.get("fade_out"):
            piece *= np.linspace(1, 0, len(piece))[:, None]
        pieces.append(piece)

    xf = int(CROSSFADE_SEC * SR)
    ramp = np.linspace(0, np.pi / 2, xf)[:, None]
    out = pieces[0]
    for piece in pieces[1:]:
        joined = out[-xf:] * np.cos(ramp) + piece[:xf] * np.sin(ramp)
        out = np.concatenate([out[:-xf], joined, piece[xf:]])

    peak = np.abs(out).max()
    return out * (0.99 / peak) if peak > 0.99 else out


def main() -> None:
    job_id, arrangement_path, out_path = sys.argv[1:4]
    clips = json.loads(Path(arrangement_path).read_text())
    mix = render(Path("jobs") / job_id, clips)
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-f",
            "f32le",
            "-ar",
            str(SR),
            "-ac",
            "2",
            "-i",
            "-",
            "-b:a",
            "192k",
            out_path,
        ],
        input=mix.astype(np.float32).tobytes(),
        check=True,
    )
    print(f"wrote {out_path}: {len(mix) / SR:.1f}s")


if __name__ == "__main__":
    main()
