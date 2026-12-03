// static/js/gridLock.js: the browser's half of app/pipeline/grid_lock.py.
//
// The menu must refuse exactly what the server refuses (tests/test_grid_lock.py
// holds the Python side to the same cases), name files the way the server
// does, and the grid editor's half/double must keep bar lines in place.
//
// Run:  node tests/js/grid-lock.test.mjs

import {
  gridBpm, gridPerBeat, lockProblem, suspectBeats, defaultLockBpm, lockLabel,
  halveBeats, doubleBeats,
} from "../../static/js/gridLock.js";

let pass = 0,
  fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};

const steady = (start, step, n) => Array.from({ length: n }, (_, i) => start + i * step);

// Tempo
check("gridBpm reads the median interval", Math.abs(gridBpm(steady(1, 0.5, 20)) - 120) < 1e-9);
check("gridBpm of no grid is NaN", Number.isNaN(gridBpm([])));
check("default lock tempo rounds to a whole BPM", defaultLockBpm(steady(0, 60 / 127.6, 30)) === 128);

// Half / same / double, as grid_per_beat
for (const [song, target, want] of [[120, 120, 1], [120, 128, 1], [240, 120, 2], [64, 128, 0.5], [90, 100, 1]]) {
  check(`gridPerBeat(${song}, ${target}) = ${want}`, gridPerBeat(song, target) === want);
}
for (const target of [80, 170, 0, NaN]) {
  check(`gridPerBeat(120, ${target}) refuses`, gridPerBeat(120, target) === null);
}

// lockProblem
const grid = steady(1, 0.5, 30);
check("a steady grid locks", lockProblem(grid, 120) === null);
check("half time locks too", lockProblem(grid, 60) === null);
check("no grid", lockProblem([], 120)?.kind === "grid");
check("out of range", lockProblem(grid, 20)?.kind === "range");
check("too far", lockProblem(grid, 85)?.kind === "far");
const holed = grid.filter((b) => Math.abs(b - 7) > 0.01 && Math.abs(b - 7.5) > 0.01);
const gap = lockProblem(holed, 120);
check("a hole is a gap, at the beat before it", gap?.kind === "gap" && Math.abs(gap.at - 6.5) < 1e-9, JSON.stringify(gap));

// Suspects: a missing beat flags the long interval, an extra beat both halves.
check("a steady grid has no suspects", suspectBeats(grid).length === 0);
const missing = grid.filter((_, i) => i !== 10);
check("a missing beat is flagged", JSON.stringify(suspectBeats(missing)) === "[9]", JSON.stringify(suspectBeats(missing)));
const extra = [...grid.slice(0, 11), grid[10] + 0.25, ...grid.slice(11)];
check("an extra beat flags both halves", JSON.stringify(suspectBeats(extra)) === "[10,11]", JSON.stringify(suspectBeats(extra)));
const drift = Array.from({ length: 60 }, (_, i) => i * (0.5 + i * 0.0005));
check("gradual drift is not suspect", suspectBeats(drift).length === 0);

// File names, as app/api/stems.py lock_label
check("lockLabel 128", lockLabel(128) === "128bpm");
check("lockLabel 127.5", lockLabel(127.5) === "127_5bpm");
check("lockLabel keeps %g's six digits", lockLabel(127.123456) === "127_123bpm");

// Half / double keep bar lines where they are
{
  const beats = steady(0, 0.25, 16);
  const bars = [{ beat: 1, beats_per_bar: 8 }];
  const h = halveBeats(beats, bars);
  check("halve keeps every other beat from the downbeat's parity", h.beats[0] === 0.25 && h.beats.length === 8);
  check("halve keeps the bar on the same time", h.beats[h.bars[0].beat] === beats[1] && h.bars[0].beats_per_bar === 4);
  const d = doubleBeats(steady(0, 0.5, 8), [{ beat: 2, beats_per_bar: 4 }]);
  check("double adds midpoints", d.beats.length === 15 && d.beats[1] === 0.25);
  check("double keeps the bar on the same time", d.beats[d.bars[0].beat] === 1.0 && d.bars[0].beats_per_bar === 8);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
