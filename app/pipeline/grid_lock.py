"""Lock a song to an exact, constant-tempo grid.

The beat grid follows the song: every beat is where the drummer played it, so
a live or slightly loose track wanders a few BPM over its length. That is what
a click should follow, and exactly what a DJ edit cannot use. To cut a song's
structure on bar lines, or to drop it into a DAW or DJ software and have the
grid hold from the first bar to the last, the audio itself has to sit on a
steady grid.

This module time-warps the audio so that beat ``i`` of the grid lands at
exactly ``origin + i * 60 / bpm`` seconds of the output, and the first
downbeat lands on a whole bar from the start of the file (silence is added in
front where needed). Imported at that tempo, every bar line of a DAW matches
the song's bars from sample 0.

How: WSOLA (waveform-similarity overlap-add). Output is built from short
Hann-windowed grains of the input. Each grain is taken from where the time map
says it belongs, nudged by up to ``_TOL_SEC`` to the offset that continues the
previous grain most seamlessly. That keeps pitch and timbre untouched, which a
resample would not, and holds transients far better than a phase vocoder at
the near-unity ratios a lock mostly asks for.

Two properties the export depends on:

* Grains that contain a grid beat are not searched: they are placed so the
  beat's input sample lands on its exact output sample. Both grains that
  overlap a beat are placed identically, so the hit sums coherently and sits
  on the grid to within one sample, not "within the search tolerance".

* The alignment is planned once, from one guide signal (the sum of the song's
  stems), and then applied to any signal in song time. WSOLA is linear for a
  fixed plan, so warped stems still sum to the warped mix, and stems exported
  in two batches still line up with each other. Searching each stem on its own
  would pick different offsets per stem and comb-filter when they are summed.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# Grain length. ~46 ms is long enough to carry a bass cycle and short enough
# that a grain rarely straddles two drum hits.
_FRAME_SEC = 0.046
# How far a grain may move from its nominal position to splice cleanly. Large
# enough for a low-frequency period, small enough that nothing between two
# beats drifts audibly off the grid.
_TOL_SEC = 0.010
# The coarse search runs on the guide decimated by this factor, then is
# refined at full rate. Keeps a 6-minute song to a couple of seconds.
_DECIM = 4

# How far the target may stretch the song's own tempo (after choosing half,
# same or double time). Beyond this a lock is a remix, not a correction, and
# WSOLA starts to sound like it.
MAX_STRETCH = 1.25
# Per-beat stretch limit. A beat interval needing more than this is not
# tempo drift: it is a missed or extra beat in the grid.
_MAX_SEGMENT_RATIO = 2.0

DEFAULT_BEATS_PER_BAR = 4


class LockError(ValueError):
    """The grid or target cannot be locked. The message is user-facing."""


@dataclass(frozen=True)
class LockPlan:
    """Where each output grain comes from. Apply with :func:`apply_lock`."""

    sr: int
    in_frames: int
    # Output length in samples, preroll included.
    out_frames: int
    # Silence in front of the content, in samples, so the first downbeat
    # falls on a whole bar.
    preroll: int
    frame_len: int
    hop: int
    pad: int
    # Input start sample of each output grain (grain k starts at output
    # sample (k - 1) * hop of the content).
    sel: np.ndarray
    # The grid in the output: beat times in seconds, preroll included.
    out_beats: list[float]
    bpm: float
    # Grid beats per beat of the target tempo: 1, or 2 / 0.5 when the grid
    # runs at double / half the target.
    grid_per_beat: float
    beats_per_bar: int
    # Index of the grid beat that was placed on a bar line.
    downbeat: int

    @property
    def time_signature(self) -> int:
        """Beats per bar at the target tempo, or 4 when it is not whole."""
        n = self.beats_per_bar / self.grid_per_beat
        return int(n) if float(n).is_integer() and 1 <= n <= 32 else DEFAULT_BEATS_PER_BAR


def grid_bpm(beats: list[float]) -> float:
    """The grid's tempo: 60 over its median beat interval."""
    iv = np.diff(np.asarray(beats, dtype=float))
    iv = iv[iv > 0]
    if iv.size == 0:
        raise LockError("the beat grid is too short to lock")
    return 60.0 / float(np.median(iv))


def grid_per_beat(song_bpm: float, target_bpm: float) -> float:
    """Grid beats per target beat (0.5, 1 or 2), so a target of half or double
    the grid's tempo locks a half- or double-time grid instead of halving or
    doubling the song's speed. Raises LockError when the target is too far
    from all three."""
    if not (math.isfinite(target_bpm) and target_bpm > 0):
        raise LockError("the target tempo must be a positive number")
    best = min((0.5, 1.0, 2.0), key=lambda k: abs(math.log(song_bpm / (k * target_bpm))))
    stretch = song_bpm / (best * target_bpm)
    if not (1 / MAX_STRETCH <= stretch <= MAX_STRETCH):
        raise LockError(f"{target_bpm:g} BPM is too far from the song's {song_bpm:.1f} BPM to lock")
    return best


def _first_bar(bars: list[dict], n_beats: int) -> tuple[int, int]:
    """(downbeat index, beats per bar) from the grid's first bar mark."""
    for b in bars or []:
        try:
            beat = int(b["beat"])
            bpb = int(b["beats_per_bar"])
        except (KeyError, TypeError, ValueError):
            continue
        if 0 <= beat < n_beats and 1 <= bpb <= 32:
            return beat, bpb
    return 0, DEFAULT_BEATS_PER_BAR


def _fmt_time(sec: float) -> str:
    m, s = divmod(max(0.0, sec), 60.0)
    return f"{int(m)}:{s:04.1f}"


def _time_map(
    beats: np.ndarray, duration: float, period: float, downbeat: int, bar_sec: float
) -> tuple[np.ndarray, np.ndarray, float]:
    """Anchors (in seconds) of the input->output map for the content, and the
    preroll in seconds. The content starts at output 0; beat i lands at
    ``origin + i * period`` where origin puts the downbeat on a whole bar once
    the preroll is added in front."""
    head_iv = beats[1] - beats[0]
    tail_iv = beats[-1] - beats[-2]
    head_out = beats[0] * period / head_iv
    # Smallest whole number of bars that fits everything before the downbeat.
    m = math.ceil((head_out + downbeat * period) / bar_sec - 1e-9)
    origin = m * bar_sec - downbeat * period
    preroll = origin - head_out

    beat_out = head_out + np.arange(beats.size) * period
    tail_out = beat_out[-1] + max(0.0, duration - beats[-1]) * period / tail_iv
    ins = np.concatenate(([0.0], beats, [max(duration, beats[-1])]))
    outs = np.concatenate(([0.0], beat_out, [tail_out]))

    ratios = np.diff(outs) / np.maximum(np.diff(ins), 1e-9)
    inner = ratios[1:-1]
    bad = np.flatnonzero((inner > _MAX_SEGMENT_RATIO) | (inner < 1 / _MAX_SEGMENT_RATIO))
    if bad.size:
        at = float(beats[bad[0]])
        raise LockError(
            f"the grid has a missing or extra beat near {_fmt_time(at)}; "
            "fix it in the grid editor before locking"
        )
    return ins, outs, max(0.0, preroll)


def _interp_extrap(x: np.ndarray, xp: np.ndarray, fp: np.ndarray) -> np.ndarray:
    """np.interp, continued linearly past both ends instead of clamping."""
    y = np.interp(x, xp, fp)
    lo = x < xp[0]
    hi = x > xp[-1]
    if lo.any():
        slope = (fp[1] - fp[0]) / max(xp[1] - xp[0], 1e-12)
        y[lo] = fp[0] + (x[lo] - xp[0]) * slope
    if hi.any():
        slope = (fp[-1] - fp[-2]) / max(xp[-1] - xp[-2], 1e-12)
        y[hi] = fp[-1] + (x[hi] - xp[-1]) * slope
    return y


def _sliding_norms(sig: np.ndarray, width: int) -> np.ndarray:
    """sqrt of the energy of every length-`width` window of `sig`."""
    c = np.concatenate(([0.0], np.cumsum(sig.astype(np.float64) ** 2)))
    return np.sqrt(np.maximum(c[width:] - c[:-width], 0.0))


def plan_lock(
    beats: list[float],
    bars: list[dict],
    target_bpm: float,
    guide: np.ndarray,
    sr: int,
) -> LockPlan:
    """Plan the warp of a song onto a steady grid at `target_bpm`.

    `guide` is the song in song time, mono or (frames, channels): the sum of
    its stems. Every signal the plan is later applied to must share its sample
    rate and timeline (not necessarily its exact length)."""
    g = np.asarray(guide, dtype=np.float32)
    if g.ndim == 2:
        g = g.mean(axis=1)
    in_frames = int(g.shape[0])
    if sr <= 0 or in_frames == 0:
        raise LockError("no audio to lock")
    duration = in_frames / sr

    b = np.asarray([t for t in beats if 0.0 <= t <= duration], dtype=float)
    if b.size < 4:
        raise LockError("the beat grid is too short to lock")
    k = grid_per_beat(grid_bpm(list(b)), target_bpm)
    period = 60.0 / (target_bpm * k)
    downbeat, bpb = _first_bar(bars, b.size)
    bar_sec = bpb * period
    ins, outs, preroll_sec = _time_map(b, duration, period, downbeat, bar_sec)

    L = 2 * int(round(_FRAME_SEC * sr / 2))
    hop = L // 2
    tol = _DECIM * max(1, int(round(_TOL_SEC * sr / _DECIM)))
    pad = 2 * L + 2 * tol + 4 * _DECIM
    content_out = int(round(outs[-1] * sr))
    preroll = int(round(preroll_sec * sr))
    n_grains = content_out // hop + 3

    in_s = ins * sr
    out_s = outs * sr
    starts = (np.arange(n_grains) - 1) * hop
    nominal = np.rint(_interp_extrap(starts + L / 2.0, out_s, in_s) - L / 2.0).astype(np.int64)
    lo_bound = -pad + 2 * tol + L
    hi_bound = in_frames + pad - 2 * tol - 2 * L
    nominal = np.clip(nominal, lo_bound, hi_bound)

    # Grains holding a beat: placed so the beat sample lands exactly.
    forced: dict[int, int] = {}
    beat_out = np.rint(out_s[1:-1]).astype(np.int64)
    beat_in = np.rint(in_s[1:-1]).astype(np.int64)
    for bo, bi in zip(beat_out, beat_in, strict=True):
        first = int(math.floor((bo - L) / hop)) + 2
        last = int(bo // hop) + 1
        for kk in range(max(0, first), min(n_grains, last + 1)):
            s0 = (kk - 1) * hop
            if s0 <= bo < s0 + L and kk not in forced:
                forced[kk] = int(np.clip(bi - (bo - s0), lo_bound, hi_bound))

    gp = np.zeros(in_frames + 2 * pad, dtype=np.float32)
    gp[pad : pad + in_frames] = g
    from scipy.signal import resample_poly

    gd = resample_poly(gp, 1, _DECIM).astype(np.float32)
    Ld = L // _DECIM
    tol_d = tol // _DECIM
    from numpy.lib.stride_tricks import sliding_window_view

    sel = np.empty(n_grains, dtype=np.int64)
    prev: int | None = None
    for kk in range(n_grains):
        if kk in forced:
            s = forced[kk]
        else:
            a = int(nominal[kk])
            # A grain between two beats must not reach either one's onset:
            # one slid forward onto the next beat would play its hit early,
            # one slid back onto the previous beat would play it twice. The
            # beats themselves come only from the forced grains.
            s0 = (kk - 1) * hop
            j_next = int(np.searchsorted(beat_out, s0 + L, side="left"))
            j_prev = int(np.searchsorted(beat_out, s0, side="left")) - 1
            allow_lo, allow_hi = -tol, tol
            if j_prev >= 0:
                allow_lo = max(allow_lo, int(beat_in[j_prev]) + 1 - a)
            if j_next < beat_in.size:
                allow_hi = min(allow_hi, int(beat_in[j_next]) - L - a)
            if allow_lo > allow_hi:
                # No offset satisfies both (an extreme local stretch): stay
                # as close to the nominal position as the constraints allow.
                allow_lo = allow_hi = int(np.clip(0, allow_hi, allow_lo))
            s = a + int(np.clip(0, allow_lo, allow_hi))
            if prev is not None and allow_lo < allow_hi:
                nat = prev + hop
                tpl = gp[nat + pad : nat + pad + L]
                energy = float(np.dot(tpl, tpl))
                if energy > 1e-10 and tpl.size == L:
                    # Coarse: normalised cross-correlation on the decimated guide.
                    t0 = (nat + pad) // _DECIM
                    r0 = (a - tol + pad) // _DECIM
                    tpl_d = gd[t0 : t0 + Ld]
                    reg_d = gd[r0 : r0 + Ld + 2 * tol_d]
                    if tpl_d.size == Ld and reg_d.size == Ld + 2 * tol_d:
                        corr = np.correlate(reg_d, tpl_d, mode="valid")
                        score = corr / (_sliding_norms(reg_d, Ld) + 1e-9)
                        lags = (r0 + np.arange(score.size)) * _DECIM - pad - a
                        score[(lags < allow_lo - _DECIM) | (lags > allow_hi + _DECIM)] = -np.inf
                        coarse = int(lags[int(np.argmax(score))])
                    else:
                        coarse = 0
                    # Refine at full rate around the coarse pick.
                    d_lo = max(allow_lo, min(allow_hi, coarse - 2 * _DECIM))
                    d_hi = min(allow_hi, max(allow_lo, coarse + 2 * _DECIM))
                    reg = gp[a + d_lo + pad : a + d_hi + pad + L]
                    win = sliding_window_view(reg, L)
                    corr = win @ tpl
                    norms = _sliding_norms(reg, L)
                    deltas = np.arange(d_lo, d_hi + 1)
                    # A slight pull toward the nominal position: breaks the
                    # ties a periodic signal produces, and keeps grains near
                    # the grid when the guide gives no strong preference.
                    score = corr / (norms + 1e-9) - 1e-4 * math.sqrt(energy) * np.abs(deltas) / tol
                    s = a + int(deltas[int(np.argmax(score))])
        sel[kk] = s
        prev = s

    out_beats = [round((preroll + int(bo)) / sr, 6) for bo in beat_out]
    return LockPlan(
        sr=sr,
        in_frames=in_frames,
        out_frames=preroll + content_out,
        preroll=preroll,
        frame_len=L,
        hop=hop,
        pad=pad,
        sel=sel,
        out_beats=out_beats,
        bpm=float(target_bpm),
        grid_per_beat=k,
        beats_per_bar=bpb,
        downbeat=downbeat,
    )


def _hann(n: int) -> np.ndarray:
    """Periodic Hann: overlapping by half, copies of it sum to exactly 1."""
    return (0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(n) / n)).astype(np.float32)


def apply_lock(plan: LockPlan, audio: np.ndarray) -> np.ndarray:
    """Warp `audio` (song time, (frames,) or (frames, channels)) with `plan`.

    Returns float32 of plan.out_frames frames, the same channel layout as the
    input. A signal shorter or longer than the guide is zero-padded or cut to
    the guide's length first, so every output shares one length."""
    x = np.asarray(audio, dtype=np.float32)
    mono = x.ndim == 1
    if mono:
        x = x[:, None]
    ch = x.shape[1]
    L, hop, pad = plan.frame_len, plan.hop, plan.pad
    n = min(x.shape[0], plan.in_frames)
    xp = np.zeros((plan.in_frames + 2 * pad, ch), dtype=np.float32)
    xp[pad : pad + n] = x[:n]

    content = plan.out_frames - plan.preroll
    out = np.zeros((content + 2 * L + hop * 2, ch), dtype=np.float32)
    w = _hann(L)[:, None]
    for kk, s in enumerate(plan.sel):
        o = kk * hop  # grain start (kk - 1) * hop, shifted by one hop
        out[o : o + L] += w * xp[s + pad : s + pad + L]
    body = out[hop : hop + content]

    result = np.zeros((plan.out_frames, ch), dtype=np.float32)
    result[plan.preroll : plan.preroll + body.shape[0]] = body
    return result[:, 0] if mono else result


def read_guide(paths: list[Path]) -> tuple[np.ndarray, int]:
    """The planning guide: the mono sum of `paths` (the song's stems), and
    their sample rate. Read one file at a time so a long song never holds
    every stem in memory at once."""
    import soundfile as sf

    total: np.ndarray | None = None
    rate = 0
    for p in paths:
        data, sr = sf.read(str(p), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        if total is None:
            total, rate = mono, int(sr)
            continue
        if int(sr) != rate:
            continue  # never happens for one song's stems; skip rather than misalign
        if mono.shape[0] > total.shape[0]:
            total = np.pad(total, (0, mono.shape[0] - total.shape[0]))
        total[: mono.shape[0]] += mono
    if total is None:
        raise LockError("no audio to lock")
    return total, rate


def warp_file(plan: LockPlan, src: Path, dest: Path, subtype: str | None = None) -> None:
    """Warp one audio file onto the plan's grid and write it as WAV.

    `subtype` defaults to the source's own PCM depth (16 or 24 bit), so a
    16-bit stem stays 16-bit: plenty of DJ software still refuses float WAV.
    "FLOAT" keeps an intermediate render unclipped."""
    import soundfile as sf

    info = sf.info(str(src))
    data, sr = sf.read(str(src), dtype="float32", always_2d=True)
    if int(sr) != plan.sr:
        raise LockError("a stem's sample rate differs from the song's")
    out = apply_lock(plan, data)
    if subtype is None:
        subtype = info.subtype if info.subtype in ("PCM_16", "PCM_24") else "PCM_24"
    if subtype != "FLOAT":
        np.clip(out, -1.0, 1.0, out=out)
    sf.write(str(dest), out, plan.sr, subtype=subtype, format="WAV")
