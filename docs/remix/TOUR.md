# A tour of StemDeck, for building a remix tool

<sub>Fork notes. Not part of upstream StemDeck.</sub>

The goal is to take an existing song and make your own version: reorder or repeat sections,
cut some out, and rebalance the stems section by section. This tour covers the parts of
StemDeck that goal touches and leaves out the rest (karaoke, video, lyrics, desktop shell).

## The shape of the app

```
browser (static/js, vanilla ES modules, Web Audio)
   │  REST + SSE
   ▼
FastAPI (app/main.py, app/api/*.py)
   │
   ├── job queue → pipeline (app/pipeline/runner.py)
   │      analyze → separate (Demucs, subprocess) → beatgrid → sections → store
   │
   └── jobs/<job_id>/        one folder per song
          source.wav           the original
          metadata.json        everything known about the song (sections included)
          stems/*.mp3          vocals, drums, bass, guitar, piano, other, mix
          stems/beats.json     beat and downbeat times
          stems/peaks.json     waveform peaks for drawing
```

Heavy ML work runs in **separate worker processes** (`demucs_worker.py`, `section_worker.py`,
`transcribe_worker.py`, `vocal_split_worker.py`), so a crash or a stuck model never takes the
server down. Follow that pattern for any new model work.

## 1. Getting a song in: the import pipeline

| File | What it does |
|---|---|
| `app/api/jobs.py` → `POST /api/jobs` | Takes an upload or a URL and queues a job |
| `app/pipeline/jobqueue.py` | Runs one job at a time |
| `app/pipeline/runner.py` | The stages in order. **Read this first**: it is about 600 lines and shows the whole flow |
| `app/pipeline/analyze.py` | BPM, key, loudness (librosa, pyloudnorm) |
| `app/pipeline/separate.py` + `demucs_worker.py` | Stem separation with `htdemucs_6s` |
| `app/pipeline/beat_detect.py`, `beatgrid.py` | Beats and downbeats with beat-this; librosa as the fallback |
| `app/pipeline/sections.py` + `section_worker.py` + `section_refine.py` | Song structure with All-In-One |
| `app/pipeline/collect.py`, `stem_storage.py` | Mixes and measures the stems, computes waveform peaks, compresses to MP3 |

`metadata.json` is what the server knows about a song after import. `GET /api/jobs/{id}`
returns it as JSON. Try it on a song in your library: it is the quickest way to see what you
have to work with.

## 2. Sections: the core of a remix

This is the most important existing feature for your idea.

**Detection.** Off by default. Turn on *Detect structure* in the import bar (or set
`STEMDECK_AUTO_SECTIONS=1`). After separation, `detect_sections()` (`app/pipeline/sections.py`)
runs the All-In-One model on the stems in a subprocess. `section_refine.py` snaps the
boundaries, and `normalize_sections()` turns the output into:

```json
{"id": "auto-002", "name": "Chorus", "kind": "chorus", "start": 39.99, "end": 59.98, "color": "#4a7fff"}
```

`kind` is one of intro, verse, chorus, bridge, inst, solo, break, outro or part. The sections
are saved in `metadata.json` with `sections_source: "automatic"`.

**Editing.** `static/js/sections.js` draws the bar above the waveform. You can drag, resize,
rename, lock, add or delete a section, or loop one. Each change is saved with
`PATCH /api/jobs/{id}/sections` (`app/api/jobs.py`), which overwrites the list.

**What's missing for remixing.** Sections here are *labels on a timeline*. They never cover
the same time twice, they are kept in song order, and playback always runs through the song
from start to end. A remix needs an **arrangement**, an ordered list that refers to sections
and can repeat, skip or reorder them. That is the main new idea to build.

## 3. Playback: the audio engine

| File | What it does |
|---|---|
| `static/js/player.js` | Loads a song, builds the lanes, picks an engine (about 2,400 lines; the hub) |
| `static/js/audioEngine.js` | **The desktop engine.** Decodes each stem into an `AudioBuffer` and plays them all from one `AudioContext` clock |
| `static/js/chunkedAudioEngine.js` | The mobile engine: streams WAV in chunks with HTTP Range requests |
| `static/js/tempoStage.js`, `pitchBus.js` | Speed and key change (SoundTouch worklet) |
| `static/js/fxChain.js`, `eqEngine.js`, `masterEngine.js` | Per-lane EQ and effects, master bus |
| `static/js/transport.js`, `loopRegion.js` | Play, stop, seek, loop |

The graph, from the header of `audioEngine.js`:

```
per-stem AudioBufferSourceNode → GainNode (vol/mute/solo) → fx slot (EQ)
  → AnalyserNode (VU) → pitch bus → SoundTouch → masterGain → master fx → destination
```

Because every stem is already a decoded `AudioBuffer`, playing a **rearranged** song needs no
new audio files. You schedule `AudioBufferSourceNode.start(when, offset, duration)` once per
arranged section, back to back on the context clock. That's the natural way to do remix
playback, but it adds a second clock: today "song time" and "playhead time" are the same,
and an arrangement separates them. Expect the work to land in `audioEngine.js` and in how
`player.js` and `transport.js` report position.

Watch for clicks at the joins: a short gain ramp (about 5–20 ms) at each cut, and snapping cuts
to downbeats from `beats.json`, will matter a lot.

## 4. The mix: levels, mute, solo, EQ

| File | What it does |
|---|---|
| `static/js/mixer.js` | Per-lane volume, mute and solo. The state is saved under `mixKey(jobId, mode, versionId)` |
| `static/js/utils.js` → `storeGet` / `storeSetDebounced` | Storage: localStorage in a browser, a Tauri store file in the desktop app |
| `static/js/mode.js`, `modeStems.js` | Practice, Advanced, Karaoke and Performance each keep their own mix |
| `app/core/versions.py`, `static/js/versions.js`, `versionScope.js` | **Versions**: named variants of a song that share the stem files, each with its own mix |

Two things to know:

1. **The mix is saved in the browser, not on the server.** The server sees it only when you
   export. A remix (the arrangement plus the mix for each section) will need to be rendered
   or shared, so it probably belongs on the server, in `metadata.json` next to `sections` and
   `versions`.
2. **Versions are close to what a remix is**: several named takes on one song with no extra
   audio on disk. A remix could be a version with an arrangement attached. Read
   `app/core/versions.py`. Its docstring is a good model for how upstream keeps data
   backwards compatible.

The mix today is **static across the song**. Rebalancing per section ("drums down in verse 2,
vocals out in the last chorus") means gain automation: a gain value for each section, applied
with `gain.setValueAtTime` / `linearRampToValueAtTime` at the section boundaries.

## 5. Exporting

| Endpoint | Code |
|---|---|
| `GET /api/jobs/{id}/mixdown.{wav,mp3,...}` | `app/api/stems.py` → `get_mixdown`. Sums the stems with gains, pitch, trim, click, EQ and master, using FFmpeg |
| `GET /api/jobs/{id}/stems/all.zip` (`reaper=1` for a REAPER project) | `app/api/stems.py`, `app/pipeline/reaper_project.py` |
| `app/pipeline/fx_filters.py`, `mastering.py` | Turn the studio EQ and master settings into FFmpeg filters, so the export sounds like the browser |

The mixdown renders one contiguous stretch (`start`/`end`) of the song. A remix export needs
a renderer that cuts the arranged sections from each stem, applies the per-section gains,
crossfades the joins (FFmpeg `atrim` + `acrossfade`/`afade` + `concat`, or numpy), and then
runs the same EQ and master chain. `reaper_project.py` is worth reading too: exporting a
remix as a REAPER project with the items already cut and arranged would be a cheap,
high-value feature.

## 6. Where new remix code could go

A suggestion, not a decision:

| Piece | Where |
|---|---|
| Arrangement data model and validation | new `app/core/arrangement.py` (pure, testable, modeled on `versions.py`) |
| Save and load an arrangement | new routes beside `PATCH /sections` in `app/api/jobs.py`, or a new `app/api/remix.py` |
| Render a remix | new `app/pipeline/remix_render.py`, reusing `fx_filters.py` and `mastering.py` |
| Arrangement playback | `audioEngine.js`, or a new `remixEngine.js` that wraps it |
| Arrangement UI (drag section blocks into an order) | new `static/js/remix/` |
| A Remix mode | `static/js/mode.js` already supports per-mode lanes and mixes |

## Suggested first hour

1. Import two or three real songs you know well with **Detect structure** on. Check how
   good the automatic sections are, because the whole remix concept depends on them.
2. Open `jobs/<id>/metadata.json` and `stems/beats.json` for one of them.
3. Read `app/pipeline/runner.py` from top to bottom.
4. Read the first 150 lines of `static/js/audioEngine.js`, then `function play` and `function seek` (around line 360).
5. Read `app/core/versions.py`.
6. Then decide the first slice. The smallest useful one is probably *play sections in a custom
   order, with clean joins*, without any per-section mix yet.
