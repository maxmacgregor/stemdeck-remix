"""The remix model (app/core/arrangement.py): bar grid, cleaning, storage."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.core import arrangement

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "remix_grid_cases.json").read_text())
CASES = FIXTURE["cases"]
STEADY_CASES = FIXTURE["steady_cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_bar_starts_matches_the_shared_cases(case):
    got = arrangement.bar_starts(case["beats"], case["duration"], case["grid"], case["bpm"])
    assert got == pytest.approx(case["expected"])


def _clip(cid="c1", **kw):
    return {"id": cid, "label": "Verse", "from_bar": 0, "to_bar": 4, **kw}


def test_a_clip_is_cleaned_to_its_known_fields():
    clip = arrangement.clean_clip(
        _clip(mute=["vocals", "kazoo", "drums", "vocals"], gain_db=99, extra="x", color="red")
    )
    assert clip == {
        "id": "c1",
        "label": "Verse",
        "color": arrangement.DEFAULT_COLOR,
        "from_bar": 0,
        "to_bar": 4,
        "mute": ["vocals", "drums"],
        "gain_db": arrangement.MAX_GAIN_DB,
        "levels": {},
        "fade_in": 0.0,
        "fade_out": 0.0,
        "blend": 0.0,
        "bass_swap": True,
        "over": None,
        "loops": [],
        "shots": [],
    }


@pytest.mark.parametrize(
    "bad",
    [
        None,
        "clip",
        {"id": "c1", "from_bar": 4, "to_bar": 4},
        {"id": "c1", "from_bar": 4, "to_bar": 2},
        {"id": "c1", "from_bar": -1, "to_bar": 2},
        {"id": "bad id!", "from_bar": 0, "to_bar": 2},
        {"id": "c1", "from_bar": True, "to_bar": 2},
        {"id": "c1", "from_bar": "0", "to_bar": 2},
    ],
)
def test_a_clip_that_is_not_one_is_dropped(bad):
    assert arrangement.clean_clip(bad) is None


def test_stem_levels_and_blends_are_kept_in_range():
    clip = arrangement.clean_clip(
        _clip(levels={"drums": -6, "bass": 0, "kazoo": 3, "vocals": "loud"}, blend=999)
    )
    assert clip["levels"] == {"drums": -6.0}
    assert clip["blend"] == arrangement.MAX_BLEND_BARS
    assert arrangement.clean_clip(_clip(levels=[1], blend=-2))["levels"] == {}


def test_fades_never_overlap_or_outrun_the_clip():
    clip = arrangement.clean_clip(_clip(fade_in=3, fade_out=3))
    assert clip["fade_in"] == 3 and clip["fade_out"] == 1


def test_a_damaged_remix_list_keeps_what_it_can():
    good = {"id": "abc", "name": "Edit", "clips": [_clip(), _clip(), _clip("c2", to_bar=8)]}
    out = arrangement.clean_remixes([good, {"id": "abc"}, "junk", {"id": "UPPER"}])
    assert len(out) == 1
    assert [c["id"] for c in out[0]["clips"]] == ["c1", "c2"]
    assert out[0]["grid"] == {"beats_per_bar": 4, "downbeat": 0}
    assert arrangement.clean_remixes({"not": "a list"}) == []


def test_the_mix_keeps_only_what_differs_from_unity():
    mix = arrangement.clean_mix(
        {"vocals": {"gain_db": 0, "mute": True}, "drums": {"gain_db": 0}, "bass": {"gain_db": -6}}
    )
    assert mix == {
        "vocals": {"gain_db": 0.0, "mute": True},
        "bass": {"gain_db": -6.0, "mute": False},
    }


def test_clip_spans_clamp_to_the_song():
    starts = [0.0, 2.0, 4.0, 6.0]
    clips = [_clip(from_bar=1, to_bar=2), _clip(from_bar=2, to_bar=9), _clip(from_bar=7, to_bar=9)]
    assert arrangement.clip_spans(clips, starts) == [(2.0, 4.0), (4.0, 6.0), (4.0, 6.0)]


def test_storage_round_trip(tmp_path):
    made = arrangement.create_remix(tmp_path, {"name": "  Extended\tedit ", "clips": [_clip()]})
    assert made["name"] == "Extended edit"
    assert made["created_at"] > 0
    saved = arrangement.save_remix(tmp_path, made["id"], {"name": "Radio", "clips": []})
    assert saved["name"] == "Radio" and saved["created_at"] == made["created_at"]
    assert arrangement.load_remixes(tmp_path) == [saved]
    assert arrangement.save_remix(tmp_path, "nope", {}) is None
    assert arrangement.delete_remix(tmp_path, made["id"]) is True
    assert arrangement.delete_remix(tmp_path, made["id"]) is False
    assert arrangement.load_remixes(tmp_path) == []


def test_an_unreadable_file_reads_as_no_remixes(tmp_path):
    (tmp_path / arrangement.REMIXES_FILE).write_text("{not json")
    assert arrangement.load_remixes(tmp_path) == []


def test_the_remix_limit_holds(tmp_path, monkeypatch):
    monkeypatch.setattr(arrangement, "MAX_REMIXES", 2)
    arrangement.create_remix(tmp_path, {})
    arrangement.create_remix(tmp_path, {})
    with pytest.raises(arrangement.RemixLimitError):
        arrangement.create_remix(tmp_path, {})


def test_cues_skip_the_silence_before_the_first_beat_and_keep_the_longest():
    starts = [0.0, 3.0, 5.0, 7.0, 9.0]
    clips = [
        _clip("a", label="Intro", from_bar=0, to_bar=1),
        _clip("b", label="Fill", from_bar=2, to_bar=3),
        _clip("c", label="Chorus", from_bar=1, to_bar=4),
    ]
    got = arrangement.cue_points(clips, starts, 1.0, limit=2)
    assert [(at, clip["label"]) for at, clip in got] == [(1.0, "Intro"), (5.0, "Chorus")]


def test_bars_start_where_the_detector_mostly_heard_them():
    beats = [0.5 * i for i in range(64)]

    def grid(*marks):
        bars = [{"beat": at, "beats_per_bar": n} for at, n in marks]
        got = arrangement.suggest_grid(beats, bars, 32.0)
        return got["beats_per_bar"], got["downbeat"]

    assert grid((1, 4)) == (4, 1)  # one beat of pickup
    assert grid((2, 3)) == (3, 2)
    assert grid((3, 4), (43, 3), (55, 4)) == (4, 3)  # a wobble is outvoted
    assert grid((0, 4), (20, 3), (32, 4), (45, 4)) == (4, 0)  # no clear answer
    assert grid() == (4, 0)


def test_a_section_of_the_second_song_is_a_part_of_its_own():
    starts = [0.0, 2.0, 4.0, 6.0, 8.0]
    over = {"job_id": "a" * 12, "from_bar": 5, "skip": 0.0, "stems": ["vocals", "drums"]}
    second = {"label": "Chorus", "mute": list(arrangement.STEM_NAMES), "over": over}
    clips = [
        _clip("a", label="Chorus", from_bar=0, to_bar=1),
        _clip("b", **second, from_bar=1, to_bar=2),  # another song's chorus
        _clip("c", **{**second, "over": {**over, "skip": 4.0}}, from_bar=3, to_bar=4),  # runs on
        _clip("d", **second, from_bar=2, to_bar=3),  # the same section again
    ]
    clips = [arrangement.clean_clip(c) for c in clips]
    got = arrangement.cue_points(clips, starts, 0.0, limit=8, bpm=120.0)
    assert [at for at, _ in got] == [0.0, 2.0, 6.0]


# ─── A steady tempo and a second song ─────────────────────────


@pytest.mark.parametrize("case", STEADY_CASES, ids=lambda c: c["name"])
def test_steady_starts_match_the_fixture(case):
    assert arrangement.steady_starts(case["steady"], case["grid"]) == pytest.approx(
        case["expected"], abs=1e-9
    )


GUEST = {"job_id": "b1b2c3d4e5f6", "grid": {"beats_per_bar": 4, "downbeat": 1}, "semitones": 9}


def test_a_second_song_needs_a_steady_tempo():
    raw = {"id": "r1", "guest": GUEST}
    assert arrangement.clean_remix(raw)["guest"] is None
    kept = arrangement.clean_remix({**raw, "bpm": 124})
    assert kept["bpm"] == 124 and kept["guest"]["job_id"] == GUEST["job_id"]
    assert kept["guest"]["semitones"] == 6  # as far as a key moves


@pytest.mark.parametrize("bpm", [0, 39, 301, "120", None, True, float("nan")])
def test_a_tempo_that_makes_no_sense_is_dropped(bpm):
    assert arrangement.clean_bpm(bpm) is None


def test_over_keeps_only_what_plays():
    over = {"job_id": GUEST["job_id"], "from_bar": 4, "stems": ["vocals", "kazoo"]}
    kept = {**over, "stems": ["vocals"], "skip": 0, "gain_db": 0, "levels": {}}
    assert arrangement.clean_over(over) == kept
    assert arrangement.clean_over({**over, "stems": []}) is None
    assert arrangement.clean_over({**over, "job_id": "../../etc"}) is None
