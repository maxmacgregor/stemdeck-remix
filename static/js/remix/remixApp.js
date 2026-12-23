// remixApp.js: the arrangement editor (static/remix.html).
//
// The original song sits on top as a palette: its sections, and any run of bars
// picked off its waveform, are dragged down into the arrangement. The
// arrangement is a lane of clip blocks that are moved, copied, cut, pasted,
// duplicated, split and trimmed, always on bar lines. Every edit is an undo step,
// is heard at once (remixPlayer swaps its timeline mid-play), and is saved to the
// server a moment later (PUT /api/jobs/{id}/remixes/{rid}).
//
// The data and the edits are remixModel.js, the sound is remixPlayer.js, the
// second song's panel is secondSong.js; this file is the page.

import {
  STEM_ORDER,
  addLoop,
  addShot,
  barAt,
  barBeats,
  barCount,
  barsLabel,
  barStarts,
  canStretch,
  beatClicks,
  beatCounter,
  clampBars,
  cleanGrid,
  clearOver,
  clipsFromSections,
  cloneClips,
  createHistory,
  duplicateClips,
  fitClips,
  fmtTime,
  gridBeats,
  guestClips,
  insertClips,
  isGuestClip,
  isSilenced,
  itemAt,
  keyShift,
  layout,
  layOver,
  loopClip,
  loopToShots,
  loudnessMatch,
  makeClip,
  moveClips,
  nearestBar,
  nearestLine,
  nudgeClips,
  partStems,
  remixBarLines,
  remixClicks,
  remixShots,
  removeClips,
  removeLoop,
  removeShot,
  segments,
  shiftOver,
  shiftShots,
  snapLines,
  snapTrim,
  songParts,
  splitClip,
  splitClipsInHalf,
  splitRange,
  steadyClicks,
  recount,
  recountOver,
  steadyStarts,
  tempoChange,
  updateClip,
} from "./remixModel.js";
import { hitOffset, nudgeBetween } from "./beatAlign.js";
import { fixBeat, songBars } from "./beatFix.js";
import { createLoopShelf } from "./loopShelf.js";
import { createRemixPlayer, GUEST, LOOP } from "./remixPlayer.js";
import { createSecondSong } from "./secondSong.js";

const STEM_COLORS = {
  vocals: "#ef4444", drums: "#f97316", bass: "#eab308",
  guitar: "#22c55e", piano: "#a855f7", other: "#9ca3af",
};
const STEM_LABELS = { vocals: "Vocals", drums: "Drums", bass: "Bass", guitar: "Guitar", piano: "Piano", other: "Other" };
const ENV_RATE = 100; // envelope points per second
const SAVE_DELAY = 700;
const DRAG_THRESHOLD = 4;
const MIN_PPS = 2;
const MAX_PPS = 400;
const SNAP_KEY = "stemdeck.remix.snap";
const SNAP_SIZES = [1, 2, 4, 8, 16];

const $ = (id) => document.getElementById(id);
const el = {
  title: $("rxTitle"), remixSelect: $("rxRemixSelect"), remixName: $("rxRemixName"),
  newBtn: $("rxNew"), copyBtn: $("rxCopyRemix"), deleteBtn: $("rxDelete"), save: $("rxSave"),
  exportBtn: $("rxExport"), exportMenu: $("rxExportMenu"),
  play: $("rxPlay"), toStart: $("rxToStart"), time: $("rxTime"), total: $("rxTotal"), loop: $("rxLoop"), click: $("rxClick"),
  undo: $("rxUndo"), redo: $("rxRedo"), bpb: $("rxBpb"), downPrev: $("rxDownPrev"), downNext: $("rxDownNext"),
  downbeat: $("rxDownbeat"), bpm: $("rxBpm"), zoomIn: $("rxZoomIn"), zoomOut: $("rxZoomOut"), zoomFit: $("rxZoomFit"),
  steady: $("rxSteady"), steadyBpm: $("rxSteadyBpm"),
  helpBtn: $("rxHelpBtn"), help: $("rxHelp"), snap: $("rxSnap"), range: $("rxRange"), rangeLabel: $("rxRangeLabel"),
  srcSections: $("rxSrcSections"), srcWrap: $("rxSrcWaveWrap"), srcWave: $("rxSrcWave"),
  srcSel: $("rxSrcSel"), srcSelLabel: $("rxSrcSelLabel"), srcPlayhead: $("rxSrcPlayhead"), srcAdd: $("rxSrcAdd"),
  arrMeta: $("rxArrMeta"), reset: $("rxReset"), scroll: $("rxArrScroll"), inner: $("rxArrInner"),
  ruler: $("rxRuler"), loopBand: $("rxLoopBand"), lane: $("rxLane"), caret: $("rxCaret"), playhead: $("rxPlayhead"),
  empty: $("rxEmpty"), inspector: $("rxInspector"), mixer: $("rxMixer"),
  loading: $("rxLoading"), loadingText: $("rxLoadingText"), toast: $("rxToast"), ctx: $("rxCtx"), ghost: $("rxGhost"),
};

const S = {
  jobId: null,
  song: null,
  beats: [],
  remixes: [],
  current: null, // { id, name, mix, guestMix, loopMix } and what undo covers: { clips, grid, bpm, guest }
  history: createHistory(null),
  steady: null, // where the beats are in the stems loaded, when they are at a steady tempo
  hostDeck: null, // which of the song's stems are loaded: "original" or a tempo
  guest: null, // the second song as loaded: { deck, jobId, song, steady, starts, songStarts, envs, envMax }
  loops: [], // the library's sound loops: { id, name, beats, seconds }
  loopDecks: new Map(), // loop id -> { deck, ready }: the tempo, beats and key it is loaded at, and when it is
  guestMissing: null, // why the second song could not be loaded
  songStarts: [0, 0], // bar lines in the original recording, where the sections are
  starts: [0, 0], // bar lines in the stems being played
  lay: { items: [], total: 0 },
  segs: [],
  clicks: [], // the remix's beats: { t, strong }
  shots: [], // the one-shots in it: { t, id, clipId, index }
  clickOn: false,
  rbars: { times: [0], firsts: [] }, // the remix's bar lines (remixBarLines)
  snap: 1, // bars: what the ruler, trims and picked bars snap to
  range: null, // [fromBar, toBar) of the remix, picked on the ruler
  selected: new Set(),
  anchor: null,
  clipboard: [],
  pps: 10,
  fitted: true,
  mode: "remix", // or "source" / "guest" / "loop" while listening to one of them on its own
  remixPos: 0,
  loopOn: false,
  loopHeard: null, // the loop being listened to
  srcSel: null, // [fromBar, toBar]
  envs: null,
  envMax: 1,
  solo: new Set(),
  drag: null,
};

let player = null;
let secondSong = null;
let loopShelf = null;

// ─── Small helpers ───────────────────────────────────────────

/** A hex colour mixed toward white by `amount` (0..1), for a canvas. */
function lighten(hex, amount) {
  let h = String(hex || "").replace("#", "");
  if (h.length === 3 || h.length === 4) h = [...h.slice(0, 3)].map((c) => c + c).join("");
  const n = parseInt(h.slice(0, 6), 16);
  if (!Number.isFinite(n)) return "rgba(232,236,240,.6)";
  const mix = (c) => Math.round(c + (255 - c) * amount);
  return `rgb(${mix((n >> 16) & 255)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

let toastTimer = 0;
function toast(msg, { error = false, ms = 2600 } = {}) {
  el.toast.textContent = msg;
  el.toast.classList.toggle("error", error);
  el.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add("hidden"), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    const why = detail?.detail;
    throw new Error(typeof why === "string" ? why : why ? JSON.stringify(why) : `HTTP ${res.status}`);
  }
  return res.status === 204 ? null : res.json();
}

const songDuration = () => S.song?.duration || player?.bufferDuration() || 0;
const songStems = () => (S.song?.stems || []).map((s) => s.name).filter((n) => STEM_ORDER.includes(n));
const guestStems = () => (S.guest?.steady.stems || []).map((s) => s.name);
const selectedIds = () => S.current.clips.filter((c) => S.selected.has(c.id)).map((c) => c.id);
const clipById = (id) => S.current.clips.find((c) => c.id === id);
const itemById = (id) => S.lay.items.find((it) => it.clip.id === id);

/** Beats between two bars of the original, for keeping the second song in place. */
const beatsBetween = (from, to) => beatCounter(S.starts, S.current.bpm)(from, to);

/** What undo covers. */
const editState = () => {
  const { clips, grid, bpm, guest } = S.current;
  return { clips, grid, bpm, guest };
};

function srcBarsText(a, b) {
  return b - a === 1 ? `Bar ${b}` : `Bars ${a + 1}–${b}`;
}

// ─── State changes ───────────────────────────────────────────

function recompute() {
  const { grid, bpm, guest } = S.current;
  S.songStarts = barStarts(S.beats, songDuration(), grid, S.song?.bpm);
  S.starts = S.steady ? steadyStarts(S.steady, grid) : S.songStarts;
  if (S.guest && guest) {
    const { song, steady } = S.guest;
    S.guest.songStarts = barStarts(song.beats, song.duration, guest.grid, song.bpm);
    S.guest.starts = steadyStarts(steady, guest.grid);
  }
  S.lay = layout(S.current.clips, S.starts, S.guest && { jobId: S.guest.jobId, starts: S.guest.starts, bpm, nudge: nudgeSec() });
  S.shots = remixShots(S.lay, S.steady && bpm);
  S.clicks = remixClicks(S.lay, hostClicks());
  S.segs = segments(S.lay);
  S.rbars = remixBarLines(S.lay, S.starts);
  if (S.range && S.range[1] > S.rbars.times.length - 1) S.range = null;
}

/** Each song's own beats, for the click. */
const hostClicks = () => (S.steady ? steadyClicks(S.steady, S.current.grid)
  : beatClicks(gridBeats(S.beats, songDuration(), S.song?.bpm), S.current.grid));
const nudgeSec = () => (S.current.guest?.nudge_ms || 0) / 1000;

/** Bars of the remix the pointer snaps to: every `snap` bars from each clip's start. */
function arrSnapLines() {
  const { firsts } = S.rbars;
  return snapLines(S.lay.items.map((it, i) => [firsts[i], firsts[i] + it.toBar - it.fromBar]), S.snap);
}

/** Bars of the original the pointer snaps to: every `snap` bars from each section's start. */
function srcSnapLines() {
  return snapLines(clipsFromSections(S.song?.sections, S.songStarts).map((c) => [c.from_bar, c.to_bar]), S.snap);
}

/** Show a state without an undo step (a drag in progress). */
function preview(state) {
  Object.assign(S.current, state);
  const ids = new Set(S.current.clips.map((c) => c.id));
  for (const id of [...S.selected]) if (!ids.has(id)) S.selected.delete(id);
  recompute();
  renderAll();
  pushTimeline();
  loadLoops();
}

/** Make an edit: an undo step, heard at once, saved shortly. */
function commit(patch, { select } = {}) {
  const next = { ...editState(), ...patch };
  S.history.push(next);
  if (select) { S.selected = new Set(select); S.anchor = select[select.length - 1] ?? null; S.range = null; }
  preview(next);
  if (S.fitted && player && !player.isPlaying()) { fitZoom(); renderArrangement(); applyLoop(); }
  scheduleSave();
}

/** Show a state from the undo history, and save it. */
function restore(state) {
  preview(state);
  applyMix(); // the second song's level is part of it
  renderSource();
  renderMixer();
  scheduleSave();
}

async function undo() {
  const prev = S.history.undo();
  if (!prev) { toast("Nothing to undo"); return; }
  if (await loadFor(prev)) restore(prev); else S.history.redo();
}

async function redo() {
  const next = S.history.redo();
  if (!next) return;
  if (await loadFor(next)) restore(next); else S.history.undo();
}

// ─── Which stems are loaded: tempo and second song ───────────

async function loadHost(bpm, say) {
  const deck = bpm ? String(bpm) : "original";
  if (S.hostDeck === deck) return;
  let { stems } = S.song;
  let steady = null;
  if (bpm) {
    say(`Setting the song to ${bpm} BPM…`);
    steady = await api(`/api/jobs/${S.jobId}/steady`, { method: "POST", body: JSON.stringify({ bpm }) });
    ({ stems } = steady);
  }
  const ok = await player.load(stems, (done, all) => say(`Loading stems… ${done} / ${all}`));
  if (!ok) throw new Error("The stems could not be loaded.");
  S.hostDeck = deck;
  S.steady = steady;
  S.envs = null;
  drawEnvelopes("");
}

async function loadGuest(bpm, guest, say) {
  if (!guest) {
    player.unload(GUEST);
    S.guest = null;
    return;
  }
  const deck = [guest.job_id, bpm, guest.semitones].join();
  if (S.guest?.deck === deck) return;
  say("Matching the second song's tempo and key…");
  const base = `/api/jobs/${guest.job_id}`;
  const song = S.guest?.jobId === guest.job_id ? S.guest.song : (await api(`${base}/remixes`)).song;
  const steady = await api(`${base}/steady`, { method: "POST", body: JSON.stringify({ bpm, semitones: guest.semitones }) });
  const ok = await player.load(steady.stems, (done, all) => say(`Loading the second song… ${done} / ${all}`), GUEST);
  if (!ok) throw new Error("Its stems could not be loaded.");
  S.guest = { deck, jobId: guest.job_id, song, steady, starts: [0, 0], songStarts: [0, 0], envs: null, envMax: 1 };
  drawEnvelopes(GUEST);
}

const loopById = (id) => S.loops.find((l) => l.id === id);
const usedLoops = () => [...new Set(S.current.clips.flatMap((c) => [...(c.loops || []), ...(c.shots || []).map((s) => s.id)]))];
/** How far a loop is moved in key in this remix: as chosen, or to the song's key until it is first used. */
const loopShift = (loop) => S.current.loopMix[loop.id]?.semitones ?? (usedLoops().includes(loop.id) ? 0 : keyShift(S.song, loop) ?? 0);
const setLoopMix = (id, patch) => { S.current.loopMix[id] = { gain_db: 0, mute: false, ...S.current.loopMix[id], ...patch }; };

/** Load the loops the remix uses (and `also`) at its tempo. The rest of it plays meanwhile. */
async function loadLoops(also = []) {
  const { bpm } = S.current;
  if (bpm == null) return;
  let fresh = false;
  await Promise.all([...new Set([...usedLoops(), ...also])].map(async (id) => {
    const loop = loopById(id);
    if (!loop) return;
    const semitones = loopShift(loop);
    const deck = `${loop.beats ? bpm : ""}/${loop.beats}/${semitones}`;
    const now = S.loopDecks.get(id);
    if (now?.deck === deck) { await now.ready.catch(() => {}); return; }
    const entry = { deck };
    S.loopDecks.set(id, entry);
    // One at a time for each sound, so the last one asked for is the one that stays.
    entry.ready = Promise.resolve(now?.ready).catch(() => {})
      .then(() => player.loadLoop(id, `/api/loops/${id}/at/${bpm}.flac?semitones=${semitones}`, (loop.beats * 60) / bpm));
    try {
      await entry.ready;
      fresh = true;
    } catch (e) {
      if (S.loopDecks.get(id) !== entry) return;
      S.loopDecks.delete(id);
      player.setStemMix(LOOP + id, { mute: true }); // not at the last tempo's speed
      toast(e.message, { error: true, ms: 7000 });
    }
  }));
  if (!fresh || !S.current) return;
  applyMix();
  if (S.mode === "remix") pushTimeline();
}

/** Run `work` with the page covered and nothing playing. `say` changes what the cover reads. */
async function busy(work) {
  const say = (text) => { el.loadingText.textContent = text; };
  toRemixMode();
  player.pause();
  updatePlayButton();
  el.loading.classList.remove("hidden");
  try {
    return await work(say);
  } finally {
    el.loading.classList.add("hidden");
  }
}

/** Load the stems `state` plays from. On failure says why, puts back what was loaded, and returns false. */
async function loadFor({ bpm, guest }) {
  const now = editState();
  if (bpm === now.bpm && guest?.job_id === now.guest?.job_id && guest?.semitones === now.guest?.semitones) return true;
  const load = (state) => busy(async (say) => {
    await loadHost(state.bpm, say);
    await loadGuest(state.bpm, state.guest, say);
  });
  try {
    await load({ bpm, guest });
    S.guestMissing = null;
    return true;
  } catch (e) {
    toast(e.message, { error: true, ms: 6000 });
    await load(now).catch((err) => console.warn("[remix] could not go back to the last stems:", err));
    return false;
  } finally {
    applyMix();
  }
}

/** An edit that needs other stems first: a tempo, or the second song. */
async function commitDecks(patch) {
  if (!await loadFor({ ...editState(), ...patch })) { renderAll(); return false; }
  commit(patch);
  S.fitted = true;
  fitZoom();
  renderAll();
  renderSource();
  renderMixer();
  return true;
}

/** Peaks for drawing, once the page is usable. */
async function drawEnvelopes(prefix) {
  const deck = () => (prefix === GUEST ? S.guest?.deck : S.hostDeck);
  const wanted = deck();
  const envs = await player.envelopes(ENV_RATE, prefix);
  if (deck() !== wanted || !envs.size) return;
  let max = 0;
  const len = Math.max(...[...envs.values()].map((e) => e.length));
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (const e of envs.values()) sum += e[i] || 0;
    if (sum > max) max = sum;
  }
  if (prefix === GUEST) Object.assign(S.guest, { envs, envMax: max || 1 });
  else { S.envs = envs; S.envMax = max || 1; }
  if (!S.current) return;
  renderSource();
  renderArrangement();
  secondSong.render();
}

function pushTimeline() {
  if (!player) return;
  if (S.mode === "remix") {
    player.setTimeline(S.segs, S.lay.total, { clicks: S.clicks, shots: S.shots });
    applyLoop();
  }
  el.total.textContent = fmtTime(S.lay.total);
}

// ─── Saving ──────────────────────────────────────────────────

let saveTimer = 0;
let saveChain = Promise.resolve();

function setSave(text, error = false) {
  el.save.textContent = text;
  el.save.classList.toggle("error", error);
}

function remixBody(r = S.current) {
  const guest = r.guest && { ...r.guest, mix: r.guestMix };
  return JSON.stringify({ name: r.name, grid: r.grid, clips: r.clips, mix: r.mix, bpm: r.bpm, guest, loop_mix: r.loopMix });
}

function scheduleSave() {
  clearTimeout(saveTimer);
  setSave("Saving…");
  saveTimer = setTimeout(flushSave, SAVE_DELAY);
}

function flushSave({ keepalive = false } = {}) {
  clearTimeout(saveTimer);
  if (!S.current) return saveChain;
  const { id } = S.current;
  const body = remixBody();
  saveChain = saveChain.then(async () => {
    try {
      const res = await fetch(`/api/jobs/${S.jobId}/remixes/${id}`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body, keepalive,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const saved = await res.json();
      const i = S.remixes.findIndex((r) => r.id === id);
      if (i >= 0) S.remixes[i] = saved;
      if (S.current?.id === id && body === remixBody()) setSave("Saved");
    } catch (e) {
      console.warn("[remix] save failed:", e);
      setSave("Not saved", true);
    }
  });
  return saveChain;
}

// ─── Remixes: open, new, copy, delete ────────────────────────

function lastKey() { return `stemdeck.remix.last.${S.jobId}`; }

async function openRemix(remix) {
  const { mix: guestMix, ...guest } = remix.guest || {};
  S.current = {
    id: remix.id,
    name: remix.name,
    grid: cleanGrid(remix.grid),
    clips: remix.clips.map((c) => ({ ...c, mute: [...(c.mute || [])] })),
    mix: structuredClone(remix.mix || {}),
    bpm: remix.bpm ?? null,
    guest: remix.guest ? structuredClone(guest) : null,
    guestMix: structuredClone(guestMix || {}),
    loopMix: structuredClone(remix.loop_mix || {}),
  };
  try { localStorage.setItem(lastKey(), remix.id); } catch { /* private mode */ }
  S.history.reset(editState());
  await openDecks();
  S.selected = new Set();
  S.anchor = null;
  S.srcSel = null;
  S.range = null;
  S.remixPos = 0;
  toRemixMode();
  player?.pause();
  recompute();
  S.fitted = true;
  fitZoom();
  applyMix();
  renderRemixList();
  renderGrid();
  renderSource();
  renderAll();
  renderMixer();
  pushTimeline();
  loadLoops();
  player?.seek(0);
  setSave("");
}

/** Load what the remix just opened plays from. What can't be loaded is said, never dropped from the remix. */
async function openDecks() {
  const { bpm, guest } = S.current;
  S.guestMissing = null;
  await busy(async (say) => {
    try {
      await loadHost(bpm, say);
    } catch (e) {
      if (!bpm) throw e;
      toast(`${e.message}. Playing at the song's own tempo.`, { error: true, ms: 6000 });
      await loadHost(null, say);
      await loadGuest(null, null, say);
      S.guestMissing = guest && "the first song is not at a steady tempo";
      return;
    }
    try {
      await loadGuest(bpm, guest, say);
    } catch (e) {
      S.guestMissing = e.message;
      await loadGuest(null, null, say);
    }
  });
}

function renderRemixList() {
  el.remixSelect.innerHTML = S.remixes
    .map((r) => `<option value="${esc(r.id)}"${r.id === S.current?.id ? " selected" : ""}>${esc(r.id === S.current?.id ? S.current.name : r.name)}</option>`)
    .join("");
  el.remixName.value = S.current?.name || "";
}

function defaultStarts() {
  return barStarts(S.beats, songDuration(), null, S.song?.bpm);
}

async function newRemix({ name, grid, clips, mix, bpm, guest, loop_mix } = {}) {
  if (S.remixes.some((r) => r.id === S.current?.id)) await flushSave();
  const g = cleanGrid(grid ?? S.song.grid);
  const starts = barStarts(S.beats, songDuration(), g, S.song?.bpm);
  const n = S.remixes.length + 1;
  const made = await api(`/api/jobs/${S.jobId}/remixes`, {
    method: "POST",
    body: JSON.stringify({
      name: name || `Remix ${n}`,
      grid: g,
      clips: clips || clipsFromSections(S.song.sections, starts),
      mix: mix || {},
      bpm: bpm ?? null,
      guest: guest ?? null,
      loop_mix: loop_mix || {},
    }),
  });
  S.remixes.push(made);
  await openRemix(made);
  return made;
}

let deleteArmTimer = 0;
async function deleteRemix() {
  const btn = el.deleteBtn;
  if (btn.dataset.armed !== "1") {
    btn.dataset.armed = "1";
    btn.textContent = "Delete?";
    clearTimeout(deleteArmTimer);
    deleteArmTimer = setTimeout(disarmDelete, 3500);
    return;
  }
  disarmDelete();
  clearTimeout(saveTimer);
  const { id, name } = S.current;
  player.pause();
  try {
    await saveChain;
    await api(`/api/jobs/${S.jobId}/remixes/${id}`, { method: "DELETE" });
  } catch (e) {
    toast(`Could not delete: ${e.message}`, { error: true });
    return;
  }
  S.remixes = S.remixes.filter((r) => r.id !== id);
  toast(`Deleted “${name}”`);
  if (S.remixes.length) await openRemix(S.remixes[0]);
  else await newRemix({ name: "Remix 1" });
}

function disarmDelete() {
  clearTimeout(deleteArmTimer);
  delete el.deleteBtn.dataset.armed;
  el.deleteBtn.textContent = "Delete";
}

// ─── Modes: the remix, or auditioning the original ───────────

const listening = () => S.mode !== "remix";

/** The start and length, in its stems' time, of the song being listened to on its own. */
function songView(starts = S.mode === "guest" ? S.guest.starts : S.starts) {
  return { from: starts[0], span: starts[starts.length - 1] - starts[0] };
}

/** Listen to a song on its own: `mode` is "source" (the original) or "guest" (the second song). */
function audition(from, to, mode = "source") {
  if (!player) return;
  if (!listening()) S.remixPos = player.position();
  hideSongPlayheads();
  S.mode = mode;
  const view = songView();
  const seg = { at: 0, len: view.span, srcStart: view.from, mute: [], gain: 1, fadeIn: 0, fadeOut: 0, xIn: false, xOut: false, over: null };
  if (mode === "guest") {
    seg.mute = STEM_ORDER;
    seg.over = { srcStart: view.from - nudgeSec(), stems: STEM_ORDER, gain: 1, xIn: false, xOut: false };
  }
  player.setLoop(null);
  player.setStopAt(to - view.from);
  const own = mode === "guest" ? steadyClicks(S.guest.steady, S.current.guest.grid) : hostClicks();
  const clicks = own.map((c) => ({ ...c, t: c.t - view.from }));
  player.setTimeline([seg], view.span, { keepPosition: false, clicks });
  player.play(from - view.from);
  if (mode === "source") el.srcPlayhead.classList.remove("hidden");
  updatePlayButton();
}

/** Play a loop round and round on its own, at the remix's tempo, until something else is played. */
async function auditionLoop(id) {
  if (S.mode === "loop" && S.loopHeard === id && player.isPlaying()) { togglePlay(); return; }
  if (!await needSteady()) return;
  await loadLoops([id]);
  if (!S.loopDecks.has(id)) return;
  if (!listening()) S.remixPos = player.position();
  hideSongPlayheads();
  S.mode = "loop";
  S.loopHeard = id;
  const { beats } = loopById(id);
  if (!beats) {
    const len = player.samples(LOOP + id).data.length / player.samples(LOOP + id).sampleRate;
    const empty = { at: 0, len, srcStart: 0, mute: STEM_ORDER, gain: 1, fadeIn: 0, fadeOut: 0, xIn: false, xOut: false, over: null };
    player.setLoop(null);
    player.setStopAt(null);
    player.setTimeline([empty], len, { keepPosition: false, shots: [{ t: 0, id }] });
    player.play(0);
    updatePlayButton();
    return;
  }
  const beat = 60 / S.current.bpm;
  const seg = { at: 0, len: beats * beat, srcStart: 0, mute: STEM_ORDER, gain: 1, fadeIn: 0, fadeOut: 0, xIn: false, xOut: false, over: null, loops: [{ id, srcStart: 0, xIn: false, xOut: false }] };
  const clicks = beatClicks(Array.from({ length: beats }, (_, i) => i * beat), S.current.grid);
  player.setStopAt(null);
  player.setTimeline([seg], seg.len, { keepPosition: false, clicks });
  player.setLoop({ start: 0, end: seg.len });
  player.play(0);
  updatePlayButton();
}

/** Loops and one-shots sit on whole beats, so the remix has to be at a steady tempo. */
async function needSteady() {
  return S.current.bpm != null || commitDecks({ bpm: Math.round(songTempo()) });
}

function hideSongPlayheads() {
  el.srcPlayhead.classList.add("hidden");
  secondSong.showPlayhead(null);
}

function toRemixMode() {
  if (!listening() || !player) { S.mode = "remix"; return; }
  player.pause();
  S.mode = "remix";
  player.setStopAt(null);
  player.setTimeline(S.segs, S.lay.total, { keepPosition: false, clicks: S.clicks, shots: S.shots });
  player.seek(Math.min(S.remixPos, S.lay.total));
  applyLoop();
  hideSongPlayheads();
  updatePlayButton();
}

function togglePlay() {
  if (!player) return;
  if (listening()) {
    if (player.isPlaying()) { player.pause(); updatePlayButton(); return; }
    toRemixMode();
  }
  if (player.isPlaying()) player.pause();
  else if (S.lay.total > 0) player.play();
  updatePlayButton();
}

function toggleClick() {
  S.clickOn = !S.clickOn;
  el.click.setAttribute("aria-pressed", String(S.clickOn));
  player?.setClick(S.clickOn);
}

function updatePlayButton() {
  const on = !!player?.isPlaying();
  el.play.classList.toggle("playing", on);
  loopShelf?.showPlaying(on && S.mode === "loop" ? S.loopHeard : null);
  el.play.setAttribute("aria-label", on ? "Pause" : "Play");
}

function seekRemix(t) {
  toRemixMode();
  S.remixPos = Math.max(0, Math.min(S.lay.total, t));
  player?.seek(S.remixPos);
  updatePlayhead(S.remixPos);
}

function onTime(t) {
  if (S.mode === "loop") return;
  if (listening()) {
    const { from, span } = songView();
    if (S.mode === "guest") secondSong.showPlayhead(from + t);
    else el.srcPlayhead.style.left = `${(t / Math.max(1e-6, span)) * 100}%`;
    el.time.textContent = fmtTime(t);
    return;
  }
  S.remixPos = t;
  updatePlayhead(t);
}

function onEnded() {
  if (listening()) {
    S.mode = "remix";
    player.setStopAt(null);
    player.setTimeline(S.segs, S.lay.total, { keepPosition: false, clicks: S.clicks, shots: S.shots });
    player.seek(S.remixPos);
    applyLoop();
    hideSongPlayheads();
  }
  updatePlayButton();
}

let lastPlayingId = null;
function updatePlayhead(t) {
  const x = t * S.pps;
  el.playhead.style.left = `${x}px`;
  el.time.textContent = fmtTime(t);
  // Keep the playhead in view while it plays.
  if (player?.isPlaying()) {
    const sc = el.scroll;
    if (x < sc.scrollLeft || x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = Math.max(0, x - 80);
  }
  const it = player?.isPlaying() ? itemAt(S.lay, t) : null;
  const id = it?.clip.id ?? null;
  if (id !== lastPlayingId) {
    el.lane.querySelector(".rx-clip.playing")?.classList.remove("playing");
    if (id) el.lane.querySelector(`[data-id="${CSS.escape(id)}"]`)?.classList.add("playing");
    lastPlayingId = id;
  }
}

// ─── Loop ────────────────────────────────────────────────────

function loopRange() {
  if (S.range) return { start: S.rbars.times[S.range[0]], end: S.rbars.times[S.range[1]] };
  const items = S.lay.items.filter((it) => S.selected.has(it.clip.id));
  if (!items.length) return S.lay.total > 0 ? { start: 0, end: S.lay.total } : null;
  return { start: Math.min(...items.map((i) => i.at)), end: Math.max(...items.map((i) => i.at + i.len)) };
}

function applyLoop() {
  const range = S.loopOn ? loopRange() : null;
  el.loop.setAttribute("aria-pressed", String(S.loopOn));
  if (range) {
    el.loopBand.classList.remove("hidden");
    el.loopBand.style.left = `${range.start * S.pps}px`;
    el.loopBand.style.width = `${(range.end - range.start) * S.pps}px`;
  } else {
    el.loopBand.classList.add("hidden");
  }
  if (S.mode === "remix") player?.setLoop(range);
}

function toggleLoop() {
  S.loopOn = !S.loopOn;
  toRemixMode();
  applyLoop();
}

// ─── Zoom ────────────────────────────────────────────────────

function fitZoom() {
  const w = el.scroll.clientWidth - 24;
  S.pps = Math.max(MIN_PPS, Math.min(MAX_PPS, w / Math.max(8, S.lay.total || songDuration() || 8)));
  S.fitted = true;
}

function zoom(factor, anchorClientX) {
  const sc = el.scroll;
  const rect = sc.getBoundingClientRect();
  const ax = anchorClientX != null ? anchorClientX - rect.left : sc.clientWidth / 2;
  const t = (sc.scrollLeft + ax) / S.pps;
  S.pps = Math.max(MIN_PPS, Math.min(MAX_PPS, S.pps * factor));
  S.fitted = false;
  renderArrangement();
  applyLoop();
  sc.scrollLeft = Math.max(0, t * S.pps - ax);
  updatePlayhead(player?.position() ?? S.remixPos);
}

// ─── Rendering: arrangement ──────────────────────────────────

function renderAll() {
  renderArrangement();
  renderInspector();
  updateHistoryButtons();
  renderGrid();
  secondSong.render();
  loopShelf.render();
  if (S.mode === "remix") updatePlayhead(player?.position() ?? S.remixPos);
}

function updateHistoryButtons() {
  el.undo.disabled = !S.history.canUndo;
  el.redo.disabled = !S.history.canRedo;
}

function renderArrangement() {
  const { items, total } = S.lay;
  const pps = S.pps;
  const width = Math.max(el.scroll.clientWidth, total * pps + 120);
  el.inner.style.width = `${width}px`;

  // Ruler: a tick on every bar of the remix, numbers often enough to read.
  const totalBars = items.reduce((n, it) => n + (it.toBar - it.fromBar), 0);
  const avgBar = totalBars ? total / totalBars : 2;
  const step = [1, 2, 4, 8, 16, 32, 64].find((s) => s * avgBar * pps >= 38) || 128;
  const ticks = [];
  let n = 0;
  for (const it of items) {
    for (let k = it.fromBar; k < it.toBar; k++) {
      const x = (it.at + S.starts[k] - it.srcStart) * pps;
      const major = n % step === 0;
      const snap = S.snap > 1 && (k - it.fromBar) % S.snap === 0;
      if (major || snap || avgBar * pps >= 6) ticks.push(`<div class="rx-tick${major ? " major" : ""}${snap ? " snap" : ""}" style="left:${x.toFixed(1)}px"></div>`);
      if (major) ticks.push(`<div class="rx-tick-label" style="left:${x.toFixed(1)}px">${n + 1}</div>`);
      n++;
    }
  }
  el.ruler.innerHTML = ticks.join("");
  renderRange();

  // Clips.
  const frag = document.createDocumentFragment();
  for (const it of items) frag.appendChild(clipEl(it));
  el.lane.replaceChildren(frag);
  for (const c of el.lane.querySelectorAll("canvas.rx-clip-wave")) drawClipWave(c);
  lastPlayingId = null;

  el.empty.classList.toggle("hidden", items.length > 0);
  const orig = songDuration();
  el.arrMeta.textContent = items.length
    ? `${items.length} clip${items.length === 1 ? "" : "s"} · ${barsLabel(totalBars)} · ${fmtTime(total)}  (original ${fmtTime(orig)})`
    : "";
  el.total.textContent = fmtTime(total);
  applyLoop();
}

/** What a clip plays from the second song, as a badge: "2: VOCALS". */
function overText(stems) {
  const available = guestStems();
  const same = (part) => partStems(part, available).join() === stems.filter((x) => available.includes(x)).join();
  const what = same("vocals") ? "VOCALS" : same("instrumental") ? "INSTRUMENTAL" : same("all") ? "ALL"
    : stems.map((x) => STEM_LABELS[x].slice(0, 3).toUpperCase()).join(" ");
  return `2: ${what}`;
}

/** Which bars a clip plays, and of which song: "Bars 9–16 of the original". */
function clipBarsText(it) {
  if (!it.over && isSilenced(it.clip)) return barsLabel(it.toBar - it.fromBar);
  if (!it.over || !isGuestClip(it.clip)) return `${srcBarsText(it.fromBar, it.toBar)} of the original`;
  return `${srcBarsText(...guestBars(it))} of ${S.guest.song.title || "the second song"}`;
}

/** The second song's bars [a, b) under a layout item. */
function guestBars(it) {
  const { starts } = S.guest;
  const a = barAt(starts, it.over.gridStart + 1e-6);
  return [a, Math.max(a + 1, barAt(starts, it.over.gridStart + it.len - 1e-6) + 1)];
}

function clipEl(it) {
  const { clip } = it;
  const fromGuest = !!it.over && isGuestClip(clip);
  const [barA, barB] = fromGuest ? guestBars(it) : [it.fromBar, it.toBar];
  const w = Math.max(3, it.len * S.pps - 2);
  const d = document.createElement("div");
  d.className = `rx-clip${S.selected.has(clip.id) ? " selected" : ""}`;
  d.dataset.id = clip.id;
  d.style.cssText = `left:${(it.at * S.pps).toFixed(1)}px;width:${w.toFixed(1)}px;--cc:${clip.color}`;
  d.title = `${clip.label}\n${clipBarsText(it)} · ${fmtTime(it.len)}`;
  const bars = it.toBar - it.fromBar;
  const silenced = isSilenced(clip);
  const loops = (clip.loops || []).map((id) => `<span class="rx-loop-badge" title="Sound loop">${esc(loopById(id)?.name || "Deleted loop")}</span>`).join("");
  const badges = (silenced ? [] : clip.mute || [])
    .map((s) => `<span class="rx-mute-badge" style="--sc:${STEM_COLORS[s]}">${esc((STEM_LABELS[s] || s).slice(0, 3).toUpperCase())}</span>`)
    .join("");
  const over = it.over
    ? `<span class="rx-over-badge" title="From ${esc(S.guest.song.title || "the second song")}">${esc(overText(it.over.stems))}</span>` : "";
  const tweaked = STEM_ORDER.filter((s) => clip.levels?.[s] && !clip.mute.includes(s) && songStems().includes(s))
    .map((s) => `<span class="rx-gain-badge">${STEM_LABELS[s].slice(0, 3)} ${clip.levels[s] > 0 ? "+" : ""}${clip.levels[s]}</span>`).join("");
  const gain = clip.gain_db ? `<span class="rx-gain-badge">${clip.gain_db > 0 ? "+" : ""}${clip.gain_db} dB</span>` : "";
  const barPx = (it.len / Math.max(1, bars)) * S.pps;
  const fades = (clip.fade_in ? `<div class="rx-fade in" style="width:${(clip.fade_in * barPx).toFixed(1)}px"></div>` : "")
    + (clip.fade_out ? `<div class="rx-fade out" style="width:${(clip.fade_out * barPx).toFixed(1)}px"></div>` : "")
    + (it.blendIn ? `<div class="rx-fade in blend" style="width:${(it.blendIn * S.pps).toFixed(1)}px"></div>` : "")
    + (S.lay.items[it.index + 1]?.blendIn ? `<div class="rx-fade out blend" style="width:${(S.lay.items[it.index + 1].blendIn * S.pps).toFixed(1)}px"></div>` : "");
  d.innerHTML = `
    <div class="rx-clip-head"><span class="rx-clip-label">${esc(clip.label)}</span>${w > 90 && (fromGuest || !silenced) ? `<span class="rx-clip-bars">${barA + 1}–${barB}</span>` : ""}</div>
    <canvas class="rx-clip-wave"></canvas>
    ${fades}
    <div class="rx-clip-foot">${over}${loops}${badges}${tweaked}${gain}</div>
    ${S.shots.filter((s) => s.clipId === clip.id).map((s) => {
    const name = esc(loopById(s.id)?.name || "Deleted sound");
    return `<div class="rx-shot" data-shot="${s.index}" style="left:${((s.t - it.at) * S.pps).toFixed(1)}px" title="${name}. Drag to move it.">${name}</div>`;
  }).join("")}
    ${w > 22 ? '<div class="rx-handle l" data-edge="l"></div><div class="rx-handle r" data-edge="r"></div>' : ""}`;
  return d;
}

function drawClipWave(canvas) {
  const id = canvas.parentElement?.dataset.id;
  const it = itemById(id);
  if (!it) return;
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.min(8000, canvas.clientWidth || 0);
  const cssH = canvas.clientHeight || 0;
  if (!cssW || !cssH) return;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const g = canvas.getContext("2d");
  g.scale(dpr, dpr);
  // The bar lines inside the clip, stronger on the snap.
  const barW = (it.len / Math.max(1, it.toBar - it.fromBar)) * S.pps;
  if (barW >= 4) {
    for (let k = it.fromBar + 1; k < it.toBar; k++) {
      const x = Math.round((S.starts[k] - it.srcStart) * S.pps) - 0.5;
      const strong = (k - it.fromBar) % (S.snap > 1 ? S.snap : 4) === 0;
      g.fillStyle = strong ? "rgba(255,255,255,.16)" : "rgba(255,255,255,.06)";
      g.fillRect(x, 0, 1, cssH);
    }
  }
  if (!S.envs) return;
  const muted = new Set(it.clip.mute || []);
  for (const [name, m] of Object.entries(S.current.mix || {})) if (m.mute) muted.add(name);
  const stemGain = (levels, name) => 10 ** ((levels?.[name] || 0) / 20);
  const envs = [...S.envs].filter(([name]) => !muted.has(name)).map(([name, e]) => [e, stemGain(it.clip.levels, name)]);
  const mid = cssH / 2;
  const scale = (cssH / 2 - 3) / S.envMax;
  g.fillStyle = lighten(it.clip.color, 0.35);
  const secPerPx = 1 / S.pps;
  const bar = 2;
  for (let x = 0; x < cssW; x += bar + 1) {
    const t0 = it.srcStart + x * secPerPx;
    const t1 = t0 + (bar + 1) * secPerPx;
    const i0 = Math.floor(t0 * ENV_RATE);
    const i1 = Math.max(i0 + 1, Math.ceil(t1 * ENV_RATE));
    let peak = 0;
    for (let i = i0; i < i1; i++) {
      let sum = 0;
      for (const [e, gain] of envs) sum += (e[i] || 0) * gain;
      if (sum > peak) peak = sum;
    }
    const h = Math.min(mid - 1, Math.max(1, peak * scale));
    g.fillRect(x, mid - h, bar, h * 2);
  }
  if (!it.over || !S.guest?.envs) return;
  // What the second song adds, over the top.
  const level = 10 ** ((S.current.guest.gain_db || 0) / 20);
  const added = it.over.stems.filter((name) => !S.current.guestMix[name]?.mute)
    .map((name) => [S.guest.envs.get(name), stemGain(it.over.levels, name)]).filter(([e]) => e);
  g.fillStyle = "rgba(244,183,64,.8)";
  for (let x = 0; x < cssW; x += bar + 1) {
    const i0 = Math.floor((it.over.srcStart + x * secPerPx) * ENV_RATE);
    const i1 = Math.max(i0 + 1, i0 + Math.ceil((bar + 1) * secPerPx * ENV_RATE));
    let peak = 0;
    for (let i = i0; i < i1; i++) peak = Math.max(peak, added.reduce((sum, [e, gain]) => sum + (e[i] || 0) * gain, 0));
    const h = Math.min(mid - 1, (peak * level * (cssH / 2 - 3)) / S.envMax);
    if (h > 0.5) g.fillRect(x, mid - h, bar, h * 2);
  }
}

// ─── Rendering: the original song ────────────────────────────

function renderSource() {
  const { from, span: d } = songView(S.starts);
  if (!d) return;
  const w = el.srcWrap.clientWidth;
  const parts = songParts(S.song.sections, S.songStarts);
  el.srcSections.innerHTML = parts.map((s, i) => {
    const { from: a, to: b } = s;
    const left = ((S.starts[a] - from) / d) * 100;
    const width = ((S.starts[b] - S.starts[a]) / d) * 100;
    return `<div class="rx-src-chip" data-i="${i}" style="left:${left}%;width:calc(${width}% - 2px);--sc:${s.color}" title="${esc(s.label)} · ${srcBarsText(a, b)}. Drag into the arrangement, click to listen, double-click to add to the end.">${esc(s.label)}</div>`;
  }).join("");
  el.srcSections._parts = parts;

  const c = el.srcWave;
  const dpr = window.devicePixelRatio || 1;
  const h = el.srcWrap.clientHeight;
  c.width = Math.round(w * dpr);
  c.height = Math.round(h * dpr);
  const g = c.getContext("2d");
  g.scale(dpr, dpr);
  // Bar lines, every fourth stronger, numbers where they fit.
  const n = barCount(S.starts);
  const avgPx = w / n;
  const labelStep = [1, 2, 4, 8, 16, 32, 64].find((s) => s * avgPx >= 30) || 128;
  g.font = "10px 'JetBrains Mono', monospace";
  for (let k = 0; k < n; k++) {
    const x = Math.round(((S.starts[k] - from) / d) * w) + 0.5;
    const strong = k % 4 === 0;
    if (!strong && avgPx < 5) continue;
    g.fillStyle = strong ? "rgba(148,163,184,.22)" : "rgba(148,163,184,.08)";
    g.fillRect(x, 0, 1, h);
    if (k % labelStep === 0) {
      g.fillStyle = "rgba(148,163,184,.55)";
      g.fillText(String(k + 1), x + 3, 11);
    }
  }
  // The whole song's waveform.
  if (S.envs) {
    const envs = [...S.envs.values()];
    const mid = h / 2 + 4;
    const scale = (h / 2 - 8) / S.envMax;
    g.fillStyle = "rgba(232,236,240,.55)";
    for (let x = 0; x < w; x += 2) {
      const i0 = Math.floor((from + (x / w) * d) * ENV_RATE);
      const i1 = Math.max(i0 + 1, Math.floor((from + ((x + 2) / w) * d) * ENV_RATE));
      let peak = 0;
      for (let i = i0; i < i1; i++) {
        let sum = 0;
        for (const e of envs) sum += e[i] || 0;
        if (sum > peak) peak = sum;
      }
      const hh = Math.max(0.5, peak * scale);
      g.fillRect(x, mid - hh, 1.5, hh * 2);
    }
  }
  renderSourceSel();
}

function renderSourceSel() {
  const { from, span: d } = songView(S.starts);
  if (!S.srcSel || !d) {
    el.srcSel.classList.add("hidden");
    el.srcAdd.classList.add("hidden");
    return;
  }
  const [a, b] = S.srcSel;
  el.srcSel.classList.remove("hidden");
  el.srcAdd.classList.remove("hidden");
  el.srcSel.style.left = `${((S.starts[a] - from) / d) * 100}%`;
  el.srcSel.style.width = `${((S.starts[b] - S.starts[a]) / d) * 100}%`;
  el.srcSelLabel.textContent = `${srcBarsText(a, b)} · ${barsLabel(b - a)}`;
}

// ─── Rendering: grid controls ────────────────────────────────

function renderGrid() {
  if (!S.current) return;
  const { beats_per_bar: bpb, downbeat } = S.current.grid;
  const opts = new Set([2, 3, 4, 5, 6, 7, bpb]);
  el.bpb.innerHTML = [...opts].sort((a, b) => a - b)
    .map((v) => `<option value="${v}"${v === bpb ? " selected" : ""}>${v}/4</option>`).join("");
  el.downbeat.textContent = String(downbeat + 1);
  el.downbeat.title = `Bar 1 starts on beat ${downbeat + 1} of the beat grid`;
  const { bpm, guest } = S.current;
  el.steady.checked = bpm != null;
  const looped = usedLoops().length > 0;
  el.steady.disabled = !!guest || looped;
  el.steady.title = guest ? "Two songs need a steady tempo to stay in time" : looped ? "Loops need a steady tempo to stay in time" : "";
  el.steadyBpm.classList.toggle("hidden", bpm == null);
  if (bpm != null) el.steadyBpm.value = String(bpm);
}

/** A song's own tempo, unrounded, from its beats: the first song's, or `song`'s. */
function songTempo(song = { beats: S.beats, bpm: S.song?.bpm }) {
  const b = song.beats || [];
  if (b.length > 8) {
    const gaps = [];
    for (let i = 1; i < b.length; i++) gaps.push(b[i] - b[i - 1]);
    gaps.sort((x, y) => x - y);
    const med = gaps[gaps.length >> 1];
    if (med > 0) return 60 / med;
  }
  return song.bpm || 120;
}

const bpmText = () => `${Math.round(songTempo())} BPM`;

async function setTempo(bpm) {
  if (bpm !== S.current.bpm) await commitDecks({ bpm });
}

function setGrid(patch) {
  const grid = cleanGrid({ ...S.current.grid, ...patch });
  S.srcSel = null;
  commit({ grid });
  renderSource();
}

// ─── Rendering: inspector ────────────────────────────────────

function stemToggles(clips) {
  return songStems().map((s) => {
    const muted = clips.filter((c) => c.mute.includes(s)).length;
    const pressed = muted === 0;
    const mixed = muted > 0 && muted < clips.length;
    return `<button type="button" class="rx-stem-toggle${mixed ? " mixed" : ""}" data-stem="${s}" aria-pressed="${pressed}" style="--sc:${STEM_COLORS[s]}" title="${pressed ? "Mute" : "Unmute"} ${STEM_LABELS[s]} in ${clips.length > 1 ? "these clips" : "this clip"}">${STEM_LABELS[s]}</button>`;
  }).join("");
}

/** One clip's stems: each a mute button and its level in the clip. `deck` is "" or "over", the second song. */
function stemLevels(names, isOn, levels, deck = "") {
  return names.map((s) => {
    const on = isOn(s);
    const db = levels?.[s] || 0;
    const song = deck ? "the second song's " : "";
    // A muted stem has no level to set, which leaves the row room for the rest.
    return `<span class="rx-stem-level">
      <button type="button" class="rx-stem-toggle" data-${deck ? "over-" : ""}stem="${s}" aria-pressed="${on}" style="--sc:${STEM_COLORS[s]}" title="${on ? "Mute" : "Play"} ${song}${STEM_LABELS[s]} in this clip">${STEM_LABELS[s]}</button>
      ${on ? `<input type="range" class="rx-range" data-level="${s}" data-deck="${deck}" min="-24" max="6" step="0.5" value="${db}" aria-label="${song}${STEM_LABELS[s]} level in this clip" title="${dbText(db)}. Double-click for 0 dB" />
      <span class="rx-db">${db ? `${db > 0 ? "+" : ""}${db}` : ""}</span>` : ""}</span>`;
  }).join("");
}

const BLENDS = [0, 0.25, 0.5, 1, 2, 4, 8, 16];

/** How long the clip before takes to become this one. */
function blendField(c, it) {
  const before = S.lay.items[it.index - 1];
  const why = !before ? "The first clip has nothing before it to blend with"
    : before.clip.fade_out || c.fade_in ? "Take off the fade at this join to blend here"
      : "How long the clip before takes to become this one, centred on the join";
  const sizes = [...new Set([...BLENDS, c.blend || 0])].sort((a, b) => a - b);
  const text = (n) => (n === 0 ? "None" : n === 0.25 ? "¼ bar" : n === 0.5 ? "½ bar" : barsLabel(n));
  return `<label for="rxBlend" style="min-width:auto" title="${why}">Blend in</label>
    <select id="rxBlend" class="rx-select rx-select-sm" title="${why}"${before && !before.clip.fade_out && !c.fade_in ? "" : " disabled"}>${sizes.map((n) => `<option value="${n}"${n === (c.blend || 0) ? " selected" : ""}>${text(n)}</option>`).join("")}</select>
    ${it.blendIn && [...songStems(), ...guestStems()].includes("bass") ? `<label class="rx-check" title="The two basslines don't play together: one takes over from the other at the join"><input id="rxBassSwap" type="checkbox"${c.bass_swap === false ? "" : " checked"} /> Swap bass</label>` : ""}`;
}

/** The second song's part in one clip. */
function overRow(c, it) {
  const bar = barAt(S.guest.starts, it.over.gridStart + 1e-6) + 1;
  const toggles = stemLevels(guestStems(), (s) => c.over.stems.includes(s), c.over.levels, "over");
  return `<div class="rx-row"><span class="rx-field-label">2nd song</span>${toggles}
    <label for="rxOverBar" style="min-width:auto">from bar</label>
    <input id="rxOverBar" class="rx-input rx-num" type="number" min="1" max="${barCount(S.guest.starts)}" value="${bar}" />
    <span class="rx-stem-level"><label for="rxOverGain">Level</label>
    <input id="rxOverGain" class="rx-range" type="range" min="-24" max="6" step="0.5" value="${c.over.gain_db}" /></span>
    ${isGuestClip(c) ? "" : '<button class="rx-btn rx-sm-text" data-act="unover" type="button">Take out</button>'}</div>`;
}

/** The one-shots in a clip, each with the beat it plays on. */
function shotRow(c) {
  if (!c.shots?.length) return "";
  const shots = c.shots.map((s, i) => `<span class="rx-shot-edit">${esc(loopById(s.id)?.name || "Deleted sound")}
    <label for="rxShot${i}" style="min-width:auto">beat</label>
    <input id="rxShot${i}" data-shot-at="${i}" class="rx-input rx-num" type="number" min="1" step="0.25" value="${s.at + 1}" />
    <button type="button" class="rx-btn rx-sm-text" data-unshot="${i}" title="Take this sound out">✕</button></span>`).join("");
  return `<div class="rx-row"><span class="rx-field-label">Sounds</span>${shots}</div>`;
}

function renderInspector() {
  const was = el.inspector.contains(document.activeElement) && document.activeElement;
  const slider = was?.type === "range" && (was.id ? `#${was.id}` : `[data-level="${was.dataset.level}"][data-deck="${was.dataset.deck}"]`);
  drawInspector();
  // Drawn again under a slider: keep the arrow keys on it.
  if (slider) el.inspector.querySelector(slider)?.focus();
}

function drawInspector() {
  const ids = selectedIds();
  const box = el.inspector;
  if (S.range) {
    const [a, b] = S.range;
    const secs = S.rbars.times[b] - S.rbars.times[a];
    box.innerHTML = `
      <div class="rx-panel-head"><h2>${srcBarsText(a, b)}</h2><span class="rx-hint">of the remix · ${barsLabel(b - a)} · ${fmtTime(secs)}</span></div>
      <div class="rx-insp-body">
        <div class="rx-muted-text">Drag the bars in the lane to move them (hold <kbd>Alt</kbd> to drop a copy), or make them a clip of their own.
          <kbd>Shift</kbd>+<kbd>←</kbd> / <kbd>→</kbd> changes where they end.</div>
        <div class="rx-actions">
          <button class="rx-btn" data-act="rsplit" type="button">Split out <span class="rx-kbd">S</span></button>
          <button class="rx-btn" data-act="dup" type="button">Duplicate <span class="rx-kbd">Ctrl+D</span></button>
          <button class="rx-btn" data-act="copy" type="button">Copy <span class="rx-kbd">Ctrl+C</span></button>
          <button class="rx-btn" data-act="cut" type="button">Cut <span class="rx-kbd">Ctrl+X</span></button>
          <button class="rx-btn" data-act="loop" type="button">Loop <span class="rx-kbd">L</span></button>
          <button class="rx-btn rx-danger" data-act="del" type="button">Remove</button>
          <button class="rx-btn" data-act="rclear" type="button">Clear <span class="rx-kbd">Esc</span></button>
        </div>
      </div>`;
    return;
  }
  if (!ids.length) {
    box.innerHTML = `
      <div class="rx-panel-head"><h2>Clip</h2></div>
      <div class="rx-empty-insp">
        Drag along the ruler to pick bars on the snap, then split them out, duplicate them or drag them somewhere else.
        Select a clip to change it. Drag clips to reorder them, or hold <kbd>Alt</kbd> while dropping to copy.
        Drag a clip's edge to trim it. <kbd>Ctrl</kbd>+<kbd>C</kbd> / <kbd>X</kbd> / <kbd>V</kbd> copy, cut and paste,
        <kbd>Ctrl</kbd>+<kbd>D</kbd> duplicates, <kbd>S</kbd> splits at the playhead, <kbd>Shift</kbd>+<kbd>S</kbd> splits in half, <kbd>Delete</kbd> removes.
        Press <kbd>?</kbd> for every shortcut.
      </div>`;
    return;
  }
  const clips = ids.map(clipById);
  if (clips.length > 1) {
    const items = ids.map(itemById);
    const bars = items.reduce((n, it) => n + it.toBar - it.fromBar, 0);
    const secs = items.reduce((n, it) => n + it.len, 0);
    box.innerHTML = `
      <div class="rx-panel-head"><h2>${clips.length} clips</h2><span class="rx-hint">${barsLabel(bars)} · ${fmtTime(secs)}</span></div>
      <div class="rx-insp-body">
        <div class="rx-row"><span class="rx-field-label">Stems</span>${stemToggles(clips)}</div>
        <div class="rx-actions">
          <button class="rx-btn" data-act="dup" type="button">Duplicate <span class="rx-kbd">Ctrl+D</span></button>
          <button class="rx-btn" data-act="loop" type="button">Loop these</button>
          <button class="rx-btn rx-danger" data-act="del" type="button">Remove</button>
        </div>
      </div>`;
    return;
  }
  const c = clips[0];
  const it = itemById(c.id);
  const n = barCount(S.starts);
  const len = it.toBar - it.fromBar;
  box.innerHTML = `
    <div class="rx-panel-head"><h2>Clip</h2><span class="rx-hint">${esc(clipBarsText(it))} · ${barsLabel(len)} · ${fmtTime(it.len)}</span><span class="rx-spacer"></span>
      <div class="rx-actions">
      <button class="rx-btn" data-act="listen" type="button">▶ Play</button>
      <button class="rx-btn" data-act="split" type="button" title="Split at the playhead">Split <span class="rx-kbd">S</span></button>
      <button class="rx-btn" data-act="half" type="button">Split in half <span class="rx-kbd">Shift+S</span></button>
      <button class="rx-btn" data-act="dup" type="button">Duplicate <span class="rx-kbd">Ctrl+D</span></button>
      <button class="rx-btn" data-act="loop" type="button">Loop it</button>
      <button class="rx-btn rx-danger" data-act="del" type="button">Remove</button>
    </div>
    </div>
    <div class="rx-insp-body">
      <div class="rx-row">
        <label for="rxLabel">Name</label>
        <input id="rxLabel" class="rx-input rx-label-input" type="text" maxlength="64" value="${esc(c.label)}" spellcheck="false" />
        <input id="rxColor" type="color" value="${esc(c.color.length === 7 ? c.color : "#8391a5")}" title="Colour" />
      </div>
      ${it.over && isGuestClip(c) ? "" : `<div class="rx-row">
        <label>Bars</label>
        <input id="rxFrom" class="rx-input rx-num" type="number" min="1" max="${n}" value="${it.fromBar + 1}" />
        <span class="rx-muted-text">to</span>
        <input id="rxTo" class="rx-input rx-num" type="number" min="1" max="${n}" value="${it.toBar}" />
        <span class="rx-muted-text">of ${n} in the original</span>
      </div>`}
      <div class="rx-row"><span class="rx-field-label">Stems</span>${stemLevels(songStems(), (s) => !c.mute.includes(s), c.levels)}</div>
      ${it.over ? overRow(c, it) : ""}
      ${c.loops?.length ? `<div class="rx-row"><span class="rx-field-label">Loops</span>${c.loops.map((id) => `<button type="button" class="rx-btn rx-sm-text" data-unloop="${id}" title="Take this loop out of the clip">${esc(loopById(id)?.name || "Deleted loop")} ✕</button>`).join("")}</div>` : ""}
      ${shotRow(c)}
      <div class="rx-row">
        <label for="rxGain">Level</label>
        <input id="rxGain" class="rx-range" type="range" min="-24" max="6" step="0.5" value="${c.gain_db}" />
        <span class="rx-db" id="rxGainVal">${c.gain_db > 0 ? "+" : ""}${c.gain_db} dB</span>
        <label for="rxFadeIn" style="min-width:auto">Fade in</label>
        <input id="rxFadeIn" class="rx-input rx-num" type="number" min="0" max="${len}" step="0.5" value="${c.fade_in}" />
        <label for="rxFadeOut" style="min-width:auto">Fade out</label>
        <input id="rxFadeOut" class="rx-input rx-num" type="number" min="0" max="${len}" step="0.5" value="${c.fade_out}" />
        <span class="rx-muted-text">bars</span>
        ${blendField(c, it)}
      </div>
    </div>`;
}

/** Set one stem's level within a clip. */
function setLevel(c, { level: stem, deck }, db) {
  const levels = { ...(deck ? c.over : c).levels, [stem]: db };
  commit({ clips: updateClip(S.current.clips, c.id, deck ? { over: { ...c.over, levels } } : { levels }) });
}

function wireInspector() {
  const box = el.inspector;
  box.addEventListener("dblclick", (e) => {
    if (e.target.dataset.level) setLevel(clipById(selectedIds()[0]), e.target.dataset, 0);
  });
  box.addEventListener("click", (e) => {
    const overStem = e.target.closest("[data-over-stem]")?.dataset.overStem;
    if (overStem) {
      const { id, over } = clipById(selectedIds()[0]);
      const on = over.stems.includes(overStem);
      if (on && over.stems.length === 1) { toast("At least one of its stems has to play. To drop the second song, take it out or remove the clip"); return; }
      const stems = STEM_ORDER.filter((x) => (x === overStem ? !on : over.stems.includes(x)));
      commit({ clips: updateClip(S.current.clips, id, { over: { ...over, stems } }) });
      return;
    }
    const unshot = e.target.closest("[data-unshot]")?.dataset.unshot;
    if (unshot) { commit({ clips: removeShot(S.current.clips, selectedIds()[0], Number(unshot)) }); renderMixer(); return; }
    const unloop = e.target.closest("[data-unloop]")?.dataset.unloop;
    if (unloop) { commit({ clips: removeLoop(S.current.clips, selectedIds(), unloop) }); renderMixer(); return; }
    const stem = e.target.closest(".rx-stem-toggle");
    if (stem) {
      const s = stem.dataset.stem;
      const ids = selectedIds();
      const clips = ids.map(clipById);
      const allOn = clips.every((c) => !c.mute.includes(s));
      let next = S.current.clips;
      for (const id of ids) {
        const c = clipById(id);
        const mute = allOn ? [...new Set([...c.mute, s])] : c.mute.filter((x) => x !== s);
        next = updateClip(next, id, { mute: STEM_ORDER.filter((x) => mute.includes(x)) });
      }
      commit({ clips: next });
      return;
    }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    if (act === "dup") duplicateSelection();
    else if (act === "del") deleteSelection();
    else if (act === "rsplit") splitOutRange();
    else if (act === "copy") copySelection();
    else if (act === "cut") cutSelection();
    else if (act === "rclear") setSelection([], null);
    else if (act === "split") splitAtPlayhead();
    else if (act === "half") splitInHalf();
    else if (act === "unover") commit({ clips: clearOver(S.current.clips, selectedIds()) });
    else if (act === "loop") { S.loopOn = true; toRemixMode(); applyLoop(); }
    else if (act === "listen") {
      const it = itemById(selectedIds()[0]);
      if (it) { seekRemix(it.at); if (!player.isPlaying()) togglePlay(); }
    }
  });
  box.addEventListener("change", (e) => {
    const id = selectedIds()[0];
    const c = id && clipById(id);
    if (!c) return;
    const t = e.target;
    const n = barCount(S.starts);
    if (t.dataset.level) setLevel(c, t.dataset, Number(t.value));
    else if (t.id === "rxBlend") {
      t.blur();
      commit({ clips: updateClip(S.current.clips, id, { blend: Number(t.value) }) });
    } else if (t.id === "rxBassSwap") {
      commit({ clips: updateClip(S.current.clips, id, { bass_swap: t.checked }) });
    } else if (t.dataset.shotAt) {
      const at = Math.max(0, (Number(t.value) || 1) - 1);
      const shots = c.shots.map((s, i) => (i === Number(t.dataset.shotAt) ? { ...s, at } : s));
      commit({ clips: updateClip(S.current.clips, id, { shots }) });
    } else if (t.id === "rxLabel") {
      const label = t.value.trim().slice(0, 64) || c.label;
      if (label !== c.label) commit({ clips: updateClip(S.current.clips, id, { label }) });
    } else if (t.id === "rxColor") {
      commit({ clips: updateClip(S.current.clips, id, { color: t.value }) });
    } else if (t.id === "rxFrom" || t.id === "rxTo") {
      let a = Math.round(Number($("rxFrom").value)) - 1;
      let b = Math.round(Number($("rxTo").value));
      if (!Number.isFinite(a) || !Number.isFinite(b)) { renderInspector(); return; }
      a = Math.max(0, Math.min(n - 1, a));
      b = Math.max(a + 1, Math.min(n, b));
      const over = shiftOver(c.over, c.from_bar, a, beatsBetween);
      const shots = shiftShots(c.shots, c.from_bar, a, beatsBetween);
      commit({ clips: updateClip(S.current.clips, id, { from_bar: a, to_bar: b, over, shots }) });
    } else if (t.id === "rxOverBar") {
      const bar = Math.max(1, Math.min(barCount(S.guest.starts), Math.round(Number(t.value)) || 1));
      commit({ clips: updateClip(S.current.clips, id, { over: { ...c.over, from_bar: bar - 1, skip: 0 } }) });
    } else if (t.id === "rxOverGain") {
      commit({ clips: updateClip(S.current.clips, id, { over: { ...c.over, gain_db: Number(t.value) } }) });
    } else if (t.id === "rxGain") {
      commit({ clips: updateClip(S.current.clips, id, { gain_db: Number(t.value) }) });
    } else if (t.id === "rxFadeIn" || t.id === "rxFadeOut") {
      const v = Math.max(0, Number(t.value) || 0);
      commit({ clips: updateClip(S.current.clips, id, t.id === "rxFadeIn" ? { fade_in: v } : { fade_out: v }) });
    }
  });
  box.addEventListener("input", (e) => {
    if (e.target.dataset.level) {
      const v = Number(e.target.value);
      e.target.nextElementSibling.textContent = `${v > 0 ? "+" : ""}${v}`;
    }
    if (e.target.id === "rxGain") {
      const v = Number(e.target.value);
      $("rxGainVal").textContent = `${v > 0 ? "+" : ""}${v} dB`;
    }
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches("input")) e.target.blur();
  });
}

// ─── Mixer ───────────────────────────────────────────────────

/** The mixer's rows: the player's name for each stem, and which mix holds it. */
function mixRows() {
  const row = (prefix, mix) => (stem) => ({ stem, name: prefix + stem, mix, label: STEM_LABELS[stem], color: STEM_COLORS[stem] });
  const loop = (id) => ({ stem: id, name: LOOP + id, mix: S.current.loopMix, label: esc(loopById(id)?.name || "Deleted loop"), color: "var(--accent)" });
  return [
    ...songStems().map(row("", S.current.mix)),
    ...guestStems().map(row(GUEST, S.current.guestMix)),
    ...usedLoops().map(loop),
  ];
}

function applyMix() {
  if (!player || !S.current) return;
  for (const { stem, name, mix } of mixRows()) {
    const m = mix[stem] || {};
    const whole = name.startsWith(GUEST) ? S.current.guest?.gain_db || 0 : 0;
    player.setStemMix(name, { gainDb: (m.gain_db || 0) + whole, mute: !!m.mute });
  }
  // A soloed stem that is gone would leave everything else silent.
  const here = new Set(mixRows().map((r) => r.name));
  for (const name of S.solo) if (!here.has(name)) S.solo.delete(name);
  player.setSolo(S.solo);
}

const dbText = (db) => `${db > 0 ? "+" : ""}${db} dB`;

function renderMixer() {
  const rowHtml = ({ stem, name, mix, label, color }) => {
    const m = mix[stem] || {};
    const db = m.gain_db || 0;
    return `<div class="rx-mix-row" data-name="${name}" style="--sc:${color}">
      <span class="rx-mix-name" title="${label}">${label}</span>
      <button type="button" class="rx-ms m" aria-pressed="${!!m.mute}" title="Mute ${label} in the whole remix">M</button>
      <button type="button" class="rx-ms s" aria-pressed="${S.solo.has(name)}" title="Solo ${label} (only while listening, not saved)">S</button>
      <input type="range" min="-24" max="6" step="0.5" value="${db}" aria-label="${label} level" />
      <span class="rx-db">${db > 0 ? "+" : ""}${db} dB</span>
    </div>`;
  };
  const rows = mixRows();
  const own = rows.filter((r) => !/^[bl]:/.test(r.name));
  const loops = rows.filter((r) => r.name.startsWith(LOOP));
  const guest = rows.filter((r) => r.name.startsWith(GUEST));
  el.mixer.innerHTML = own.map(rowHtml).join("")
    + (guest.length ? `<div class="rx-mix-deck"><span>Second song</span>
      <button type="button" class="rx-btn rx-sm-text" id="rxMatchLevel" title="Make the second song as loud as the first">Match loudness</button></div>
      <div class="rx-mix-row" data-whole style="--sc:var(--accent)">
        <span class="rx-mix-name" title="The whole second song">All of it</span><span></span><span></span>
        <input type="range" min="-12" max="12" step="0.5" value="${S.current.guest.gain_db || 0}" aria-label="Second song level" />
        <span class="rx-db">${dbText(S.current.guest.gain_db || 0)}</span>
      </div>${guest.map(rowHtml).join("")}` : "")
    + (loops.length ? `<div class="rx-mix-deck">Loops and sounds</div>${loops.map(rowHtml).join("")}` : "");
}

function wireMixer() {
  const rowOf = (e) => {
    const div = e.target.closest(".rx-mix-row");
    const row = div && mixRows().find((r) => r.name === div.dataset.name);
    return row && { ...row, div, now: { gain_db: 0, mute: false, ...(row.mix[row.stem] || {}) } };
  };
  const setWhole = (gain_db) => { if (gain_db !== (S.current.guest.gain_db || 0)) commit({ guest: { ...S.current.guest, gain_db } }); applyMix(); renderMixer(); };
  el.mixer.addEventListener("change", (e) => {
    if (e.target.closest("[data-whole]")) setWhole(Number(e.target.value));
  });
  el.mixer.addEventListener("click", (e) => {
    if (e.target.id === "rxMatchLevel") {
      const db = loudnessMatch(S.steady?.lufs, S.guest?.steady.lufs);
      if (db == null) { toast("One of the songs is too quiet to measure. Set the level by ear."); return; }
      setWhole(db);
      toast(db ? `The second song is ${db > 0 ? "up" : "down"} ${Math.abs(db)} dB, as loud as the first` : "The two songs are already as loud as each other");
      return;
    }
    const row = rowOf(e);
    const btn = e.target.closest(".rx-ms");
    if (!row || !btn) return;
    if (btn.classList.contains("m")) {
      row.mix[row.stem] = { ...row.now, mute: !row.now.mute };
      scheduleSave();
      renderArrangement();
    } else if (S.solo.has(row.name)) S.solo.delete(row.name);
    else S.solo.add(row.name);
    applyMix();
    renderMixer();
  });
  el.mixer.addEventListener("input", (e) => {
    if (e.target.closest("[data-whole]")) {
      // Heard as it is dragged; an edit, with its undo step, when it is let go.
      const db = Number(e.target.value);
      e.target.nextElementSibling.textContent = dbText(db);
      for (const { stem, name, mix } of mixRows()) {
        if (name.startsWith(GUEST)) player.setStemMix(name, { gainDb: (mix[stem]?.gain_db || 0) + db, mute: !!mix[stem]?.mute });
      }
      return;
    }
    const row = rowOf(e);
    if (!row || e.target.type !== "range") return;
    const v = Number(e.target.value);
    row.mix[row.stem] = { ...row.now, gain_db: v };
    row.div.querySelector(".rx-db").textContent = `${v > 0 ? "+" : ""}${v} dB`;
    applyMix();
    scheduleSave();
  });
  el.mixer.addEventListener("dblclick", (e) => {
    const row = rowOf(e);
    if (!row || e.target.type !== "range") return;
    row.mix[row.stem] = { ...row.now, gain_db: 0 };
    applyMix();
    renderMixer();
    scheduleSave();
  });
}

// ─── Selection ───────────────────────────────────────────────

function setSelection(ids, anchor) {
  S.selected = new Set(ids);
  if (anchor !== undefined) S.anchor = anchor;
  S.range = null;
  renderRange();
  for (const d of el.lane.children) d.classList.toggle("selected", S.selected.has(d.dataset.id));
  renderInspector();
  applyLoop();
}

// ─── Bar selection: a run of the remix's bars, on the snap ───

/** Select remix bars [a, b), in place of any clips. */
function setRange(range) {
  S.range = range;
  S.selected = new Set();
  for (const d of el.lane.children) d.classList.remove("selected");
  renderRange();
  renderInspector();
  applyLoop();
}

function renderRange() {
  const r = S.range;
  if (!r) { el.range.classList.add("hidden"); return; }
  const { times } = S.rbars;
  const x0 = times[r[0]] * S.pps;
  const x1 = times[r[1]] * S.pps;
  el.range.classList.remove("hidden");
  el.range.style.left = `${x0.toFixed(1)}px`;
  el.range.style.width = `${Math.max(2, x1 - x0).toFixed(1)}px`;
  el.rangeLabel.textContent = `${srcBarsText(r[0], r[1])} · ${barsLabel(r[1] - r[0])}`;
}

/** Whether remix time `t` falls inside the selected bars. */
function inRange(t) {
  if (!S.range) return false;
  const { times } = S.rbars;
  return t >= times[S.range[0]] && t < times[S.range[1]];
}

/** The arrangement with the selected bars cut out of their neighbours, and those clips' ids. */
function rangeSplit() {
  return splitRange(S.current.clips, S.starts, S.range[0], S.range[1], beatsBetween);
}

/** Make the selected bars clips of their own (S), and select them. */
function splitOutRange() {
  const [a, b] = S.range;
  const out = rangeSplit();
  if (out.clips !== S.current.clips) commit({ clips: out.clips }, { select: out.ids });
  else setSelection(out.ids, out.ids[out.ids.length - 1]);
  toast(`${srcBarsText(a, b)} split out: drag to move, Ctrl+D to duplicate`, { ms: 2200 });
}

/**
 * Pick bars by dragging along the ruler (or Shift-dragging over the clips),
 * snapped to the snap lines. A press that never moves runs `onClick` instead,
 * or puts the playhead on the nearest snap line.
 */
function startRangeSelect(e, { onClick } = {}) {
  const { times } = S.rbars;
  if (times.length < 2) return;
  const lines = arrSnapLines();
  const tAt = (ev) => Math.max(0, Math.min(S.lay.total, laneX(ev.clientX) / S.pps));
  const j0 = nearestLine(lines, times, tAt(e));
  let moved = false;
  let last = e;
  let scrollRaf = 0;
  const pick = (ev) => {
    const t = tAt(ev);
    const j1 = nearestLine(lines, times, t);
    let a = Math.min(j0, j1);
    let b = Math.max(j0, j1);
    if (a === b) {
      // At least one snap step, toward the pointer.
      const i = lines.indexOf(a);
      if (t >= times[a] && i + 1 < lines.length) b = lines[i + 1];
      else if (i > 0) a = lines[i - 1];
      else if (i + 1 < lines.length) b = lines[i + 1];
    }
    if (b > a && (S.range?.[0] !== a || S.range?.[1] !== b)) setRange([a, b]);
  };
  const autoscroll = () => {
    const r = el.scroll.getBoundingClientRect();
    const edge = 40;
    if (last.clientX < r.left + edge) el.scroll.scrollLeft -= (r.left + edge - last.clientX) / 3;
    else if (last.clientX > r.right - edge) el.scroll.scrollLeft += (last.clientX - (r.right - edge)) / 3;
    pick(last);
    scrollRaf = requestAnimationFrame(autoscroll);
  };
  const move = (ev) => {
    last = ev;
    if (!moved && Math.abs(ev.clientX - e.clientX) < DRAG_THRESHOLD) return;
    if (!moved) { moved = true; scrollRaf = requestAnimationFrame(autoscroll); }
    pick(ev);
  };
  const up = (ev) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    cancelAnimationFrame(scrollRaf);
    if (moved) return;
    if (onClick) onClick(ev);
    else seekRemix(times[j0]);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** Grow or shrink the selected bars by one snap step at their end (Shift+←/→). */
function extendRange(dir) {
  const lines = arrSnapLines();
  const [a, b] = S.range;
  const i = lines.indexOf(b);
  const next = i < 0 ? b + dir : lines[i + dir];
  if (next == null || next <= a) return;
  setRange([a, next]);
}

/** Drag the selected bars to a new place in the arrangement: one undo step, split and move together. */
function dragRange(ev) {
  const before = S.history.current;
  const range = S.range;
  const out = rangeSplit();
  S.selected = new Set(out.ids);
  S.range = null;
  preview({ clips: out.clips, grid: S.current.grid });
  const revert = () => {
    preview(before);
    setRange(range);
  };
  beginDrop(ev, {
    label: srcBarsText(range[0], range[1]),
    sub: barsLabel(range[1] - range[0]),
    color: clipById(out.ids[0])?.color,
    lifted: out.ids,
    canCopy: true,
    onCancel: revert,
    onDrop: (index, copy) => {
      if (copy) {
        const copies = cloneClips(out.ids.map(clipById));
        commit({ clips: insertClips(S.current.clips, index, copies) }, { select: copies.map((c) => c.id) });
        return;
      }
      const next = moveClips(S.current.clips, out.ids, index);
      if (next.map((c) => c.id).join() === S.current.clips.map((c) => c.id).join()) revert();
      else commit({ clips: next }, { select: out.ids });
    },
  });
}

function clickSelect(id, e) {
  const clips = S.current.clips;
  if (e.shiftKey && S.anchor && clipById(S.anchor)) {
    const a = clips.findIndex((c) => c.id === S.anchor);
    const b = clips.findIndex((c) => c.id === id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    setSelection(clips.slice(lo, hi + 1).map((c) => c.id));
  } else if (e.ctrlKey || e.metaKey) {
    const next = new Set(S.selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelection([...next], id);
  } else {
    setSelection([id], id);
  }
}

function selectStep(dir, extend) {
  const clips = S.current.clips;
  if (!clips.length) return;
  const ids = selectedIds();
  let i;
  if (!ids.length) i = dir > 0 ? 0 : clips.length - 1;
  else {
    const edge = clips.findIndex((c) => c.id === (dir > 0 ? ids[ids.length - 1] : ids[0]));
    i = Math.max(0, Math.min(clips.length - 1, edge + dir));
  }
  const id = clips[i].id;
  if (extend) setSelection([...new Set([...ids, id])]);
  else setSelection([id], id);
  const it = itemById(id);
  if (it) {
    const sc = el.scroll;
    const x = it.at * S.pps;
    if (x < sc.scrollLeft || x + it.len * S.pps > sc.scrollLeft + sc.clientWidth) sc.scrollLeft = Math.max(0, x - 40);
  }
}

// ─── Edits ───────────────────────────────────────────────────

function deleteSelection() {
  if (S.range) {
    const out = rangeSplit();
    commit({ clips: removeClips(out.clips, out.ids) }, { select: [] });
    return;
  }
  const ids = selectedIds();
  if (!ids.length) return;
  commit({ clips: removeClips(S.current.clips, ids) }, { select: [] });
}

function duplicateSelection() {
  if (S.range) {
    const split = rangeSplit();
    const out = duplicateClips(split.clips, split.ids);
    commit({ clips: out.clips }, { select: out.ids });
    return;
  }
  const ids = selectedIds();
  if (!ids.length) { toast("Select a clip to duplicate"); return; }
  const out = duplicateClips(S.current.clips, ids);
  commit({ clips: out.clips }, { select: out.ids });
}

const copyOf = (c) => ({ ...c, mute: [...c.mute] });

function copySelection() {
  if (S.range) {
    const out = rangeSplit();
    S.clipboard = out.ids.map((id) => copyOf(out.clips.find((c) => c.id === id)));
    toast(`Copied ${srcBarsText(S.range[0], S.range[1]).toLowerCase()}`, { ms: 1400 });
    return true;
  }
  const ids = selectedIds();
  if (!ids.length) return false;
  S.clipboard = ids.map(clipById).map(copyOf);
  toast(`Copied ${ids.length} clip${ids.length === 1 ? "" : "s"}`, { ms: 1400 });
  return true;
}

function cutSelection() {
  if (S.range) {
    const out = rangeSplit();
    S.clipboard = out.ids.map((id) => copyOf(out.clips.find((c) => c.id === id)));
    commit({ clips: removeClips(out.clips, out.ids) }, { select: [] });
    toast("Cut: paste with Ctrl+V", { ms: 1800 });
    return;
  }
  const ids = selectedIds();
  if (!ids.length) return;
  S.clipboard = ids.map(clipById).map(copyOf);
  commit({ clips: removeClips(S.current.clips, ids) }, { select: [] });
  toast(`Cut ${ids.length} clip${ids.length === 1 ? "" : "s"}: paste with Ctrl+V`, { ms: 1800 });
}

/** Where a paste goes: after the selection, else at the clip edge nearest the playhead. */
function pasteIndex() {
  const clips = S.current.clips;
  const ids = selectedIds();
  if (ids.length) return clips.findIndex((c) => c.id === ids[ids.length - 1]) + 1;
  const it = itemAt(S.lay, S.remixPos);
  if (!it) return clips.length;
  return S.remixPos - it.at < it.len / 2 ? it.index : it.index + 1;
}

function paste() {
  if (!S.clipboard.length) { toast("Nothing to paste: copy or cut a clip first"); return; }
  const copies = cloneClips(fitClips(S.clipboard, { bpm: S.current.bpm, guestId: S.current.guest?.job_id }));
  if (!copies.length) { toast("Those clips play a second song this remix doesn't have"); return; }
  if (S.range) {
    // After the selected bars: cut there first, so the paste lands on that bar line.
    const out = splitRange(S.current.clips, S.starts, 0, S.range[1], beatsBetween);
    commit({ clips: insertClips(out.clips, out.ids.length, copies) }, { select: copies.map((c) => c.id) });
    return;
  }
  commit({ clips: insertClips(S.current.clips, pasteIndex(), copies) }, { select: copies.map((c) => c.id) });
}

function splitAt(id, remixT) {
  const it = itemById(id);
  if (!it) return false;
  const bar = nearestBar(S.starts, it.srcStart + (remixT - it.at));
  const out = splitClip(S.current.clips, id, bar, beatsBetween);
  if (!out) return false;
  commit({ clips: out.clips }, { select: [out.ids[1]] });
  return true;
}

function splitInHalf(ids = selectedIds()) {
  if (!ids.length) { toast("Select a clip to split it in half"); return; }
  const out = splitClipsInHalf(S.current.clips, ids, beatsBetween);
  if (!out) { toast("A one-bar clip can't be split in half"); return; }
  commit({ clips: out.clips }, { select: out.ids });
}

function splitAtPlayhead() {
  const t = S.mode === "remix" ? (player?.position() ?? S.remixPos) : S.remixPos;
  const it = itemAt(S.lay, t);
  if (!it || !splitAt(it.clip.id, t)) toast("Put the playhead inside a clip, at least a bar from its edges, to split it");
}

function nudge(dir) {
  const ids = selectedIds();
  if (!ids.length) return;
  const next = nudgeClips(S.current.clips, ids, dir);
  if (next !== S.current.clips) commit({ clips: next });
}

function appendClips(clips) {
  commit({ clips: [...S.current.clips, ...clips] }, { select: clips.map((c) => c.id) });
  requestAnimationFrame(() => { el.scroll.scrollLeft = el.scroll.scrollWidth; });
}

// ─── Dragging into or within the arrangement ─────────────────

function laneX(clientX) {
  return clientX - el.inner.getBoundingClientRect().left;
}

/** Insertion index for a pointer over the lane, and the caret's x. */
function dropIndex(clientX, ignore = new Set()) {
  const x = laneX(clientX);
  for (const it of S.lay.items) {
    if (ignore.has(it.clip.id)) continue;
    if (x < (it.at + it.len / 2) * S.pps) return { index: it.index, x: it.at * S.pps };
  }
  return { index: S.lay.items.length, x: S.lay.total * S.pps };
}

/** The clip at a pointer over the lane, by id. */
const clipUnder = (clientX) => S.lay.items.find((it) => laneX(clientX) >= it.at * S.pps && laneX(clientX) < (it.at + it.len) * S.pps)?.clip.id;

/** The beat nearest a pointer over the lane: { clipId, at (beats into the clip), x }, or null off the clips. */
function beatUnder(clientX) {
  const it = itemById(clipUnder(clientX));
  return it ? beatNear(it, laneX(clientX) / S.pps) : null;
}

function beatNear(it, t) {
  const beat = 60 / (S.current.bpm ?? songTempo());
  const last = Math.max(0, Math.round(it.len / beat) - 1);
  const at = Math.max(0, Math.min(last, Math.round((t - it.at) / beat)));
  return { clipId: it.clip.id, at, x: (it.at + at * beat) * S.pps };
}

function markDropClip(id) {
  for (const d of el.lane.children) d.classList.toggle("drop-on", d.dataset.id === id);
}

function overArrangement(e) {
  const r = el.scroll.getBoundingClientRect();
  return e.clientX >= r.left - 20 && e.clientX <= r.right + 20 && e.clientY >= r.top - 30 && e.clientY <= r.bottom + 30;
}

/**
 * Follow the pointer with a ghost and a caret until it is released.
 * `onDrop(index, copy)` runs for a release over the arrangement; with `onto` it
 * gets the id of the clip under the pointer instead of a place between two, and
 * with `onBeat` the beat nearest it (beatUnder).
 */
function beginDrop(e, { label, sub, color, lifted = [], canCopy = false, onto = false, onBeat = false, onDrop, onCancel }) {
  const lift = new Set(lifted);
  for (const d of el.lane.children) if (lift.has(d.dataset.id)) d.classList.add("lifted");
  el.ghost.innerHTML = `${esc(label)} <small>${esc(sub)}</small>`;
  el.ghost.style.setProperty("--cc", color || "var(--accent)");
  el.ghost.classList.remove("hidden");
  let last = e;
  let scrollRaf = 0;

  const place = (ev) => {
    last = ev;
    el.ghost.style.left = `${ev.clientX}px`;
    el.ghost.style.top = `${ev.clientY}px`;
    el.ghost.classList.toggle("copy", canCopy && ev.altKey);
    const over = overArrangement(ev);
    el.scroll.classList.toggle("drop-target", over);
    if (onto) markDropClip(over ? clipUnder(ev.clientX) : null);
    else if (over && (!onBeat || beatUnder(ev.clientX))) {
      const { x } = (onBeat ? beatUnder : dropIndex)(ev.clientX);
      el.caret.style.left = `${x}px`;
      el.caret.classList.remove("hidden");
    } else {
      el.caret.classList.add("hidden");
    }
  };
  const autoscroll = () => {
    const r = el.scroll.getBoundingClientRect();
    if (overArrangement(last)) {
      const edge = 50;
      if (last.clientX < r.left + edge) el.scroll.scrollLeft -= (r.left + edge - last.clientX) / 3;
      else if (last.clientX > r.right - edge) el.scroll.scrollLeft += (last.clientX - (r.right - edge)) / 3;
      place(last);
    }
    scrollRaf = requestAnimationFrame(autoscroll);
  };
  const end = (ev, cancelled) => {
    window.removeEventListener("pointermove", place);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("keydown", key, true);
    cancelAnimationFrame(scrollRaf);
    el.ghost.classList.add("hidden");
    el.caret.classList.add("hidden");
    el.scroll.classList.remove("drop-target");
    for (const d of el.lane.querySelectorAll(".lifted")) d.classList.remove("lifted");
    S.drag = null;
    if (onto) {
      markDropClip(null);
      const id = !cancelled && overArrangement(ev) && clipUnder(ev.clientX);
      if (id) onDrop(id);
    } else if (onBeat) {
      const beat = !cancelled && overArrangement(ev) && beatUnder(ev.clientX);
      if (beat) onDrop(beat);
    } else if (!cancelled && overArrangement(ev)) onDrop(dropIndex(ev.clientX).index, canCopy && ev.altKey);
    else onCancel?.();
  };
  const up = (ev) => end(ev, false);
  const key = (ev) => {
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); end(last, true); }
    else if (ev.key === "Alt") place(last);
  };
  window.addEventListener("pointermove", place);
  window.addEventListener("pointerup", up);
  window.addEventListener("keydown", key, true);
  S.drag = { end };
  place(e);
  scrollRaf = requestAnimationFrame(autoscroll);
}

/** A press that becomes a drag once it moves, or a click if it does not. */
function pressOrDrag(e, { onDrag, onClick }) {
  const x0 = e.clientX;
  const y0 = e.clientY;
  const move = (ev) => {
    if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_THRESHOLD) return;
    cleanup();
    onDrag(ev);
  };
  const up = (ev) => { cleanup(); onClick?.(ev); };
  const cleanup = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// ─── Lane interactions ───────────────────────────────────────

function wireLane() {
  el.lane.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    hideCtx();
    const clipDiv = e.target.closest(".rx-clip");
    if (e.target.closest(".rx-rename")) return;
    // Shift+drag anywhere in the lane picks bars, as on the ruler.
    if (e.shiftKey && !e.target.closest(".rx-handle")) {
      e.preventDefault();
      const id = clipDiv?.dataset.id;
      startRangeSelect(e, { onClick: (ev) => (id ? clickSelect(id, ev) : null) });
      return;
    }
    if (!clipDiv) {
      if (!e.ctrlKey && !e.metaKey) setSelection([], null);
      return;
    }
    // Pressing a clip must still end an edit in the inspector, which would
    // otherwise be rebuilt under the field and lose what was typed.
    if (document.activeElement?.matches?.("input, select, textarea")) document.activeElement.blur();
    e.preventDefault();
    const id = clipDiv.dataset.id;
    const shotDiv = e.target.closest(".rx-shot");
    if (shotDiv) {
      const index = Number(shotDiv.dataset.shot);
      const shot = clipById(id).shots[index];
      pressOrDrag(e, {
        onClick: (ev) => clickSelect(id, ev),
        onDrag: (ev) => beginDrop(ev, {
          label: loopById(shot.id)?.name || "Sound",
          sub: "drop on a beat",
          onBeat: true,
          onDrop: ({ clipId, at }) => commit({ clips: addShot(removeShot(S.current.clips, id, index), clipId, shot.id, at) }, { select: [clipId] }),
        }),
      });
      return;
    }
    const handle = e.target.closest(".rx-handle");
    if (handle) { startTrim(e, id, handle.dataset.edge); return; }
    if (inRange(laneX(e.clientX) / S.pps)) {
      pressOrDrag(e, { onClick: (ev) => clickSelect(id, ev), onDrag: dragRange });
      return;
    }
    pressOrDrag(e, {
      onClick: (ev) => clickSelect(id, ev),
      onDrag: (ev) => {
        if (!S.selected.has(id)) setSelection([id], id);
        const ids = selectedIds();
        const items = ids.map(itemById);
        const bars = items.reduce((n, it) => n + it.toBar - it.fromBar, 0);
        const first = clipById(ids[0]);
        beginDrop(ev, {
          label: ids.length > 1 ? `${ids.length} clips` : first.label,
          sub: barsLabel(bars),
          color: first.color,
          lifted: ids,
          canCopy: true,
          onDrop: (index, copy) => {
            if (copy) {
              const copies = cloneClips(ids.map(clipById));
              commit({ clips: insertClips(S.current.clips, index, copies) }, { select: copies.map((c) => c.id) });
            } else {
              const next = moveClips(S.current.clips, ids, index);
              if (next.map((c) => c.id).join() !== S.current.clips.map((c) => c.id).join()) commit({ clips: next }, { select: ids });
            }
          },
        });
      },
    });
  });

  el.lane.addEventListener("dblclick", (e) => {
    const clipDiv = e.target.closest(".rx-clip");
    if (!clipDiv || e.target.closest(".rx-handle")) return;
    startRename(clipDiv.dataset.id);
  });

  el.lane.addEventListener("contextmenu", (e) => {
    const clipDiv = e.target.closest(".rx-clip");
    if (!clipDiv) return;
    e.preventDefault();
    const id = clipDiv.dataset.id;
    const t = laneX(e.clientX) / S.pps;
    if (!inRange(t) && !S.selected.has(id)) setSelection([id], id);
    showCtx(e, id, t);
  });

  // The ruler: click to put the playhead on the snap, drag to pick bars.
  el.ruler.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    hideCtx();
    startRangeSelect(e);
  });

  el.scroll.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX);
    } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scroll.scrollLeft += e.deltaY;
    }
  }, { passive: false });
}

function startTrim(e, id, edge) {
  const it = itemById(id);
  if (!it) return;
  const before = S.history.current;
  const n = barCount(S.starts);
  const leftPx = it.at * S.pps;
  const rightPx = (it.at + it.len) * S.pps;
  const { srcStart, srcEnd } = it;
  let changed = false;
  el.ghost.classList.remove("hidden");
  el.ghost.style.setProperty("--cc", it.clip.color);

  const move = (ev) => {
    const x = laneX(ev.clientX);
    const c = clipById(id);
    const t = edge === "r" ? srcStart + (x - leftPx) / S.pps : srcEnd - (rightPx - x) / S.pps;
    const patch = snapTrim(c, edge, nearestBar(S.starts, t), S.snap, n);
    if (patch.from_bar != null) {
      patch.over = shiftOver(c.over, c.from_bar, patch.from_bar, beatsBetween);
      patch.shots = shiftShots(c.shots, c.from_bar, patch.from_bar, beatsBetween);
    }
    const next = { ...c, ...patch };
    el.ghost.innerHTML = `${esc(srcBarsText(next.from_bar, next.to_bar))} <small>${barsLabel(next.to_bar - next.from_bar)}</small>`;
    el.ghost.style.left = `${ev.clientX + 24}px`;
    el.ghost.style.top = `${ev.clientY - 30}px`;
    if (next.from_bar === c.from_bar && next.to_bar === c.to_bar) return;
    changed = true;
    preview({ clips: updateClip(S.current.clips, id, patch), grid: S.current.grid });
    el.lane.querySelector(`[data-id="${CSS.escape(id)}"]`)?.classList.add("trimming");
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    el.ghost.classList.add("hidden");
    if (!changed) { setSelection([id], id); return; }
    const final = { clips: S.current.clips, grid: S.current.grid };
    S.history.replace(before);
    commit(final, { select: [id] });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  move(e);
}

function startRename(id) {
  const d = el.lane.querySelector(`[data-id="${CSS.escape(id)}"] .rx-clip-label`);
  const c = clipById(id);
  if (!d || !c) return;
  const input = document.createElement("input");
  input.className = "rx-rename";
  input.value = c.label;
  input.maxLength = 64;
  d.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const label = input.value.trim();
    if (keep && label && label !== c.label) commit({ clips: updateClip(S.current.clips, id, { label }) });
    else renderArrangement();
  };
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") finish(true);
    if (ev.key === "Escape") finish(false);
  });
  input.addEventListener("pointerdown", (ev) => ev.stopPropagation());
}

// ─── Context menu ────────────────────────────────────────────

function showCtx(e, id, remixT) {
  const n = selectedIds().length;
  const many = n > 1;
  const items = S.range ? [
    ["play", "Play from here", ""],
    ["rsplit", "Split out these bars", "S"],
    "-",
    ["dup", "Duplicate", "Ctrl+D"],
    ["copy", "Copy", "Ctrl+C"],
    ["cut", "Cut", "Ctrl+X"],
    ["paste", "Paste after", "Ctrl+V", !S.clipboard.length],
    "-",
    ["loop", "Loop these bars", "L"],
    ["del", "Remove", "Del"],
  ] : [
    ["play", "Play from here", ""],
    ["split", "Split here", "S"],
    ["half", many ? `Split ${n} clips in half` : "Split in half", "Shift+S"],
    "-",
    ["dup", many ? `Duplicate ${n} clips` : "Duplicate", "Ctrl+D"],
    ["copy", "Copy", "Ctrl+C"],
    ["cut", "Cut", "Ctrl+X"],
    ["paste", "Paste after", "Ctrl+V", !S.clipboard.length],
    "-",
    ["rename", "Rename", "", many],
    ["loop", many ? "Loop these" : "Loop this clip", "L"],
    ["del", many ? `Remove ${n} clips` : "Remove", "Del"],
  ];
  el.ctx.innerHTML = `<div class="rx-menu" role="menu">${items.map((i) => (i === "-"
    ? "<hr>"
    : `<button type="button" role="menuitem" data-act="${i[0]}"${i[3] ? " disabled" : ""}>${i[1]}<span class="rx-kbd">${i[2]}</span></button>`)).join("")}</div>`;
  el.ctx.classList.remove("hidden");
  const r = el.ctx.getBoundingClientRect();
  el.ctx.style.left = `${Math.min(e.clientX, window.innerWidth - r.width - 8)}px`;
  el.ctx.style.top = `${Math.min(e.clientY, window.innerHeight - r.height - 8)}px`;
  el.ctx.onclick = (ev) => {
    const act = ev.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    hideCtx();
    if (act === "play") { seekRemix(remixT); if (!player.isPlaying()) togglePlay(); }
    else if (act === "rsplit") splitOutRange();
    else if (act === "split") { if (!splitAt(id, remixT)) toast("Split at least a bar from the clip's edges"); }
    else if (act === "half") splitInHalf();
    else if (act === "dup") duplicateSelection();
    else if (act === "copy") copySelection();
    else if (act === "cut") cutSelection();
    else if (act === "paste") paste();
    else if (act === "rename") startRename(id);
    else if (act === "loop") { S.loopOn = true; toRemixMode(); applyLoop(); }
    else if (act === "del") deleteSelection();
  };
}

function hideCtx() {
  el.ctx.classList.add("hidden");
}

// ─── Source interactions ─────────────────────────────────────

function srcTime(clientX) {
  const r = el.srcWrap.getBoundingClientRect();
  const { from, span } = songView(S.starts);
  return from + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * span;
}

function dragBars(e, a, b, label, color) {
  beginDrop(e, {
    label,
    sub: barsLabel(b - a),
    color,
    onDrop: (index) => {
      const clip = makeClip({ label, color: color || "#8391a5", from_bar: a, to_bar: b });
      commit({ clips: insertClips(S.current.clips, index, [clip]) }, { select: [clip.id] });
    },
  });
}

function wireSource() {
  el.srcSections.addEventListener("pointerdown", (e) => {
    const chip = e.target.closest(".rx-src-chip");
    if (!chip || e.button !== 0) return;
    e.preventDefault();
    const { from: a, to: b, label, color } = el.srcSections._parts[Number(chip.dataset.i)];
    pressOrDrag(e, {
      onClick: () => {
        S.srcSel = [a, b];
        renderSourceSel();
        audition(S.starts[a], S.starts[b]);
      },
      onDrag: (ev) => dragBars(ev, a, b, label, color),
    });
  });
  el.srcSections.addEventListener("dblclick", (e) => {
    const chip = e.target.closest(".rx-src-chip");
    if (!chip) return;
    const { from: a, to: b, label, color } = el.srcSections._parts[Number(chip.dataset.i)];
    appendClips([makeClip({ label, color, from_bar: a, to_bar: b })]);
    toast(`Added ${label} to the end`, { ms: 1400 });
  });

  el.srcSel.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !S.srcSel) return;
    e.preventDefault();
    e.stopPropagation();
    const [a, b] = S.srcSel;
    pressOrDrag(e, {
      onClick: () => audition(S.starts[a], S.starts[b]),
      onDrag: (ev) => dragBars(ev, a, b, srcBarsText(a, b)),
    });
  });

  el.srcWrap.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest(".rx-src-sel")) return;
    e.preventDefault();
    const t0 = srcTime(e.clientX);
    const lines = srcSnapLines();
    const a0 = nearestLine(lines, S.starts, t0);
    let moved = false;
    const move = (ev) => {
      if (!moved && Math.abs(ev.clientX - e.clientX) < DRAG_THRESHOLD) return;
      moved = true;
      const t = srcTime(ev.clientX);
      const b0 = nearestLine(lines, S.starts, t);
      let a = Math.min(a0, b0);
      let b = Math.max(a0, b0);
      if (b === a) {
        // At least one snap step, toward the pointer.
        const i = lines.indexOf(a);
        if (t >= S.starts[a] && i + 1 < lines.length) b = lines[i + 1];
        else if (i > 0) a = lines[i - 1];
        else if (i + 1 < lines.length) b = lines[i + 1];
      }
      if (b <= a) return;
      S.srcSel = [a, b];
      renderSourceSel();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (!moved) {
        // A click: listen from the bar it landed in.
        const bar = barAt(S.starts, t0);
        S.srcSel = null;
        renderSourceSel();
        audition(S.starts[bar], S.starts[S.starts.length - 1]);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });

  el.srcAdd.addEventListener("click", () => {
    if (!S.srcSel) return;
    const [a, b] = S.srcSel;
    appendClips([makeClip({ label: srcBarsText(a, b), from_bar: a, to_bar: b })]);
  });
}

// ─── Keyboard ────────────────────────────────────────────────

function wireKeys() {
  document.addEventListener("keydown", (e) => {
    const t = e.target;
    // A focused slider keeps its arrow keys, but Space still plays.
    if (t.type === "range" && /^(Arrow|Home|End|Page)/.test(e.key)) return;
    const typing = t.matches?.("input, select, textarea, [contenteditable]") && t.type !== "range";
    if (e.key === "Escape") {
      hideCtx();
      el.exportMenu.classList.add("hidden");
      if (!typing) setSelection([], null);
      return;
    }
    if (typing || S.drag || !el.loading.classList.contains("hidden") || document.querySelector("dialog[open]")) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    let handled = true;
    if (e.key === " ") togglePlay();
    else if (e.key === "Home") seekRemix(0);
    else if (e.key === "End") seekRemix(S.lay.total);
    else if (e.key === "Delete" || e.key === "Backspace") deleteSelection();
    else if (S.range && !mod && k === "s" && !e.shiftKey) splitOutRange();
    else if (S.range && e.shiftKey && !mod && (e.key === "ArrowLeft" || e.key === "ArrowRight")) extendRange(e.key === "ArrowLeft" ? -1 : 1);
    else if (mod && k === "z" && !e.shiftKey) undo();
    else if ((mod && k === "z" && e.shiftKey) || (mod && k === "y")) redo();
    else if (mod && k === "c") copySelection();
    else if (mod && k === "x") cutSelection();
    else if (mod && k === "v") paste();
    else if (mod && k === "d") duplicateSelection();
    else if (mod && k === "a") setSelection(S.current.clips.map((c) => c.id));
    else if (mod) handled = false;
    else if (k === "s" && e.shiftKey) splitInHalf();
    else if (k === "s") splitAtPlayhead();
    else if (k === "l") toggleLoop();
    else if (k === "c") toggleClick();
    else if (e.key === "ArrowLeft") { if (e.altKey) nudge(-1); else selectStep(-1, e.shiftKey); }
    else if (e.key === "ArrowRight") { if (e.altKey) nudge(1); else selectStep(1, e.shiftKey); }
    else if (e.key === "+" || e.key === "=") zoom(1.4);
    else if (e.key === "-" || e.key === "_") zoom(1 / 1.4);
    else if (e.key === "0") { fitZoom(); renderArrangement(); updatePlayhead(S.remixPos); }
    else if (e.key === "?") el.help.showModal();
    else handled = false;
    if (handled) e.preventDefault();
  });
}

// ─── Top bar and transport ───────────────────────────────────

/** Save what is on screen before exporting it. False, having said why, when there is nothing to export or it can't be saved. */
async function readyToExport() {
  el.exportMenu.classList.add("hidden");
  if (!S.current.clips.length) { toast("Add some clips first"); return false; }
  await flushSave();
  if (el.save.textContent !== "Not saved") return true;
  toast("Your last changes could not be saved, so the export would be out of date. Is StemDeck still running?", { error: true, ms: 7000 });
  return false;
}

async function exportRemix(ext) {
  if (!await readyToExport()) return;
  const url = new URL(`/api/jobs/${S.jobId}/remixes/${S.current.id}/${ext === "zip" ? "stems.zip" : `export.${ext}`}`, location.href).href;
  const filename = `${[S.song.title, S.current.name].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|]+/g, " ")}.${ext}`;
  const invoke = window.__TAURI__?.core?.invoke;
  try {
    if (invoke) {
      const token = await invoke("pick_export_destination", { filename });
      if (!token) return;
      toast("Rendering the remix…", { ms: 600000 });
      await invoke("download_to_path", { token, url });
      toast("Exported");
      return;
    }
    toast("Rendering the remix…", { ms: 600000 });
    // Fetched rather than linked to, so a failure can say why.
    const res = await fetch(url);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `HTTP ${res.status}`);
    const named = /filename\*=utf-8''([^;]+)/i.exec(res.headers.get("content-disposition") || "")?.[1];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = named ? decodeURIComponent(named) : /filename="([^"]+)"/.exec(res.headers.get("content-disposition") || "")?.[1] || filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast("Exported to your downloads");
  } catch (e) {
    toast(`Export failed: ${e?.message || e}`, { error: true, ms: 7000 });
  }
}

/** Make the remix a song of its own, so it can be remixed or mashed up again. */
async function saveToLibrary() {
  if (!await readyToExport()) return;
  toast("Saving the remix as a new song…", { ms: 120000 });
  try {
    const { title } = await api(`/api/jobs/${S.jobId}/remixes/${S.current.id}/song`, { method: "POST", body: "{}" });
    toast(`“${title}” is in your library`, { ms: 5000 });
  } catch (e) {
    toast(`Could not save it: ${e.message}`, { error: true, ms: 7000 });
  }
}

async function exportToRekordbox() {
  if (!await readyToExport()) return;
  toast("Rendering the remix…", { ms: 60000 });
  try {
    const out = await api(`/api/jobs/${S.jobId}/remixes/${S.current.id}/rekordbox`, { method: "POST" });
    el.toast.classList.add("hidden");
    $("rxRbFile").textContent = out.file;
    $("rxRbLibrary").textContent = out.library;
    $("rxRb").showModal();
  } catch (e) {
    toast(`Export failed: ${e.message}`, { error: true, ms: 7000 });
  }
}

const couldNotOpen = (e) => toast(`Could not open the remix: ${e.message}`, { error: true, ms: 6000 });

function wireTop() {
  el.remixSelect.addEventListener("change", async () => {
    el.remixSelect.blur();
    await flushSave();
    const r = S.remixes.find((x) => x.id === el.remixSelect.value);
    if (r) openRemix(r).catch(couldNotOpen);
  });
  el.remixName.addEventListener("input", () => {
    S.current.name = el.remixName.value.trim().slice(0, 60) || "Remix";
    const opt = el.remixSelect.querySelector(`option[value="${CSS.escape(S.current.id)}"]`);
    if (opt) opt.textContent = S.current.name;
    scheduleSave();
  });
  el.remixName.addEventListener("keydown", (e) => { if (e.key === "Enter") el.remixName.blur(); });
  el.newBtn.addEventListener("click", () => newRemix().catch((e) => toast(`Could not make a remix: ${e.message}`, { error: true })));
  el.copyBtn.addEventListener("click", () => newRemix({
    name: `${S.current.name} copy`.slice(0, 60),
    grid: S.current.grid,
    clips: S.current.clips,
    mix: S.current.mix,
    bpm: S.current.bpm,
    guest: S.current.guest && { ...S.current.guest, mix: S.current.guestMix },
    loop_mix: S.current.loopMix,
  }).catch((e) => toast(`Could not copy: ${e.message}`, { error: true })));
  el.deleteBtn.addEventListener("click", deleteRemix);
  el.exportBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = el.exportMenu.classList.toggle("hidden") === false;
    el.exportBtn.setAttribute("aria-expanded", String(open));
  });
  el.exportMenu.addEventListener("click", (e) => {
    const ext = e.target.closest("[data-ext]")?.dataset.ext;
    if (ext) exportRemix(ext);
  });
  $("rxRekordbox").addEventListener("click", exportToRekordbox);
  $("rxToLibrary").addEventListener("click", saveToLibrary);
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".rx-export")) el.exportMenu.classList.add("hidden");
    if (!e.target.closest("#rxCtx")) hideCtx();
  });

  el.play.addEventListener("click", togglePlay);
  el.toStart.addEventListener("click", () => seekRemix(0));
  el.loop.addEventListener("click", toggleLoop);
  el.click.addEventListener("click", toggleClick);
  el.undo.addEventListener("click", undo);
  el.redo.addEventListener("click", redo);
  el.bpb.addEventListener("change", () => {
    el.bpb.blur();
    setGrid({ beats_per_bar: Number(el.bpb.value) });
    toast("Bar lines moved. Clips keep their bar numbers; undo puts it back.", { ms: 3200 });
  });
  const shift = (d) => {
    const { beats_per_bar: bpb, downbeat } = S.current.grid;
    setGrid({ downbeat: (downbeat + d + bpb) % bpb });
  };
  el.snap.innerHTML = SNAP_SIZES.map((v) => `<option value="${v}">${barsLabel(v)}</option>`).join("");
  el.snap.value = String(S.snap);
  el.snap.addEventListener("change", () => {
    S.snap = Number(el.snap.value) || 1;
    try { localStorage.setItem(SNAP_KEY, String(S.snap)); } catch { /* private mode */ }
    el.snap.blur(); // give the keys back to the editor
    if (S.current) renderArrangement();
  });
  $("rxFix").addEventListener("click", fixHostBeat);
  el.steady.addEventListener("change", () => el.steady.blur());
  el.steady.addEventListener("change", () => setTempo(el.steady.checked ? Math.round(songTempo()) : null));
  el.steadyBpm.addEventListener("change", () => {
    const bpm = Math.round(Number(el.steadyBpm.value) * 10) / 10;
    if (bpm >= 40 && bpm <= 300) setTempo(bpm);
    else { toast("Pick a tempo from 40 to 300 BPM"); renderGrid(); }
  });
  el.steadyBpm.addEventListener("keydown", (e) => { if (e.key === "Enter") el.steadyBpm.blur(); });
  el.downPrev.addEventListener("click", () => shift(-1));
  el.downNext.addEventListener("click", () => shift(1));
  el.zoomIn.addEventListener("click", () => zoom(1.4));
  el.zoomOut.addEventListener("click", () => zoom(1 / 1.4));
  el.zoomFit.addEventListener("click", () => { fitZoom(); renderArrangement(); updatePlayhead(S.remixPos); });
  el.helpBtn.addEventListener("click", () => el.help.showModal());
  el.reset.addEventListener("click", () => {
    commit({ clips: clipsFromSections(S.song.sections, S.songStarts) }, { select: [] });
    toast("Back to the song as it is. Undo to get your arrangement back.", { ms: 3200 });
  });
  el.back = $("rxBack");
  el.back.addEventListener("click", async (e) => {
    e.preventDefault();
    await flushSave();
    location.href = "/";
  });

  let resizeRaf = 0;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      if (!S.current) return;
      if (S.fitted) fitZoom();
      renderSource();
      renderArrangement();
      updatePlayhead(S.remixPos);
    });
  });
  window.addEventListener("pagehide", () => { if (el.save.textContent === "Saving…") flushSave({ keepalive: true }); });
}

// ─── Putting a song's beat right ─────────────────────────────

/**
 * Open the Fix beat window for a song and save what comes of it. The song's own
 * remixes are moved to its new bars, on the same music; `grid` is the count
 * to start from, and `remixId` the remix it is from. Returns { song, grid,
 * remixes } as they are now, or null.
 */
async function correctBeat(id, song, grid, { why, remixId } = {}) {
  player.pause();
  updatePlayButton();
  const fix = await fixBeat({ id, song, grid, why });
  if (!fix) return null;
  const { remixes } = await api(`/api/jobs/${id}/remixes`);
  const bars = fix.grid && [{ beat: fix.grid.downbeat, beats_per_bar: fix.grid.beats_per_bar }];
  await (fix.reset
    ? api(`/api/jobs/${id}/beats`, { method: "DELETE" })
    : api(`/api/jobs/${id}/beats`, { method: "PATCH", body: JSON.stringify({ beats: fix.beats.map((t) => Math.round(t * 1e6) / 1e6), bars }) }));
  await api(`/api/jobs/${id}/tempo`, { method: "POST" });
  const read = (await api(`/api/jobs/${id}/remixes`)).song;
  const now = { ...read, duration: read.duration || song.duration };
  const nowGrid = fix.grid ?? now.grid;
  const moved = remixes.map((r) => ownBeatMoved(r, song, now, r.id === remixId ? nowGrid : { ...cleanGrid(r.grid), downbeat: nowGrid.downbeat }));
  return { song: now, grid: nowGrid, remixes: await Promise.all(moved.map((r) => putRemix(id, r))) };
}

const putRemix = (jobId, r) => api(`/api/jobs/${jobId}/remixes/${r.id}`, { method: "PUT", body: JSON.stringify(r) });

/** Remix `r` of a song that was counted as `was` and is now counted as `now`, with bars by `grid`. */
function ownBeatMoved(r, was, now, grid) {
  const [before, after] = [songTempo(was), songTempo(now)];
  // A remix that was at the song's own tempo stays at it.
  const follows = r.bpm != null && (r.bpm === Math.round(before) || !canStretch(tempoChange(after, r.bpm)));
  const bpm = follows ? Math.round(after) : r.bpm;
  const clips = recount(r.clips, songBars(was, r.grid), songBars(now, grid),
    barBeats(before, r.bpm, cleanGrid(r.grid).beats_per_bar), barBeats(after, bpm, cleanGrid(grid).beats_per_bar));
  return { ...r, grid, bpm, clips };
}

/** Remix `r` with a second song that was counted as `was` and is now counted as `now`, with bars by `grid`. */
function guestBeatMoved(r, was, now, grid) {
  const perBar = barBeats(songTempo(now), r.bpm, cleanGrid(grid).beats_per_bar);
  return { ...r, guest: { ...r.guest, grid }, clips: recountOver(r.clips, songBars(was, r.guest.grid), songBars(now, grid), perBar) };
}

/** Line the second song up by the drums again after either song's beats moved, in every remix of the two. */
async function nudgeAgain() {
  const ms = S.guest ? measureNudge() : null;
  if (ms == null) return;
  const { job_id: guestId } = S.current.guest;
  S.current.guest = { ...S.current.guest, nudge_ms: ms };
  S.remixes = await Promise.all(S.remixes.map((r) => (r.id !== S.current.id && r.guest?.job_id === guestId
    ? putRemix(S.jobId, { ...r, guest: { ...r.guest, nudge_ms: ms } }) : r)));
}

/** Show the remix after a beat was put right. Undo can't go back past this: the steps before it count other bars. */
function showCorrected(text) {
  S.history.reset(editState());
  preview(editState());
  applyMix();
  renderMixer();
  scheduleSave();
  toast(S.guestMissing || text, { error: !!S.guestMissing, ms: 4000 });
}

/** The first song's beat. */
async function fixHostBeat() {
  try {
    await flushSave();
    const song = { ...S.song, beats: S.beats, duration: songDuration() };
    const fixed = await correctBeat(S.jobId, song, S.current.grid, { remixId: S.current.id });
    if (!fixed) return;
    S.song = fixed.song;
    S.beats = fixed.song.beats;
    S.remixes = fixed.remixes;
    S.clipboard = []; // it counts the old bars
    S.hostDeck = null;
    el.bpm.textContent = bpmText();
    await openRemix(S.remixes.find((r) => r.id === S.current.id));
    await nudgeAgain();
    showCorrected(`The song is now counted at ${Math.round(songTempo())} BPM`);
  } catch (e) {
    toast(`Could not save the beat: ${e.message}`, { error: true, ms: 6000 });
  }
}

/** The second song's beat. What the clips play from it stays on the same music. */
async function fixGuestBeat() {
  const { jobId, song } = S.guest;
  try {
    await flushSave();
    const fixed = await correctBeat(jobId, song, S.current.guest.grid);
    if (!fixed) return;
    const moved = (r, grid) => guestBeatMoved(r, song, fixed.song, grid);
    S.remixes = await Promise.all(S.remixes.map((r) => (r.guest?.job_id === jobId && r.id !== S.current.id
      ? putRemix(S.jobId, moved(r, { ...cleanGrid(r.guest.grid), downbeat: fixed.grid.downbeat })) : r)));
    Object.assign(S.current, moved(S.current, fixed.grid));
    S.clipboard = [];
    S.guest = null;
    await openDecks();
    recompute();
    await nudgeAgain();
    showCorrected(`The second song is now counted at ${fixed.song.bpm} BPM`);
  } catch (e) {
    toast(`Could not save the beat: ${e.message}`, { error: true, ms: 6000 });
  }
}

// ─── The second song ─────────────────────────────────────────

/** Swap part of the selected clips (or picked bars, or the whole remix) for the second song's. */
function laySecondSong(part, fromBar) {
  const stems = guestStems();
  if (!partStems(part, stems).length) { toast(`The second song has no ${part} stem`); return; }
  let { clips } = S.current;
  let ids = selectedIds();
  if (S.range) ({ clips, ids } = rangeSplit());
  const whole = !ids.length;
  if (whole) ids = clips.map((c) => c.id);
  if (!ids.length) { toast("Add some clips first"); return; }
  const fits = clips.filter((c) => ids.includes(c.id) && !isGuestClip(c));
  if (!fits.length) { toast("These clips are already the second song"); return; }
  const next = layOver(clips, ids, { jobId: S.guest.jobId, part, stems, fromBar }, beatsBetween);
  commit({ clips: next }, { select: whole ? [] : ids });
  toast(whole ? `Swapped the ${part} in the whole remix. Undo, then select clips, to swap only some.` : `Swapped the ${part}`, { ms: 3200 });
}

/** Bars [a, b) of the second song as clips, to go in at `index`. */
function secondSongClips({ from, to, label, color }, index) {
  return guestClips(
    { jobId: S.guest.jobId, stems: guestStems(), from, to, label, color },
    { starts: S.starts, guestStarts: S.guest.starts, bpm: S.current.bpm, after: S.lay.items[index - 1]?.toBar },
  );
}

/** The nudge that brings the second song's drums onto the first's, or null when either has none to go by. */
function measureNudge() {
  const offset = (name, steady) => {
    const s = player.samples(name);
    return s && steady ? hitOffset(s.data, s.sampleRate, steady.period) : null;
  };
  return nudgeBetween(offset("drums", S.steady), offset(`${GUEST}drums`, S.guest?.steady));
}

function createSecondSongPanel() {
  return createSecondSong({
    state: () => {
      const { guest } = S.current || {};
      if (!guest) return null;
      if (!S.guest) return { guest, title: "Unavailable", missing: S.guestMissing || "it is not loaded" };
      return { ...S.guest, guest, title: S.guest.song.title || "Untitled" };
    },
    host: () => ({ id: S.jobId, key: S.song.key, scale: S.song.scale }),
    bpm: () => S.current.bpm ?? Math.round(songTempo()),
    snap: () => S.snap,
    toast,
    audition: (from, to) => audition(from, to, "guest"),
    lay: laySecondSong,
    append: (part) => {
      appendClips(secondSongClips(part, S.current.clips.length));
      toast(`Added ${part.label} to the end`, { ms: 1400 });
    },
    press: (e, part, onClick) => pressOrDrag(e, {
      onClick,
      onDrag: (ev) => beginDrop(ev, {
        label: part.label,
        sub: barsLabel(part.to - part.from),
        color: part.color,
        onDrop: (index) => {
          const added = secondSongClips(part, index);
          commit({ clips: insertClips(S.current.clips, index, added) }, { select: added.map((c) => c.id) });
        },
      }),
    }),
    setGrid: (patch) => {
      const { guest } = S.current;
      commit({ guest: { ...guest, grid: cleanGrid({ ...guest.grid, ...patch }) } });
    },
    setNudge: (ms) => commit({ guest: { ...S.current.guest, nudge_ms: Math.max(-500, Math.min(500, Math.round(ms) || 0)) } }),
    fixBeat: fixGuestBeat,
    /** Fix a song in the picker whose tempo can't be matched as it is. */
    async fixPicked(picked) {
      try {
        const { song } = await api(`/api/jobs/${picked.job_id}/remixes`);
        return !!await correctBeat(picked.job_id, song, song.grid, { why: "This tempo is too far from your remix. If it was heard wrong, fix it here." });
      } catch (e) {
        toast(`Could not fix that song: ${e.message}`, { error: true });
        return false;
      }
    },
    alignDrums() {
      const ms = measureNudge();
      if (ms == null) { toast("There aren't enough clear drums in both songs to go by. Turn on Click and set it by ear.", { ms: 5000 }); return; }
      if (ms !== S.current.guest.nudge_ms) commit({ guest: { ...S.current.guest, nudge_ms: ms } });
      toast(ms ? `Lined up the drums: ${Math.abs(ms)} ms ${ms > 0 ? "later" : "earlier"}` : "The drums already line up");
    },
    setSemitones: (n) => {
      if (n < -6 || n > 6) { toast("Six semitones is as far as a key can move"); return; }
      commitDecks({ guest: { ...S.current.guest, semitones: n } });
    },
    choose: async (picked) => {
      let song;
      try {
        song = { ...picked, ...(await api(`/api/jobs/${picked.job_id}/remixes`)).song };
      } catch (e) {
        toast(`Could not open that song: ${e.message}`, { error: true });
        return;
      }
      const clips = clearOver(S.current.clips, S.current.clips.map((c) => c.id));
      const guest = { job_id: song.job_id, grid: song.grid, nudge_ms: 0, semitones: keyShift(S.song, song) ?? 0 };
      if (await commitDecks({ clips, guest, bpm: S.current.bpm ?? Math.round(songTempo()) })) {
        S.current.guestMix = {};
        applyMix();
        renderMixer();
        // Part of the same step: nobody asked for it separately, so undo shouldn't either.
        const ms = measureNudge() || 0;
        const db = loudnessMatch(S.steady?.lufs, S.guest?.steady.lufs) || 0;
        if (ms || db) {
          const state = { ...editState(), guest: { ...S.current.guest, nudge_ms: ms, gain_db: db } };
          S.history.replace(state);
          preview(state);
          applyMix();
          renderMixer();
          scheduleSave();
        }
        toast("Drag its sections into the remix, or use its vocals or instrumental over your clips", { ms: 5000 });
      }
    },
    remove: () => commitDecks({ clips: clearOver(S.current.clips, S.current.clips.map((c) => c.id)), guest: null }),
  });
}

// ─── Sound loops ─────────────────────────────────────────────

/** Put a loop under `ids`, turning the steady tempo on if need be. */
async function layLoop(id, ids) {
  if (!await needSteady()) return;
  keepShift(id);
  commit({ clips: addLoop(S.current.clips, ids, id) }, { select: ids });
  renderMixer();
}

/** From its first use on, a sound's key change is the remix's own and stays as it is. */
function keepShift(id) {
  const loop = loopById(id);
  if (S.current.loopMix[id]?.semitones == null) setLoopMix(id, { semitones: loopShift(loop) });
}

/** Play a one-shot once, `at` beats into a clip. */
async function placeShot(id, { clipId, at }) {
  if (!await needSteady()) return;
  keepShift(id);
  commit({ clips: addShot(S.current.clips, clipId, id, at) }, { select: [clipId] });
  renderMixer();
}

function createLoops() {
  return createLoopShelf({
    loops: () => S.loops,
    bpm: () => S.current.bpm ?? Math.round(songTempo()),
    used: usedLoops,
    toast,
    audition: auditionLoop,
    async refresh() {
      S.loops = await api("/api/loops");
      if (!S.current) return;
      for (const id of [...S.loopDecks.keys()]) if (!loopById(id)) { player.unload(LOOP + id); S.loopDecks.delete(id); }
      renderAll();
      renderMixer();
      loadLoops();
    },
    shift: loopShift,
    setShift(loop, semitones) {
      if (Math.abs(semitones) > 6) { toast("Six semitones is as far as a key can move"); return; }
      setLoopMix(loop.id, { semitones });
      scheduleSave();
      loopShelf.render();
      if (S.mode === "loop" && S.loopHeard === loop.id && player.isPlaying()) { toRemixMode(); auditionLoop(loop.id); } else loadLoops();
    },
    /** A loop's length or key was changed in the library: bring this remix along. */
    changed(was, now) {
      if (was.key !== now.key || was.scale !== now.scale) {
        setLoopMix(now.id, { semitones: keyShift(S.song, now) ?? 0 });
        scheduleSave();
      }
      if (was.beats && !now.beats && S.current.clips.some((c) => c.loops?.includes(now.id))) {
        commit({ clips: loopToShots(S.current.clips, now.id) });
        toast("It now plays once where it used to start");
      }
    },
    lay(id) {
      if (!loopById(id).beats) {
        const t = S.mode === "remix" ? player.position() : S.remixPos;
        const it = itemAt(S.lay, t);
        if (!it) { toast("Add some clips first"); return; }
        placeShot(id, beatNear(it, t));
        return;
      }
      let ids = selectedIds();
      if (S.range) {
        const split = rangeSplit();
        S.current.clips = split.clips;
        ids = split.ids;
      }
      if (!ids.length) { toast("Select the clips it should play under, or drag it onto one"); return; }
      layLoop(id, ids);
    },
    async append(id) {
      if (!await needSteady()) return;
      const loop = loopById(id);
      const bars = Math.max(8, Math.ceil(loop.beats / S.current.grid.beats_per_bar));
      const { items } = S.lay;
      const last = items.findLast((it) => S.selected.has(it.clip.id)) ?? items[items.length - 1];
      const clip = loopClip(loop, bars, S.starts, last?.toBar);
      commit({ clips: insertClips(S.current.clips, (last?.index ?? -1) + 1, [clip]) }, { select: [clip.id] });
      renderMixer();
    },
    press: (e, loop, onClick) => pressOrDrag(e, {
      onClick,
      onDrag: (ev) => beginDrop(ev, loop.beats
        ? { label: loop.name, sub: "drop on a clip", onto: true, onDrop: (id) => layLoop(loop.id, [id]) }
        : { label: loop.name, sub: "drop on a beat", onBeat: true, onDrop: (beat) => placeShot(loop.id, beat) }),
    }),
  });
}

// ─── Start ───────────────────────────────────────────────────

function fail(msg) {
  el.loadingText.innerHTML = msg;
  el.loading.querySelector(".rx-spinner")?.remove();
}

async function init() {
  S.jobId = new URLSearchParams(location.search).get("job");
  if (!S.jobId || !/^[a-f0-9]{12}$/.test(S.jobId)) {
    fail('Open a song in the <a href="/" style="color:var(--accent)">studio</a> first, then choose <b>Remix</b> on its Sections bar.');
    return;
  }
  let data;
  try {
    data = await api(`/api/jobs/${S.jobId}/remixes`);
  } catch (e) {
    fail(`This song could not be opened (${esc(e.message)}). It may still be processing. <a href="/" style="color:var(--accent)">Back to the studio</a>`);
    return;
  }
  S.song = data.song;
  S.beats = data.song.beats;
  S.remixes = data.remixes;
  el.title.textContent = S.song.title || "Untitled";
  document.title = `Remix · ${S.song.title || "StemDeck"}`;
  el.bpm.textContent = bpmText();

  try {
    const snap = Number(localStorage.getItem(SNAP_KEY));
    if (SNAP_SIZES.includes(snap)) S.snap = snap;
  } catch { /* private mode */ }
  player = createRemixPlayer({ onTime, onEnded });
  secondSong = createSecondSongPanel();
  loopShelf = createLoops();
  await loopShelf.load();
  wireTop();
  wireLane();
  wireSource();
  wireInspector();
  wireMixer();
  wireKeys();

  try {
    // A new remix starts from the song as it is, and may need its length from the stems.
    if (!S.remixes.length || !S.song.duration) await busy((say) => loadHost(null, say));
    if (!S.song.duration) S.song.duration = player.bufferDuration();
    if (!S.remixes.length) {
      await newRemix({ name: "Remix 1" });
    } else {
      let last = null;
      try { last = localStorage.getItem(lastKey()); } catch { /* private mode */ }
      await openRemix(S.remixes.find((r) => r.id === last) || S.remixes[0]);
    }
  } catch (e) {
    el.loading.classList.remove("hidden");
    fail(`${esc(e.message)} <a href="/" style="color:var(--accent)">Back to the studio</a>`);
    return;
  }
  if (!S.song.has_beats) toast(`This song has no beat grid, so bars are counted at ${S.song.bpm || 120} BPM.`, { ms: 5000 });
}

init();

// For debugging in the console.
window.__remix = { S, get player() { return player; }, defaultStarts, clampBars };
