# Multi-Tool Platform

Local-first tool and pipeline workbench, with a separate Agent Query Hub in
`query-hub/`. The application executes user-supplied scripts and is **not a
multi-user service**.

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
one are recomputed.

## Verification

```sh
PYTHONPATH=backend .venv/bin/python -m pytest backend/tests -q
npm --prefix frontend run verify
npm --prefix frontend run build
node --test query-hub/tests/*.test.js
```

Backend tests require FFmpeg and FFprobe on `PATH`. The frontend quality gate
includes tests, TypeScript and lint; warnings may still be reported. Query Hub
is started separately with `npm --prefix query-hub start`; see its README.
Runtime data can contain private material. Query Hub data, generated exports,
and uploads are no longer tracked; existing local copies are preserved. New
clones start with an empty Query Hub database. Previously committed data remains
in Git history: review it and arrange a history rewrite if it contained secrets.
