// beatFix.js: put a song's beat right without leaving the Arrange screen.
//
// Plays the song as recorded, not matched to anything, with a click on its
// beats, so a wrong count is plain to hear. The count can be halved, doubled,
// tapped or typed (the drums then give the exact beats), slid, and told where
// bar 1 is. Saved, it is the same correction the studio's grid editor makes.

import { attacks, fitBeats, tapTempo } from "./beatAlign.js";
import { barStarts, beatClicks, cleanGrid, gridBeats } from "./remixModel.js";
import { doubleBeats, gridBpm, halveBeats } from "../gridLock.js";
import { createRemixPlayer } from "./remixPlayer.js";

const $ = (id) => document.getElementById(id);
const el = {
  box: $("rxBeat"), title: $("rxBeatTitle"), wave: $("rxBeatWave"), play: $("rxBeatPlay"), bpm: $("rxBeatBpm"),
  half: $("rxBeatHalf"), twice: $("rxBeatTwice"), tap: $("rxBeatTap"), down: $("rxBeatDown"),
  downPrev: $("rxBeatDownPrev"), downNext: $("rxBeatDownNext"), reset: $("rxBeatReset"),
  save: $("rxBeatSave"), cancel: $("rxBeatCancel"), note: $("rxBeatNote"),
};
const TAP_GAP = 2.5; // seconds: a longer wait starts the taps again
const VIEW = 8; // seconds of the waveform on show

let open = null; // the song being worked on

/** Whether the count can go to `bpm`: the range a steady tempo can have. */
const allowed = (bpm) => bpm >= 40 && bpm <= 300;

/**
 * Work on a song: `id`, `song` (as GET /remixes gives it), its `grid`.
 * Resolves to { beats, grid } to save, { reset: true }, or null when cancelled.
 */
export function fixBeat({ id, song, grid, why = "" }) {
  return new Promise((resolve) => {
    const player = createRemixPlayer({ onTime: draw, onEnded: () => showPlaying() });
    open = {
      id, song, player, resolve,
      beats: gridBeats(song.beats, song.duration, song.bpm),
      grid: cleanGrid(grid),
      hits: [], taps: [], changed: false,
    };
    el.title.textContent = song.title || "Untitled";
    el.note.textContent = why || "Loading the song…";
    el.box.showModal();
    for (const field of [el.bpm, el.tap]) field.disabled = true; // until the drums are there to match
    refresh();
    load(why);
  });
}

async function load(why) {
  const mine = open;
  const ok = await mine.player.load(mine.song.stems);
  if (open !== mine) return;
  for (const field of [el.bpm, el.tap]) field.disabled = false;
  if (!ok) { el.note.textContent = "The song's sound could not be loaded."; return; }
  const drums = mine.player.samples("drums");
  if (drums) mine.hits = attacks(drums.data, drums.sampleRate);
  el.note.textContent = why || "Press play. The click should land on the beat, and the high click on the first beat of each bar.";
  mine.player.setClick(true);
  refresh();
}

function close(result) {
  const { player, resolve } = open;
  open = null;
  player.destroy();
  el.box.close();
  resolve(result);
}

/** Show and play the count as it stands. */
function refresh() {
  const { beats, grid, song, player } = open;
  const bpm = gridBpm(beats);
  el.bpm.value = Number.isFinite(bpm) ? String(Math.round(bpm * 10) / 10) : "";
  el.half.disabled = !allowed(bpm / 2);
  el.twice.disabled = !allowed(bpm * 2);
  el.down.textContent = String(grid.downbeat + 1);
  el.save.disabled = !open.changed;
  const seg = { at: 0, len: song.duration, srcStart: 0, mute: [], gain: 1, fadeIn: 0, fadeOut: 0, xIn: false, xOut: false, over: null };
  player.setTimeline([seg], song.duration, { clicks: beatClicks(beats, grid) });
  draw(player.position());
}

/** The drums' hits against the beats, around the playhead. */
function draw(t = 0) {
  if (!open) return;
  const { beats, grid, hits } = open;
  const w = el.wave.clientWidth;
  const h = el.wave.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  el.wave.width = w * dpr;
  el.wave.height = h * dpr;
  const g = el.wave.getContext("2d");
  g.scale(dpr, dpr);
  const from = Math.max(0, t - VIEW / 4);
  const x = (s) => ((s - from) / VIEW) * w;
  const near = (s) => s >= from && s <= from + VIEW;
  g.fillStyle = "rgba(232,236,240,.75)";
  for (const a of hits) if (near(a.t)) g.fillRect(x(a.t), h - a.w * (h - 16), 2, a.w * (h - 16));
  for (const c of beatClicks(beats, grid)) {
    if (!near(c.t)) continue;
    g.fillStyle = c.strong ? "#f4b740" : "rgba(244,183,64,.45)";
    g.fillRect(x(c.t), 0, c.strong ? 2 : 1, h);
  }
  g.fillStyle = "#fff";
  g.fillRect(x(t), 0, 2, h);
}

function showPlaying() {
  if (open) el.play.textContent = open.player.isPlaying() ? "Pause" : "Play";
}

function togglePlay() {
  const { player } = open;
  if (player.isPlaying()) player.pause(); else player.play();
  showPlaying();
}

/** Change the beats, keeping bar 1 where it is in the song. */
function setBeats(beats) {
  if (beats.length < 4) return;
  const { grid } = open;
  const one = open.beats[grid.downbeat] ?? 0;
  const at = beats.reduce((m, t, i) => (Math.abs(t - one) < Math.abs(beats[m] - one) ? i : m), 0);
  open.beats = beats;
  open.grid = { ...grid, downbeat: at % grid.beats_per_bar };
  open.changed = true;
  refresh();
}

/** Count at about `bpm`, on the drums. */
function setBpm(bpm, reach) {
  if (!allowed(bpm)) { el.note.textContent = "Pick a tempo from 40 to 300 BPM."; refresh(); return; }
  setBeats(fitBeats(open.hits, bpm, open.song.duration, { reach, start: open.beats[0] }));
  el.note.textContent = open.hits.length < 16
    ? "This song has no clear drums, so the beats are evenly spaced. Slide them until the click fits."
    : "Matched to the drums. Listen to the start and the end: the click should fit both.";
}

/** Move every beat by `sec`; one that falls off the start comes back at the end of the count. */
function slide(sec) {
  const { beats, grid, song } = open;
  const moved = beats.map((t) => t + sec);
  const lost = moved.filter((t) => t < 0).length;
  open.beats = moved.filter((t) => t >= 0 && t < song.duration);
  const bpb = grid.beats_per_bar;
  open.grid = { ...grid, downbeat: (((grid.downbeat - lost) % bpb) + bpb) % bpb };
  open.changed = true;
  refresh();
}

function tap() {
  const now = performance.now() / 1000;
  const { taps } = open;
  if (taps.length && now - taps[taps.length - 1] > TAP_GAP) taps.length = 0;
  taps.push(now);
  const bpm = tapTempo(taps);
  clearTimeout(open.tapTimer);
  if (!bpm) { el.note.textContent = `Keep tapping on the beat… ${taps.length}`; return; }
  el.note.textContent = `${bpm.toFixed(1)} BPM so far. Stop when it settles.`;
  const mine = open;
  // The fit waits for the last tap, so the click doesn't jump about under them.
  open.tapTimer = setTimeout(() => { if (open === mine) { mine.taps = []; setBpm(bpm, 0.04); } }, 1200);
}

function wire() {
  const moveDown = (d) => {
    const bpb = open.grid.beats_per_bar;
    open.grid = { ...open.grid, downbeat: (open.grid.downbeat + d + bpb) % bpb };
    open.changed = true;
    refresh();
  };
  el.play.addEventListener("click", togglePlay);
  el.half.addEventListener("click", () => setBeats(halveBeats(open.beats, [{ beat: open.grid.downbeat, beats_per_bar: 4 }]).beats));
  el.twice.addEventListener("click", () => setBeats(doubleBeats(open.beats, []).beats));
  el.bpm.addEventListener("change", () => setBpm(Number(el.bpm.value), 0.01));
  el.tap.addEventListener("pointerdown", tap);
  el.tap.addEventListener("click", (e) => { if (e.detail === 0) tap(); }); // from the keyboard
  el.downPrev.addEventListener("click", () => moveDown(-1));
  el.downNext.addEventListener("click", () => moveDown(1));
  el.box.addEventListener("click", (e) => {
    const by = e.target.closest("[data-slide]")?.dataset.slide;
    if (by === "half") slide(30 / gridBpm(open.beats));
    else if (by) slide(Number(by) / 1000);
  });
  el.wave.addEventListener("click", (e) => {
    const t = open.player.position();
    const r = el.wave.getBoundingClientRect();
    open.player.seek(Math.max(0, t - VIEW / 4) + ((e.clientX - r.left) / r.width) * VIEW);
    draw(open.player.position());
  });
  el.box.querySelectorAll("[data-seek]").forEach((b) => b.addEventListener("click", () => {
    open.player.seek(open.song.duration * Number(b.dataset.seek));
    if (!open.player.isPlaying()) togglePlay();
  }));
  el.reset.addEventListener("click", () => close({ reset: true }));
  el.save.addEventListener("click", () => close({ beats: open.beats, grid: open.grid }));
  el.cancel.addEventListener("click", () => close(null));
  el.box.addEventListener("cancel", (e) => { e.preventDefault(); close(null); });
  el.box.addEventListener("keydown", (e) => {
    if (e.target.matches("input")) { if (e.key === "Enter") e.target.blur(); return; }
    if (e.key === " " && e.target !== el.tap) { e.preventDefault(); togglePlay(); }
    if (e.key.toLowerCase() === "t" && !el.tap.disabled) tap();
  });
}
wire();

export const songBars = (song, grid) => barStarts(song.beats, song.duration, grid, song.bpm);
