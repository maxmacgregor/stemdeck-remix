# stemdeck-remix

A personal fork of [StemDeck](https://github.com/stemdeckapp/stemdeck), the basis for a
remix tool: rearrange the sections of an existing song, build your own flow, and rebalance
the mix. **We never contribute upstream.**

- Pull requests target `maxmacgregor/stemdeck-remix`, never `stemdeckapp/stemdeck`.
  (GitHub defaults a fork's PR base to the parent repository, so set the base explicitly.)
- Pulling upstream changes in is fine: `git fetch https://github.com/stemdeckapp/stemdeck main`.
  To keep that merge easy, put new remix work in new files where you can, and keep edits to
  upstream files small.
- License is AGPL-3.0-only. The fork is public, which already meets its source-offer term.

## Running it

```bash
uv sync --extra dev        # Python 3.11-3.13, about 2.5 minutes the first time (torch, demucs)
./run.sh start             # http://localhost:8000, log in .run/uvicorn.log
./run.sh stop
RELOAD=1 FOREGROUND=1 ./run.sh start   # dev loop: auto-reload, logs in the terminal
```

On Windows, `run.sh` does not work (it is bash). Install the tools once with
`winget install astral-sh.uv` and `winget install Gyan.FFmpeg`, open a new terminal, then run
`run.bat`. It syncs the packages and serves on http://localhost:8000.

`run.bat` uses an NVIDIA GPU when `nvidia-smi` is found (`run.bat cpu` forces the CPU). It
installs `torch 2.6.0+cu124` once and keeps it: a plain `uv sync` or `uv run` would put the
CPU torch from `uv.lock` back. So on a GPU machine use
`uv sync --inexact --no-install-package torch --no-install-package torchaudio --no-install-package torchvision`
and `uv run --no-sync ...`. Torch must stay on 2.6.x (demucs 4.0.1 needs it; see `pyproject.toml`).

Needs FFmpeg 5.1 or newer on PATH. Models download on first use, into `~/.cache/torch/hub`
and the Hugging Face cache. The CPU is fine for development: a 100 s song takes about 2.5
minutes on 4 cores.

The frontend is vanilla ES modules in `static/js`, with no build step. Edit a file and reload
the page.

Songs live in `jobs/<job_id>/`, which git ignores: `source.*`, `metadata.json` and `stems/*.mp3`.
Settings are in `settings.json`, also ignored. Turn on **Detect structure** in the import bar
(or set `STEMDECK_AUTO_SECTIONS=1`) so new imports get automatic sections. The remix work
depends on them.

## Tests

```bash
uv run pytest -q                     # about 4,200 tests, roughly 10 minutes on 4 cores
uv run ruff check . && uv run ruff format --check .
npm ci && npm run test:js            # pure-JS unit tests (Node)
npm run test:e2e                     # Playwright browser tests
```

Known upstream issues, present on a clean checkout:
`tests/test_jobs_api.py::test_an_old_upload_with_no_source_is_searched_once` fails, and
`ruff format --check` flags `scripts/encoder_matrix.py`.

## Map

- `docs/remix/PLAN.md`: the vision, decisions, milestones and open questions. **Read it first,**
  and keep it current when a decision changes or a milestone moves.
- `docs/remix/TOUR.md`: a guided tour of the StemDeck code that matters for remixing.
- `scripts/remix/prototype_render.py`: the throwaway proof-of-concept renderer.
