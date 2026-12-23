"""Sound loops: how long they are, how they repeat, and that a remix exports with them."""

from __future__ import annotations

import io

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.core import loops
from app.main import app
from app.pipeline import loop_audio
from app.pipeline.grid_lock import LockError
from app.pipeline.remix_render import repeat
from tests.test_remix_api import (  # noqa: F401
    SONG,
    _clip,
    _decode,
    _empty_registry,
    _song,
    jobs_dir,
)

SR = 44100


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(loops, "LOOPS_DIR", tmp_path / "loops")
    with TestClient(app) as c:
        yield c


def _hits(bpm: float, beats: int, per_beat: int = 2) -> np.ndarray:
    """A loop of short noise bursts, louder on its first."""
    n = int(round(beats * 60 / bpm * SR))
    out = np.zeros(n + 2000, dtype=np.float32)
    burst = np.random.default_rng(1).normal(size=900) * np.exp(-np.arange(900) / 120)
    for i in range(beats * per_beat):
        at = int(round(i * 60 / bpm / per_beat * SR))
        out[at : at + 900] += burst * (0.3 if i == 0 else 0.15)
    return np.stack([out[:n]] * 2, axis=1)


def _onsets(audio: np.ndarray, around: list[float]) -> list[float]:
    """How far, in seconds, the sound near each time starts from it."""
    env = np.abs(audio).max(axis=1)
    late = []
    for t in around:
        lo = max(0, int((t - 0.04) * SR))
        late.append((lo + int(np.argmax(env[lo : int((t + 0.06) * SR)] > 0.08))) / SR - t)
    return late


def _upload(client, name: str, audio: np.ndarray, bpm: float = 120) -> dict:
    data = io.BytesIO()
    sf.write(data, audio, SR, format="WAV")
    res = client.post("/api/loops", files={"file": (name, data.getvalue())}, data={"bpm": str(bpm)})
    assert res.status_code == 201, res.text
    return res.json()


@pytest.mark.parametrize(
    ("name", "seconds", "bpm", "expected"),
    [
        ("Break 95bpm", 8 * 60 / 95, 124, 8),
        ("DRUMS_128_Am", 16 * 60 / 128, 90, 16),
        ("Loop 01", 2.0, 124, 4),  # 01 is not a tempo
        ("Top 100", 1.93, 124, 4),  # nor is 100: that isn't a whole number of beats
    ],
)
def test_beats_come_from_the_name_or_the_nearest_tempo(name, seconds, bpm, expected):
    assert loops.guess_beats(name, seconds, bpm)[0] == expected


@pytest.mark.parametrize("bpm", [100, 113, 120, 131])
def test_a_loop_at_another_tempo_keeps_its_hits_on_the_beat(bpm):
    loop = {"name": "x", "beats": 8, "seconds": 4.0}
    one = loop_audio.conform(_hits(120, 8), loop, bpm)
    period = 8 * 60 / bpm
    around = repeat(one, period * SR, 0, int(3 * period * SR))
    times = [i * 30 / bpm for i in range(1, 47)]
    assert max(abs(x) for x in _onsets(around, times)) < 0.004


def test_a_loop_too_far_from_the_tempo_says_what_to_change():
    with pytest.raises(LockError, match="how many beats"):
        loop_audio.conform(_hits(120, 8), {"name": "x", "beats": 8, "seconds": 4.0}, 170)


def test_loops_are_added_changed_and_deleted(client):
    loop = _upload(client, "Break 120bpm.wav", _hits(120, 8))
    assert (loop["name"], loop["beats"]) == ("Break 120bpm", 8)
    url = f"/api/loops/{loop['id']}"
    assert client.get(f"{url}/at/124.flac").status_code == 200
    assert client.patch(url, json={"beats": 4}).json()["beats"] == 4
    assert client.get(f"{url}/at/124.flac").status_code == 422  # twice as fast
    assert [x["id"] for x in client.get("/api/loops").json()] == [loop["id"]]
    assert client.delete(url).status_code == 200
    assert client.get("/api/loops").json() == []
    assert client.get(f"{url}/at/124.flac").status_code == 404
    bad = client.post("/api/loops", files={"file": ("a.wav", b"not audio")})
    assert bad.status_code == 422


def test_a_remix_exports_with_its_loops(client, jobs_dir, tmp_path):  # noqa: F811
    _song(jobs_dir)
    loop = _upload(client, "Break 120bpm.wav", _hits(120, 4))
    every = ["vocals", "drums", "bass", "guitar", "piano", "other"]
    clips = [
        _clip("a", 0, 1, mute=every),
        _clip("b", 1, 2, mute=every, loops=[loop["id"]]),
        _clip("c", 3, 4, mute=every, loops=[loop["id"]]),
    ]
    remixes = f"/api/jobs/{SONG}/remixes"
    made = client.post(remixes, json={"bpm": 126, "clips": clips}).json()
    assert made["clips"][1]["loops"] == [loop["id"]]
    res = client.get(f"{remixes}/{made['id']}/export.wav")
    assert res.status_code == 200, res.text
    out = _decode(res.content, ".wav", tmp_path)
    bar = 4 * 60 / 126
    assert np.abs(out[: int((bar - 0.02) * SR)]).max() < 1e-3
    times = [bar + i * 30 / 126 for i in range(1, 16)]
    assert max(abs(x) for x in _onsets(out, times)) < 0.004

    client.delete(f"/api/loops/{loop['id']}")
    assert client.get(f"{remixes}/{made['id']}/export.wav").status_code == 409
    # Without a steady tempo there is nothing to repeat a loop against.
    plain = client.post(remixes, json={"clips": clips}).json()
    assert plain["clips"][1]["loops"] == []
