#!/usr/bin/env bash
# Snapshot `vascular quality` metrics and list functions outside the target refactor range:
#   cognitive >= 15 | cyclomatic > 10 | max_nesting > 3 | log2_npath > 8.0
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
VASCULAR_BIN="${VASCULAR_CLI_BIN:-$REPO_ROOT/target/debug/vascular}"
if [[ ! -x "$VASCULAR_BIN" ]]; then
  VASCULAR_BIN="$(command -v vascular || true)"
fi
if [[ -z "$VASCULAR_BIN" || ! -x "$VASCULAR_BIN" ]]; then
  echo "error: vascular binary not found (run cargo build --bin vascular)" >&2
  exit 1
fi

JSON_OUT="$("$VASCULAR_BIN" quality --root "$REPO_ROOT" --json --functions "$@")"
python3 - "$JSON_OUT" <<'PY'
import json, sys

report = json.loads(sys.argv[1])
s = report["summary"]
print("=== Quality Summary ===")
print(
    f"worst_cognitive={s['worst_cognitive']} total_cognitive={s['total_cognitive']} "
    f"p90_cognitive={s['p90_cognitive']} worst_cyclomatic={s['worst_cyclomatic']} "
    f"max_nesting={s['max_nesting']} worst_log2_npath={s['worst_log2_npath']} "
    f"structural_erosion={s['structural_erosion']} dead_functions={s['dead_functions']} "
    f"single_caller_tiny_fns={s['single_caller_tiny_fns']} median_fn_sloc={s['median_fn_sloc']}"
)

outliers = []
for fn in report.get("functions", []):
    if fn.get("is_test"):
        continue
    reasons = []
    if fn["cognitive"] >= 15:
        reasons.append(f"cog={fn['cognitive']}>=15")
    if fn["cyclomatic"] > 10:
        reasons.append(f"cc={fn['cyclomatic']}>10")
    if fn["max_nesting"] > 3:
        reasons.append(f"nest={fn['max_nesting']}>3")
    if fn["log2_npath"] > 8.0:
        reasons.append(f"log2_npath={fn['log2_npath']}>8.0")
    if fn.get("is_dead"):
        reasons.append("dead")
    if reasons:
        outliers.append((fn["cognitive"], fn["cyclomatic"], fn["file"], fn["line"], fn["name"], reasons))

outliers.sort(key=lambda x: (-x[0], -x[1], x[2], x[3]))
print(f"\n=== Out-of-Range Functions ({len(outliers)}) ===")
if not outliers:
    print("NONE — all functions are within the target refactor range.")
else:
    for cog, cc, path, line, name, reasons in outliers[:20]:
        print(f"  {path}:{line}  {name}  [{', '.join(reasons)}]")
    if len(outliers) > 20:
        print(f"  ... and {len(outliers) - 20} more")
PY
