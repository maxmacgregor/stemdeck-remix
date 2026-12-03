"""Grid lock: conforming a song to an exact, steady tempo (app/pipeline/grid_lock.py).

The engine:
- every grid beat lands on its exact output sample, at origin + i * 60/bpm;
- the first downbeat lands on a whole bar from sample 0;
- a grid already steady at the target passes through unchanged;
- one plan applied per stem sums to the plan applied to the mix (linearity);
- half/double-time targets lock the grid instead of halving the song's speed;
- a missing beat or an out-of-range target is a LockError naming the problem.

The API: the stems zip, the REAPER project and the mix all honour lock_bpm.
"""

from __future__ import annotations

import io
import json
import re
import zipfile
from pathlib import Path

import httpx
import numpy as np
import pytest
import soundfile as sf

from app.api import stems as stems_mod
from app.core.models import Job
from app.core.registry import _jobs
from app.pipeline.grid_lock import LockError, apply_lock, grid_per_beat, plan_lock
from app.pipeline.reaper_project import build_rpp
from tests.ffmpeg_probe import skip_without_ffmpeg

SR = 22050
JOB = "1234567890ab"


def _drifting_beats(start: float, end: float, bpm0: float, bpm1: float, jitter: float = 0.0):
    rng = np.random.default_rng(7)
    beats = [start]
    while True:
        frac = beats[-1] / end
        nxt = beats[-1] + 60.0 / (bpm0 + (bpm1 - bpm0) * frac) + rng.normal(0, jitter)
        if nxt >= end:
            return beats
        beats.append(nxt)


def _clicks(beats, n: int) -> np.ndarray:
    x = np.zeros(n, dtype=np.float32)
    burst = np.hanning(40).astype(np.float32) * 0.9
    for b in beats:
        i = int(round(b * SR))
        x[i : i + 40] += burst[: max(0, min(40, n - i))]
    return x


def _onset_errors(x: np.ndarray, beats_s: list[float]) -> np.ndarray:
    """Samples between each expected beat and the first loud sample near it."""
    errs = []
    for b in beats_s:
        i = int(round(b * SR))
        w = np.abs(x[max(0, i - 300) : i + 300]) > 0.01
        errs.append(max(0, i - 300) + int(np.argmax(w)) - i)
    return np.asarray(errs)


@pytest.fixture(scope="module")
def song():
    seconds = 30.0
    n = int(seconds * SR)
    beats = _drifting_beats(0.43, seconds - 0.3, 116.0, 124.0, jitter=0.002)
    rng = np.random.default_rng(1)
    drums = _clicks(beats, n)
    bass = (0.2 * np.sin(2 * np.pi * 55 * np.arange(n) / SR)).astype(np.float32)
    pad = (0.03 * rng.standard_normal(n)).astype(np.float32)
    return {"beats": beats, "stems": [drums, bass, pad], "n": n}


# ── engine ──


def test_every_beat_lands_on_the_exact_grid(song):
    mix = sum(song["stems"])
    plan = plan_lock(song["beats"], [{"beat": 3, "beats_per_bar": 4}], 120.0, mix, SR)
    period = 0.5
    out = np.asarray(plan.out_beats)
    # The grid itself: exact spacing (to a sample), downbeat on a whole bar.
    assert np.abs(np.diff(out) - period).max() < 1.0 / SR
    assert (out[3] / (4 * period)) == pytest.approx(round(out[3] / (4 * period)), abs=1e-4)
    assert out[3] >= out[0]
    # And the audio: every click starts on its grid beat.
    drums = apply_lock(plan, song["stems"][0])
    errs = _onset_errors(drums, plan.out_beats)
    assert np.abs(errs).max() <= 2, errs


def test_stems_still_sum_to_the_mix(song):
    """One plan, applied per stem, is the plan applied to the sum."""
    mix = sum(song["stems"])
    plan = plan_lock(song["beats"], [], 120.0, mix, SR)
    parts = sum(apply_lock(plan, s) for s in song["stems"])
    assert np.abs(parts - apply_lock(plan, mix)).max() < 1e-5


def test_every_output_has_the_plans_length_and_layout(song):
    mix = sum(song["stems"])
    plan = plan_lock(song["beats"], [], 120.0, mix, SR)
    stereo = np.stack([mix, -mix], axis=1)
    out = apply_lock(plan, stereo)
    assert out.shape == (plan.out_frames, 2)
    assert np.allclose(out[:, 0], -out[:, 1])
    # A shorter signal on the same timeline still comes out the same length.
    assert apply_lock(plan, mix[: song["n"] // 2]).shape == (plan.out_frames,)


def test_a_steady_grid_at_the_target_passes_through_unchanged():
    n = int(12 * SR)
    noise = np.random.default_rng(2).standard_normal(n).astype(np.float32) * 0.1
    beats = list(np.arange(2.0, 11.5, 0.5))
    plan = plan_lock(beats, [], 120.0, noise, SR)
    out = apply_lock(plan, noise)
    pre = plan.preroll
    # Beat 0 at 2.0 s is already a whole bar (4 * 0.5 s) in: no preroll.
    assert pre == 0
    body = out[pre : pre + n - SR]
    assert np.abs(body - noise[: n - SR]).max() < 1e-5


def test_preroll_puts_the_downbeat_on_a_bar():
    n = int(10 * SR)
    sig = np.random.default_rng(3).standard_normal(n).astype(np.float32) * 0.1
    beats = list(np.arange(0.3, 9.5, 0.5))  # first downbeat 0.3 s in
    plan = plan_lock(beats, [], 120.0, sig, SR)
    assert plan.preroll == round(1.7 * SR)  # pushed out to the 2.0 s bar line
    assert plan.out_beats[0] == pytest.approx(2.0, abs=1 / SR)


@pytest.mark.parametrize(
    ("song_bpm", "target", "expected"),
    [(120, 120, 1.0), (120, 128, 1.0), (240, 120, 2.0), (64, 128, 0.5), (90, 100, 1.0)],
)
def test_half_and_double_time_targets_lock_the_grid(song_bpm, target, expected):
    assert grid_per_beat(song_bpm, target) == expected


@pytest.mark.parametrize("target", [80.0, 170.0, 0.0, float("nan")])
def test_a_target_far_from_the_song_is_refused(target):
    with pytest.raises(LockError):
        grid_per_beat(120.0, target)


def test_a_missing_beat_is_refused_with_where_it_is():
    n = int(20 * SR)
    sig = np.zeros(n, dtype=np.float32)
    beats = [b for b in np.arange(1.0, 19.0, 0.5) if abs(b - 7.0) > 0.01]
    beats = [b for b in beats if abs(b - 7.5) > 0.01]  # a 1.5 s hole
    with pytest.raises(LockError, match=r"0:06\.5"):
        plan_lock(beats, [], 120.0, sig, SR)


def test_double_time_grid_keeps_the_songs_speed():
    n = int(10 * SR)
    sig = np.zeros(n, dtype=np.float32)
    beats = list(np.arange(1.0, 9.5, 0.25))  # grid at 240
    plan = plan_lock(beats, [{"beat": 0, "beats_per_bar": 8}], 120.0, sig, SR)
    assert plan.grid_per_beat == 2.0
    assert plan.out_frames == pytest.approx(n, abs=SR)
    assert plan.time_signature == 4


def test_the_reaper_tempo_keeps_a_fractional_lock_exact():
    text = build_rpp([("bass", "bass.wav")], "wav", 44100, 1.0, 127.5, 3)
    assert "TEMPO 127.5 3 4" in text


# ── API ──


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    stems_mod._LOCK_PLANS.clear()
    yield
    _jobs.clear()
    stems_mod._LOCK_PLANS.clear()


@pytest.fixture
def jobs_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(stems_mod, "_MIXDOWN_CACHE_DIR", tmp_path / "cache" / "mixdown")
    monkeypatch.setattr(stems_mod, "_CLICK_CACHE_DIR", tmp_path / "cache" / "click")
    from app.core import config

    return config.JOBS_DIR


@pytest.fixture
def client(jobs_dir):
    from app.main import app

    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver")


def _make_job(jobs_dir: Path, song) -> None:
    job = Job(id=JOB, status="done", title="Drifty", duration_sec=song["n"] / SR)
    stems = jobs_dir / JOB / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    for name, sig in zip(("drums", "bass"), song["stems"][:2], strict=True):
        sf.write(stems / f"{name}.wav", np.stack([sig, sig], axis=1), SR, subtype="PCM_16")
        job.stems.append({"name": name, "url": f"/api/jobs/{JOB}/stems/{name}.wav"})
    grid = {
        "version": 1,
        "bpm": 120.0,
        "duration": song["n"] / SR,
        "beats": [round(b, 6) for b in song["beats"]],
        "bars": [{"beat": 1, "beats_per_bar": 4}],
    }
    (stems / "beats.json").write_text(json.dumps(grid), encoding="utf-8")
    _jobs[job.id] = job


async def test_the_locked_zip_puts_every_beat_on_the_grid(client, jobs_dir, song):
    skip_without_ffmpeg()
    _make_job(jobs_dir, song)
    async with client as c:
        r = await c.get(f"/api/jobs/{JOB}/stems/all.zip?lock_bpm=120&reaper=1&click=1")
    assert r.status_code == 200, r.text
    assert "Drifty_reaper_120bpm.zip" in r.headers["content-disposition"]
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    names = sorted(zf.namelist())
    assert names == [
        "Drifty_120bpm.rpp",
        "Drifty_120bpm_bass.wav",
        "Drifty_120bpm_click.wav",
        "Drifty_120bpm_drums.wav",
    ]
    rpp = zf.read("Drifty_120bpm.rpp").decode("utf-8")
    assert "TEMPO 120 4 4" in rpp

    drums, sr = sf.read(io.BytesIO(zf.read("Drifty_120bpm_drums.wav")), dtype="float32")
    bass, _ = sf.read(io.BytesIO(zf.read("Drifty_120bpm_bass.wav")), dtype="float32")
    assert sr == SR and drums.shape == bass.shape
    length = float(re.search(r"LENGTH ([\d.]+)", rpp).group(1))
    assert length == pytest.approx(drums.shape[0] / SR, abs=1 / SR)

    # Bar 1 (grid beat 1) on a whole bar, every beat after on the 0.5 s grid.
    first = int(np.argmax(np.abs(drums[:, 0]) > 0.01)) / SR
    downbeat = first + 0.5  # beat 1
    assert downbeat / 2.0 == pytest.approx(round(downbeat / 2.0), abs=2 / SR)
    expected = [first + 0.5 * i for i in range(len(song["beats"]))]
    errs = _onset_errors(drums[:, 0], expected)
    assert np.abs(errs).max() <= 3, errs


async def test_the_locked_mix_matches_the_locked_stems(client, jobs_dir, song, monkeypatch):
    skip_without_ffmpeg()
    # The mix is resampled to the export rate; keep it at the stems' rate.
    monkeypatch.setattr(stems_mod, "get_export_sample_rate", lambda: SR)
    _make_job(jobs_dir, song)
    async with client as c:
        r = await c.get(
            # Half gain keeps the sum under the export limiter's ceiling,
            # where it is bit-transparent.
            f"/api/jobs/{JOB}/mixdown.wav?stems=drums,bass&gains=0.5,0.5&lock_bpm=120"
        )
        assert r.status_code == 200, r.text
        assert "120bpm" in r.headers["content-disposition"]
        z = await c.get(f"/api/jobs/{JOB}/stems/all.zip?lock_bpm=120")
    mix, _ = sf.read(io.BytesIO(r.content), dtype="float32")
    zf = zipfile.ZipFile(io.BytesIO(z.content))
    parts = sum(
        sf.read(io.BytesIO(zf.read(f"Drifty_120bpm_{n}.wav")), dtype="float32")[0]
        for n in ("drums", "bass")
    )
    assert mix.shape == parts.shape
    # 16-bit stems vs a 16-bit mix: equal to a couple of LSBs.
    assert np.abs(mix - 0.5 * parts).max() < 5e-4


@pytest.mark.parametrize(
    ("query", "detail"),
    [
        ("lock_bpm=85", "too far"),
        ("lock_bpm=120&start=1&end=5", "whole song"),
        ("lock_bpm=120&count_in=1", "whole song"),
    ],
)
async def test_a_lock_that_cannot_work_is_a_422(client, jobs_dir, song, query, detail):
    skip_without_ffmpeg()
    _make_job(jobs_dir, song)
    async with client as c:
        r = await c.get(f"/api/jobs/{JOB}/mixdown.wav?stems=drums,bass&gains=1,1&{query}")
    assert r.status_code == 422
    assert detail in r.json()["detail"]


async def test_a_lock_without_a_grid_is_a_422(client, jobs_dir, song):
    skip_without_ffmpeg()
    _make_job(jobs_dir, song)
    (jobs_dir / JOB / "stems" / "beats.json").unlink()
    async with client as c:
        r = await c.get(f"/api/jobs/{JOB}/stems/all.zip?lock_bpm=120")
    assert r.status_code == 422
    assert "no beat grid" in r.json()["detail"]


async def test_the_lock_follows_the_users_grid_edits(client, jobs_dir, song):
    """A grid edit changes the plan, not a stale cached one."""
    skip_without_ffmpeg()
    _make_job(jobs_dir, song)
    stems = jobs_dir / JOB / "stems"
    async with client as c:
        a = await c.get(f"/api/jobs/{JOB}/mixdown.wav?stems=drums&gains=1&lock_bpm=120")
        edited = [b + 0.25 for b in song["beats"][:-1]]
        (stems / "beats.user.json").write_text(
            json.dumps({"version": 1, "beats": edited, "bars": []}), encoding="utf-8"
        )
        b = await c.get(f"/api/jobs/{JOB}/mixdown.wav?stems=drums&gains=1&lock_bpm=120")
    assert a.status_code == b.status_code == 200
    assert a.content != b.content
