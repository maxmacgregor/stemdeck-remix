// remixPlayer.js: plays a remix from the song's decoded stems, gaplessly.
//
// The editor hands it a timeline of segments (remixModel.segments): stretches
// of the original song laid end to end. Nothing is rendered ahead: a scheduler
// looks LOOKAHEAD seconds ahead on the AudioContext clock and starts one
// AudioBufferSourceNode per stem per stretch, back to back. So an edit is heard
// at once: the timeline is swapped and playback carries on from where it was.
//
// Joins match the server's renderer (app/pipeline/remix_render.py): every join
// is a crossfade XFADE_SEC long, centred on the join. Where the music jumps to
// another place it is equal power; where it carries straight on in the original
// (only the mutes or level change) it is linear, which on the same audio adds
// back to exactly the original. A blend between two clips is a longer join: both
// play through it, the later one as the segment's `with` (remixModel.blendPieces), and
// where the bass is swapped it alone keeps the short join.
//
// A second song plays from its own stems, held beside the first one's under
// names that start with GUEST ("b:vocals"). A segment's `over` says which of them
// sound and from where, with joins of its own.
//
// Sound loops are held as LOOP + their id ("l:0123456789ab") and go round from
// where a segment's `loops` say. A one-shot is held the same way and played once
// from each of the timeline's `shots`, over whatever clips follow.
//
// Graph, per stem:  source -> clip gain (level, fades) -> join gain (crossfade)
//                   -> run gain (one per play, to stop cleanly) -> stem bus
//                   (base mix: level, mute, solo) -> master -> destination

import { XFADE_SEC } from "./remixModel.js";

export const GUEST = "b:";
export const LOOP = "l:";
const deckOf = (name) => [GUEST, LOOP].find((p) => name.startsWith(p)) ?? "";

const LOOKAHEAD = 1.5; // seconds scheduled ahead of the clock
const TICK_MS = 100;
const H = XFADE_SEC / 2;
const START_FADE = 0.005;
const HEADROOM = 0.7;
const STOP_FADE = 0.012;
const CURVE_N = 64;
const SHAPE_RATE = 100; // points a second in a blend's curve

const curve = (fn) => Float32Array.from({ length: CURVE_N }, (_, i) => fn(i / (CURVE_N - 1)));
const CURVES = {
  cut: { in: curve((x) => Math.sin((x * Math.PI) / 2)), out: curve((x) => Math.cos((x * Math.PI) / 2)) },
  cont: { in: curve((x) => x), out: curve((x) => 1 - x) },
};

const dbToGain = (db) => (db <= -60 ? 0 : 10 ** (db / 20));

export function createRemixPlayer({ onTime, onEnded } = {}) {
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try {
    ctx = new AC({ sampleRate: 44100, latencyHint: "interactive" });
  } catch {
    ctx = new AC();
  }
  const master = ctx.createGain();
  // Two songs added together can go over full scale. The export is turned down when it
  // would clip; here there is room left for it instead.
  master.gain.value = HEADROOM;
  master.connect(ctx.destination);

  // The click plays on its own bus, scheduled all the time so it can be turned on mid-song.
  const clickBus = ctx.createGain();
  clickBus.gain.value = 0;
  clickBus.connect(ctx.destination);
  const tone = (hz) => {
    const buf = ctx.createBuffer(1, Math.round(ctx.sampleRate * 0.04), ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) {
      const t = i / ctx.sampleRate;
      d[i] = Math.sin(2 * Math.PI * hz * t) * Math.exp(-t * 110) * 0.7;
    }
    return buf;
  };
  const clickTones = { strong: tone(1900), weak: tone(1200) };

  const buffers = new Map();
  const buses = new Map();
  const loopSeconds = new Map(); // loop -> how long one pass is
  const mix = new Map(); // stem -> { gainDb, mute }
  let solo = new Set();

  let segs = [];
  let clicks = []; // { t, strong } in timeline seconds
  let shots = []; // { t, id } in timeline seconds
  let total = 0;
  let loop = null; // { start, end } in timeline seconds
  let stopAt = null;
  let playing = false;
  let pausedPos = 0;
  let run = null;
  let timer = 0;
  let raf = 0;

  // ─── Loading ───────────────────────────────────────────────

  /**
   * Load a song's stems ({ name, url }) in place of whatever that song had:
   * `prefix` is "" for the first song, GUEST for the second. A stem that fails is
   * left out; if none load the old ones stay and this returns false. Call it paused.
   */
  async function load(stems, onProgress, prefix = "") {
    let done = 0;
    const loaded = new Map();
    await Promise.all(stems.map(async (s) => {
      try {
        const res = await fetch(s.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        loaded.set(prefix + s.name, await ctx.decodeAudioData(await res.arrayBuffer()));
      } catch (e) {
        console.warn(`[remix] could not load ${prefix}${s.name}:`, e);
      } finally {
        onProgress?.(++done, stems.length);
      }
    }));
    if (!loaded.size) return false;
    unload(prefix);
    for (const [name, buf] of loaded) hold(name, buf);
    return true;
  }

  function hold(name, buf) {
    buffers.set(name, buf);
    if (buses.has(name)) return;
    const bus = ctx.createGain();
    bus.connect(master);
    buses.set(name, bus);
    applyBus(name);
  }

  /** Load a sound loop, one pass of it `seconds` long (0 for a one-shot). Heard from the next setTimeline. */
  async function loadLoop(id, url, seconds) {
    const res = await fetch(url);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `HTTP ${res.status}`);
    const buf = await ctx.decodeAudioData(await res.arrayBuffer());
    loopSeconds.set(LOOP + id, seconds);
    hold(LOOP + id, buf);
  }

  /** Drop a song's stems, by its prefix, or one sound: LOOP + its id. */
  function unload(prefix) {
    for (const name of [...buffers.keys()]) {
      if (deckOf(name) !== prefix && name !== prefix) continue;
      buses.get(name)?.disconnect();
      buses.delete(name);
      buffers.delete(name);
    }
  }

  // ─── Base mix ──────────────────────────────────────────────

  function applyBus(name) {
    const bus = buses.get(name);
    if (!bus) return;
    const m = mix.get(name) || { gainDb: 0, mute: false };
    const audible = solo.size ? solo.has(name) : !m.mute;
    bus.gain.setTargetAtTime(audible ? dbToGain(m.gainDb) : 0, ctx.currentTime, 0.01);
  }

  function setStemMix(name, { gainDb = 0, mute = false }) {
    mix.set(name, { gainDb, mute });
    applyBus(name);
  }

  function setSolo(names) {
    solo = new Set(names);
    for (const name of buses.keys()) applyBus(name);
  }

  // ─── Position ──────────────────────────────────────────────

  function position() {
    if (!playing || !run) return pausedPos;
    const now = ctx.currentTime;
    const { anchors } = run;
    let a = anchors[0];
    for (let i = anchors.length - 1; i >= 0; i--) {
      if (anchors[i].ctx <= now) { a = anchors[i]; break; }
    }
    if (!a) return run.startPos;
    // Drop anchors the clock has passed, keeping the one in force.
    const keep = anchors.indexOf(a);
    if (keep > 8) anchors.splice(0, keep);
    return Math.min(a.end, a.pos + Math.max(0, now - a.ctx));
  }

  // ─── Scheduling ────────────────────────────────────────────

  function segIndexAt(pos) {
    for (let i = 0; i < segs.length; i++) if (pos < segs[i].at + segs[i].len - 1e-9) return i;
    return -1;
  }

  function limitPos() {
    if (loop) return loop.end;
    return stopAt != null ? Math.min(stopAt, total) : total;
  }

  function newRun(startPos) {
    const stemGains = new Map();
    for (const [name, bus] of buses) {
      const g = ctx.createGain();
      g.connect(bus);
      stemGains.set(name, g);
    }
    return {
      startPos,
      cursorPos: startPos,
      cursorCtx: ctx.currentTime + 0.03,
      first: true,
      wrapped: false,
      anchors: [],
      sources: [],
      stemGains,
      endCtx: null,
    };
  }

  /**
   * Start the stems of one song for [from, to) of a segment. `track` is what that
   * song plays: { srcStart, gain, plays(name), levels?, cut?, flat?, round? },
   * `cut` for a jump at the blend it is in, `flat` for one that sits the blend out, `round` for one that goes round and round; the
   * kinds are how it joins.
   */
  function scheduleTrack(seg, from, to, track, inKind, outKind) {
    const pre = inKind === "start" ? 0 : H;
    const post = outKind === "end" ? 0 : H;
    let ctxFrom = run.cursorCtx - pre;
    let srcFrom = track.srcStart + (from - seg.at) - pre;
    let dur = to - from + pre + post;
    // Before the song starts there is nothing to read: start that much later.
    if (srcFrom < 0 && !track.round) { ctxFrom -= srcFrom; dur += srcFrom; srcFrom = 0; }
    const now = ctx.currentTime;
    if (ctxFrom < now) { const skip = now - ctxFrom; ctxFrom = now; srcFrom += skip; dur -= skip; }
    if (dur <= 0.002) return;
    const ctxTo = ctxFrom + dur;
    const body = to - from;
    const xfade = Math.min(2 * H, body / 2 + Math.min(pre, post), dur / 2);

    // The clip's own level and fades, as a function of time within the segment.
    const { off, len } = seg.part || { off: 0, len: seg.len };
    const g = (x) => {
      const y = x + off;
      let v = seg.gain * track.gain;
      if (seg.fadeIn > 0 && y < seg.fadeIn) v *= Math.max(0, y / seg.fadeIn);
      if (seg.fadeOut > 0 && y > len - seg.fadeOut) v *= Math.max(0, (len - y) / seg.fadeOut);
      return v;
    };
    // In a blend, how far in or out it is as well.
    const blended = (x) => {
      const u = Math.max(0, Math.min(1, (x + seg.ramp.off) / seg.ramp.len));
      const r = seg.ramp.dir === "in" ? u : 1 - u;
      return g(x) * (track.cut ? Math.sin((r * Math.PI) / 2) : r);
    };
    const ramped = seg.ramp && !track.flat;
    const shaped = ramped || (seg.part && (seg.fadeIn > 0 || seg.fadeOut > 0));
    const steps = Math.max(1, Math.ceil(dur * SHAPE_RATE));
    const points = shaped && Array.from({ length: steps + 1 }, (_, i) => {
      const x = from - seg.at + ctxFrom - run.cursorCtx + (i / steps) * dur;
      return ramped ? blended(x) : g(x);
    });
    const x1 = to - seg.at;
    const atX = (x) => run.cursorCtx + (x - (from - seg.at));
    // Where the sound starts within the segment: past `from` when the song itself starts later.
    const x0 = Math.max(from - seg.at, from - seg.at + ctxFrom - run.cursorCtx);
    if (x0 >= x1) return;

    for (const [name, buf] of buffers) {
      if (!track.plays(name)) continue;
      const out = run.stemGains.get(name);
      if (!out) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const cg = ctx.createGain();
      const xg = ctx.createGain();
      src.connect(cg).connect(xg).connect(out);

      // Clip level and fades, with the stem's own level in the clip.
      const level = dbToGain(track.levels?.[name.slice(deckOf(name).length)] || 0);
      if (shaped) {
        cg.gain.setValueCurveAtTime(Float32Array.from(points, (v) => v * level), ctxFrom, dur);
      } else {
        cg.gain.setValueAtTime(level * g(x0), ctxFrom);
        if (seg.fadeIn > 0 && x0 < seg.fadeIn) {
          cg.gain.linearRampToValueAtTime(level * g(Math.min(seg.fadeIn, x1)), atX(Math.min(seg.fadeIn, x1)));
        }
        const foStart = seg.len - seg.fadeOut;
        if (seg.fadeOut > 0 && x1 > foStart) {
          if (x0 < foStart) cg.gain.setValueAtTime(level * g(foStart), atX(foStart));
          cg.gain.linearRampToValueAtTime(level * g(x1), atX(x1));
        }
      }

      // The join halves.
      if (inKind === "start") {
        xg.gain.setValueAtTime(0, ctxFrom);
        xg.gain.linearRampToValueAtTime(1, ctxFrom + START_FADE);
      } else {
        xg.gain.setValueCurveAtTime(CURVES[inKind].in, ctxFrom, xfade);
      }
      if (outKind !== "end") {
        xg.gain.setValueCurveAtTime(CURVES[outKind].out, Math.max(ctxFrom + xfade, ctxTo - xfade), xfade);
      }

      if (track.round) {
        const pass = loopSeconds.get(name);
        src.loop = true;
        src.loopEnd = pass;
        src.start(ctxFrom, ((srcFrom % pass) + pass) % pass);
        src.stop(ctxTo);
      } else {
        src.start(ctxFrom, srcFrom, dur);
      }
      run.sources.push({ src, ctxTo });
    }
  }

  /** The clicks in [from, to) of the timeline. */
  function scheduleClicks(from, to) {
    for (const c of clicks) {
      if (c.t < from - 1e-6) continue;
      if (c.t >= to - 1e-6) break;
      const at = run.cursorCtx + c.t - from;
      if (at < ctx.currentTime) continue;
      const src = ctx.createBufferSource();
      src.buffer = c.strong ? clickTones.strong : clickTones.weak;
      src.connect(clickBus);
      src.start(at);
      run.sources.push({ src, ctxTo: at + src.buffer.duration });
    }
  }

  /**
   * The one-shots that start in [from, to), and at the start of a run those still
   * ringing at `from`. Each is cut, with a short fade, where playback will stop.
   */
  function scheduleShots(from, to) {
    for (const s of shots) {
      const buf = buffers.get(LOOP + s.id);
      const out = run.stemGains.get(LOOP + s.id);
      if (!buf || !out || s.t >= to - 1e-9) continue;
      const late = Math.max(0, from - s.t);
      if (late > 0 && !run.first) continue;
      const room = limitPos() - Math.max(s.t, from);
      const left = buf.duration - late;
      if (left <= 0.002) continue;
      const at = Math.max(ctx.currentTime, run.cursorCtx + Math.max(0, s.t - from));
      const dur = Math.min(left, room);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      src.connect(g).connect(out);
      if (late > 0) {
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(1, at + START_FADE);
      }
      if (room < left && dur > START_FADE + H) {
        g.gain.setValueAtTime(1, at + dur - H);
        g.gain.linearRampToValueAtTime(0, at + dur);
      }
      src.start(at, late, dur);
      run.sources.push({ src, ctxTo: at + dur });
    }
  }

  function scheduleAhead() {
    if (!run) return;
    const horizon = ctx.currentTime + LOOKAHEAD;
    let guard = 0;
    while (run.cursorCtx < horizon && guard++ < 64) {
      const limit = limitPos();
      if (run.cursorPos >= limit - 1e-6) {
        if (loop && loop.end - loop.start > 0.05) {
          run.cursorPos = loop.start;
          run.wrapped = true;
          continue;
        }
        run.endCtx = run.cursorCtx;
        break;
      }
      const i = segIndexAt(run.cursorPos);
      if (i < 0) { run.endCtx = run.cursorCtx; break; }
      const seg = segs[i];
      const segEnd = seg.at + seg.len;
      const to = Math.min(segEnd, limit);
      const atSegStart = Math.abs(run.cursorPos - seg.at) < 1e-9;

      // How a song joins at each end of this piece, given where its own cuts are.
      const inKind = (xIn) => {
        if (run.first) return "start";
        return run.wrapped || (atSegStart && xIn) ? "cut" : "cont";
      };
      const outKind = (xOut) => {
        if (loop && Math.abs(to - loop.end) < 1e-9) return "cut";
        if (to >= limit - 1e-9) return "end";
        return xOut ? "cut" : "cont";
      };

      for (const part of seg.with ? [seg, seg.with] : [seg]) {
        // One song's stems. Where the bass is swapped it is a track of its own, joined at its cut.
        const deck = (side, prefix, plays, gain) => {
          const track = { srcStart: side.srcStart, gain, levels: side.levels, cut: side.cut };
          const swaps = part.bass !== undefined;
          const bass = prefix + "bass";
          scheduleTrack(part, run.cursorPos, to, { ...track, plays: (n) => plays(n) && !(swaps && n === bass) }, inKind(side.xIn), outKind(side.xOut));
          if (!part.bass) return;
          const comes = part.ramp.dir === "in";
          scheduleTrack(part, run.cursorPos, to, { ...track, flat: true, plays: (n) => n === bass && plays(n) }, inKind(comes && side.cut), outKind(!comes && side.cut));
        };
        deck(part, "", (n) => !deckOf(n) && !part.mute.includes(n), 1);
        const { over } = part;
        if (over) deck(over, GUEST, (n) => deckOf(n) === GUEST && over.stems.includes(n.slice(GUEST.length)), over.gain);
        for (const l of part.loops || []) {
          const track = { srcStart: l.srcStart, gain: 1, round: true, cut: l.cut, plays: (n) => n === LOOP + l.id && loopSeconds.get(n) > 0 };
          scheduleTrack(part, run.cursorPos, to, track, inKind(l.xIn), outKind(l.xOut));
        }
      }
      scheduleShots(run.cursorPos, to);
      scheduleClicks(run.cursorPos, to);
      run.anchors.push({ ctx: run.cursorCtx, pos: run.cursorPos, end: to });
      run.cursorCtx += to - run.cursorPos;
      run.cursorPos = to;
      run.first = false;
      run.wrapped = false;
    }
    // Forget sources that have finished.
    const now = ctx.currentTime;
    run.sources = run.sources.filter((s) => s.ctxTo > now - 0.5);
  }

  function stopRun() {
    if (!run) return;
    const old = run;
    run = null;
    const now = ctx.currentTime;
    for (const g of old.stemGains.values()) {
      g.gain.cancelScheduledValues(now);
      g.gain.setValueAtTime(g.gain.value, now);
      g.gain.linearRampToValueAtTime(0, now + STOP_FADE);
    }
    for (const { src } of old.sources) {
      try { src.stop(now + STOP_FADE + 0.005); } catch { /* already stopped */ }
    }
    setTimeout(() => {
      for (const g of old.stemGains.values()) { try { g.disconnect(); } catch { /* gone */ } }
    }, 200);
  }

  function startRun(pos) {
    run = newRun(pos);
    scheduleAhead();
  }

  function tick() {
    if (!playing) return;
    scheduleAhead();
    if (run?.endCtx != null && ctx.currentTime >= run.endCtx) {
      const end = limitPos();
      stopRun();
      playing = false;
      pausedPos = end;
      clearInterval(timer);
      cancelAnimationFrame(raf);
      onTime?.(pausedPos);
      onEnded?.();
    }
  }

  function frame() {
    if (!playing) return;
    onTime?.(position());
    raf = requestAnimationFrame(frame);
  }

  // ─── Transport ─────────────────────────────────────────────

  function play(from) {
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    let pos = from ?? pausedPos;
    if (pos >= limitPos() - 0.01) pos = loop ? loop.start : 0;
    if (loop && (pos < loop.start || pos >= loop.end)) pos = loop.start;
    stopRun();
    playing = true;
    startRun(Math.max(0, pos));
    clearInterval(timer);
    timer = setInterval(tick, TICK_MS);
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(frame);
  }

  function pause() {
    if (!playing) return;
    pausedPos = position();
    playing = false;
    stopRun();
    clearInterval(timer);
    cancelAnimationFrame(raf);
    onTime?.(pausedPos);
  }

  function seek(pos) {
    const p = Math.max(0, Math.min(total, pos));
    if (playing) {
      stopRun();
      startRun(p);
    } else {
      pausedPos = p;
    }
    onTime?.(p);
  }

  /** Swap the timeline. Playing carries on from the same position. */
  function setTimeline(nextSegs, nextTotal, { keepPosition = true, clicks: nextClicks = [], shots: nextShots = [] } = {}) {
    const pos = keepPosition ? position() : 0;
    segs = nextSegs;
    clicks = nextClicks;
    shots = nextShots;
    total = nextTotal;
    if (playing) {
      stopRun();
      startRun(Math.min(pos, Math.max(0, total - 0.001)));
    } else {
      pausedPos = Math.min(pos, total);
    }
  }

  function setLoop(range) {
    const next = range && range.end - range.start > 0.05 ? { start: range.start, end: range.end } : null;
    const same = (!next && !loop) || (next && loop
      && Math.abs(next.start - loop.start) < 1e-9 && Math.abs(next.end - loop.end) < 1e-9);
    if (same) return;
    loop = next;
    if (playing) {
      const pos = position();
      stopRun();
      startRun(loop && (pos < loop.start || pos >= loop.end) ? loop.start : pos);
    }
  }

  function setClick(on) {
    clickBus.gain.setTargetAtTime(on ? 1 : 0, ctx.currentTime, 0.005);
  }

  function setStopAt(t) {
    stopAt = t;
  }

  // ─── Visuals ───────────────────────────────────────────────

  /**
   * Peak envelopes per stem of one song (`prefix` as for load), `rate` points a second: Map<name, Float32Array>.
   * Worked through in slices so a long song never blocks the page.
   */
  async function envelopes(rate = 100, prefix = "") {
    const out = new Map();
    for (const [name, buf] of [...buffers]) {
      if (deckOf(name) !== prefix) continue;
      const hop = Math.max(1, Math.round(buf.sampleRate / rate));
      const n = Math.ceil(buf.length / hop);
      const env = new Float32Array(n);
      const chans = [];
      for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
      for (let i = 0; i < n; i++) {
        let m = 0;
        const a = i * hop;
        const b = Math.min(buf.length, a + hop);
        for (const ch of chans) {
          for (let j = a; j < b; j += 4) {
            const v = ch[j] < 0 ? -ch[j] : ch[j];
            if (v > m) m = v;
          }
        }
        env[i] = m;
        if (i % 20000 === 19999) await new Promise((r) => setTimeout(r, 0));
      }
      out.set(name.slice(prefix.length), env);
    }
    return out;
  }

  return {
    load,
    loadLoop,
    unload,
    play,
    pause,
    seek,
    setTimeline,
    setLoop,
    setStopAt,
    setClick,
    setStemMix,
    setSolo,
    position,
    envelopes,
    isPlaying: () => playing,
    duration: () => total,
    stems: () => [...buffers.keys()],
    /** One channel of a stem as it is loaded, or null: { data, sampleRate }. */
    samples: (name) => {
      const buf = buffers.get(name);
      return buf ? { data: buf.getChannelData(0), sampleRate: buf.sampleRate } : null;
    },
    bufferDuration: () => Math.max(0, ...[...buffers.values()].map((b) => b.duration)),
    destroy() {
      pause();
      ctx.close().catch(() => {});
    },
  };
}
