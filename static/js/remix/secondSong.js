// secondSong.js: the second song's panel on the Arrange screen.
//
// Pick another song from the library, choose where in it to start, and lay its
// vocals or its instrumental over clips of the remix, or drag whole sections of
// it in between them. The panel shows the song at
// the remix's tempo (and in its key, once moved), the way it will be heard.
//
// The page (remixApp.js) owns the state, the player and every edit; this asks it
// through `app`. The data is remixModel.js.

import {
  DEFAULT_COLOR,
  barAt,
  barsLabel,
  canStretch,
  keyShift,
  nearestLine,
  snapLines,
  songParts,
  tempoChange,
} from "./remixModel.js";

const DRAG_THRESHOLD = 4;
const ENV_RATE = 100;

const $ = (id) => document.getElementById(id);
const el = {
  panel: $("rxGuest"), add: $("rxGuestAdd"), hint: $("rxGuestHint"), title: $("rxGuestTitle"),
  tools: $("rxGuestTools"), body: $("rxGuestBody"), sections: $("rxGuestSections"),
  wrap: $("rxGuestWaveWrap"), wave: $("rxGuestWave"), sel: $("rxGuestSel"), selLabel: $("rxGuestSelLabel"),
  playhead: $("rxGuestPlayhead"), key: $("rxGuestKey"), keyDown: $("rxGuestKeyDown"), keyUp: $("rxGuestKeyUp"),
  nudge: $("rxGuestNudge"), align: $("rxGuestAlign"), fix: $("rxGuestFix"), downPrev: $("rxGuestDownPrev"), downNext: $("rxGuestDownNext"), downbeat: $("rxGuestDownbeat"),
  append: $("rxGuestAppend"), vocals: $("rxGuestVocals"), instrumental: $("rxGuestInstrumental"),
  change: $("rxGuestChange"), remove: $("rxGuestRemove"),
  picker: $("rxPicker"), search: $("rxPickerSearch"), list: $("rxPickerList"), cancel: $("rxPickerCancel"),
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const barsText = (a, b) => (b - a === 1 ? `Bar ${b}` : `Bars ${a + 1}–${b}`);
const signed = (n) => (n > 0 ? `+${n}` : String(n));

/** "C# minor", from the library's key and scale. */
export function keyText(song) {
  if (!song?.key) return "";
  return `${song.key} ${/minor/i.test(song.scale || "") ? "minor" : "major"}`;
}

/** What it takes to play `song` with the first one, in words, and how far that is. */
export function fit(song, host, bpm) {
  const change = tempoChange(song.bpm, bpm);
  const shift = keyShift(host, song);
  const parts = [];
  if (change == null) parts.push("tempo unknown");
  else if (!canStretch(change)) parts.push("tempo too far");
  else parts.push(Math.abs(change) < 0.005 ? "same tempo" : `${change > 0 ? "+" : "−"}${Math.abs(change * 100).toFixed(0)}% tempo`);
  if (shift === 0) parts.push("key fits");
  else if (shift != null) parts.push(`${shift > 0 ? "+" : "−"}${Math.abs(shift)} semitone${Math.abs(shift) === 1 ? "" : "s"}`);
  return {
    text: parts.join(" · "),
    ok: change != null && canStretch(change),
    // A semitone is about as noticeable as three percent of tempo.
    cost: (change == null ? 1 : Math.abs(change)) + (shift == null ? 0.2 : Math.abs(shift) * 0.03),
  };
}

/**
 * `app`: { state(), host(), bpm(), choose(song), remove(), setSemitones(n), setGrid(patch), setNudge(ms), alignDrums(), fixBeat(), fixPicked(song),
 *          lay(part, fromBar), append(bars), press(event, bars, onClick), audition(from, to), toast(msg, opts), snap(), redraw() }
 * where `bars` is { from, to, label, color }, press() starts a drag into the remix, and state() is null or { song, starts, songStarts, envs, guest, title, missing }.
 */
export function createSecondSong(app) {
  let sel = null; // [fromBar, toBar) picked in the second song
  let library = [];
  let voiced = { envs: null, bar: 0 }; // the bar the singing starts on, for the peaks it was found in
  let parts = []; // the song as draggable parts, as drawn

  // ─── Picking a song ────────────────────────────────────────

  async function openPicker() {
    try {
      const res = await fetch("/api/jobs");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      library = await res.json();
    } catch (e) {
      app.toast(`Could not open the library: ${e.message}`, { error: true });
      return;
    }
    el.search.value = "";
    renderPicker();
    el.picker.showModal();
    el.search.focus();
  }

  function renderPicker() {
    const host = app.host();
    const find = el.search.value.trim().toLowerCase();
    const songs = library
      .filter((s) => s.job_id !== host.id && s.status === "done" && (s.title || "").toLowerCase().includes(find))
      .map((s) => ({ s, f: fit(s, host, app.bpm()) }))
      .sort((a, b) => a.f.cost - b.f.cost);
    el.list.innerHTML = songs.map(({ s, f }) => `
      <button type="button" class="rx-pick" data-id="${esc(s.job_id)}"${f.ok ? "" : " data-off"}>
        <span class="rx-pick-title">${esc(s.title || "Untitled")}</span>
        <span class="rx-pick-facts">${esc([s.bpm && `${s.bpm} BPM`, keyText(s)].filter(Boolean).join(" · "))}</span>
        <span class="rx-pick-fit">${esc(f.text)}${f.ok ? "" : ". Fix its beat…"}</span>
      </button>`).join("")
      || `<p class="rx-muted-text">${find ? "No song matches." : "There are no other songs in your library yet. Import one in the studio first."}</p>`;
  }

  // ─── Drawing ───────────────────────────────────────────────

  function render() {
    const st = app.state();
    el.panel.classList.toggle("empty", !st || st.missing);
    el.add.classList.toggle("hidden", !!st);
    el.title.textContent = st ? st.title : "";
    el.remove.classList.toggle("hidden", !st);
    el.change.classList.toggle("hidden", !st);
    const ready = !!st && !st.missing;
    el.tools.classList.toggle("hidden", !ready);
    el.body.classList.toggle("hidden", !ready);
    el.hint.classList.toggle("hidden", ready);
    el.hint.textContent = st?.missing
      ? `This song could not be loaded: ${st.missing}`
      : "Lay another song's vocals or instrumental over this one, matched in tempo and key.";
    if (!ready) return;

    const semis = st.guest.semitones;
    el.key.textContent = `${signed(semis)} st`;
    el.key.title = keyText(st.song) ? `How far it is moved. The song is in ${keyText(st.song)}` : "How far it is moved. Its key is unknown";
    el.nudge.value = String(st.guest.nudge_ms || 0);
    el.downbeat.textContent = String(st.guest.grid.downbeat + 1);
    const n = st.starts.length - 1;
    if (sel && sel[1] > n) sel = null;
    renderSong(st);
    renderSel(st);
  }

  const view = (st) => ({ from: st.starts[0], span: st.starts[st.starts.length - 1] - st.starts[0] });

  function renderSong(st) {
    const { from, span } = view(st);
    const pct = (t) => ((t - from) / span) * 100;
    parts = songParts(st.song.sections, st.songStarts);
    el.sections.innerHTML = parts.map((s, i) => {
      const { from: a, to: b } = s;
      return `<div class="rx-src-chip" data-i="${i}" style="left:${pct(st.starts[a])}%;width:calc(${pct(st.starts[b]) - pct(st.starts[a])}% - 2px);--sc:${s.color}" title="${esc(s.label)}. Drag into the arrangement, click to listen, double-click to add to the end.">${esc(s.label)}</div>`;
    }).join("");

    const c = el.wave;
    const w = el.wrap.clientWidth;
    const h = el.wrap.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const g = c.getContext("2d");
    g.scale(dpr, dpr);
    const n = st.starts.length - 1;
    const labelStep = [1, 2, 4, 8, 16, 32, 64].find((s) => (s * w) / n >= 30) || 128;
    g.font = "10px 'JetBrains Mono', monospace";
    for (let k = 0; k < n; k++) {
      const x = Math.round((pct(st.starts[k]) / 100) * w) + 0.5;
      const strong = k % 4 === 0;
      if (!strong && w / n < 5) continue;
      g.fillStyle = strong ? "rgba(148,163,184,.22)" : "rgba(148,163,184,.08)";
      g.fillRect(x, 0, 1, h);
      if (k % labelStep === 0) {
        g.fillStyle = "rgba(148,163,184,.55)";
        g.fillText(String(k + 1), x + 3, 11);
      }
    }
    if (!st.envs) return;
    // The voice bright over the rest, so a verse can be told from a break.
    const nudge = (st.guest.nudge_ms || 0) / 1000;
    const draw = (envs, color, max) => {
      g.fillStyle = color;
      const mid = h / 2 + 4;
      for (let x = 0; x < w; x += 2) {
        const i0 = Math.floor((from - nudge + (x / w) * span) * ENV_RATE);
        const i1 = Math.max(i0 + 1, Math.floor((from - nudge + ((x + 2) / w) * span) * ENV_RATE));
        let peak = 0;
        for (let i = i0; i < i1; i++) {
          let sum = 0;
          for (const e of envs) sum += e[i] || 0;
          if (sum > peak) peak = sum;
        }
        const hh = Math.max(0.5, (peak * (h / 2 - 6)) / max);
        g.fillRect(x, mid - hh, 1.5, hh * 2);
      }
    };
    const all = [...st.envs.values()];
    draw(all, "rgba(232,236,240,.32)", st.envMax);
    if (st.envs.has("vocals")) draw([st.envs.get("vocals")], "rgba(239,68,68,.85)", st.envMax);
  }

  /** The first bar with real singing in it: a vocal stem has faint bleed all through. */
  function vocalBar(st) {
    const env = st?.envs?.get("vocals");
    if (!env) return 0;
    if (voiced.envs === st.envs && voiced.starts === st.starts) return voiced.bar;
    const levels = st.starts.slice(0, -1).map((t, k) => {
      const [a, b] = [t, st.starts[k + 1]].map((x) => Math.max(0, Math.round(x * ENV_RATE)));
      let sum = 0;
      for (let i = a; i < b; i++) sum += env[i] || 0;
      return sum / Math.max(1, b - a);
    });
    const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.9)];
    voiced = { envs: st.envs, starts: st.starts, bar: Math.max(0, levels.findIndex((v) => v > 0.3 * loud)) };
    return voiced.bar;
  }

  function renderSel(st = app.state()) {
    const start = sel?.[0] ?? 0;
    el.vocals.textContent = `Use vocals from bar ${(sel ? start : vocalBar(st)) + 1}`;
    el.instrumental.textContent = `Use instrumental from bar ${start + 1}`;
    el.sel.classList.toggle("hidden", !sel);
    el.append.disabled = !sel;
    if (!sel || !st) return;
    const { from, span } = view(st);
    const [a, b] = sel;
    el.sel.style.left = `${((st.starts[a] - from) / span) * 100}%`;
    el.sel.style.width = `${((st.starts[b] - st.starts[a]) / span) * 100}%`;
    el.selLabel.textContent = `${barsText(a, b)} · ${barsLabel(b - a)}`;
  }

  /** The playhead while this song is being listened to; null hides it. */
  function showPlayhead(t) {
    const st = app.state();
    el.playhead.classList.toggle("hidden", t == null || !st);
    if (t == null || !st) return;
    const { from, span } = view(st);
    el.playhead.style.left = `${((t - from) / span) * 100}%`;
  }

  // ─── Wiring ────────────────────────────────────────────────

  function listen(a, b) {
    const st = app.state();
    app.audition(st.starts[a], st.starts[b]);
  }

  el.add.addEventListener("click", openPicker);
  el.change.addEventListener("click", openPicker);
  el.remove.addEventListener("click", () => { sel = null; app.remove(); });
  el.search.addEventListener("input", renderPicker);
  el.cancel.addEventListener("click", () => el.picker.close());
  el.list.addEventListener("click", (e) => {
    const id = e.target.closest(".rx-pick")?.dataset.id;
    const song = library.find((s) => s.job_id === id);
    if (!song) return;
    el.picker.close();
    if (!fit(song, app.host(), app.bpm()).ok) {
      app.fixPicked(song).then((done) => { if (done) openPicker(); });
      return;
    }
    sel = null;
    app.choose(song);
  });
  /** The picked bars, named after the section when they are exactly one. */
  const picked = () => parts.find((p) => p.from === sel[0] && p.to === sel[1])
    ?? { from: sel[0], to: sel[1], label: barsText(...sel), color: DEFAULT_COLOR };

  const moveKey = (d) => app.setSemitones(app.state().guest.semitones + d);
  el.keyDown.addEventListener("click", () => moveKey(-1));
  el.keyUp.addEventListener("click", () => moveKey(1));
  const moveDownbeat = (d) => {
    const { beats_per_bar: bpb, downbeat } = app.state().guest.grid;
    app.setGrid({ downbeat: (downbeat + d + bpb) % bpb });
  };
  el.fix.addEventListener("click", () => app.fixBeat());
  el.align.addEventListener("click", () => app.alignDrums());
  el.nudge.addEventListener("change", () => app.setNudge(Number(el.nudge.value)));
  el.nudge.addEventListener("keydown", (e) => { if (e.key === "Enter") el.nudge.blur(); });
  el.downPrev.addEventListener("click", () => moveDownbeat(-1));
  el.downNext.addEventListener("click", () => moveDownbeat(1));
  el.vocals.addEventListener("click", () => app.lay("vocals", sel?.[0] ?? vocalBar(app.state())));
  el.instrumental.addEventListener("click", () => app.lay("instrumental", sel?.[0] ?? 0));

  el.sections.addEventListener("pointerdown", (e) => {
    const chip = e.target.closest(".rx-src-chip");
    if (!chip || e.button !== 0) return;
    e.preventDefault();
    const bars = parts[Number(chip.dataset.i)];
    app.press(e, bars, () => {
      sel = [bars.from, bars.to];
      renderSel();
      listen(...sel);
    });
  });
  el.sections.addEventListener("dblclick", (e) => {
    const chip = e.target.closest(".rx-src-chip");
    if (chip) app.append(parts[Number(chip.dataset.i)]);
  });
  el.append.addEventListener("click", () => { if (sel) app.append(picked()); });
  el.sel.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !sel) return;
    e.preventDefault();
    e.stopPropagation();
    app.press(e, picked(), () => listen(...sel));
  });

  el.wrap.addEventListener("pointerdown", (e) => {
    const st = app.state();
    if (e.button !== 0 || !st) return;
    e.preventDefault();
    const { from, span } = view(st);
    const n = st.starts.length - 1;
    const at = (ev) => {
      const r = el.wrap.getBoundingClientRect();
      return from + Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * span;
    };
    const lines = snapLines([[0, n]], app.snap());
    const first = barAt(st.starts, at(e));
    const a0 = nearestLine(lines, st.starts, at(e));
    let moved = false;
    const move = (ev) => {
      if (!moved && Math.abs(ev.clientX - e.clientX) < DRAG_THRESHOLD) return;
      moved = true;
      const b0 = nearestLine(lines, st.starts, at(ev));
      if (a0 === b0) return;
      sel = [Math.min(a0, b0), Math.max(a0, b0)];
      renderSel(st);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (moved) return;
      // A click starts from the bar it landed in, and plays on from there.
      sel = [first, first + 1];
      renderSel(st);
      listen(first, n);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });

  return { render, showPlayhead };
}
