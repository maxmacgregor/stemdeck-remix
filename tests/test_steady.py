"""Two songs at one tempo (app/pipeline/steady.py) and a remix that plays both.

The songs are clicks at deliberately loose times, so what is checked is where
the hits land in the audio, not what a manifest says about them.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.core import registry as _registry
from app.core.models import Job
from app.main import app
from app.pipeline import steady

HOST = "a1b2c3d4e5f6"
GUEST = "b1b2c3d4e5f6"
SR = 44100


@pytest.fixture
def jobs_dir() -> Path:
    from app.core import config

    return config.JOBS_DIR


@pytest.fixture(autouse=True)
def _empty_registry():
    _registry._jobs.clear()
    _registry._deleted.clear()
    yield
    _registry._jobs.clear()
    _registry._deleted.clear()


@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c


def _loose_beats(bpm: float, n: int, first: float, seed: int) -> list[float]:
    """Beats that wander like a drummer: a slow drift and a little jitter."""
    rng = np.random.default_rng(seed)
    steps = 60 / bpm * (1 + 0.02 * np.sin(np.arange(n) / 7) + rng.normal(0, 0.004, n))
    return [round(float(t), 6) for t in first + np.concatenate(([0.0], np.cumsum(steps[:-1])))]


def _hits(beats: list[float], freq: float, seconds: float) -> np.ndarray:
    out = np.zeros(int(seconds * SR), dtype=np.float32)
    t = np.arange(int(0.03 * SR)) / SR
    hit = (0.5 * np.sin(2 * np.pi * freq * t) * np.exp(-t * 150)).astype(np.float32)
    for beat in beats:
        a = int(round(beat * SR))
        out[a : a + len(hit)] += hit[: len(out) - a]
    return out


def _song(jobs_dir: Path, job_id: str, beats: list[float], stems: dict[str, np.ndarray], bpm: int):
    folder = jobs_dir / job_id / "stems"
    folder.mkdir(parents=True)
    for name, mono in stems.items():
        sf.write(folder / f"{name}.wav", np.stack([mono, mono], axis=1), SR, subtype="PCM_16")
    (folder / "beats.json").write_text(json.dumps({"beats": beats}))
    seconds = len(next(iter(stems.values()))) / SR
    _registry.register(
        Job(id=job_id, status="done", progress=1.0, title=job_id, duration_sec=seconds, bpm=bpm)
    )


def _onsets(mono: np.ndarray) -> np.ndarray:
    """Where each hit starts, in seconds."""
    loud = np.abs(mono) > 0.02
    idx = np.flatnonzero(loud)
    return idx[np.concatenate(([True], np.diff(idx) > 0.1 * SR))] / SR


def _two_songs(jobs_dir: Path) -> None:
    a = _loose_beats(120, 32, 0.3, 1)
    b = _loose_beats(112, 32, 0.9, 2)
    _song(jobs_dir, HOST, a, {"drums": _hits(a, 1500, 17), "vocals": _hits(a, 700, 17)}, 120)
    _song(jobs_dir, GUEST, b, {"drums": _hits(b, 1500, 19), "vocals": _hits(b, 900, 19)}, 112)


def test_the_beats_land_on_an_exact_grid(client, jobs_dir):
    _two_songs(jobs_dir)
    res = client.post(f"/api/jobs/{GUEST}/steady", json={"bpm": 120})
    assert res.status_code == 200
    body = res.json()
    assert [s["name"] for s in body["stems"]] == ["vocals", "drums"]
    assert body["beats"] == 32 and body["period"] == 0.5

    got = client.get(body["stems"][0]["url"])
    assert got.status_code == 200 and got.headers["content-type"] == "audio/flac"
    path = jobs_dir / "vocals.flac"
    path.write_bytes(got.content)
    audio, _ = sf.read(path, always_2d=True)
    want = (body["first"] + np.arange(32)) * 0.5
    assert _onsets(audio[:, 0]) == pytest.approx(want, abs=0.003)


def test_a_second_song_plays_in_time_with_the_first(client, jobs_dir, tmp_path):
    _two_songs(jobs_dir)
    clips = [
        {
            "id": "c1",
            "from_bar": 1,
            "to_bar": 4,
            "mute": ["vocals"],
            "over": {"job_id": GUEST, "from_bar": 2, "stems": ["vocals"]},
        }
    ]
    remix = {"bpm": 124, "guest": {"job_id": GUEST}, "clips": clips}
    rid = client.post(f"/api/jobs/{HOST}/remixes", json=remix).json()["id"]
    alone = {}
    for name, muted in (("host", "guest"), ("guest", "host")):
        body = json.loads(json.dumps(remix))
        silent = {s: {"mute": True} for s in ("vocals", "drums")}
        if muted == "host":
            body["mix"] = silent
        else:
            body["guest"]["mix"] = silent
        assert client.put(f"/api/jobs/{HOST}/remixes/{rid}", json=body).status_code == 200
        res = client.get(f"/api/jobs/{HOST}/remixes/{rid}/export.wav")
        assert res.status_code == 200, res.text
        path = tmp_path / f"{name}.wav"
        path.write_bytes(res.content)
        audio, _ = sf.read(path, always_2d=True)
        assert len(audio) == pytest.approx(3 * 4 * 60 / 124 * SR, abs=2)
        alone[name] = _onsets(audio[:, 0])
    # Twelve beats of each, together, on 124 BPM.
    assert alone["host"][:12] == pytest.approx(np.arange(12) * 60 / 124, abs=0.004)
    assert alone["guest"][:12] == pytest.approx(alone["host"][:12], abs=0.004)


def test_splitting_a_clip_changes_nothing(client, jobs_dir, tmp_path):
    _two_songs(jobs_dir)
    over = {"job_id": GUEST, "from_bar": 2, "stems": ["vocals"]}
    whole = [{"id": "a", "from_bar": 1, "to_bar": 5, "over": over}]
    split = [
        {"id": "a", "from_bar": 1, "to_bar": 3, "over": over},
        {"id": "b", "from_bar": 3, "to_bar": 5, "over": {**over, "skip": 8}},
    ]
    audio = []
    for i, clips in enumerate((whole, split)):
        body = {"bpm": 124, "guest": {"job_id": GUEST}, "clips": clips}
        rid = client.post(f"/api/jobs/{HOST}/remixes", json=body).json()["id"]
        path = tmp_path / f"{i}.wav"
        path.write_bytes(client.get(f"/api/jobs/{HOST}/remixes/{rid}/export.wav").content)
        audio.append(sf.read(path, always_2d=True)[0])
    assert np.allclose(audio[0], audio[1], atol=3 / 32768)


def test_a_key_change_moves_the_pitch_and_not_the_drums(client, jobs_dir):
    beats = [i * 0.5 for i in range(16)]
    tone = 0.3 * np.sin(2 * np.pi * 440 * np.arange(8 * SR) / SR).astype(np.float32)
    _song(jobs_dir, HOST, beats, {"vocals": tone, "drums": tone}, 120)
    res = client.post(f"/api/jobs/{HOST}/steady", json={"bpm": 120, "semitones": 3})
    if res.status_code == 422 and "rubberband" in res.text:
        pytest.skip("this ffmpeg has no rubberband filter")
    folder = jobs_dir / HOST / "steady" / res.json()["stems"][0]["url"].split("/")[-2]
    peaks = {}
    for name in ("vocals", "drums"):
        x = sf.read(folder / f"{name}.flac", always_2d=True)[0][2 * SR : 6 * SR, 0]
        peaks[name] = np.argmax(np.abs(np.fft.rfft(x * np.hanning(len(x))))) / 4
    assert peaks["vocals"] == pytest.approx(440 * 2 ** (3 / 12), abs=2)
    assert peaks["drums"] == pytest.approx(440, abs=1)


def test_an_edited_grid_is_not_served_the_old_copy(client, jobs_dir):
    _two_songs(jobs_dir)
    ask = {"bpm": 120}
    first = client.post(f"/api/jobs/{HOST}/steady", json=ask).json()
    assert client.post(f"/api/jobs/{HOST}/steady", json=ask).json() == first
    edited = _loose_beats(120, 30, 0.8, 1)
    assert client.patch(f"/api/jobs/{HOST}/beats", json={"beats": edited}).status_code == 200
    assert client.post(f"/api/jobs/{HOST}/steady", json=ask).json()["stems"] != first["stems"]


def test_only_a_few_copies_are_kept(client, jobs_dir):
    _two_songs(jobs_dir)
    for bpm in (118, 119, 120, 121, 122):
        assert client.post(f"/api/jobs/{HOST}/steady", json={"bpm": bpm}).status_code == 200
    root = jobs_dir / HOST / steady.STEADY_DIR
    assert len(list(root.iterdir())) == 3


def test_a_tempo_out_of_reach_says_so(client, jobs_dir):
    _two_songs(jobs_dir)
    res = client.post(f"/api/jobs/{HOST}/steady", json={"bpm": 160})
    assert res.status_code == 422 and "too far" in res.json()["detail"]
    assert not any((jobs_dir / HOST / steady.STEADY_DIR).iterdir())


def test_a_second_song_that_was_deleted_is_named_as_the_reason(client, jobs_dir):
    _two_songs(jobs_dir)
    body = {
        "bpm": 120,
        "guest": {"job_id": "ffffffffffff"},
        "clips": [{"id": "a", "from_bar": 0, "to_bar": 1}],
    }
    rid = client.post(f"/api/jobs/{HOST}/remixes", json=body).json()["id"]
    res = client.get(f"/api/jobs/{HOST}/remixes/{rid}/export.wav")
    assert res.status_code == 409 and "second song" in res.json()["detail"]


def test_only_stem_files_are_served(client, jobs_dir):
    _two_songs(jobs_dir)
    client.post(f"/api/jobs/{HOST}/steady", json={"bpm": 120})
    for bad in ("0123456789abcdef/vocals", "..%2f..%2fstems/vocals", "nope/vocals"):
        assert client.get(f"/api/jobs/{HOST}/steady/{bad}.flac").status_code == 404
