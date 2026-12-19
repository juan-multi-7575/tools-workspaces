# Multi-Tool Platform

Local-first tool and pipeline workbench, with a separate Agent Query Hub in
`query-hub/`. The workbench registers tools for media download, inspection and
conversion, transcription and subtitles, OCR, documents, images, audio DSP,
text translation and summarization, and scripted batch work — each runnable on
its own or composed into a pipeline DAG. The application executes user-supplied
scripts and is **not a multi-user service**.

## Repository layout

- `backend/` — the FastAPI tool server and its pytest suite.
- `frontend/` — the Vite/React workbench and its node:test suite.
- `query-hub/` — a standalone local agent query service with its own README.
- `docs/` — design research, ADRs, and issue write-ups.
- `start.sh` — starts the backend and frontend together.

Runtime material lands in `uploads/`, `downloads/`, `workspaces/`, and
`config/` (queue state lives in `config/downloads.json`). These are ignored by
Git; never commit keys or secrets from them.

## Setup

Use Python 3.11 and Node.js 22 (or a newer Node version supported by the Vite
version in `frontend/package.json`). Install FFmpeg **and FFprobe** on your
system. Individual tools can require additional programs or API keys; see the
dependency manager in the application.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
npm --prefix frontend ci
./start.sh
```

Open <http://localhost:5173>. The launcher checks readiness and stops both
servers when either exits. To run the backend alone:

```sh
PYTHONPATH=backend .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

## Security and remote access

Both services are deliberately bound to loopback, and the workbench rejects
nonlocal requests and cross-origin browser requests. The previous phone/LAN
remote-control flow is therefore **disabled** until it can be redesigned with
proper authentication. Do not expose either service through a reverse proxy or
bind it to a public interface. The application can execute arbitrary commands
with the permissions of its user; only use it on a trusted machine.

Artifacts exposed by the content API must be inside `uploads/`, `downloads/`,
or `workspaces/`. Uploads have a 512 MiB request limit and unique directories.
Cache reuse for new DAG runs uses a content fingerprint; old run records without
one are recomputed. Downloader URLs are never treated as immutable cache inputs.

### Downloader jobs

Download jobs use separate directories under `downloads/` (workspace runs use
separate directories under the run). Filename templates cannot contain paths.
The queue is saved atomically in `config/downloads.json`; queued and running
jobs become **interrupted** after restart, not silently restarted. Retry starts a
new job. To avoid persisting credentials or signed URLs, requests containing URL
queries, authentication, or non-allowlisted options cannot be retried after a
restart; enter the URL and settings again. A running job must stop before it can
be removed. Downloads require yt-dlp and, for merging/conversion, FFmpeg.

Inspection returns available single-item formats and subtitle languages when the
extractor provides them. An exact format selects that individual stream, which
may not contain both audio and video. If inspection fails, the downloader page
allows an explicitly unverified attempt. Separate subtitle and thumbnail helper
tools are not implemented; use the downloader's options instead. Playlist
inspection and resumable partial downloads are not yet implemented.

## Verification

```sh
PYTHONPATH=backend .venv/bin/python -m pytest backend/tests -q
npm --prefix frontend run verify
npm --prefix frontend run build
node --test query-hub/tests/*.test.js
```

The backend suite expects FFmpeg and FFprobe on `PATH` (the media tests fail
without them); run one file with
`PYTHONPATH=backend .venv/bin/python -m pytest backend/tests/<file> -q`.
The frontend quality gate (`verify`) covers tests, TypeScript and lint, and
warnings may still be reported; `build` is the production build check. Query Hub
is started separately with `npm --prefix query-hub start`; see its README.

Runtime data can contain private material. Query Hub data, generated exports,
and uploads are no longer tracked; existing local copies are preserved. New
clones start with an empty Query Hub database. Previously committed data remains
in Git history: review it and arrange a history rewrite if it contained secrets.
