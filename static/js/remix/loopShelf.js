// loopShelf.js: the user's own sound loops on the Arrange screen.
//
// Bring in short recordings, listen to them at the remix's tempo, and put them
// under clips by button or by dragging. They belong to the library, so every
// remix can use them (app/core/loops.py).
//
// The page (remixApp.js) owns the player and every edit; this asks it through
// `app`: { loops(), bpm(), used(), refresh(), audition(id), lay(id), append(id),
//          press(event, loop, onClick), shift(loop), setShift(loop, n), changed(was, now),
//          toast(msg, opts) }.
//
// A loop of 0 beats is a one-shot: it is dropped on a beat and plays once.

const $ = (id) => document.getElementById(id);
const el = {
  panel: $("rxLoops"), chips: $("rxLoopChips"), hint: $("rxLoopHint"), tools: $("rxLoopTools"),
  beats: $("rxLoopBeats"), lay: $("rxLoopLay"), own: $("rxLoopOwn"), del: $("rxLoopDelete"),
  file: $("rxLoopFile"), add: $("rxLoopAdd"),
  key: $("rxLoopKey"), shift: $("rxLoopShift"), down: $("rxLoopKeyDown"), up: $("rxLoopKeyUp"),
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const LENGTHS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128];
const KEYS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const KEY_OPTIONS = '<option value="">No key</option>' + ["Natural Minor", "Major"].flatMap((scale) => KEYS
  .map((k) => `<option value="${k}|${scale}">${k} ${scale === "Major" ? "major" : "minor"}</option>`)).join("");
const beatsText = (n) => (n === 0 ? "One-shot" : n % 4 === 0 ? `${n / 4} bar${n === 4 ? "" : "s"}` : `${n} beat${n === 1 ? "" : "s"}`);

/** The lengths that play at `bpm` without stretching the loop too far, and the one it has. */
export function lengthsFor(loop, bpm) {
  const fits = !(loop.seconds > 0) ? [] : LENGTHS.filter((n) => {
    const ratio = (n * 60) / loop.seconds / bpm;
    return ratio >= 1 / 1.25 && ratio <= 1.25;
  });
  return [...new Set([0, ...fits, loop.beats])].sort((a, b) => a - b);
}

export function createLoopShelf(app) {
  let picked = null;
  let playing = null;

  const current = () => app.loops().find((l) => l.id === picked);

  function render() {
    const loops = app.loops();
    const used = app.used();
    el.chips.innerHTML = loops.map((l) => `
      <button type="button" class="rx-loop-chip${l.id === picked ? " picked" : ""}${l.id === playing ? " playing" : ""}${used.includes(l.id) ? " used" : ""}"
        data-id="${l.id}" title="${esc(l.name)} · ${beatsText(l.beats)}. ${l.beats ? "Click to listen, drag onto a clip to repeat it there." : "Click to listen, drag onto a beat to play it there once."}">${esc(l.name)}</button>`).join("");
    el.hint.classList.toggle("hidden", loops.length > 0);
    const loop = current();
    el.tools.classList.toggle("hidden", !loop);
    if (!loop) return;
    el.beats.innerHTML = lengthsFor(loop, app.bpm())
      .map((n) => `<option value="${n}"${n === loop.beats ? " selected" : ""}>${beatsText(n)}</option>`).join("");
    el.key.value = loop.key ? `${loop.key}|${loop.scale}` : "";
    const shift = app.shift(loop);
    el.shift.textContent = shift ? `${shift > 0 ? "+" : "−"}${Math.abs(shift)} st` : "0 st";
    el.lay.textContent = loop.beats ? "Put under clips" : "Put at playhead";
    el.lay.title = loop.beats ? "Repeat it under the selected clips" : "Play it once, on the beat nearest the playhead";
    el.own.classList.toggle("hidden", !loop.beats);
    el.del.textContent = el.del.dataset.armed === loop.id ? "Delete?" : "Delete";
  }

  async function load() {
    try {
      await app.refresh();
    } catch (e) {
      app.toast(`Could not read your loops: ${e.message}`, { error: true });
    }
  }

  async function send(path, opts) {
    const res = await fetch(`/api/loops${path}`, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof body.detail === "string" ? body.detail : `HTTP ${res.status}`);
    return body;
  }

  async function add(files) {
    let last = null;
    for (const file of files) {
      const form = new FormData();
      form.append("file", file);
      form.append("bpm", String(app.bpm()));
      try {
        last = await send("", { method: "POST", body: form });
      } catch (e) {
        app.toast(`${file.name}: ${e.message}`, { error: true, ms: 6000 });
      }
    }
    if (!last) return;
    picked = last.id;
    await load();
    const shift = app.shift(last);
    app.toast(last.key && shift
      ? `“${last.name}” is in ${last.key} ${last.scale === "Major" ? "major" : "minor"}, so it plays ${Math.abs(shift)} semitone${Math.abs(shift) === 1 ? "" : "s"} ${shift > 0 ? "up" : "down"} to fit the song`
      : `Click it to listen, then drag it onto a ${last.beats ? "clip" : "beat"}`, { ms: 5000 });
  }

  function showPlaying(id) {
    if (id === playing) return;
    playing = id;
    for (const c of el.chips.children) c.classList.toggle("playing", c.dataset.id === id);
  }

  el.add.addEventListener("click", () => el.file.click());
  el.file.addEventListener("change", () => { add([...el.file.files]); el.file.value = ""; });
  el.panel.addEventListener("dragover", (e) => { e.preventDefault(); el.panel.classList.add("dropping"); });
  el.panel.addEventListener("dragleave", () => el.panel.classList.remove("dropping"));
  el.panel.addEventListener("drop", (e) => {
    e.preventDefault();
    el.panel.classList.remove("dropping");
    add([...e.dataTransfer.files]);
  });

  el.chips.addEventListener("pointerdown", (e) => {
    const loop = app.loops().find((l) => l.id === e.target.closest(".rx-loop-chip")?.dataset.id);
    if (!loop || e.button !== 0) return;
    e.preventDefault();
    app.press(e, loop, () => {
      picked = loop.id;
      delete el.del.dataset.armed;
      render();
      app.audition(loop.id);
    });
  });
  async function change(patch) {
    const was = current();
    let now = null;
    try {
      now = await send(`/${was.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
      });
    } catch (e) {
      app.toast(e.message, { error: true });
    }
    if (now) app.changed(was, now);
    await load();
  }
  el.key.innerHTML = KEY_OPTIONS;
  el.beats.addEventListener("change", () => { el.beats.blur(); change({ beats: Number(el.beats.value) }); });
  el.key.addEventListener("change", () => {
    el.key.blur();
    const [key, scale] = el.key.value.split("|");
    change({ key: key || null, scale: scale || null });
  });
  const shiftBy = (d) => { const loop = current(); app.setShift(loop, app.shift(loop) + d); };
  el.down.addEventListener("click", () => shiftBy(-1));
  el.up.addEventListener("click", () => shiftBy(1));
  el.lay.addEventListener("click", () => app.lay(picked));
  el.own.addEventListener("click", () => app.append(picked));
  el.del.addEventListener("click", async () => {
    const loop = current();
    if (el.del.dataset.armed !== loop.id) {
      el.del.dataset.armed = loop.id;
      if (app.used().includes(loop.id)) app.toast("This remix uses it. Delete it anyway?");
      render();
      return;
    }
    delete el.del.dataset.armed;
    try {
      await send(`/${loop.id}`, { method: "DELETE" });
      picked = null;
    } catch (e) {
      app.toast(e.message, { error: true });
    }
    await load();
  });

  return { render, load, showPlaying };
}
