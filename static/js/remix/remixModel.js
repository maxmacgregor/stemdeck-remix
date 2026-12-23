// remixModel.js: the arrangement editor's data, with no DOM and no audio.
//
// A remix is an ordered list of clips. Each clip names a range of the original
// song's bars (from_bar inclusive, to_bar exclusive) and can mute stems, change
// its level, and fade in and out (in bars). See docs/remix/PLAN.md and
// app/core/arrangement.py, which keeps the same shape on the server.
//
// Every edit here is pure: it takes a clip list and returns a new one, so the
// editor's undo history is a list of snapshots.
//
// Tested by tests/js/remixModel.test.mjs. barStarts must give exactly what
// arrangement.bar_starts gives: tests/fixtures/remix_grid_cases.json holds the
// cases both run.

export const STEM_ORDER = ["vocals", "drums", "bass", "guitar", "piano", "other"];
export const XFADE_SEC = 0.012;
export const DEFAULT_COLOR = "#8391a5";
const FALLBACK_BPM = 120;

const KIND_COLORS = {
  intro: "#2ab8e8",
  verse: "#00c8a0",
  chorus: "#9a4aff",
  bridge: "#ff8a20",
  break: "#e8c840",
  inst: "#00d4d4",
  solo: "#ff4a90",
  outro: "#4a7fff",
  part: "#8391a5",
};

// ─── Bar grid ────────────────────────────────────────────────

const finite = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const intIn = (v, d, lo, hi) => (Number.isInteger(v) ? Math.max(lo, Math.min(hi, v)) : d);
const round6 = (t) => Math.round(t * 1e6) / 1e6;

export function cleanGrid(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const bpb = intIn(r.beats_per_bar, 4, 1, 12);
  return { beats_per_bar: bpb, downbeat: intIn(r.downbeat, 0, 0, bpb - 1) };
}

/**
 * The beats at the song's own pulse (arrangement.regular_beats): a beat closer
 * to the last one kept than 3/4 of the typical gap is dropped (a stretch heard
 * in double time), a gap over 1.5 typical gaps is filled evenly.
 */
export function regularBeats(times) {
  if (times.length < 4) return [...times];
  const gaps = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  gaps.sort((a, b) => a - b);
  const typical = gaps[gaps.length >> 1];
  if (!(typical > 0)) return [...times];
  const out = [times[0]];
  for (const t of times.slice(1)) {
    const gap = t - out[out.length - 1];
    if (gap < 0.75 * typical) continue;
    if (gap > 1.5 * typical) {
      const k = Math.floor(gap / typical + 0.5);
      const base = out[out.length - 1];
      for (let j = 1; j < k; j++) out.push(base + j * (gap / k));
    }
    out.push(t);
  }
  return out;
}

/** The beats every bar is counted from (arrangement.grid_beats). */
export function gridBeats(beats, dur, bpm) {
  let times = (Array.isArray(beats) ? beats : [])
    .map((b) => finite(b, -1))
    .filter((t) => t >= 0 && t < dur)
    .sort((a, b) => a - b);
  if (times.length < 2) {
    let tempo = finite(bpm);
    if (!(tempo >= 20 && tempo <= 400)) tempo = FALLBACK_BPM;
    const step = 60 / tempo;
    times = [];
    for (let i = 0; i * step < dur; i++) times.push(i * step);
  }
  return regularBeats(times);
}

/** Start time of every bar, then the song's end: n + 1 times for n bars. */
export function barStarts(beats, duration, grid, bpm) {
  const { beats_per_bar: bpb, downbeat: down } = cleanGrid(grid);
  const dur = Math.max(0, finite(duration));
  if (dur <= 0) return [0, 0];
  const times = gridBeats(beats, dur, bpm);
  const starts = [0];
  for (let k = 1; ; k++) {
    const idx = down + k * bpb;
    if (idx >= times.length) break;
    const t = round6(times[idx]);
    if (t > starts[starts.length - 1] && t < dur) starts.push(t);
  }
  starts.push(round6(dur));
  return starts;
}

/**
 * barStarts for stems conformed to a steady tempo (arrangement.steady_starts):
 * the same bars, every edge a whole number of bars from the next, so bar 0 can
 * start before the file does and the last bar can end after it.
 */
export function steadyStarts(steady, grid) {
  const { beats_per_bar: bpb, downbeat: down } = cleanGrid(grid);
  const { period, first, beats: count, duration } = steady;
  const lead = first + down;
  const beats = [-((bpb - (lead % bpb)) % bpb)];
  for (let k = 1; down + k * bpb < count; k++) beats.push(lead + k * bpb);
  const last = beats[beats.length - 1];
  beats.push(last + bpb * Math.max(1, Math.ceil((duration / period - last) / bpb - 1e-3)));
  return beats.map((b) => b * period);
}

/** The beats of a song on its bar lines, as clicks: { t, strong }, strong on each bar's first. */
export function beatClicks(times, grid) {
  const { beats_per_bar: bpb, downbeat } = cleanGrid(grid);
  return times.map((t, i) => ({ t, strong: i >= downbeat && (i - downbeat) % bpb === 0 }));
}

/** beatClicks for stems at a steady tempo: every beat from the first bar line to the last. */
export function steadyClicks(steady, grid) {
  const { beats_per_bar: bpb, downbeat } = cleanGrid(grid);
  const { period, first } = steady;
  const starts = steadyStarts(steady, grid);
  const out = [];
  for (let k = Math.round(starts[0] / period); k * period < starts[starts.length - 1] - 1e-6; k++) {
    out.push({ t: k * period, strong: (((k - first - downbeat) % bpb) + bpb) % bpb === 0 });
  }
  return out;
}

/** A song's clicks where they fall in the remix. */
export function remixClicks(lay, clicks) {
  return lay.items.flatMap((it) => clicks
    .filter((c) => c.t >= it.srcStart - 1e-6 && c.t < it.srcEnd - 1e-6)
    .map((c) => ({ t: Math.max(it.at, it.at + c.t - it.srcStart), strong: c.strong })));
}

export const barCount = (starts) => Math.max(1, starts.length - 1);

/** The bar line nearest to time `t`, as a bar index 0..n. */
export function nearestBar(starts, t) {
  let lo = 0;
  let hi = starts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= t) lo = mid;
    else hi = mid;
  }
  return t - starts[lo] <= starts[hi] - t ? lo : hi;
}

/** The bar that time `t` falls in, 0..n-1. */
export function barAt(starts, t) {
  const n = barCount(starts);
  let lo = 0;
  let hi = n;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** A clip's bars cut to the song, as app/core/arrangement.clip_spans does. */
export function clampBars(clip, starts) {
  const n = barCount(starts);
  const a = Math.max(0, Math.min(n - 1, clip.from_bar | 0));
  const b = Math.max(a + 1, Math.min(n, clip.to_bar | 0));
  return [a, b];
}

// ─── Layout: where each clip sits in the remix ───────────────

/**
 * Each clip's place in the remix and in the original song, in seconds:
 * { clip, index, at, len, srcStart, srcEnd, xIn, xOut }. xIn / xOut say whether
 * the join before / after the clip is crossfaded: a join where the next clip
 * carries straight on from this one in the original is not.
 *
 * With a second song (`guest`: { jobId, starts, bpm, nudge }, `nudge` in seconds) each item also has
 * `over`: { srcStart, gridStart, stems, gain, xIn, xOut }, what it plays from that song, or
 * null. Its joins are judged on its own, as remix_render.render does.
 * `loops` is the same for the sound loops under it: { id, srcStart, xIn, xOut }.
 * `blendIn` is how far the join before the clip reaches either side of it, in seconds, or 0
 * for the usual short crossfade.
 */
export function layout(clips, starts, guest = null) {
  const items = [];
  let at = 0;
  clips.forEach((clip, index) => {
    const [a, b] = clampBars(clip, starts);
    const srcStart = starts[a];
    const srcEnd = starts[b];
    items.push({ clip, index, at, len: srcEnd - srcStart, srcStart, srcEnd, fromBar: a, toBar: b, xIn: false, xOut: false, over: overAt(clip, guest), blendIn: 0 });
    at += srcEnd - srcStart;
  });
  for (let i = 0; i + 1 < items.length; i++) {
    const cut = Math.abs(items[i].srcEnd - items[i + 1].srcStart) > 1e-9;
    items[i].xOut = cut;
    items[i + 1].xIn = cut;
    const a = items[i].over;
    const b = items[i + 1].over;
    const overCut = !a || !b || Math.abs(a.srcStart + items[i].len - b.srcStart) > 1e-6;
    if (a) a.xOut = overCut;
    if (b) b.xIn = overCut;
    items[i + 1].blendIn = blendWidth(items[i], items[i + 1]);
  }
  // A loop starts at the first of a run of neighbours that have it, and goes round until the last.
  items.forEach((it, i) => {
    it.loops = (it.clip.loops || []).map((id) => {
      const before = items[i - 1]?.loops.find((l) => l.id === id);
      return {
        id,
        srcStart: before ? before.srcStart + items[i - 1].len : 0,
        xIn: !before,
        xOut: !(items[i + 1]?.clip.loops || []).includes(id),
      };
    });
  });
  return { items, total: at };
}

/** Half the length of the blend from one layout item into the next (remix_render._join_width). */
function blendWidth(a, b) {
  if (!b.clip.blend || a.clip.fade_out || b.clip.fade_in) return 0;
  const bar = b.len / Math.max(1, b.toBar - b.fromBar);
  return Math.min((b.clip.blend * bar) / 2, a.len / 2, b.len / 2);
}

function overAt(clip, guest) {
  const { over } = clip;
  if (!over || !guest || over.job_id !== guest.jobId) return null;
  const bar = Math.max(0, Math.min(barCount(guest.starts) - 1, over.from_bar));
  const gridStart = guest.starts[bar] + (over.skip * 60) / guest.bpm;
  return {
    gridStart, // by its bar lines
    srcStart: gridStart - (guest.nudge || 0), // what is heard there
    stems: over.stems,
    gain: dbToGain(over.gain_db || 0),
    levels: over.levels || {},
    xIn: false,
    xOut: false,
  };
}

/** Where each one-shot sounds in the remix: { id, t, clipId, index }. One trimmed out of its clip doesn't. */
export function remixShots(lay, bpm) {
  if (!bpm) return [];
  return lay.items.flatMap((it) => (it.clip.shots || [])
    .map((s, index) => ({ id: s.id, clipId: it.clip.id, index, off: (s.at * 60) / bpm }))
    .filter((s) => s.off >= 0 && s.off < it.len - 1e-6)
    .map(({ off, ...s }) => ({ ...s, t: it.at + off })));
}

/** The layout item playing at remix time `t` (the last one at the very end). */
export function itemAt(lay, t) {
  const { items } = lay;
  if (!items.length) return null;
  for (const it of items) if (t < it.at + it.len) return it;
  return items[items.length - 1];
}

const dbToGain = (db) => (db <= -60 ? 0 : 10 ** (db / 20));

function sameMutes(a, b) {
  if (a.length !== b.length) return false;
  return a.every((x) => b.includes(x));
}

const sameLevels = (a, b) => STEM_ORDER.every((s) => (a[s] || 0) === (b[s] || 0));

/** Whether the second song plays on unchanged from segment `a` into item `b`. */
function sameOver(a, b) {
  if (!a || !b) return !a && !b;
  return !b.xIn && a.gain === b.gain && sameMutes(a.stems, b.stems) && sameLevels(a.levels, b.levels);
}

/**
 * What the player schedules: the layout with neighbours that join seamlessly
 * (same place in the song, same mutes and level, no fade across the join)
 * merged, so they play from one source with nothing at the join at all.
 * Each segment: { at, len, srcStart, mute: string[], gain, levels, fadeIn, fadeOut, xIn, xOut, over, loops }.
 * Where one blends into the next, that stretch is a segment of its own (blendPieces).
 */
export function segments(lay) {
  const out = [];
  for (const it of lay.items) {
    const barSec = it.len / Math.max(1, it.toBar - it.fromBar);
    const seg = {
      at: it.at,
      len: it.len,
      srcStart: it.srcStart,
      mute: [...(it.clip.mute || [])],
      gain: dbToGain(it.clip.gain_db || 0),
      levels: it.clip.levels || {},
      blendIn: it.blendIn,
      bassSwap: it.clip.bass_swap !== false,
      fadeIn: Math.min(it.len, (it.clip.fade_in || 0) * barSec),
      fadeOut: Math.min(it.len, (it.clip.fade_out || 0) * barSec),
      xIn: it.xIn,
      xOut: it.xOut,
      over: it.over && { ...it.over },
      loops: it.loops.map((l) => ({ ...l })),
    };
    const prev = out[out.length - 1];
    if (prev && !it.xIn && prev.fadeOut === 0 && seg.fadeIn === 0
        && prev.gain === seg.gain && sameMutes(prev.mute, seg.mute) && sameLevels(prev.levels, seg.levels)
        && sameOver(prev.over, seg.over)
        && prev.loops.length === seg.loops.length && seg.loops.every((l) => !l.xIn)) {
      prev.len += seg.len;
      prev.fadeOut = seg.fadeOut;
      prev.xOut = seg.xOut;
      if (prev.over) prev.over.xOut = seg.over.xOut;
      for (const l of prev.loops) l.xOut = seg.loops.find((x) => x.id === l.id).xOut;
      continue;
    }
    out.push(seg);
  }
  return blendPieces(out);
}

/**
 * Cut segments up around their blends: each on its own, then the two together
 * from half the blend before the join to half after, the later one as `with`.
 * A piece knows which part of its clip it is (`part`: { off, len }), for the
 * clip's own fades, and in a blend whether it comes or goes (`ramp`: { dir, off, len }).
 *
 * Where the bass is swapped, the blend is two pieces that meet at the join. `bass`
 * says which song's bass sounds in each: it plays level, and changes over at the join.
 */
function blendPieces(segs) {
  if (!segs.some((s) => s.blendIn)) return segs;
  const cut = (s, from, to, ramp = null) => {
    const first = !ramp && from === 0;
    const last = !ramp && to === s.len;
    return {
      ...s,
      at: s.at + from,
      len: to - from,
      srcStart: s.srcStart + from,
      part: { off: from, len: s.len },
      ramp,
      // Inside the clip the music carries straight on; the clip's own joins are the ramp's to shape.
      xIn: first && s.xIn,
      xOut: last && s.xOut,
      over: s.over && { ...s.over, srcStart: s.over.srcStart + from, xIn: first && s.over.xIn, xOut: last && s.over.xOut, cut: ramp && s.over[ramp.dir === "in" ? "xIn" : "xOut"] },
      loops: s.loops.map((l) => ({ ...l, srcStart: l.srcStart + from, xIn: first && l.xIn, xOut: last && l.xOut, cut: ramp && l[ramp.dir === "in" ? "xIn" : "xOut"] })),
      cut: ramp && s[ramp.dir === "in" ? "xIn" : "xOut"],
    };
  };
  const out = [];
  segs.forEach((s, i) => {
    const next = segs[i + 1];
    const b = next?.blendIn || 0;
    if (s.len - b - s.blendIn > 1e-6) out.push(cut(s, s.blendIn, s.len - b));
    if (!b) return;
    const blend = (from, to, extra, withExtra) => {
      const ramp = (dir) => ({ dir, off: from + b, len: 2 * b });
      out.push({ ...cut(s, s.len + from, s.len + to, ramp("out")), ...extra, with: { ...cut(next, from, to, ramp("in")), ...withExtra } });
    };
    if (next.bassSwap) {
      blend(-b, 0, { bass: true }, { bass: false });
      blend(0, b, { bass: false }, { bass: true });
    } else blend(-b, b);
  });
  return out;
}

// ─── Making clips ────────────────────────────────────────────

let _idSeq = 0;
export function newClipId() {
  _idSeq = (_idSeq + 1) % 1e6;
  return `c${Date.now().toString(36)}${_idSeq.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

export function colorForSection(section) {
  if (section?.color && /^#[0-9a-fA-F]{3,8}$/.test(section.color)) return section.color;
  return KIND_COLORS[String(section?.kind || "").toLowerCase()] || DEFAULT_COLOR;
}

export function makeClip(fields) {
  return {
    id: newClipId(),
    label: "Clip",
    color: DEFAULT_COLOR,
    mute: [],
    gain_db: 0,
    fade_in: 0,
    fade_out: 0,
    levels: {},
    blend: 0,
    bass_swap: true,
    over: null,
    loops: [],
    shots: [],
    ...fields,
  };
}

/** A section of the original song (seconds) as bars, snapped to the nearest bar lines. */
export function sectionBars(section, starts) {
  const n = barCount(starts);
  let a = Math.min(n - 1, nearestBar(starts, section.start));
  let b = Math.min(n, nearestBar(starts, section.end));
  if (b <= a) b = Math.min(n, a + 1);
  if (b <= a) a = b - 1;
  return [a, b];
}

/** Sections as display names: numbered when a kind repeats ("Chorus 2"). */
export function sectionNames(sections) {
  const sorted = [...sections].sort((x, y) => x.start - y.start);
  const counts = {};
  for (const s of sorted) counts[s.name] = (counts[s.name] || 0) + 1;
  const seen = {};
  return sorted.map((s) => {
    seen[s.name] = (seen[s.name] || 0) + 1;
    return { ...s, label: counts[s.name] > 1 ? `${s.name} ${seen[s.name]}` : s.name };
  });
}

/**
 * The song as it is, as clips: one per section, in order, with any stretch no
 * section covers as its own clip, so the remix starts as the whole song. With
 * no sections, 8-bar phrases.
 */
export function clipsFromSections(sections, starts) {
  const n = barCount(starts);
  const named = sectionNames(sections || []);
  const spans = [];
  for (const s of named) {
    const [a, b] = sectionBars(s, starts);
    const prev = spans[spans.length - 1];
    const from = prev ? Math.max(a, prev.b) : a;
    if (b > from) spans.push({ a: from, b, label: s.label, color: colorForSection(s) });
  }
  const clips = [];
  let cursor = 0;
  const gap = (a, b) => clips.push(makeClip({
    label: b - a === 1 ? `Bar ${b}` : `Bars ${a + 1}–${b}`, from_bar: a, to_bar: b,
  }));
  if (!spans.length) {
    for (let a = 0; a < n; a += 8) gap(a, Math.min(n, a + 8));
    return clips;
  }
  for (const s of spans) {
    if (s.a > cursor) gap(cursor, s.a);
    clips.push(makeClip({ label: s.label, color: s.color, from_bar: s.a, to_bar: s.b }));
    cursor = s.b;
  }
  if (cursor < n) gap(cursor, n);
  return clips;
}

/** A song as draggable parts, { label, color, from, to }: its sections, or 8-bar phrases without any. */
export const songParts = (sections, starts) => clipsFromSections(sections, starts)
  .map((c) => ({ label: c.label, color: c.color, from: c.from_bar, to: c.to_bar }));

// ─── Edits (pure) ────────────────────────────────────────────

/** Copies of clips with fresh ids. */
export const cloneClips = (clips) => clips.map((c) => ({ ...c, mute: [...(c.mute || [])], id: newClipId() }));

export function insertClips(clips, index, added) {
  const at = Math.max(0, Math.min(clips.length, index));
  return [...clips.slice(0, at), ...added, ...clips.slice(at)];
}

/** Clips as a remix at `bpm` with the second song `guestId` can play them: one of another song's goes, and what it replaced is back. */
export function fitClips(clips, { bpm, guestId }) {
  const strangers = clips.filter((c) => c.over && c.over.job_id !== guestId).map((c) => c.id);
  const kept = clearOver(clips, strangers);
  return bpm == null ? kept.map((c) => ({ ...c, loops: [], shots: [] })) : kept;
}

export function removeClips(clips, ids) {
  const drop = new Set(ids);
  return clips.filter((c) => !drop.has(c.id));
}

/**
 * Move the clips in `ids` (kept in their current order) so they sit before
 * what is at insertion index `toIndex` of the current list.
 */
export function moveClips(clips, ids, toIndex) {
  const moving = new Set(ids);
  const picked = clips.filter((c) => moving.has(c.id));
  if (!picked.length) return clips;
  const before = clips.slice(0, Math.max(0, Math.min(clips.length, toIndex))).filter((c) => !moving.has(c.id)).length;
  const rest = clips.filter((c) => !moving.has(c.id));
  return [...rest.slice(0, before), ...picked, ...rest.slice(before)];
}

/** Copies of the clips in `ids`, as one block straight after the last of them. */
export function duplicateClips(clips, ids) {
  const want = new Set(ids);
  const picked = clips.filter((c) => want.has(c.id));
  if (!picked.length) return { clips, ids: [] };
  const copies = cloneClips(picked);
  const lastIndex = clips.reduce((m, c, i) => (want.has(c.id) ? i : m), -1);
  return { clips: insertClips(clips, lastIndex + 1, copies), ids: copies.map((c) => c.id) };
}

/**
 * What a clip plays from the second song once its start has moved from bar
 * `from` to bar `to` of the original: the same music at the same moment.
 * `beatsBetween(from, to)` counts the beats between two bars.
 */
export function shiftOver(over, from, to, beatsBetween) {
  if (!over || from === to) return over ?? null;
  return { ...over, skip: Math.round((over.skip + beatsBetween(from, to)) * 1000) / 1000 };
}

/** The one-shots of a clip whose start has moved from bar `from` to bar `to`: where they were in the music. */
export function shiftShots(shots, from, to, beatsBetween) {
  const by = beatsBetween(from, to);
  return (shots || []).map((s) => ({ ...s, at: Math.round((s.at - by) * 1000) / 1000 }));
}

/** Beats between two bars on the bar lines `starts`, at `bpm`. */
export const beatCounter = (starts, bpm) => (from, to) => {
  const at = (bar) => starts[Math.max(0, Math.min(starts.length - 1, bar))];
  return ((at(to) - at(from)) * bpm) / 60;
};

const FOUR_BEAT_BARS = (from, to) => (to - from) * 4;

/** Split clip `id` at source bar `bar` (strictly inside it). */
export function splitClip(clips, id, bar, beatsBetween = FOUR_BEAT_BARS) {
  const i = clips.findIndex((c) => c.id === id);
  if (i < 0) return null;
  const c = clips[i];
  if (!(bar > c.from_bar && bar < c.to_bar)) return null;
  const left = { ...c, mute: [...c.mute], to_bar: bar, fade_out: 0 };
  const right = { ...c, mute: [...c.mute], id: newClipId(), from_bar: bar, fade_in: 0, blend: 0, over: shiftOver(c.over, c.from_bar, bar, beatsBetween) };
  // Each one-shot goes with the half it sounds in.
  const cut = beatsBetween(c.from_bar, bar);
  left.shots = (c.shots || []).filter((s) => s.at < cut);
  right.shots = shiftShots((c.shots || []).filter((s) => s.at >= cut), c.from_bar, bar, beatsBetween);
  left.fade_in = Math.min(left.fade_in, bar - left.from_bar);
  right.fade_out = Math.min(right.fade_out, right.to_bar - bar);
  const next = [...clips];
  next.splice(i, 1, left, right);
  return { clips: next, ids: [left.id, right.id] };
}

/**
 * Split each clip in `ids` at its middle bar. An odd length gives the first
 * half the extra bar. One-bar clips can't be halved and stay as they are.
 * Returns null when none of them could be split.
 */
export function splitClipsInHalf(clips, ids, beatsBetween) {
  let next = clips;
  const out = [];
  let any = false;
  for (const id of ids) {
    const c = next.find((x) => x.id === id);
    if (!c) continue;
    const res = splitClip(next, id, c.from_bar + Math.ceil((c.to_bar - c.from_bar) / 2), beatsBetween);
    if (res) {
      next = res.clips;
      out.push(...res.ids);
      any = true;
    } else {
      out.push(id);
    }
  }
  return any ? { clips: next, ids: out } : null;
}

export function updateClip(clips, id, patch) {
  return clips.map((c) => {
    if (c.id !== id) return c;
    const next = { ...c, ...patch };
    const len = next.to_bar - next.from_bar;
    next.fade_in = Math.max(0, Math.min(len, next.fade_in || 0));
    next.fade_out = Math.max(0, Math.min(len - next.fade_in, next.fade_out || 0));
    return next;
  });
}

/** Move the selected clips one place left (-1) or right (+1) as a block. */
export function nudgeClips(clips, ids, dir) {
  const want = new Set(ids);
  const idx = clips.map((c, i) => (want.has(c.id) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return clips;
  const first = idx[0];
  const last = idx[idx.length - 1];
  if (dir < 0 && first === 0) return clips;
  if (dir > 0 && last === clips.length - 1) return clips;
  return moveClips(clips, ids, dir < 0 ? first - 1 : last + 2);
}

// ─── Remix bars and snapping ─────────────────────────────────

/**
 * The remix's own bar lines: the remix time of every bar line, clip edges
 * included, then the end. Remix bar j runs from times[j] to times[j + 1].
 * `firsts[i]` is the remix bar that layout item i starts on.
 */
export function remixBarLines(lay, starts) {
  const times = [];
  const firsts = [];
  for (const it of lay.items) {
    firsts.push(times.length);
    for (let k = it.fromBar; k < it.toBar; k++) times.push(it.at + starts[k] - it.srcStart);
  }
  times.push(lay.total);
  return { times, firsts };
}

/**
 * The bar lines a pointer snaps to, as sorted bar indices: within each span
 * [a, b) every `snap`-th bar counted from its start, and both its edges. Spans
 * are clips in the remix, or sections in the original, so a 4-bar snap counts
 * phrases from where each one starts.
 */
export function snapLines(spans, snap = 1) {
  const step = Math.max(1, Math.floor(snap) || 1);
  const out = new Set();
  for (const [a, b] of spans) {
    for (let j = a; j < b; j += step) out.add(j);
    out.add(b);
  }
  return [...out].sort((x, y) => x - y);
}

/** The snap line (a bar index from `lines`) nearest time `t`, given each bar's time. */
export function nearestLine(lines, times, t) {
  if (!lines.length) return 0;
  const at = lines.map((j) => times[Math.min(j, times.length - 1)]);
  return lines[nearestBar(at, t)];
}

/**
 * Split the clips so remix bars [ra, rb) are clips of their own, and return
 * the ids of the clips that now make up that range, in order. The cuts land
 * on the remix's bar lines, so nothing moves and nothing is heard differently.
 */
export function splitRange(clips, starts, ra, rb, beatsBetween) {
  let next = clips;
  for (const cut of [ra, rb]) {
    let off = 0;
    for (const c of next) {
      const [a, b] = clampBars(c, starts);
      const len = b - a;
      if (cut > off && cut < off + len) {
        next = splitClip(next, c.id, a + (cut - off), beatsBetween)?.clips ?? next;
        break;
      }
      off += len;
    }
  }
  const ids = [];
  let off = 0;
  for (const c of next) {
    const [a, b] = clampBars(c, starts);
    if (off >= ra && off + (b - a) <= rb) ids.push(c.id);
    off += b - a;
  }
  return { clips: next, ids };
}

/**
 * A trimmed clip edge on the snap: the clip's length is kept a whole number of
 * `snap`s, counted from the edge that stays put. `bar` is where the pointer
 * is; `n` is the number of bars in the song.
 */
export function snapTrim(clip, edge, bar, snap, n) {
  const step = Math.max(1, Math.floor(snap) || 1);
  if (edge === "r") {
    const fixed = clip.from_bar;
    const k = Math.max(1, Math.round((bar - fixed) / step));
    let to = fixed + k * step;
    if (to > n) to = Math.max(fixed + 1, n);
    return { to_bar: to };
  }
  const fixed = clip.to_bar;
  const k = Math.max(1, Math.round((fixed - bar) / step));
  let from = fixed - k * step;
  if (from < 0) from = Math.min(fixed - 1, 0);
  return { from_bar: from };
}

// ─── The second song ─────────────────────────────────────────

/** Stems that make up `part` of a song: "vocals", "instrumental" or "all". */
export function partStems(part, available) {
  if (part === "vocals") return available.filter((s) => s === "vocals");
  if (part === "instrumental") return available.filter((s) => s !== "vocals");
  return [...available];
}

/**
 * Lay `part` of the second song over the clips in `ids`, in place of the same
 * part of the first, starting at its bar `fromBar`. It runs on from clip to
 * clip, so vocals laid over three clips are one unbroken stretch.
 */
export function layOver(clips, ids, { jobId, part, stems, fromBar }, beatsBetween) {
  const want = new Set(ids);
  const mute = partStems(part, STEM_ORDER);
  let skip = 0;
  return clips.map((c) => {
    if (!want.has(c.id)) return c;
    if (isGuestClip(c)) {
      // Already the second song: it stays, and what is laid runs on after it.
      skip = Math.round((skip + beatsBetween(c.from_bar, c.to_bar)) * 1000) / 1000;
      return c;
    }
    // Mutes left by an earlier swap go with it; ones made by hand stay.
    const kept = c.over ? [] : c.mute;
    const over = { job_id: jobId, from_bar: fromBar, skip, stems: partStems(part, stems), gain_db: 0, levels: {} };
    skip = Math.round((skip + beatsBetween(c.from_bar, c.to_bar)) * 1000) / 1000;
    return { ...c, mute: STEM_ORDER.filter((s) => mute.includes(s) || kept.includes(s)), over };
  });
}

/**
 * Whether a clip plays the second song and nothing of the first
 * (arrangement.is_guest_clip): a section brought in from it by guestClips.
 */
export const isGuestClip = (c) => !!c.over && c.over.stems.length > 1 && isSilenced(c);

/** The bars that are sure to be one bar long: the first and last can be longer (steadyStarts). */
function wholeBars(starts) {
  const n = barCount(starts);
  return n >= 3 ? [1, n - 1] : [0, n];
}

/** Which bar of the first song a clip that mutes all of it should name, for `len` bars after bar `after`. */
function carrierStart(starts, len, after) {
  const [lo, hi] = wholeBars(starts);
  return after >= lo && after + len <= hi ? after : lo + Math.max(0, (hi - lo - len) >> 1);
}

/** Whether a clip plays nothing of the first song. */
export const isSilenced = (c) => STEM_ORDER.every((s) => c.mute.includes(s));

/** A loop on its own for `bars` bars (fewer in a very short song), as a clip. See guestClips for `after`. */
export function loopClip(loop, bars, starts, after = 0) {
  const [lo, hi] = wholeBars(starts);
  const len = Math.min(bars, hi - lo);
  const from = carrierStart(starts, len, after);
  return makeClip({ label: loop.name, from_bar: from, to_bar: from + len, mute: [...STEM_ORDER], loops: [loop.id] });
}

/** Put loop `id` under the clips in `ids`, or take it out from under them. */
export const addLoop = (clips, ids, id) => clips.map((c) => (
  ids.includes(c.id) && !(c.loops || []).includes(id) ? { ...c, loops: [...(c.loops || []), id] } : c));
export const removeLoop = (clips, ids, id) => clips.map((c) => (
  ids.includes(c.id) ? { ...c, loops: (c.loops || []).filter((x) => x !== id) } : c));

/** Play sound `id` once, `at` beats into clip `clipId`. */
export const addShot = (clips, clipId, id, at) => clips.map((c) => (
  c.id === clipId ? { ...c, shots: [...(c.shots || []), { id, at }].sort((a, b) => a.at - b.at) } : c));
export const removeShot = (clips, clipId, index) => clips.map((c) => (
  c.id === clipId ? { ...c, shots: (c.shots || []).filter((_, i) => i !== index) } : c));

/** Where loop `id` has become a one-shot: played once at the start of each stretch it went round in. */
export const loopToShots = (clips, id) => clips.map((c, i) => {
  if (!(c.loops || []).includes(id)) return c;
  const loops = c.loops.filter((x) => x !== id);
  const started = (clips[i - 1]?.loops || []).includes(id);
  return { ...c, loops, shots: started ? c.shots || [] : [{ id, at: 0 }, ...(c.shots || [])] };
});

/**
 * Bars [from, to) of the second song as clips of their own. A clip always names
 * bars of the first song, so these name some to set their length, all muted.
 * `after` is the bar the clip before them ends on: where there is room they
 * carry on from it, so unmuting the first song's drums keeps its groove going.
 * One clip, unless the section is longer than the first song.
 * `guestStarts` and `starts` are both songs' steady bar lines at `bpm`.
 */
export function guestClips({ jobId, stems, from, to, label, color }, { starts, guestStarts, bpm, after = 0 }) {
  const beatsBetween = beatCounter(starts, bpm);
  const [lo, hi] = wholeBars(starts);
  let left = Math.max(1, Math.round(beatCounter(guestStarts, bpm)(from, to) / beatsBetween(lo, lo + 1)));
  let at = carrierStart(starts, left, after);
  let skip = 0;
  const out = [];
  while (left > 0) {
    const len = Math.min(left, hi - at);
    out.push(makeClip({
      label, color, from_bar: at, to_bar: at + len, mute: [...STEM_ORDER],
      over: { job_id: jobId, from_bar: from, skip, stems: [...stems], gain_db: 0, levels: {} },
    }));
    skip = Math.round((skip + beatsBetween(at, at + len)) * 1000) / 1000;
    left -= len;
    at = lo;
  }
  return out;
}

/**
 * Take the second song out of the clips in `ids`, and bring back what it
 * replaced. A clip that is all second song replaced nothing, so it goes.
 */
export function clearOver(clips, ids) {
  const want = new Set(ids);
  return clips.filter((c) => !(want.has(c.id) && isGuestClip(c))).map((c) => (want.has(c.id) && c.over ? { ...c, over: null, mute: [] } : c));
}

const PITCH_CLASS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** The major key with the same notes, as a pitch class: A minor and C major are both 0. */
export function keyClass(key, scale) {
  const m = /^([A-G])([#b♯♭]?)/.exec(key || "");
  if (!m) return null;
  const sharp = m[2] === "" ? 0 : "#♯".includes(m[2]) ? 1 : -1;
  const minor = /minor/i.test(scale || "") ? 3 : 0;
  return (PITCH_CLASS[m[1]] + sharp + minor + 12) % 12;
}

/** Semitones (-5..6) that bring the second song into the first one's key, or null if either is unknown. */
export function keyShift(host, guest) {
  const a = keyClass(host?.key, host?.scale);
  const b = keyClass(guest?.key, guest?.scale);
  if (a == null || b == null) return null;
  const up = (a - b + 12) % 12;
  return up > 6 ? up - 12 : up;
}

/**
 * How far to turn the second song up or down, in dB, for it to be as loud as
 * the first, or null if either's loudness (LUFS) is unknown. A swapped vocal
 * then sits over the new instrumental about as it did over its own.
 */
export function loudnessMatch(host, guest) {
  if (!Number.isFinite(host) || !Number.isFinite(guest)) return null;
  return Math.max(-12, Math.min(12, Math.round((host - guest) * 2) / 2));
}

/**
 * How much faster (+) or slower (-) a song at `bpm` plays at `target`, as a
 * fraction, counting half and double time as the same tempo. Null if unknown.
 */
export function tempoChange(bpm, target) {
  if (!(bpm > 0) || !(target > 0)) return null;
  const ratios = [0.5, 1, 2].map((k) => (k * target) / bpm);
  return ratios.reduce((x, y) => (Math.abs(Math.log(y)) < Math.abs(Math.log(x)) ? y : x)) - 1;
}

/** Whether the server can make a change this big (app/pipeline/grid_lock.MAX_STRETCH). */
export const canStretch = (change) => change >= 1 / 1.25 - 1 && change <= 1.25 - 1;

// ─── Undo history ────────────────────────────────────────────

export function createHistory(initial, limit = 200) {
  let past = [];
  let future = [];
  let present = initial;
  return {
    get current() { return present; },
    push(next) {
      if (next === present) return;
      past.push(present);
      if (past.length > limit) past = past.slice(-limit);
      present = next;
      future = [];
    },
    /** Replace the current state without an undo step (a drag in progress). */
    replace(next) { present = next; },
    undo() {
      if (!past.length) return null;
      future.push(present);
      present = past.pop();
      return present;
    },
    redo() {
      if (!future.length) return null;
      past.push(present);
      present = future.pop();
      return present;
    },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
    reset(next) { past = []; future = []; present = next; },
  };
}

// ─── Formatting ──────────────────────────────────────────────

export function fmtTime(sec) {
  const s = Math.max(0, sec || 0);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
}

export function barsLabel(n) {
  return n === 1 ? "1 bar" : `${n} bars`;
}

// ─── After a song's beats are corrected ──────────────────────

const thousandths = (x) => Math.round(x * 1000) / 1000;

/**
 * How many beats at `bpm` one bar of a song takes once it is set to that tempo.
 * A song counted at half the tempo keeps its speed, so its bars take twice as many.
 */
export function barBeats(songBpm, bpm, beatsPerBar) {
  if (!(songBpm > 0) || !(bpm > 0)) return beatsPerBar;
  const off = (k) => Math.abs(Math.log(songBpm / (k * bpm)));
  return beatsPerBar / [0.5, 1, 2].reduce((x, y) => (off(y) < off(x) ? y : x));
}

/** The bar line of `starts` nearest `t`, never the end of the last bar. */
const nearestStart = (starts, t) => Math.min(starts.length - 2, nearestBar(starts, t));

/**
 * Clips made on the bars `from`, on the same music once the bars are `to`. Bars are
 * matched by time. `was` and `now` are the remix's beats in one of each (barBeats).
 */
export function recount(clips, from, to, was = 4, now = 4) {
  const n = to.length - 1;
  const time = (k) => from[Math.min(from.length - 1, k)];
  // How many times as many beats the song has now; a hair either way is not a recount.
  const all = (n * now) / ((from.length - 1) * was);
  const times = Math.abs(all - 1) < 0.03 ? 1 : all;
  const out = [];
  clips.forEach((c, i) => {
    const a = nearestStart(to, time(c.from_bar));
    const b = Math.max(a + 1, nearestBar(to, time(c.to_bar)));
    const bars = (b - a) / Math.max(1, c.to_bar - c.from_bar);
    const shots = (c.shots || []).map((s) => ({ ...s, at: thousandths((s.at * bars * now) / was) }));
    let { over } = c;
    if (over) {
      // What ran on from the clip before still does. The rest is as far into the second song as it was.
      const prev = clips[i - 1];
      const ran = prev?.over && prev.over.from_bar === over.from_bar
        && Math.abs(prev.over.skip + (prev.to_bar - prev.from_bar) * was - over.skip) < 0.01;
      const done = out[i - 1];
      over = { ...over, skip: ran ? thousandths(done.over.skip + (done.to_bar - done.from_bar) * now)
        : times === 1 ? over.skip : Math.round(over.skip * times) };
    }
    out.push({ ...c, from_bar: a, to_bar: b, fade_in: c.fade_in * bars, fade_out: c.fade_out * bars, blend: (c.blend || 0) * bars, shots, over });
  });
  return out;
}

/** The same for what clips play from the second song, whose bars went from `from` to `to`. */
export function recountOver(clips, from, to, now = 4) {
  return clips.map((c) => {
    if (!c.over) return c;
    const t = from[Math.min(from.length - 1, c.over.from_bar)];
    const bar = nearestStart(to, t);
    // An old bar line can fall inside a new bar: that many beats in, then.
    const inside = Math.round(((t - to[bar]) / (to[bar + 1] - to[bar])) * now);
    return { ...c, over: { ...c.over, from_bar: bar, skip: thousandths(c.over.skip + inside) } };
  });
}
