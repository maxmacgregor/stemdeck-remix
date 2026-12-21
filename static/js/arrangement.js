// arrangement.js — the structure editor's model: bar lines, the blocks a
// song offers, and the edits made to an arrangement of them.
//
// No DOM here, so node can test it (tests/js/arrangement.test.mjs). The
// dialog that draws it is arranger.js; the render is the server's
// (app/pipeline/arrangement.py), which takes the blocks as {start, end}.

// Bars per block when a song has no sections: a phrase, the unit dance
// music is built and mixed in.
export const PHRASE_BARS = 8;
// Parts per song when it has neither sections nor a beat grid.
export const FALLBACK_PARTS = 8;
// The server refuses anything shorter (MIN_BLOCK_SEC).
export const MIN_BLOCK_SEC = 0.25;
// The server's bound on an arrangement (MAX_BLOCKS).
export const MAX_BLOCKS = 256;

/**
 * The bar lines of a beat grid ({beats, bars} as /api/jobs/{id}/beats gives
 * it), in seconds, ascending. Each bar mark's bar repeats from its beat until
 * the next mark. A grid with beats and no marks (the fallback tracker finds
 * none) counts bars of four from its first beat.
 */
export function barLines(grid) {
  const beats = Array.isArray(grid?.beats) ? grid.beats : [];
  if (!beats.length) return [];
  const marks = (Array.isArray(grid.bars) && grid.bars.length ? grid.bars : [{ beat: 0, beats_per_bar: 4 }])
    .filter((m) => Number.isInteger(m?.beat) && m.beats_per_bar > 0)
    .sort((a, b) => a.beat - b.beat);
  const out = [];
  marks.forEach((mark, k) => {
    const stop = k + 1 < marks.length ? marks[k + 1].beat : beats.length;
    for (let i = mark.beat; i < stop; i += mark.beats_per_bar) out.push(beats[i]);
  });
  return out;
}

/** The bar line nearest `t`, or `t` itself when there are none. */
export function snapToBar(t, lines) {
  let best = t;
  let gap = Infinity;
  for (const line of lines) {
    const d = Math.abs(line - t);
    if (d < gap) {
      gap = d;
      best = line;
    }
  }
  return best;
}

/** How many bar lines lie in [start, end): the length of a block in bars. */
export function barsIn(start, end, lines) {
  return lines.filter((t) => t >= start - 1e-3 && t < end - 1e-3).length;
}

/**
 * The blocks a song offers to arrange, in song order: its sections with
 * their edges moved onto the nearest bar line, or, with no sections,
 * phrases of PHRASE_BARS bars, or, with no beat grid either, FALLBACK_PARTS
 * equal parts. Each is {start, end, name, color, kind?}. A section that
 * snapping shrinks below MIN_BLOCK_SEC is left out.
 *
 * `names` gives the labels the page shows for phrases and parts:
 * { phrase(firstBar, lastBar), part(n) }.
 */
export function sourceBlocks({ sections, grid, duration, names }) {
  const lines = barLines(grid);
  const edges = [0, ...lines.filter((t) => t > 0 && t < duration), duration];
  if (Array.isArray(sections) && sections.length) {
    return sections
      .map((s) => ({
        start: snapToBar(s.start, edges),
        end: snapToBar(s.end, edges),
        name: s.name,
        color: s.color,
        ...(s.kind ? { kind: s.kind } : {}),
      }))
      .filter((b) => b.end - b.start >= MIN_BLOCK_SEC)
      .sort((a, b) => a.start - b.start);
  }
  if (lines.length > PHRASE_BARS) {
    const out = [];
    // Anything before the first bar line (a pickup) leads into the first phrase.
    for (let i = 0; i < lines.length; i += PHRASE_BARS) {
      const start = i === 0 ? 0 : lines[i];
      const end = i + PHRASE_BARS < lines.length ? lines[i + PHRASE_BARS] : duration;
      if (end - start < MIN_BLOCK_SEC) continue;
      const last = Math.min(i + PHRASE_BARS, lines.length);
      out.push({ start, end, name: names.phrase(i + 1, last), color: null });
    }
    return out;
  }
  const size = duration / FALLBACK_PARTS;
  return Array.from({ length: FALLBACK_PARTS }, (_, i) => ({
    start: i * size,
    end: i === FALLBACK_PARTS - 1 ? duration : (i + 1) * size,
    name: names.part(i + 1),
    color: null,
  }));
}

// ─── Edits to an arrangement ──────────────────────────────
// Each returns a new list and leaves the one it was given alone, so the
// dialog can keep the previous list for Undo.

/** `list` with `item` moved from index `from` to index `to`. */
export function moveBlock(list, from, to) {
  if (from === to || from < 0 || from >= list.length) return list.slice();
  const out = list.slice();
  const [item] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, item);
  return out;
}

/** `list` with a copy of the block at `index` right after it. */
export function duplicateBlock(list, index) {
  if (list.length >= MAX_BLOCKS) return list.slice();
  const out = list.slice();
  out.splice(index + 1, 0, { ...list[index], uid: nextUid() });
  return out;
}

/** `list` without the block at `index`. */
export function removeBlock(list, index) {
  return list.filter((_, i) => i !== index);
}

/** `list` with a copy of `block` on the end. */
export function appendBlock(list, block) {
  if (list.length >= MAX_BLOCKS) return list.slice();
  return [...list, { ...block, uid: nextUid() }];
}

/** The length of an arrangement in seconds. */
export function arrangementLength(list) {
  return list.reduce((sum, b) => sum + (b.end - b.start), 0);
}

/** Where each block of an arrangement starts in the edit, in seconds. */
export function blockOffsets(list) {
  const out = [];
  let at = 0;
  for (const b of list) {
    out.push(at);
    at += b.end - b.start;
  }
  return out;
}

/** What the server is sent: only the spans, in order. */
export function toRequestBlocks(list) {
  return list.map((b) => ({ start: round3(b.start), end: round3(b.end) }));
}

/**
 * For the preview, which plays the arrangement by jumping the playhead:
 * given the block playing and the song time, the block that should be
 * playing. `index` stays while `time` is inside its block, moves on once
 * the playhead reaches its end, and is -1 past the last block.
 */
export function previewStep(list, index, time) {
  if (index < 0 || index >= list.length) return -1;
  return time >= list[index].end - 0.01 ? (index + 1 < list.length ? index + 1 : -1) : index;
}

let _uid = 0;
/** A key the dialog tells two copies of one block apart by. */
export function nextUid() {
  _uid += 1;
  return `b${_uid}`;
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}
