"""Rendering a remix from stems (app/pipeline/remix_render.py), on synthetic audio."""

from __future__ import annotations

import numpy as np
import pytest

from app.core import arrangement
from app.pipeline import remix_render

SR = 8000
STARTS = [0.0, 1.0, 2.0, 3.0, 4.0]  # four one-second bars


def _sine(freq: float, seconds: float = 4.0, amp: float = 0.25) -> np.ndarray:
    t = np.arange(int(seconds * SR)) / SR
    mono = (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    return np.stack([mono, mono], axis=1)


STEMS = {"vocals": _sine(440), "drums": _sine(110)}


def _render(clips, mix=None):
    remix = arrangement.clean_remix({"id": "r1", "clips": clips, "mix": mix or {}})
    return remix_render.render(STEMS.get, ["vocals", "drums"], STARTS, remix, sr=SR)


def _clip(cid, a, b, **kw):
    return {"id": cid, "from_bar": a, "to_bar": b, **kw}


def test_the_remix_is_as_long_as_its_clips():
    out = _render([_clip("a", 0, 2), _clip("b", 0, 2), _clip("c", 3, 4)])
    assert len(out) == 5 * SR


def test_the_song_in_order_comes_back_unchanged():
    # Clips that carry straight on from each other join with no crossfade.
    whole = STEMS["vocals"] + STEMS["drums"]
    out = _render([_clip("a", 0, 1), _clip("b", 1, 3), _clip("c", 3, 4)])
    assert np.allclose(out, whole, atol=1e-6)


def test_a_repeat_is_crossfaded():
    out = _render([_clip("a", 0, 1), _clip("b", 0, 1)])
    whole = STEMS["vocals"] + STEMS["drums"]
    join = slice(SR - 40, SR + 40)
    assert not np.allclose(out[join], whole[join], atol=1e-3)


def test_a_muted_stem_is_left_out_of_its_clip_only():
    out = _render([_clip("a", 0, 1, mute=["vocals"]), _clip("b", 0, 1)])
    mid_first, mid_second = slice(100, SR - 100), slice(SR + 100, 2 * SR - 100)
    assert np.allclose(out[mid_first], STEMS["drums"][100 : SR - 100], atol=1e-5)
    both = STEMS["drums"] + STEMS["vocals"]
    assert np.allclose(out[mid_second], both[100 : SR - 100], atol=1e-5)


def test_the_base_mix_mutes_and_levels_stems():
    out = _render([_clip("a", 0, 1)], mix={"vocals": {"mute": True}, "drums": {"gain_db": -6.0206}})
    assert np.allclose(out, STEMS["drums"][:SR] * 0.5, atol=1e-4)


def test_a_fade_out_ends_in_silence():
    whole = STEMS["vocals"] + STEMS["drums"]
    out = _render([_clip("a", 0, 2, fade_out=1)])
    assert np.allclose(out[:SR], whole[:SR], atol=1e-6)
    assert np.max(np.abs(out[-20:])) < 0.01
    assert np.max(np.abs(out[SR:])) <= np.max(np.abs(whole[SR : 2 * SR])) + 1e-6


def test_a_join_between_different_places_has_no_step():
    # Cutting a 110 Hz wave at an arbitrary phase would click without the
    # crossfade: the largest sample-to-sample step stays near the wave's own.
    stems = {"drums": _sine(110, amp=0.9)}
    remix = arrangement.clean_remix(
        {"id": "r1", "clips": [_clip("a", 0, 1), _clip("b", 2, 3), _clip("c", 1, 2)]}
    )
    starts = [0.0, 0.5037, 1.3011, 2.0, 4.0]
    out = remix_render.render(stems.get, ["drums"], starts, remix, sr=SR)
    own_step = np.max(np.abs(np.diff(stems["drums"][:, 0])))
    assert np.max(np.abs(np.diff(out[:, 0]))) < own_step * 1.6


def test_a_loud_sum_is_brought_under_full_scale():
    loud = {"vocals": _sine(440, amp=0.9), "drums": _sine(440, amp=0.9)}
    remix = arrangement.clean_remix({"id": "r1", "clips": [_clip("a", 0, 1)]})
    out = remix_render.render(loud.get, ["vocals", "drums"], STARTS, remix, sr=SR)
    assert np.max(np.abs(out)) <= 1.0


def test_no_clips_is_no_audio():
    assert len(_render([])) == 0


def test_a_stem_has_its_own_level_in_a_clip():
    ones = np.ones((4 * SR, 2), dtype=np.float32) * 0.25
    clips = [_clip("a", 0, 1), _clip("b", 1, 2, levels={"drums": -20}), _clip("c", 2, 3)]
    remix = arrangement.clean_remix({"id": "r1", "clips": clips})
    out = remix_render.render(lambda _: ones, ["vocals", "drums"], [0, 1, 2, 3], remix, sr=SR)
    assert out[SR // 2, 0] == pytest.approx(0.5)
    assert out[SR + SR // 2, 0] == pytest.approx(0.275, abs=1e-3)


def _blended(b: dict, a: dict | None = None, stem: str = "drums") -> np.ndarray:
    """The level over two 4 s clips from different places, the second with `b`."""
    ones = np.ones((40 * SR, 2), dtype=np.float32) * 0.25
    clips = [_clip("a", 0, 4, **(a or {})), _clip("b", 10, 14, **b)]
    remix = arrangement.clean_remix({"id": "r1", "clips": clips})
    return remix_render.render(lambda _: ones, [stem], list(range(31)), remix, sr=SR)[:, 0]


def test_a_blend_is_centred_on_the_join_and_keeps_the_length():
    out = _blended({"blend": 2})
    assert len(out) == 8 * SR
    # Equal power: both at 0.707 on the join, one alone a bar either side of it.
    assert out[4 * SR] == pytest.approx(0.25 * 2**0.5, abs=1e-3)
    assert out[int(2.9 * SR)] == pytest.approx(0.25) == out[int(5.1 * SR)]
    assert out[int(3.5 * SR)] > 0.3


def test_a_blend_takes_half_a_clip_at_most_and_gives_way_to_a_fade():
    assert _blended({"blend": 32})[int(0.5 * SR)] == pytest.approx(0.25, abs=1e-3)
    faded = _blended({"blend": 2}, {"fade_out": 1})
    assert faded[int(2.9 * SR)] == pytest.approx(0.25)
    assert faded[4 * SR - SR // 10] < 0.05


def test_the_bass_changes_over_at_the_join_of_a_blend():
    out = _blended({"blend": 2}, stem="bass")
    near = int(0.01 * SR)
    assert np.allclose(out[: 4 * SR - near], 0.25) and np.allclose(out[4 * SR + near :], 0.25)
    both = _blended({"blend": 2, "bass_swap": False}, stem="bass")
    assert both[int(3.5 * SR)] > 0.3
