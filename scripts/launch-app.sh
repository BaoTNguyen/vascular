#!/usr/bin/env bash
# Launch Vascular as a native Tauri v2 desktop app (wrapping the Svelte 5 + Tailwind v4 UI).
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
  echo "[vascular-desktop] building web/dist..."
  (cd "$REPO_ROOT/web" && npm run build)
fi

TAURI_DIR="$REPO_ROOT/web/src-tauri"
TAURI_BIN="${VASCULAR_DESKTOP_BIN:-}"
if [[ -z "$TAURI_BIN" ]]; then
  if [[ -x "$TAURI_DIR/target/release/vascular-desktop" ]]; then
    TAURI_BIN="$TAURI_DIR/target/release/vascular-desktop"
  else
    TAURI_BIN="$TAURI_DIR/target/debug/vascular-desktop"
  fi
fi

if [[ ! -x "$TAURI_BIN" ]]; then
  echo "[vascular-desktop] building Tauri v2 native desktop app..."
  (cd "$TAURI_DIR" && cargo build)
fi

# Avoid Linux WebKitGTK DMA-BUF blank/black window on NVIDIA/Wayland/X11 compositors.
export WEBKIT_DISABLE_DMABUF_RENDERER="${WEBKIT_DISABLE_DMABUF_RENDERER:-1}"

exec "$TAURI_BIN" --url "$URL"
