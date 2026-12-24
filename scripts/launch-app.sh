#!/usr/bin/env bash
# Launch Vascular as a standalone native desktop window (Svelte 5 + Tailwind v4, no Tauri, no browser chrome).
# Usage:
#   ./scripts/launch-app.sh [--url http://127.0.0.1:8787]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
URL="${VASCULAR_PLEXUS_URL:-http://127.0.0.1:8787}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)
      URL="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1 (supported: --url <url>)" >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$REPO_ROOT/web/dist/index.html" ]]; then
  echo "[vascular-app] building web/dist..."
  (cd "$REPO_ROOT/web" && npm run build)
fi

CHROME_BIN="${VASCULAR_CHROME_BIN:-}"
if [[ -z "$CHROME_BIN" ]]; then
  for bin in google-chrome chromium chromium-browser brave-browser; do
    if command -v "$bin" >/dev/null 2>&1; then
      CHROME_BIN="$(command -v "$bin")"
      break
    fi
  done
fi
if [[ -z "$CHROME_BIN" ]]; then
  CHROME_BIN="$(ls -1d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux64/chrome 2>/dev/null | sort -V | tail -n 1 || true)"
fi

if [[ -z "$CHROME_BIN" || ! -x "$CHROME_BIN" ]]; then
  echo "[vascular-app] No Chromium binary found. Install chromium or run: (cd web && npx playwright install chromium)" >&2
  exit 1
fi

PROFILE_DIR="${VASCULAR_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/vascular}/app-profile"
mkdir -p "$PROFILE_DIR"

exec "$CHROME_BIN" \
  --app="$URL" \
  --class="Vascular" \
  --window-size=1360,860 \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  --disable-features=TranslateUI
