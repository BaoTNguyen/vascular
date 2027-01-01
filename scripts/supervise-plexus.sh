#!/usr/bin/env bash
# Keep plexus running. Exit 42 is a hot reload; any other failure is retried, so code that cannot
# start is picked up again as soon as it is fixed. Only a clean exit or a stop signal ends the loop.
# Self-hosting safety (PM-1): records last_good_sha after /api/pulse/stats passes healthcheck,
# and automatically rolls back to last_good_sha (detached HEAD, never discarding dirty edits)
# if a hot-reloaded boot crashes before becoming healthy.
# Usage: supervise-plexus.sh [command...]   (default: the plexus daemon)
set -uo pipefail
cd "${VASCULAR_REPO_DIR:-$(dirname "${BASH_SOURCE[0]}")/..}"
[[ $# -gt 0 ]] || set -- node --experimental-strip-types --no-warnings plexus/src/daemon.ts
export VASCULAR_SUPERVISOR=1

STATE_DIR="${VASCULAR_SUPERVISOR_STATE_DIR:-${VASCULAR_HOME:-$HOME/.vascular}/supervisor}"
HEALTH_URL="${VASCULAR_HEALTH_URL:-http://127.0.0.1:8787/api/pulse/stats}"
HEALTH_TIMEOUT_S="${VASCULAR_HEALTH_TIMEOUT_S:-15}"
ROLLBACK_ON_CRASH="${VASCULAR_ROLLBACK_ON_CRASH:-1}"
MAX_LOOPS="${VASCULAR_SUPERVISOR_MAX_LOOPS:-0}"
mkdir -p "$STATE_DIR"

CHILD=""
WATCHER=""
cleanup() {
  [[ -n "$WATCHER" ]] && kill "$WATCHER" 2>/dev/null || true
  [[ -n "$CHILD" ]] && kill "$CHILD" 2>/dev/null || true
  wait 2>/dev/null || true
  exit 143
}
trap cleanup TERM INT

DELAY=1
RELOADING=0
LOOPS=0

while true; do
  if ((MAX_LOOPS > 0 && LOOPS >= MAX_LOOPS)); then
    exit 0
  fi
  LOOPS=$((LOOPS + 1))

  STARTED=$SECONDS
  CURRENT_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
  HEALTHY_FLAG="$STATE_DIR/healthy.$$.$LOOPS"
  rm -f "$HEALTHY_FLAG"

  "$@" &
  CHILD=$!

  WATCHER=""
  if [[ -n "$HEALTH_URL" ]]; then
    (
      DEADLINE=$((SECONDS + HEALTH_TIMEOUT_S))
      while ((SECONDS <= DEADLINE)); do
        if curl -sf --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
          if [[ -n "$CURRENT_SHA" ]]; then
            printf '%s\n' "$CURRENT_SHA" > "$STATE_DIR/last_good_sha.tmp" && mv "$STATE_DIR/last_good_sha.tmp" "$STATE_DIR/last_good_sha"
          fi
          : > "$HEALTHY_FLAG"
          exit 0
        fi
        sleep 0.25
      done
    ) &
    WATCHER=$!
  fi

  wait "$CHILD"
  CODE=$?
  CHILD=""
  if [[ -n "$WATCHER" ]]; then
    kill "$WATCHER" 2>/dev/null || true
    wait "$WATCHER" 2>/dev/null || true
    WATCHER=""
  fi
  WAS_HEALTHY=0
  [[ -f "$HEALTHY_FLAG" ]] && WAS_HEALTHY=1
  rm -f "$HEALTHY_FLAG"

  case "$CODE" in
    0 | 130 | 143) exit "$CODE" ;;
    42)
      echo "[factory] hot-reloading plexus control plane (exit 42)..."
      RELOADING=1
      DELAY=1
      sleep 0.25
      continue
      ;;
  esac

  if [[ "$ROLLBACK_ON_CRASH" == "1" && "$WAS_HEALTHY" == "0" && "$RELOADING" == "1" && -f "$STATE_DIR/last_good_sha" ]]; then
    LAST_GOOD_SHA="$(cat "$STATE_DIR/last_good_sha" 2>/dev/null || true)"
    if [[ -n "$LAST_GOOD_SHA" && "$LAST_GOOD_SHA" != "$CURRENT_SHA" ]]; then
      if [[ -z "$(git status --porcelain 2>/dev/null || true)" ]]; then
        echo "[factory] boot failed after hot-reload (exit $CODE on ${CURRENT_SHA:0:8}); rolling back runtime to ${LAST_GOOD_SHA:0:8}" >&2
        if git checkout --detach -q "$LAST_GOOD_SHA"; then
          printf '{"at":"%s","from":"%s","to":"%s","exit_code":%d}\n' \
            "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$CURRENT_SHA" "$LAST_GOOD_SHA" "$CODE" > "$STATE_DIR/last_rollback.json"
          RELOADING=0
          DELAY=1
          continue
        fi
      else
        echo "[factory] boot failed after hot-reload, but working tree is dirty; skipping automatic rollback to preserve edits" >&2
      fi
    fi
  fi

  RELOADING=0
  ((SECONDS - STARTED > 60)) && DELAY=1
  echo "[factory] plexus stopped (exit $CODE); starting it again in ${DELAY}s" >&2
  sleep "$DELAY" &
  wait $!
  DELAY=$((DELAY < 8 ? DELAY * 2 : 15))
done
