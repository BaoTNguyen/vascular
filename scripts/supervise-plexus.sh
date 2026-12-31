#!/usr/bin/env bash
# Keep plexus running. Exit 42 is a hot reload; any other failure is retried, so code that cannot
# start is picked up again as soon as it is fixed. Only a clean exit or a stop signal ends the loop.
# Usage: supervise-plexus.sh [command...]   (default: the plexus daemon)
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[[ $# -gt 0 ]] || set -- node --experimental-strip-types --no-warnings plexus/src/daemon.ts
export VASCULAR_SUPERVISOR=1

CHILD=""
trap '[[ -n "$CHILD" ]] && kill "$CHILD" 2>/dev/null; wait; exit 143' TERM

DELAY=1
while true; do
  STARTED=$SECONDS
  "$@" &
  CHILD=$!
  wait "$CHILD"
  CODE=$?
  CHILD=""
  case "$CODE" in
    0 | 130 | 143) exit "$CODE" ;;
    42)
      echo "[factory] hot-reloading plexus control plane (exit 42)..."
      DELAY=1
      sleep 0.25
      continue
      ;;
  esac
  ((SECONDS - STARTED > 60)) && DELAY=1
  echo "[factory] plexus stopped (exit $CODE); starting it again in ${DELAY}s" >&2
  sleep "$DELAY" &
  wait $!
  DELAY=$((DELAY < 8 ? DELAY * 2 : 15))
done
