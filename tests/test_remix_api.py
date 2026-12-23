"""Remix routes (app/api/remix.py): save, load, delete and export arrangements."""

from __future__ import annotations

import base64
import io
import json
import struct
import subprocess
import zipfile
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.core import arrangement
from app.core import registry as _registry
from app.core.config import ffmpeg_executable
from app.core.models import LOUDNESS_VERSION, Job
from app.main import app
from app.pipeline import rekordbox, remix_render

SONG = "a1b2c3d4e5f6"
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


def _write_wav(path: Path, freq: float, seconds: float) -> None:
    t = np.arange(int(seconds * SR)) / SR
    mono = (0.2 * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    stereo = np.stack([mono, mono], axis=1)
    subprocess.run(
        [
            ffmpeg_executable(),
            "-v",
            "error",
            "-f",
            "f32le",
            "-ar",
            str(SR),
            "-ac",
            "2",
            "-i",
            "-",
            "-c:a",
            "pcm_s16le",
            "-y",
            str(path),
        ],
        input=stereo.tobytes(),
        check=True,
    )


def _song(jobs_dir: Path, *, beats: bool = True) -> Job:
    stems = jobs_dir / SONG / "stems"
    stems.mkdir(parents=True)
    _write_wav(stems / "vocals.wav", 440, 8.0)
    _write_wav(stems / "drums.wav", 110, 8.0)
    if beats:
        # 120 BPM from 0: a bar every two seconds, four bars.
        (stems / "beats.json").write_text(json.dumps({"beats": [i * 0.5 for i in range(16)]}))
    job = Job(
        id=SONG,
        status="done",
        progress=1.0,
        title="My Song",
        duration_sec=8.0,
        bpm=120,
        sections=[{"id": "s1", "name": "Intro", "start": 0, "end": 4, "color": "#4a7fff"}],
    )
    _registry.register(job)
    return job


def _clip(cid: str, a: int, b: int, **kw) -> dict:
    return {"id": cid, "label": cid, "from_bar": a, "to_bar": b, **kw}


def test_the_song_comes_with_what_the_editor_needs(client, jobs_dir):
    _song(jobs_dir)
    body = client.get(f"/api/jobs/{SONG}/remixes").json()
    assert body["remixes"] == []
    song = body["song"]
    assert song["title"] == "My Song" and song["duration"] == 8.0 and song["has_beats"]
    assert [s["name"] for s in song["stems"]] == ["vocals", "drums"]
    assert song["stems"][0]["url"] == f"/api/jobs/{SONG}/stems/vocals.wav"
    assert song["sections"][0]["name"] == "Intro"


def test_create_save_and_delete(client, jobs_dir):
    _song(jobs_dir)
    made = client.post(f"/api/jobs/{SONG}/remixes", json={"name": "Extended"})
    assert made.status_code == 201
    rid = made.json()["id"]

    saved = client.put(
        f"/api/jobs/{SONG}/remixes/{rid}",
        json={
            "name": "Extended",
            "grid": {"beats_per_bar": 4, "downbeat": 0},
            "clips": [_clip("a", 0, 1), _clip("b", 0, 1, mute=["vocals"], fade_out=1)],
            "mix": {"drums": {"gain_db": -3}},
        },
    )
    assert saved.status_code == 200
    assert [c["id"] for c in saved.json()["clips"]] == ["a", "b"]

    listed = client.get(f"/api/jobs/{SONG}/remixes").json()["remixes"]
    assert listed == [saved.json()]
    assert (jobs_dir / SONG / "remixes.json").is_file()

    assert client.delete(f"/api/jobs/{SONG}/remixes/{rid}").status_code == 200
    assert client.delete(f"/api/jobs/{SONG}/remixes/{rid}").status_code == 404
    assert client.get(f"/api/jobs/{SONG}/remixes").json()["remixes"] == []


@pytest.mark.parametrize(
    "bad",
    [
        {"clips": [_clip("a", 0, 0)] * 1 + [{"id": "x y", "from_bar": 0, "to_bar": 1}]},
        {"grid": {"beats_per_bar": 0}},
        {"clips": [{"id": "a", "from_bar": -1, "to_bar": 1}]},
    ],
)
def test_a_bad_body_is_refused(client, jobs_dir, bad):
    _song(jobs_dir)
    rid = client.post(f"/api/jobs/{SONG}/remixes", json={}).json()["id"]
    assert client.put(f"/api/jobs/{SONG}/remixes/{rid}", json=bad).status_code == 422


def test_unknown_songs_and_remixes_are_not_found(client, jobs_dir):
    _song(jobs_dir)
    assert client.get("/api/jobs/ffffffffffff/remixes").status_code == 404
    assert client.get("/api/jobs/not-a-job/remixes").status_code == 404
    assert client.put(f"/api/jobs/{SONG}/remixes/nope", json={}).status_code == 404
    assert client.put(f"/api/jobs/{SONG}/remixes/BAD!", json={}).status_code == 404


def _raw_tags(path: Path) -> dict[str, str]:
    out = subprocess.run(
        [ffmpeg_executable(), "-v", "error", "-i", str(path), "-f", "ffmetadata", "-"],
        capture_output=True,
        check=True,
        text=True,
    ).stdout
    return dict(line.replace("\\", "").split("=", 1) for line in out.splitlines() if "=" in line)


def _decode(data: bytes, suffix: str, tmp_path: Path) -> np.ndarray:
    path = tmp_path / f"out{suffix}"
    path.write_bytes(data)
    raw = subprocess.run(
        [
            ffmpeg_executable(),
            "-v",
            "error",
            "-i",
            str(path),
            "-ac",
            "2",
            "-ar",
            str(SR),
            "-f",
            "f32le",
            "-",
        ],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2)


def test_export_renders_the_arrangement(client, jobs_dir, tmp_path):
    _song(jobs_dir)
    rid = client.post(
        f"/api/jobs/{SONG}/remixes",
        json={"name": "Edit", "clips": [_clip("a", 0, 1), _clip("b", 0, 1), _clip("c", 3, 4)]},
    ).json()["id"]
    res = client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.wav")
    assert res.status_code == 200
    assert "My%20Song%20-%20Edit.wav" in res.headers["content-disposition"]
    audio = _decode(res.content, ".wav", tmp_path)
    assert len(audio) == pytest.approx(6 * SR, abs=2)
    assert 0.2 < np.max(np.abs(audio)) <= 1.0

    mp3 = client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.mp3")
    assert mp3.status_code == 200 and mp3.headers["content-type"] == "audio/mpeg"


def test_corrected_beats_are_the_ones_used(client, jobs_dir, tmp_path):
    _song(jobs_dir)
    # The grid editor found the song is really 60 BPM: a bar is four seconds.
    fixed = [float(i) for i in range(8)]
    assert client.patch(f"/api/jobs/{SONG}/beats", json={"beats": fixed}).status_code == 200
    assert client.get(f"/api/jobs/{SONG}/remixes").json()["song"]["beats"] == fixed
    rid = client.post(f"/api/jobs/{SONG}/remixes", json={"clips": [_clip("a", 0, 1)]}).json()["id"]
    res = client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.wav")
    assert len(_decode(res.content, ".wav", tmp_path)) == pytest.approx(4 * SR, abs=2)


def test_an_mp3_carries_its_tempo_and_key(client, jobs_dir, tmp_path):
    job = _song(jobs_dir)
    job.key, job.scale = "F#", "Natural Minor"
    body = {"name": "Edit", "bpm": 126.5, "clips": [_clip("a", 0, 2)]}
    rid = client.post(f"/api/jobs/{SONG}/remixes", json=body).json()["id"]
    path = tmp_path / "out.mp3"
    path.write_bytes(client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.mp3").content)
    tags = {k.lower(): v for k, v in _raw_tags(path).items()}
    assert tags["title"] == "My Song - Edit"
    assert tags["tbpm"] == "126.5" and tags["tkey"] == "F#m"


def _geob(data: bytes, name: bytes) -> bytes:
    """A GEOB frame's contents, found by its description."""
    head = b"\0application/octet-stream\0\0" + name + b"\0"
    at = data.index(b"GEOB")
    while True:
        size = int.from_bytes(data[at + 4 : at + 8], "big")
        body = data[at + 10 : at + 10 + size]
        if body.startswith(head):
            return body[len(head) :]
        at = data.index(b"GEOB", at + 10 + size)


def test_an_mp3_has_a_cue_at_each_part_and_a_steady_grid(client, jobs_dir):
    _song(jobs_dir)
    clips = [
        _clip("a", 0, 1, label="Intro"),
        _clip("b", 2, 3, label="Drop"),
        _clip("c", 3, 4, label="Drop"),  # carries on: the same part
        _clip("d", 0, 1, label="Outro"),
    ]
    body = {"bpm": 120, "clips": clips}
    rid = client.post(f"/api/jobs/{SONG}/remixes", json=body).json()["id"]
    mp3 = client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.mp3").content
    text = _geob(mp3, b"Serato Markers2")[2:].rstrip(b"\0").replace(b"\n", b"")
    blob = base64.b64decode(text, validate=True)
    cues = []
    at = 2
    while blob[at : at + 4] == b"CUE\0":
        size = int.from_bytes(blob[at + 4 : at + 8], "big")
        cue = blob[at + 8 : at + 8 + size]
        cues.append((cue[1], int.from_bytes(cue[2:6], "big"), cue[12:-1].decode()))
        at += 8 + size
    assert cues == [(0, 0, "Intro"), (1, 2000, "Drop"), (2, 6000, "Outro")]
    grid = _geob(mp3, b"Serato BeatGrid")
    assert struct.unpack(">Iff", grid[2:14]) == (1, 0.0, 120.0)


def test_the_nudge_moves_the_second_song_later():
    over = {"from_bar": 1, "skip": 2.0}
    assert remix_render.over_start(over, [0.0, 2.0, 4.0], 120.0, 30) == pytest.approx(2.97)


def test_the_library_tempo_follows_corrected_beats(client, jobs_dir):
    job = _song(jobs_dir)
    was = client.post(f"/api/jobs/{SONG}/tempo").json()["bpm"]
    beats = [round(i * 60 / 87, 6) for i in range(10)]
    body = {"beats": beats, "bars": [{"beat": 1, "beats_per_bar": 4}]}
    assert client.patch(f"/api/jobs/{SONG}/beats", json=body).status_code == 200
    assert client.post(f"/api/jobs/{SONG}/tempo").json() == {"bpm": 87} == {"bpm": job.bpm}
    song = client.get(f"/api/jobs/{SONG}/remixes").json()["song"]
    assert (song["bpm"], song["grid"]["downbeat"]) == (87, 1)
    client.delete(f"/api/jobs/{SONG}/beats")
    assert client.post(f"/api/jobs/{SONG}/tempo").json()["bpm"] == was


def test_a_rekordbox_export_describes_the_file_it_writes(client, jobs_dir, tmp_path, monkeypatch):
    monkeypatch.setattr(rekordbox, "FOLDER", tmp_path / "re kord")
    _song(jobs_dir)
    clips = [
        _clip("a", 0, 1, label="Intro", color="#ff8000"),
        _clip("b", 2, 4, label="Drop & roll"),
    ]
    made = [
        client.post(
            f"/api/jobs/{SONG}/remixes", json={"name": n, "bpm": 120, "clips": clips}
        ).json()
        for n in ("One", "Two")
    ]
    for remix in (made[0], made[1], made[0]):  # exporting again replaces the first
        res = client.post(f"/api/jobs/{SONG}/remixes/{remix['id']}/rekordbox")
        assert res.status_code == 200, res.text
    root = ElementTree.parse(res.json()["library"]).getroot()
    tracks = root.findall("COLLECTION/TRACK")
    assert len(tracks) == 2 == len(root.findall("PLAYLISTS/NODE/NODE/TRACK"))
    track = next(t for t in tracks if "One" in t.get("Name"))
    path = unquote(track.get("Location").removeprefix("file://localhost"))
    assert Path(path).is_file() and path == res.json()["file"]
    assert track.find("TEMPO").attrib == {
        "Inizio": "0.000",
        "Bpm": "120.00",
        "Metro": "4/4",
        "Battito": "1",
    }
    marks = track.findall("POSITION_MARK")
    hot = [(m.get("Name"), m.get("Start"), m.get("Num")) for m in marks if m.get("Num") != "-1"]
    assert hot == [("Intro", "0.000", "0"), ("Drop & roll", "2.000", "1")]
    assert (marks[0].get("Red"), marks[0].get("Green"), marks[0].get("Blue")) == ("255", "128", "0")


def test_a_song_without_a_beat_grid_still_exports(client, jobs_dir, tmp_path):
    _song(jobs_dir, beats=False)
    rid = client.post(f"/api/jobs/{SONG}/remixes", json={"clips": [_clip("a", 1, 2)]}).json()["id"]
    res = client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.wav")
    assert res.status_code == 200
    assert len(_decode(res.content, ".wav", tmp_path)) == pytest.approx(2 * SR, abs=2)


def test_an_empty_remix_does_not_export(client, jobs_dir):
    _song(jobs_dir)
    rid = client.post(f"/api/jobs/{SONG}/remixes", json={}).json()["id"]
    assert client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.wav").status_code == 422
    assert client.get(f"/api/jobs/{SONG}/remixes/{rid}/export.flac").status_code == 422


def _pack(client, url: str, tmp_path: Path) -> dict[str, np.ndarray]:
    res = client.get(url)
    assert res.status_code == 200, res.text
    with zipfile.ZipFile(io.BytesIO(res.content)) as pack:
        return {
            name.removesuffix(".wav").split(" - ")[-1]: _decode(pack.read(name), ".wav", tmp_path)
            for name in pack.namelist()
        }


def test_the_stems_of_a_remix_line_up_and_add_up_to_it(client, jobs_dir, tmp_path):
    _song(jobs_dir)
    clips = [_clip("a", 2, 4, mute=["vocals"]), _clip("b", 0, 1, gain_db=12)]  # loud enough to clip
    remixes = f"/api/jobs/{SONG}/remixes"
    mix = {"drums": {"gain_db": 6}}
    made = client.post(remixes, json={"name": "R", "clips": clips, "mix": mix}).json()
    whole = _decode(client.get(f"{remixes}/{made['id']}/export.wav").content, ".wav", tmp_path)
    assert np.abs(whole).max() > 0.95  # it was turned down
    stems = _pack(client, f"{remixes}/{made['id']}/stems.zip", tmp_path)
    assert list(stems) == ["Vocals", "Drums"]
    assert np.abs(stems["Vocals"][: 3 * SR]).max() == 0
    assert np.abs(sum(stems.values()) - whole).max() < 1e-3


def test_a_remix_becomes_a_song_of_its_own(client, jobs_dir):
    _song(jobs_dir)
    remixes = f"/api/jobs/{SONG}/remixes"
    clips = [_clip("Drop", 2, 3), _clip("Build", 0, 1, mute=["vocals"])]
    made = client.post(remixes, json={"name": "Club", "clips": clips}).json()
    res = client.post(f"{remixes}/{made['id']}/song", json={})
    assert res.status_code == 201, res.text
    new = res.json()["job_id"]
    assert res.json()["title"] == "My Song - Club"
    song = client.get(f"/api/jobs/{new}/remixes").json()["song"]
    assert [s["name"] for s in song["stems"]] == ["vocals", "drums"]
    assert [(s["name"], s["start"], s["end"]) for s in song["sections"]] == [
        ("Drop", 0.0, 2.0),
        ("Build", 2.0, 4.0),
    ]
    assert song["beats"] == [i * 0.5 for i in range(8)]
    assert (song["bpm"], song["grid"]["downbeat"], song["duration"]) == (120, 0, 4.0)
    assert client.get(song["stems"][0]["url"]).status_code == 200
    assert new in {j["job_id"] for j in client.get("/api/jobs").json()}

    silent = [_clip("x", 0, 1, mute=["vocals", "drums"])]
    made = client.post(remixes, json={"clips": silent}).json()
    before = {p.name for p in jobs_dir.iterdir()}
    assert client.post(f"{remixes}/{made['id']}/song", json={}).status_code == 422
    assert {p.name for p in jobs_dir.iterdir()} == before


def test_the_second_songs_level_turns_all_of_it_down():
    tone = np.full((4 * SR, 2), 0.4, dtype=np.float32)
    deck = remix_render.Deck(lambda _: tone, ["vocals", "drums"], [0.0, 2.0, 4.0])
    over = {"job_id": "f" * 12, "from_bar": 0, "skip": 0, "stems": ["vocals"], "gain_db": 0}
    clip = {**_clip("a", 0, 1, mute=["vocals", "drums"]), "over": over}
    remix = {"clips": [clip], "bpm": 120, "guest": {"job_id": "f" * 12, "gain_db": -6, "mix": {}}}
    out = remix_render.render(deck.load_stem, deck.stems, deck.starts, remix, guest=deck)
    assert out[SR, 0] == pytest.approx(0.4 * 10 ** (-6 / 20), rel=1e-3)


def test_beats_and_bars_follow_the_clips():
    beats = [(0.5 * i, i >= 1 and (i - 1) % 4 == 0) for i in range(16)]  # a pickup beat first
    starts = arrangement.bar_starts([t for t, _ in beats], 8.0, {"downbeat": 1})
    placed = arrangement.remix_beats([_clip("a", 1, 2), _clip("b", 0, 1)], starts, beats)
    assert [t for t, _ in placed] == [0.5 * i for i in range(9)]
    # Bar 0 brings its pickup with it, so the count starts again after it.
    marks = [{"beat": 0, "beats_per_bar": 4}, {"beat": 5, "beats_per_bar": 4}]
    assert arrangement.bar_marks(placed, 4) == marks


def test_the_songs_loudness_comes_with_its_steady_stems(client, jobs_dir):
    _song(jobs_dir)
    url = f"/api/jobs/{SONG}/steady"
    measured = client.post(url, json={"bpm": 120}).json()["lufs"]
    assert -30 < measured < -8
    _registry.get(SONG).lufs, _registry.get(SONG).loudness_version = -9.5, LOUDNESS_VERSION
    assert client.post(url, json={"bpm": 120}).json()["lufs"] == -9.5
