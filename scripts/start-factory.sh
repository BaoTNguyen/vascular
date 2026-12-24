#!/usr/bin/env bash
# Launch the Vascular Software Factory stack (`heartd` + optional System-1 sidecar + `plexus` + optional `vascular-app`).
# Usage:
#   ./scripts/start-factory.sh            # headless control plane on http://127.0.0.1:8787
#   ./scripts/start-factory.sh --app      # also launch standalone Vascular desktop app (Svelte 5)
#   ./scripts/start-factory.sh --iced     # launch legacy Rust Iced `vascular-app`
#   VASCULAR_ENABLE_SYSTEM1=1 ./scripts/start-factory.sh --app
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LAUNCH_APP=0
LAUNCH_ICED=0
for arg in "$@"; do
  case "$arg" in
    --app) LAUNCH_APP=1 ;;
    --iced) LAUNCH_ICED=1 ;;
    *)
      echo "Unknown option: $arg (supported: --app, --iced)" >&2
      exit 2
      ;;
  esac
done

export VASCULAR_HOME="${VASCULAR_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/vascular}"
export VASCULAR_PG_DSN="${VASCULAR_PG_DSN:-host=/var/run/postgresql dbname=${PGDATABASE:-vascular_test}}"
export VASCULAR_PULSE_SCHEMA="${VASCULAR_PULSE_SCHEMA:-pulse}"
export VASCULAR_LEDGER_SCHEMA="${VASCULAR_LEDGER_SCHEMA:-ledger}"
export VASCULAR_DOCKER_HOST="${VASCULAR_DOCKER_HOST:-unix:///var/run/docker.sock}"
export VASCULAR_WORKDIR="${VASCULAR_WORKDIR:-$REPO_ROOT}"
export VASCULAR_MIRROR_DIR="${VASCULAR_MIRROR_DIR:-$VASCULAR_WORKDIR}"
export PLEXUS_HOST="${PLEXUS_HOST:-127.0.0.1}"
export PLEXUS_PORT="${PLEXUS_PORT:-8787}"
export VASCULAR_PROJECT="${VASCULAR_PROJECT:-vascular}"
export VASCULAR_LOCAL_LLM_URL="${VASCULAR_LOCAL_LLM_URL:-http://127.0.0.1:8001/v1}"
export VASCULAR_LOCAL_LLM_MODEL="${VASCULAR_LOCAL_LLM_MODEL:-qwen4-35b-a3b}"
export VASCULAR_ENABLE_DISPATCH="${VASCULAR_ENABLE_DISPATCH:-1}"

if [[ -z "${VASCULAR_CHIEF_BIN:-}" ]]; then
  if command -v claude >/dev/null 2>&1; then
    export VASCULAR_CHIEF_BIN="$(command -v claude)"
    export VASCULAR_CHIEF_VENDOR="${VASCULAR_CHIEF_VENDOR:-claude-code}"
    export VASCULAR_CHIEF_MODEL="${VASCULAR_CHIEF_MODEL:-claude-opus-5-5}"
  elif command -v codex >/dev/null 2>&1; then
    export VASCULAR_CHIEF_BIN="$(command -v codex)"
    export VASCULAR_CHIEF_VENDOR="${VASCULAR_CHIEF_VENDOR:-codex}"
    export VASCULAR_CHIEF_MODEL="${VASCULAR_CHIEF_MODEL:-gpt-6.2-astra}"
  fi
fi
export VASCULAR_CHIEF_MODEL="${VASCULAR_CHIEF_MODEL:-claude-opus-5-5}"

if [[ -z "${VASCULAR_CHIEF_FALLBACK_BIN:-}" ]] && command -v codex >/dev/null 2>&1; then
  export VASCULAR_CHIEF_FALLBACK_BIN="$(command -v codex)"
  export VASCULAR_CHIEF_FALLBACK_VENDOR="${VASCULAR_CHIEF_FALLBACK_VENDOR:-codex}"
  export VASCULAR_CHIEF_FALLBACK_MODEL="${VASCULAR_CHIEF_FALLBACK_MODEL:-gpt-6.2-astra}"
fi

if [[ -z "${VASCULAR_REX_BIN:-}" ]] && command -v rex >/dev/null 2>&1; then
  export VASCULAR_REX_BIN="$(command -v rex)"
fi

HEARTD_BIN="${VASCULAR_HEARTD_BIN:-$REPO_ROOT/target/debug/heartd}"
CLI_BIN="${VASCULAR_CLI_BIN:-$REPO_ROOT/target/debug/vascular}"
APP_BIN="${VASCULAR_APP_BIN:-$REPO_ROOT/target/debug/vascular-app}"
export VASCULAR_CLI_BIN="$CLI_BIN"

if [[ ! -x "$HEARTD_BIN" ]]; then
  echo "Building heartd..."
  (cd "$REPO_ROOT" && cargo build --offline --bin heartd --bin vascular)
fi
if [[ "$LAUNCH_ICED" -eq 1 && ! -x "$APP_BIN" ]]; then
  echo "Building legacy iced vascular-app..."
  (cd "$REPO_ROOT" && cargo build --offline --bin vascular-app)
fi
if [[ "$LAUNCH_APP" -eq 1 && ! -f "$REPO_ROOT/web/dist/index.html" ]]; then
  echo "Building Svelte 5 desktop UI (web/dist)..."
  (cd "$REPO_ROOT/web" && npm run build)
fi

mkdir -p "$VASCULAR_HOME"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[factory] starting heartd (home=$VASCULAR_HOME)..."
"$HEARTD_BIN" &
PIDS+=($!)

HEARTD_SOCK="$VASCULAR_HOME/heartd.sock"
PULSE_SOCK="$VASCULAR_HOME/pulse.sock"
export PULSE_SOCKET="$PULSE_SOCK"
for _ in $(seq 1 100); do
  [[ -S "$HEARTD_SOCK" && -S "$PULSE_SOCK" ]] && break
  sleep 0.1
done
if [[ ! -S "$HEARTD_SOCK" || ! -S "$PULSE_SOCK" ]]; then
  echo "[factory] error: heartd/pulse sockets did not appear in $VASCULAR_HOME" >&2
  exit 1
fi

if [[ "${VASCULAR_ENABLE_SYSTEM1:-0}" == "1" ]]; then
  S1_PORT="${VASCULAR_SYSTEM1_PORT:-8091}"
  S1_BACKEND="${VASCULAR_SYSTEM1_BACKEND:-heuristic}"
  export VASCULAR_SYSTEM1_URL="http://127.0.0.1:${S1_PORT}/decide"
  echo "[factory] starting System-1 sidecar ($S1_BACKEND) on :${S1_PORT}..."
  python3 "$REPO_ROOT/scripts/system1-classifier.py" --host 127.0.0.1 --port "$S1_PORT" --backend "$S1_BACKEND" &
  PIDS+=($!)
fi

echo "[factory] starting plexus control plane on http://${PLEXUS_HOST}:${PLEXUS_PORT} (chief=${VASCULAR_CHIEF_BIN:-fallback}, local=${VASCULAR_LOCAL_LLM_MODEL})..."
(cd "$REPO_ROOT" && node --experimental-strip-types --no-warnings plexus/src/daemon.ts) &
PIDS+=($!)

for _ in $(seq 1 100); do
  if curl -fsS "http://${PLEXUS_HOST}:${PLEXUS_PORT}/api/briefing?project=${VASCULAR_PROJECT}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.15
done

if [[ "$LAUNCH_APP" -eq 1 ]]; then
  echo "[factory] launching standalone Vascular desktop app..."
  "$REPO_ROOT/scripts/launch-app.sh" --url "http://${PLEXUS_HOST}:${PLEXUS_PORT}" &
  PIDS+=($!)
elif [[ "$LAUNCH_ICED" -eq 1 ]]; then
  echo "[factory] launching legacy Iced vascular-app..."
  "$APP_BIN" --url "http://${PLEXUS_HOST}:${PLEXUS_PORT}" --project "$VASCULAR_PROJECT" &
  PIDS+=($!)
fi

echo "[factory] stack ready at http://${PLEXUS_HOST}:${PLEXUS_PORT} (Ctrl-C to stop)"
wait
