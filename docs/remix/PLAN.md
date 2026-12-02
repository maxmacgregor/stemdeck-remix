# Remix plan

<sub>Fork notes. Not part of upstream StemDeck. Last updated 2026-12-02.</sub>

The working plan for turning this StemDeck fork into a remix tool. Read
[TOUR.md](TOUR.md) for where things live in the code. Update this file when a decision
changes or a milestone moves.

## The vision

Take an existing song and make your own version of it:

- **Rearrange it.** Reorder, repeat or cut sections, and build your own flow.
- **Extend it.** Add a longer intro or outro, for example a DJ-friendly edit.
- **Rebalance it.** Change the stem levels, and change them section by section, not just
  once for the whole song.

Everything happens on the user's own machine, as in StemDeck. This is a personal project:
nothing goes back to upstream StemDeck.

## Status

| | |
|---|---|
| Fork runs (Linux, cloud session) | Done. Import, separation, beat grid and sections all work on CPU |
| Fork runs (Windows, Max's machine) | `run.bat` written with NVIDIA support, not yet confirmed working |
| Proof of concept | Done. A bar-aligned extended edit of the test song sounds right (below) |
| Milestone 1 | Not started |

## Decisions so far

1. **Build inside StemDeck, as a new Remix mode.** Reuse the library, import, Demucs
   separation, beat grid, section detection, the Web Audio engine, EQ/master and export.
   Rejected: using StemDeck only as a backend under a new frontend (throws away the studio
   and the audio engine), and a hard fork that never pulls upstream (gives up their fixes too
   early).
2. **Keep the fork easy to merge from upstream.** Remix code goes in new files
   (`app/core/arrangement.py`, `app/pipeline/remix_render.py`, `static/js/remix/`, and so on).
   Edits to upstream files stay small and few.
3. **Bars are the unit, not seconds.** Clips start and end on bar lines from the beat grid.
   Cutting on bars is what keeps the groove intact across joins (see the findings).
4. **Sections are a palette, the arrangement is the remix.** Detected or hand-edited
   sections are labels on the original timeline. A remix is a separate, ordered list of
   **clips** that refer to bar ranges of the original and can repeat, skip and reorder them.
5. **A remix is saved on the server,** in the song's `metadata.json`. StemDeck saves the
   studio mix in the browser, but a remix has to be rendered and exported, so the server
   needs it. A remix will most likely be a StemDeck **version** with an arrangement
   attached, since versions already mean "another take on this song, no extra audio".
6. **Backend first.** The first milestone renders remixes from data, with tests and no UI,
   so we can hear results before building the editor.

## Test song: Amaarae, "sweeeet"

Short (1:51), 89–90 BPM, E minor. It is a good example because it has clear room for a
longer intro and outro.

**What StemDeck detected:**

| Start | End | Detected as |
|---|---|---|
| 0:00 | 0:39 | Verse |
| 0:39 | 0:55 | Verse |
| 0:55 | 1:25 | Chorus |
| 1:25 | 1:51 | Outro |

**What is actually there**, measured from each stem's level per bar (one bar ≈ 2.65 s):

| Bars | Time | What's playing |
|---|---|---|
| 0–4 | 0:00–0:11 | Intro: drums and "other" only |
| 4–7 | 0:11–0:19 | Vocals come in, no bass yet |
| 7–25 | 0:19–1:05 | Full band |
| 25–31 | 1:05–1:21 | Breakdown: bass drops out |
| 31–41 | 1:21–1:47 | Full band again, then the song ends |

## Findings

- **Automatic sections are a rough draft.** They missed the intro, the vocal entry and the
  breakdown, and two of the boundaries (0:39 and 0:55) fall half a beat off the grid. The
  editor needs to make fixing them quick, with snapping to bar lines.
- **The music changes on a steady 4-beat bar grid counted from the first detected beat.**
  Every change above falls on a multiple of 4 beats.
- **But the beat grid's own bar data disagrees.** `stems/beats.json` has a `bars` field that
  claims meter changes (2 beats per bar at beat 36, 3 at beat 48). The prototype ignored it
  and counted 4 beats per bar from beat 0. Which to trust, and how the user corrects it, is
  open (see below).
- **Cutting on bar lines with a 12 ms equal-power crossfade is clean.** The prototype
  checked four joins: no clicks, and a beat tracker on the result holds a steady 89 BPM
  through all of them.
- **Stems are the advantage over an ordinary audio editor.** The prototype's extended outro
  is the real outro with the vocals muted, then drums alone fading out. That can't be done
  by cutting a stereo mix.

## The proof of concept

`scripts/remix/prototype_render.py` renders a list of bar-aligned clips from a song's
stems. `docs/remix/examples/sweeeet-extended.json` is the arrangement used:

| # | Clip | Bars | Change |
|---|---|---|---|
| 1 | Intro | 0–4 | |
| 2 | Intro again | 0–4 | makes an 8-bar intro |
| 3 | The song as written | 4–41 | |
| 4 | Outro | 33–41 | vocals muted |
| 5 | Outro, drums only | 33–37 | fades out |

The result goes from 1:51 to 2:30.

```bash
uv run python scripts/remix/prototype_render.py <job_id> docs/remix/examples/sweeeet-extended.json out.mp3
```

It is throwaway code: it has no tests, it reads `jobs/<job_id>` directly, and it skips EQ
and the master. Milestone 1 replaces it.

## Arrangement data model (draft)

Subject to change in milestone 1. Saved in `metadata.json`, attached to a version.

```json
{
  "id": "a1b2c3",
  "name": "Extended edit",
  "grid": { "beats_per_bar": 4, "first_downbeat": 0 },
  "clips": [
    {
      "id": "c1",
      "label": "Intro",
      "from_bar": 0,
      "to_bar": 4,
      "stems": { "vocals": { "gain_db": 0, "mute": false } },
      "fade_in_bars": 0,
      "fade_out_bars": 0
    }
  ]
}
```

- `from_bar` / `to_bar` index the original song's bar grid. Bar 0 also keeps the audio
  before the first beat.
- `stems` holds overrides only. A stem that isn't listed plays at the remix's base mix.
- `grid` records the bar grid the clips were made against, so a later edit to the beat grid
  can't move clips silently.

## Milestones

### 1. Arrangement data and rendering (backend only)

- `app/core/arrangement.py`: the model and validation, written in the style of
  `app/core/versions.py` (pure functions, tolerant of damaged records).
- Routes to save, load and delete arrangements.
- `app/pipeline/remix_render.py`: renders an arrangement to WAV/MP3, reusing the EQ and
  master chain from `fx_filters.py` and `mastering.py`.
- Tests for the model, the routes and the renderer (join quality, length, mutes).

**Done when** the "sweeeet" extended edit can be saved through the API and exported with no
script.

### 2. Bar grid and section clean-up

- Show bar lines on the timeline and snap section edges to them.
- Decide how bars are counted (the open question below) and let the user fix the first
  downbeat.
- Possibly a section suggestion built from per-stem energy changes, which found the real
  structure of the test song better than the detector did.

**Done when** fixing "sweeeet"'s sections to match the real structure takes under a minute.

### 3. Remix mode playback and editor

- A Remix mode (`static/js/mode.js` already supports a mix per mode).
- A strip of clip blocks under the waveform: drag to reorder, duplicate, delete, drag a
  section in to add it.
- Gapless arrangement playback in the browser. Each clip is a scheduled
  `AudioBufferSourceNode` on the shared clock, with the same short crossfades as the
  renderer.
- The playhead and the transport have to work in remix time, which is no longer the same
  as the original song's time. This is the hardest part of the project.

### 4. Per-clip mix

- Stem levels and mutes for each clip, applied as gain automation at the clip boundaries.
- Fades in and out per clip, and crossfades between clips.

### 5. Later ideas

- Export a remix as a REAPER project with the clips already cut and placed (StemDeck can
  already export stems as a REAPER project).
- Transitions such as filter sweeps.
- Suggested 8- and 16-bar phrases.
- Tempo or key change across a whole remix.
- Presets such as "DJ extended edit".

## Open questions

- **How bars are counted.** Trust the `bars` field in `beats.json`, use a steady grid from
  the first beat as the prototype does, or a steady grid with a user-set first downbeat?
  Songs with real meter changes need some answer.
- **How a remix relates to versions.** Is every remix a version, or can a version hold
  several arrangements?
- **Where the base mix comes from.** The studio mix lives in the browser. Should a remix
  copy it when created, or keep its own from the start?
- **Rendering in the browser or on the server.** The server renders for export either way.
  Should playback use the same server render (simpler, but slower to update), or schedule
  clips live in the browser (instant, but two implementations to keep in step)? The plan
  above assumes the browser.

## Environment notes

- Max develops on **Windows**, with an NVIDIA RTX 3060 Ti (8 GB) and a Ryzen 5 3600. Start the
  fork with `run.bat`, since `run.sh` is bash only. It finds the GPU and installs the CUDA
  12.4 build of torch 2.6.0 once; `run.bat cpu` forces the CPU. See `CLAUDE.md` for why a
  plain `uv sync` must not be run on that machine.
- Turn on **Detect structure** in the import bar before importing, or songs get no sections.
  Running the test suite can switch this back off.
- Pull requests go to `maxmacgregor/stemdeck-remix`, never to `stemdeckapp/stemdeck`.
