#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
UVICORN="${DIR}/.venv/bin/uvicorn"
if [[ ! -x "$UVICORN" ]]; then echo 'Create .venv and install backend/requirements.txt first.' >&2; exit 1; fi
if [[ ! -d frontend/node_modules ]]; then echo 'Run npm ci in frontend first.' >&2; exit 1; fi
backend_pid= frontend_pid=
cleanup() {
  [[ -z "$backend_pid" ]] || kill "$backend_pid" 2>/dev/null || true
  [[ -z "$frontend_pid" ]] || kill "$frontend_pid" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export PYTHONPATH="$DIR/backend${PYTHONPATH:+:$PYTHONPATH}"
"$UVICORN" app.main:app --host 127.0.0.1 --port 8000 &
backend_pid=$!
# Check actual readiness and fail if the child exits or never starts.
ready=0
for _ in {1..100}; do
  if ! kill -0 "$backend_pid" 2>/dev/null; then echo 'Backend exited during startup.' >&2; exit 1; fi
  if .venv/bin/python -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:8000/api/health", timeout=1)' 2>/dev/null; then ready=1; break; fi
  sleep .1
done
if [[ "$ready" != 1 ]]; then echo 'Backend did not become ready.' >&2; exit 1; fi
npm --prefix "$DIR/frontend" run dev -- --host 127.0.0.1 &
frontend_pid=$!
ready=0
for _ in {1..100}; do
  if ! kill -0 "$frontend_pid" 2>/dev/null; then echo 'Frontend exited during startup.' >&2; exit 1; fi
  if .venv/bin/python -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:5173/", timeout=1)' 2>/dev/null; then ready=1; break; fi
  sleep .1
done
if [[ "$ready" != 1 ]]; then echo 'Frontend did not become ready.' >&2; exit 1; fi
echo 'Ready: http://localhost:5173 (Ctrl+C to stop)'
# Treat either server exiting as failure; cleanup stops the other.
wait -n "$backend_pid" "$frontend_pid"
status=$?
exit "$status"
