# Remix plan

<sub>Fork notes. Not part of upstream StemDeck. Last updated 2026-12-22.</sub>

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
| Milestones 1–4 (first pass) | Built on `claude/song-section-arrangement-f9e5c0`: the Arrange screen, saved remixes, browser playback and WAV/MP3 export. Tested on Windows against a real song |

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
5. **Remixes are saved on the server, in `jobs/<id>/remixes.json`.** Not `metadata.json`:
   the pipeline rewrites that file wholesale and would drop them. A song can have several
   named remixes (up to 32), and they are independent of StemDeck versions.
6. **The editor is its own Arrange screen** (`static/remix.html`), opened with the Remix
   button on the studio's Sections bar. It has its own lean player instead of bending the
   studio's transport to remix time.
7. **Bars come from a steady count with a user-set downbeat.** The detected beats are
   evened out first (a beat much too close to the last is dropped, a gap of a missed beat
   is filled), then counted in groups of `beats_per_bar` from the `downbeat` beat. The `bars`
   field in `beats.json` is ignored. Bar 0 keeps the audio before the first downbeat, and
   the last bar runs to the end of the song. Python (`bar_starts`) and JS (`barStarts`)
   must agree; `tests/fixtures/remix_grid_cases.json` holds the cases both test against.
8. **Playback is scheduled in the browser; export renders on the server.** Both use the
   same joins: a 12 ms crossfade centred on each join, equal power where the music jumps
   and linear where the next clip carries straight on in the source, so splitting a clip
   and playing it in order is bit-exact. A remix is exactly as long as its clips added up.
   A clip's `blend` makes the join into it longer by the same rules: each clip plays on past
   the join, or starts before it, by half the blend. The length does not change. A blend takes
   at most half of either clip, and a fade at the same join wins over it
   (`remix_render._join_width`, `remixModel.blendWidth`).

9. **Two songs play at one steady tempo.** A real recording's beats wander, so two of them
   never stay together on their own. A remix with a second song plays both from copies of
   their stems conformed to one exact BPM (`app/pipeline/steady.py`, built on the export's
   `grid_lock.py`), and the second song's are also moved to fit the first one's key. The
   copies are kept in `jobs/<id>/steady/`, the last three per song. Clips keep the same bar
   numbers with or without a steady tempo.
10. **The second song hangs off the clips.** A clip's `over` says which of the second song's
    stems play over it and from where (a bar, plus beats past it), so it moves, copies and
    splits with the clip. One second song per remix; each `over` names its song, so more could
    come later without changing the data.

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

## Remix data model

One entry of `jobs/<id>/remixes.json` (`{"remixes": [...]}`), checked by
`app/core/arrangement.py`:

```json
{
  "id": "a1b2c3d4",
  "name": "Extended edit",
  "grid": { "beats_per_bar": 4, "downbeat": 0 },
  "clips": [
    {
      "id": "c1",
      "label": "Intro",
      "color": "#8391a5",
      "from_bar": 0,
      "to_bar": 4,
      "mute": ["vocals"],
      "gain_db": 0,
      "fade_in": 0,
      "fade_out": 2,
      "levels": { "drums": -6 },
      "blend": 0,
      "over": { "job_id": "b1b2c3d4e5f6", "from_bar": 8, "skip": 0, "stems": ["vocals"], "gain_db": 0 }
    }
  ],
  "mix": { "vocals": { "gain_db": -3, "mute": false } },
  "bpm": 124,
  "guest": {
    "job_id": "b1b2c3d4e5f6",
    "grid": { "beats_per_bar": 4, "downbeat": 0 },
    "semitones": 3,
    "mix": {}
  },
  "created_at": 0,
  "updated_at": 0
}
```

- `from_bar` (inclusive) and `to_bar` (exclusive) index the original song's bar grid.
- `mute` lists the stems silenced in that clip; `gain_db` is the clip's level; `fade_in`
  and `fade_out` are in bars. `levels` turns single stems up or down in dB, and `blend` is how
  many bars the clip before takes to become this one.
- `mix` is the remix's base level and mute for each stem, under every clip.
- `bpm` is the steady tempo, or null to follow the song. `guest` is the second song, and needs
  a `bpm`. `over` is what a clip plays from it, or null.
- `grid` is the bar count the clips were made against, so a change to it is deliberate.

API, under `/api/jobs/{job_id}/remixes`: `GET` (the song's facts plus its remixes), `POST`,
`PUT /{id}`, `DELETE /{id}`, and `GET /{id}/export.wav` or `export.mp3`.

## Milestones

Milestones 1 to 4 have a first pass on `claude/song-section-arrangement-f9e5c0`. What is
not done yet is listed under each.

### 1. Arrangement data and rendering (backend only): done

- `app/core/arrangement.py`: the model and validation, written in the style of
  `app/core/versions.py` (pure functions, tolerant of damaged records).
- Routes to save, load and delete arrangements.
- `app/pipeline/remix_render.py`: renders an arrangement to WAV/MP3. **Not yet:** the
  studio's EQ and master chain (`fx_filters.py`, `mastering.py`) are not applied.
- Tests for the model, the routes and the renderer (join quality, length, mutes).

**Done when** the "sweeeet" extended edit can be saved through the API and exported with no
script.

### 2. Bar grid and section clean-up: partly done

- Done: bar lines on both timelines, every clip edge snaps to them, and beats per bar and
  the downbeat are set in the Arrange screen's toolbar.
- Done: a snap size (1, 2, 4, 8 or 16 bars, counted from each clip's or section's start)
  for the ruler, clip trims and bars picked on the original. Dragging along the remix's
  ruler picks a run of bars on the snap, which can be split out, duplicated, copied, cut,
  removed, looped or dragged to a new place in one step.
- Not yet: snapping the studio's own section edges to bars.
- Possibly a section suggestion built from per-stem energy changes, which found the real
  structure of the test song better than the detector did.

**Done when** fixing "sweeeet"'s sections to match the real structure takes under a minute.

### 3. Remix playback and editor: done

- The Arrange screen (`static/remix.html`, `static/js/remix/`): the original song with its
  sections on top, the arrangement below, an inspector and a mixer.
- Clips can be dragged to reorder (Alt copies), cut, copied, pasted, duplicated, split at
  the playhead, trimmed by their edges and nudged. Sections or a dragged bar range come in
  from the original. Undo and redo cover every edit, and the remix saves itself.
- Gapless playback: a lookahead scheduler with one `AudioBufferSourceNode` per stem per
  stretch of clips, swapped live when the arrangement changes.

### 4. Per-clip mix: done

- Done: per-clip stem mutes, clip level, fades in and out, and a base mix per remix.
- Done: a level for each stem in a clip (`clip.levels`, and `over.levels` for the second song),
  and a blend from one clip into the next, up to 16 bars in the menu (`clip.blend`). The bass
  stems change over on the join instead of blending, so two basslines never play together
  (`clip.bass_swap`, on unless turned off).

### 5. A second song: first pass done

- Done: pick another song from the library (sorted by how well its tempo and key fit), lay its
  vocals or instrumental over the selected clips or the whole remix, change its key, downbeat,
  stems and levels. MP3 exports carry the title, artist, tempo and key.
- Done: MP3 exports have hot cues at the start of each part (up to 8) and, at a steady tempo,
  a beat grid, in Serato's tags (`app/pipeline/serato_tags.py`), which Mixxx reads too. Not
  yet opened in either.
- Not checked yet: real separated songs. It has only been tried on synthetic ones.
- Done: the second song's sections (8-bar phrases when it has none) dragged into the arrangement
  as clips of their own. Such a clip still names bars of the first song, to set its length, with
  every stem muted.
- Done, for getting on beat: a new remix's bar 1 is where the detector mostly heard bars begin
  (`suggest_grid`), a click plays on either song or the remix, and adding a second song measures
  how far each song's drums sit from its beats and nudges it so they hit together
  (`static/js/remix/beatAlign.js`, `guest.nudge_ms`). **Fix beat** on either song corrects a wrong
  count in place: half, double, tapped or typed (then fitted to the drums), slid, or bar 1 moved.
  It saves the same correction as the studio's grid editor, and clips stay on the same music
  (`static/js/remix/beatFix.js`, `recount`, `POST /api/jobs/{id}/tempo`).
  That covers every remix of the corrected song, and every remix of the song on screen that has it
  as its second song. Remixes of other songs that use it as their second song are not updated.
- Done: the second song is turned up or down as a whole to be as loud as the first, by LUFS
  (`guest.gain_db`, `loudnessMatch`), when it is added or on **Match loudness** in the mixer.
- Done: a rekordbox export (`app/pipeline/rekordbox.py`): a WAV in the `rekordbox` folder and
  `stemdeck.xml` beside it, with cues and beat grid. Not yet opened in rekordbox.
- Not yet: a steady tempo more than 25% from a song's own and
  cue points for Traktor.

### 6. Sound loops: first pass done

- Done: bring in loops of your own (`app/core/loops.py`), matched to the remix's tempo and
  repeated under the clips that name them (`clip.loops`), with a level each (`loop_mix`). They
  belong to the library, not to a song. Their length comes from a tempo in the file name, or the
  power of two nearest the remix's tempo, and can be changed.
- Done: a loop is moved to the song's key. Its own comes from the file name or, for one with held
  notes, is detected (`loop_audio.detect_key`); drums are left alone. The move belongs to the remix
  (`loop_mix[id].semitones`) and can be changed.
- Done: one-shots, sounds of 0 beats that play once from a beat of a clip (`clip.shots`, `at` in
  beats) and ring on past its end. They move, split and trim with the clip.
- Not yet: levelling a loop to the song by itself, and lining a riser up by its end.

### 7. Getting a remix out: done

- WAV, MP3 and rekordbox (above), and a zip of stems that line up and add up to the remix
  (`app/pipeline/remix_stems.py`).
- **New song** saves the remix in the library as a song of its own, with stems, beat grid and
  sections, so it can be remixed or used as a second song. Loops and one-shots go in its Other stem.

### 8. Later ideas

- Export a remix as a REAPER project with the clips already cut and placed (StemDeck can
  already export stems as a REAPER project).
- Transitions such as filter sweeps.
- Suggested 8- and 16-bar phrases.
- Key change across a whole remix (a steady tempo is done).
- Presets such as "DJ extended edit".

## Open questions

- **Songs with real meter changes.** The steady count fits most songs. One with a genuine
  change of meter would need the grid to change part way through.
- **Where the base mix comes from.** Each remix keeps its own mix from the start; the
  studio's mix, EQ and master are not copied in. Should a new remix start from the studio's
  settings?
- **The Arrange screen is English only.** The studio is translated (`static/js/i18n.js`);
  the remix screen is not wired into it yet.

## Environment notes

- Max develops on **Windows**, with an NVIDIA RTX 3060 Ti (8 GB) and a Ryzen 5 3600. Start the
  fork with `run.bat`, since `run.sh` is bash only. It finds the GPU and installs the CUDA
  12.4 build of torch 2.6.0 once; `run.bat cpu` forces the CPU. See `CLAUDE.md` for why a
  plain `uv sync` must not be run on that machine.
- Turn on **Detect structure** in the import bar before importing, or songs get no sections.
  Running the test suite can switch this back off.
- Pull requests go to `maxmacgregor/stemdeck-remix`, never to `stemdeckapp/stemdeck`.
