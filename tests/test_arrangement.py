"""Rearranged edits of a song (the structure editor).

The pure half (app/pipeline/arrangement.py): blocks are checked against the
song, runs that follow on in the source are cut as one, and the beat grid and
sections move with their blocks, with a bar mark wherever a cut breaks the
bar pattern. The endpoint (POST /api/jobs/{id}/edits): it cuts every stem at
the same samples with real ffmpeg, adds a finished song to the library, and
never touches the song it came from.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import numpy as np
import pytest
import soundfile as sf

from app.core.models import Job
from app.core.registry import _jobs
from app.pipeline.arrangement import (
    MAX_BLOCKS,
    ArrangementError,
    Block,
    clean_blocks,
    cut_filter,
    remap_grid,
    remap_sections,
    segments,
)

JOB = "a1b2c3d4e5f7"
RATE = 44100

# -- Checking the blocks


def test_blocks_inside_the_song_are_kept_in_order_and_repeats_allowed():
    blocks = clean_blocks(
        [{"start": 8, "end": 16}, {"start": 0, "end": 8}, {"start": 8, "end": 16}], 20.0
    )
    assert blocks == [Block(8, 16), Block(0, 8), Block(8, 16)]


def test_a_block_a_hair_past_the_end_is_clamped_to_it():
    assert clean_blocks([{"start": 10, "end": 20.0004}], 20.0) == [Block(10, 20.0)]


@pytest.mark.parametrize(
    "raw",
    [
        [],
        None,
        [{"start": 0}],
        [{"start": "0", "end": 4}],
        [{"start": True, "end": 4}],
        [{"start": float("nan"), "end": 4}],
        [{"start": -1, "end": 4}],
        [{"start": 20, "end": 24}],
        [{"start": 4, "end": 4.1}],
        [{"start": 5, "end": 4}],
        [{"start": 0, "end": 1}] * (MAX_BLOCKS + 1),
    ],
)
def test_anything_else_is_refused(raw):
    with pytest.raises(ArrangementError):
        clean_blocks(raw, 20.0)


# -- Cutting


def test_blocks_that_follow_on_in_the_source_are_one_segment():
    blocks = [Block(0, 4), Block(4, 8), Block(16, 20), Block(4, 8)]
    assert segments(blocks) == [Block(0, 8), Block(16, 20), Block(4, 8)]


def test_the_filter_cuts_at_samples_and_fades_each_seam():
    graph = cut_filter([Block(1, 2), Block(0, 1)], RATE)
    assert graph.startswith("[0:a]asplit=2[s0][s1];")
    assert "[s0]atrim=start_sample=44100:end_sample=88200" in graph
    assert "[s1]atrim=start_sample=0:end_sample=44100" in graph
    assert "afade=t=in:ns=176,afade=t=out:ss=43924:ns=176" in graph
    assert graph.endswith("[p0][p1]concat=n=2:v=0:a=1[out]")


def test_one_segment_needs_no_split():
    assert cut_filter([Block(0, 2)], RATE).startswith("[0:a]anull[s0];")


# -- The beat grid


def _grid(beats, bars):
    return {"bpm": 120.0, "detector": "beat_this", "beats": beats, "bars": bars, "onsets": [1.0]}


def test_beats_move_with_their_blocks():
    # Half a second a beat, four to a bar: bars at 0, 2, 4, 6 seconds.
    beats = [i * 0.5 for i in range(16)]
    grid = remap_grid(_grid(beats, [{"beat": 0, "beats_per_bar": 4}]), [Block(4, 6), Block(0, 2)])
    assert grid["beats"] == [0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5]
    # Whole bars in, whole bars out: the one mark still holds.
    assert grid["bars"] == [{"beat": 0, "beats_per_bar": 4}]
    assert grid["duration"] == 4.0
    assert grid["bpm"] == 120.0
    assert "onsets" not in grid


def test_a_cut_inside_a_bar_gets_a_new_mark_at_the_next_downbeat():
    beats = [i * 0.5 for i in range(16)]
    # A bar and a half (beats 0-5), then from the bar at 4 s (beat 8).
    grid = remap_grid(_grid(beats, [{"beat": 0, "beats_per_bar": 4}]), [Block(0, 3), Block(4, 6)])
    assert grid["beats"] == [0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5]
    assert grid["bars"] == [
        {"beat": 0, "beats_per_bar": 4},
        {"beat": 6, "beats_per_bar": 4},
    ]


def test_a_change_of_meter_is_kept_where_it_lands():
    beats = [i * 0.5 for i in range(14)]
    # Two bars of 4, then bars of 3 from beat 8.
    bars = [{"beat": 0, "beats_per_bar": 4}, {"beat": 8, "beats_per_bar": 3}]
    grid = remap_grid(_grid(beats, bars), [Block(4, 7), Block(0, 2)])
    assert grid["bars"] == [
        {"beat": 0, "beats_per_bar": 3},
        {"beat": 6, "beats_per_bar": 4},
    ]


# -- Sections


def test_sections_are_clipped_to_their_blocks_and_moved():
    sections = [
        {"id": "a", "name": "Verse", "kind": "verse", "start": 0, "end": 8, "color": "#4a7fff"},
        {"id": "b", "name": "Chorus", "kind": "chorus", "start": 8, "end": 16, "color": "#ff4a90"},
    ]
    out = remap_sections(sections, [Block(8, 16), Block(8, 16), Block(4, 12)])
    assert [(s["name"], s["start"], s["end"]) for s in out] == [
        ("Chorus", 0.0, 8.0),
        ("Chorus", 8.0, 16.0),
        ("Verse", 16.0, 20.0),
        ("Chorus", 20.0, 24.0),
    ]
    assert len({s["id"] for s in out}) == 4
    assert out[0]["kind"] == "chorus" and out[0]["color"] == "#ff4a90"


def test_a_section_over_blocks_that_follow_on_in_the_source_stays_one():
    sections = [{"id": "a", "name": "Verse", "start": 0, "end": 8, "color": "#4a7fff"}]
    out = remap_sections(sections, [Block(0, 4), Block(4, 8)])
    assert [(s["start"], s["end"]) for s in out] == [(0.0, 8.0)]


# -- The endpoint


def _app():
    from app.main import app

    return app


@pytest.fixture
def jobs_dir():
    from app.core import config

    made_before = set(_jobs)
    yield config.JOBS_DIR
    import shutil

    for job_id in set(_jobs) - made_before:
        _jobs.pop(job_id, None)
        shutil.rmtree(config.JOBS_DIR / job_id, ignore_errors=True)
    _jobs.pop(JOB, None)
    shutil.rmtree(config.JOBS_DIR / JOB, ignore_errors=True)


@pytest.fixture
def client(jobs_dir):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=_app()), base_url="http://testserver"
    )


def _steps(seconds: int, scale: float) -> np.ndarray:
    """Stereo audio that holds `scale * k` through second k, so a sample says
    which second of the source it came from."""
    levels = np.repeat(np.arange(seconds) * scale, RATE)
    return np.stack([levels, -levels], axis=1)


def _make_song(jobs_dir: Path, status: str = "done") -> Job:
    stems = jobs_dir / JOB / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    job = Job(
        id=JOB,
        status=status,
        title="Song",
        duration_sec=8.0,
        bpm=120,
        key="A",
        selected_stems=["vocals", "drums"],
        sections=[
            {"id": "v", "name": "Verse", "start": 0, "end": 4, "color": "#4a7fff"},
            {"id": "c", "name": "Chorus", "start": 4, "end": 8, "color": "#ff4a90"},
        ],
    )
    for name, scale in (("vocals", 0.1), ("drums", 0.05), ("original", 0.08)):
        sf.write(stems / f"{name}.wav", _steps(8, scale), RATE, subtype="PCM_16")
        job.stems.append({"name": name, "url": f"/api/jobs/{JOB}/stems/{name}.wav"})
    beats = [i * 0.5 for i in range(16)]
    (stems / "beats.json").write_text(
        json.dumps({"bpm": 120.0, "beats": beats, "bars": [{"beat": 0, "beats_per_bar": 4}]})
    )
    _jobs[JOB] = job
    return job


def _second_of(audio: np.ndarray, at: float, scale: float) -> int:
    return round(float(audio[round(at * RATE), 0]) / scale)


async def test_an_edit_is_a_new_finished_song_cut_from_every_stem(client, jobs_dir):
    _make_song(jobs_dir)
    before = {p.name: p.read_bytes() for p in (jobs_dir / JOB / "stems").iterdir()}
    blocks = [{"start": 4, "end": 6}, {"start": 4, "end": 6}, {"start": 0, "end": 2}]

    async with client:
        resp = await client.post(f"/api/jobs/{JOB}/edits", json={"blocks": blocks})

    assert resp.status_code == 201
    state = resp.json()
    new_id = state["job_id"]
    assert new_id != JOB
    assert state["status"] == "done"
    assert state["title"] == "Song (Edit)"
    assert state["duration"] == 6.0
    assert _jobs[new_id].bpm == 120

    new_stems = jobs_dir / new_id / "stems"
    for name, scale in (("vocals", 0.1), ("drums", 0.05), ("original", 0.08)):
        audio, rate = sf.read(new_stems / f"{name}.wav")
        assert rate == RATE
        assert len(audio) == 6 * RATE
        # Every stem cut at the same places: seconds 4, 5, 4, 5, 0, 1.
        got = [_second_of(audio, t + 0.5, scale) for t in range(6)]
        assert got == [4, 5, 4, 5, 0, 1], name

    grid = json.loads((new_stems / "beats.json").read_text())
    assert grid["beats"] == [i * 0.5 for i in range(12)]
    assert grid["bars"] == [{"beat": 0, "beats_per_bar": 4}]
    meta = json.loads((jobs_dir / new_id / "metadata.json").read_text())
    assert [(s["name"], s["start"], s["end"]) for s in meta["sections"]] == [
        ("Chorus", 0.0, 2.0),
        ("Chorus", 2.0, 4.0),
        ("Verse", 4.0, 6.0),
    ]
    assert (new_stems / ".complete").is_file()
    # The song it came from is only read.
    assert {p.name: p.read_bytes() for p in (jobs_dir / JOB / "stems").iterdir()} == before


async def test_an_edit_takes_the_name_it_is_given(client, jobs_dir):
    _make_song(jobs_dir)
    async with client:
        resp = await client.post(
            f"/api/jobs/{JOB}/edits",
            json={"blocks": [{"start": 0, "end": 4}], "title": "  Club edit  "},
        )
    assert resp.json()["title"] == "Club edit"


async def test_blocks_outside_the_song_are_refused_with_nothing_made(client, jobs_dir):
    _make_song(jobs_dir)
    folders = set(jobs_dir.iterdir())
    async with client:
        resp = await client.post(
            f"/api/jobs/{JOB}/edits", json={"blocks": [{"start": 9, "end": 12}]}
        )
    assert resp.status_code == 422
    assert set(jobs_dir.iterdir()) == folders


async def test_a_song_still_importing_cannot_be_edited(client, jobs_dir):
    _make_song(jobs_dir, status="separating")
    async with client:
        resp = await client.post(
            f"/api/jobs/{JOB}/edits", json={"blocks": [{"start": 0, "end": 4}]}
        )
    assert resp.status_code == 409


async def test_a_song_being_split_cannot_be_edited(client, jobs_dir):
    job = _make_song(jobs_dir)
    job.vocal_split = "running"
    async with client:
        resp = await client.post(
            f"/api/jobs/{JOB}/edits", json={"blocks": [{"start": 0, "end": 4}]}
        )
    assert resp.status_code == 409


async def test_an_unknown_song_is_not_found(client, jobs_dir):
    async with client:
        resp = await client.post(
            "/api/jobs/ffffffffffff/edits", json={"blocks": [{"start": 0, "end": 4}]}
        )
    assert resp.status_code == 404
