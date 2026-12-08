"""Summarize replay.sh output: latency, hit rate, size, and where the bytes go."""
import json, statistics, sys
from collections import defaultdict
from pathlib import Path

root = Path(sys.argv[1])
MB = 1 << 20


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, round(p / 100 * (len(xs) - 1)))]


def hit_rate(cfg, stats):
    if cfg.startswith("zccache"):
        z = root / cfg / "zstatus.json"
        return 100 * json.loads(z.read_text())["hit_rate"] if z.exists() else None
    if not stats:
        return None
    if cfg.startswith("kache"):
        return stats["hit_rate_pct"]
    s = stats["stats"]
    hits, misses = sum(s["cache_hits"]["counts"].values()), sum(s["cache_misses"]["counts"].values())
    return 100 * hits / (hits + misses)


print(f"{'config':<32}{'ok':>4}{'first':>8}{'warm p50':>10}{'warm p95':>10}{'total':>8}{'hit %':>7}{'cache':>9}")
for d in sorted(root.iterdir()):
    runs = [line.split() for line in (d / "runs.txt").read_text().splitlines()]
    secs = [float(r[1]) for r in runs]
    ok = sum(r[2] == "0" for r in runs)
    stats = json.loads((d / "stats.json").read_text()) if (d / "stats.json").exists() else None
    hr = hit_rate(d.name, stats)
    size = int(runs[-1][3]) / MB
    print(f"{d.name:<32}{ok:>4}{secs[0]:>7.1f}s{statistics.median(secs[1:]):>9.2f}s{pct(secs[1:], 95):>9.2f}s"
          f"{sum(secs):>7.0f}s{'' if hr is None else f'{hr:.1f}':>7}{size:>7.0f}MB")

print("\nkache: where the bytes go (logical size, before dedup)")
for d in sorted(root.glob("kache-*")):
    entries = json.loads((d / "entries.json").read_text())["entries"]
    total = sum(e["size"] for e in entries) or 1
    by_type, by_hits, by_crate = defaultdict(int), defaultdict(int), defaultdict(int)
    for e in entries:
        by_type[e["crate_type"]] += e["size"]
        by_hits["0 hits" if e["hits"] == 0 else "1-4" if e["hits"] < 5 else "5+"] += e["size"]
        by_crate[e["crate_name"]] += e["size"]
    share = lambda m: ", ".join(f"{k} {v / total:.0%}" for k, v in sorted(m.items(), key=lambda kv: -kv[1]))
    top = ", ".join(f"{k} {v / MB:.0f}MB" for k, v in sorted(by_crate.items(), key=lambda kv: -kv[1])[:4])
    print(f"  {d.name}: {len(entries)} entries, {total / MB:.0f}MB\n"
          f"    by type: {share(by_type)}\n    by hits: {share(by_hits)}\n    top:     {top}")
