// beatAlign.js: how far a song's drums really land from its beat grid.
//
// A detected beat can sit a few hundredths of a second off the hit, the same way
// all through a song. On its own nobody hears that; over another song it flams.
// So the second song is nudged until both songs' drums miss their grids by the
// same amount. Pure; tested by tests/js/beatAlign.test.mjs.

const REACH = 0.07; // seconds either side of the beat: past this it is another hit, not a late one
const STEP = 0.001;
const MIN_BEATS = 16;

/**
 * Where the drums' attack usually is against beats every `period` seconds from
 * 0, in seconds (+ is late), or null when they don't agree on a place.
 */
export function hitOffset(samples, sampleRate, period) {
  const hop = Math.round(sampleRate * STEP);
  const half = Math.round(REACH / STEP);
  const width = 2 * half + 1;
  const beats = Math.floor(samples.length / sampleRate / period);
  const sum = new Float64Array(width);
  let heard = 0;
  for (let b = 1; b < beats; b++) {
    const mid = Math.round(b * period * sampleRate);
    let last = null;
    let peak = 0;
    const rise = new Float64Array(width);
    for (let k = 0; k < width; k++) {
      const from = mid + (k - half) * hop;
      let e = 0;
      for (let i = Math.max(0, from); i < Math.min(samples.length, from + hop); i++) e += samples[i] * samples[i];
      e = Math.sqrt(e / hop);
      if (last != null) rise[k] = Math.max(0, e - last);
      // A slow fall, so one hit counts once and its ringing doesn't.
      last = last == null ? e : Math.max(e, last * 0.97);
      peak = Math.max(peak, rise[k]);
    }
    if (peak < 0.01) continue;
    heard++;
    for (let k = 0; k < width; k++) sum[k] += rise[k] / peak;
  }
  if (heard < MIN_BEATS) return null;
  // The 9 ms that hold the most attacks, and their centre.
  let best = 4;
  const near = (k) => { let s = 0; for (let j = k - 4; j <= k + 4; j++) s += sum[j]; return s; };
  for (let k = 5; k < width - 4; k++) if (near(k) > near(best)) best = k;
  const total = sum.reduce((a, x) => a + x, 0);
  if (near(best) < 0.3 * total) return null;
  let at = 0;
  for (let j = best - 4; j <= best + 4; j++) at += j * sum[j];
  return (at / near(best) - half) * STEP;
}

/** Milliseconds later the second song has to play for its drums to meet the first's, or null. */
export function nudgeBetween(host, guest) {
  if (host == null || guest == null) return null;
  return Math.round((host - guest) * 1000);
}

// ─── Finding a song's beats from a rough tempo ───────────────

/** The drums' attacks: [{ t, w }], seconds and strength, in order. */
export function attacks(samples, sampleRate) {
  const hop = Math.round(sampleRate * 0.002);
  const n = Math.floor(samples.length / hop);
  const rise = new Float32Array(n);
  let held = 0;
  let max = 0;
  for (let k = 0; k < n; k++) {
    let e = 0;
    for (let i = k * hop; i < (k + 1) * hop; i++) e += samples[i] * samples[i];
    e = Math.sqrt(e / hop);
    rise[k] = Math.max(0, e - held);
    held = Math.max(e, held * 0.95);
    if (rise[k] > max) max = rise[k];
  }
  const out = [];
  for (let k = 0; k < n; k++) {
    if (rise[k] < 0.08 * max || rise[k] < 0.004) continue;
    const last = out[out.length - 1];
    const t = (k * hop) / sampleRate;
    if (last && t - last.t < 0.05) last.w = Math.max(last.w, rise[k] / max);
    else out.push({ t, w: rise[k] / max });
  }
  return out;
}

/** The even count of beats nearest `bpm` (within `reach`, a fraction) that the hits fit best: { period, offset }. */
function evenFit(hits, bpm, reach) {
  const span = hits[hits.length - 1].t - hits[0].t;
  // Fine enough that a wrong step shows as a few ms by the end of the song.
  const steps = Math.min(4000, Math.ceil((2 * reach * span * bpm) / 60 / 0.02));
  let best = { score: -1, f: bpm / 60 };
  for (let s = 0; s <= steps; s++) {
    const f = (bpm / 60) * (1 - reach + (2 * reach * s) / Math.max(1, steps));
    let score = 0;
    for (const k of [1, 2, 4]) {
      let re = 0;
      let im = 0;
      for (const h of hits) {
        const a = 2 * Math.PI * k * f * h.t;
        re += h.w * Math.cos(a);
        im += h.w * Math.sin(a);
      }
      score += Math.hypot(re, im);
    }
    if (score > best.score) best = { score, f };
  }
  const period = 1 / best.f;
  let top = { sum: -1, offset: 0 };
  for (let o = 0; o < period; o += 0.004) {
    let sum = 0;
    let at = 0;
    for (const h of hits) {
      const d = offBeat(h.t - o, period);
      if (Math.abs(d) < 0.012) { sum += h.w; at += h.w * d; }
    }
    if (sum > top.sum) top = { sum, offset: o + (sum ? at / sum : 0) };
  }
  return { period, offset: ((top.offset % period) + period) % period };
}

/** How far `t` is from the nearest multiple of `period`. */
const offBeat = (t, period) => t - Math.round(t / period) * period;

/** How much of the hits' strength falls on the beats. */
function onBeats(hits, beats) {
  let j = 0;
  let sum = 0;
  for (const h of hits) {
    while (j + 1 < beats.length && Math.abs(beats[j + 1] - h.t) <= Math.abs(beats[j] - h.t)) j++;
    if (Math.abs(beats[j] - h.t) < 0.015) sum += h.w;
  }
  return sum;
}

function evenBeats({ period, offset }, duration) {
  const out = [];
  for (let k = 0; offset + k * period < duration; k++) out.push(offset + k * period);
  return out;
}

/** Beats that follow the hits through a song whose tempo wanders. */
function followedBeats(hits, bpm, reach, duration) {
  const opening = hits.filter((h) => h.t < hits[0].t + 25);
  let { period, offset: t } = evenFit(opening, bpm, reach);
  const out = [];
  let j = 0;
  while (t < duration) {
    while (j < hits.length && hits[j].t < t - 0.05) j++;
    let near = null;
    for (let i = j; i < hits.length && hits[i].t <= t + 0.05; i++) {
      if (!near || hits[i].w > near.w) near = hits[i];
    }
    const late = near ? near.t - t : 0;
    t += late * 0.5;
    if (t >= 0 && !(out.length && t <= out[out.length - 1])) out.push(t);
    period += late * 0.05;
    t += period;
  }
  return out;
}

/**
 * A song's beats at about `bpm`, by its drums: an even count when that fits, or
 * one that follows them when the tempo wanders. `reach` is how far off the
 * tempo may be, as a fraction. Without enough hits, an even count from `start`.
 */
export function fitBeats(hits, bpm, duration, { reach = 0.01, start = 0 } = {}) {
  const period = 60 / bpm;
  if (hits.length < MIN_BEATS) return evenBeats({ period, offset: start % period }, duration);
  const even = evenBeats(evenFit(hits, bpm, reach), duration);
  const followed = followedBeats(hits, bpm, reach, duration);
  return onBeats(hits, followed) > 1.05 * onBeats(hits, even) ? followed : even;
}

/** The tempo of a run of taps (times in seconds), or null before there are four. */
export function tapTempo(taps) {
  if (taps.length < 4) return null;
  const gaps = taps.slice(1).map((t, i) => t - taps[i]).sort((a, b) => a - b);
  const mid = gaps[gaps.length >> 1];
  const kept = gaps.filter((g) => Math.abs(g - mid) < 0.25 * mid);
  return (60 * kept.length) / kept.reduce((a, g) => a + g, 0);
}
