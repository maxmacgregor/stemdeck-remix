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

/** Start time of every bar, then the song's end: n + 1 times for n bars. */
export function barStarts(beats, duration, grid, bpm) {
  const { beats_per_bar: bpb, downbeat: down } = cleanGrid(grid);
  const dur = Math.max(0, finite(duration));
  if (dur <= 0) return [0, 0];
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
  times = regularBeats(times);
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
 */
export function layout(clips, starts) {
  const items = [];
  let at = 0;
  clips.forEach((clip, index) => {
    const [a, b] = clampBars(clip, starts);
    const srcStart = starts[a];
    const srcEnd = starts[b];
    items.push({ clip, index, at, len: srcEnd - srcStart, srcStart, srcEnd, fromBar: a, toBar: b, xIn: false, xOut: false });
    at += srcEnd - srcStart;
  });
  for (let i = 0; i + 1 < items.length; i++) {
    const cut = Math.abs(items[i].srcEnd - items[i + 1].srcStart) > 1e-9;
    items[i].xOut = cut;
    items[i + 1].xIn = cut;
  }
  return { items, total: at };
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

/**
 * What the player schedules: the layout with neighbours that join seamlessly
 * (same place in the song, same mutes and level, no fade across the join)
 * merged, so they play from one source with nothing at the join at all.
 * Each segment: { at, len, srcStart, mute: string[], gain, fadeIn, fadeOut, xIn, xOut }.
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
      fadeIn: Math.min(it.len, (it.clip.fade_in || 0) * barSec),
      fadeOut: Math.min(it.len, (it.clip.fade_out || 0) * barSec),
      xIn: it.xIn,
      xOut: it.xOut,
    };
    const prev = out[out.length - 1];
    if (prev && !it.xIn && prev.fadeOut === 0 && seg.fadeIn === 0
        && prev.gain === seg.gain && sameMutes(prev.mute, seg.mute)) {
      prev.len += seg.len;
      prev.fadeOut = seg.fadeOut;
      prev.xOut = seg.xOut;
      continue;
    }
    out.push(seg);
  }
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

// ─── Edits (pure) ────────────────────────────────────────────

/** Copies of clips with fresh ids. */
export const cloneClips = (clips) => clips.map((c) => ({ ...c, mute: [...(c.mute || [])], id: newClipId() }));

export function insertClips(clips, index, added) {
  const at = Math.max(0, Math.min(clips.length, index));
  return [...clips.slice(0, at), ...added, ...clips.slice(at)];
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

/** Split clip `id` at source bar `bar` (strictly inside it). */
export function splitClip(clips, id, bar) {
  const i = clips.findIndex((c) => c.id === id);
  if (i < 0) return null;
  const c = clips[i];
  if (!(bar > c.from_bar && bar < c.to_bar)) return null;
  const left = { ...c, mute: [...c.mute], to_bar: bar, fade_out: 0 };
  const right = { ...c, mute: [...c.mute], id: newClipId(), from_bar: bar, fade_in: 0 };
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
export function splitClipsInHalf(clips, ids) {
  let next = clips;
  const out = [];
  let any = false;
  for (const id of ids) {
    const c = next.find((x) => x.id === id);
    if (!c) continue;
    const res = splitClip(next, id, c.from_bar + Math.ceil((c.to_bar - c.from_bar) / 2));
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
export function splitRange(clips, starts, ra, rb) {
  let next = clips;
  for (const cut of [ra, rb]) {
    let off = 0;
    for (const c of next) {
      const [a, b] = clampBars(c, starts);
      const len = b - a;
      if (cut > off && cut < off + len) {
        next = splitClip(next, c.id, a + (cut - off))?.clips ?? next;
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
