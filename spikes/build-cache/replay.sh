#!/usr/bin/env bash
# replay.sh <tool:none|kache|sccache|zccache|builddir> <debug:2|line-tables-only|false> [max_size e.g. 150MiB]
# Replays SRC's last N commits like sandbox runs (fresh clone, fixed path,
# build + test build) and writes per-commit timings plus the tool's own stats.
# T: dir holding kache, kache-engine, sccache, zccache, zccache-daemon.
set -u
S=$(cd "$(dirname "$0")" && pwd)/out   # gitignored
T=${T:?set T to the tools dir}; SRC=${SRC:?set SRC to the repo to replay}; N=${N:-20}
tool=$1 dbg=$2 cap=${3:-none}
id="$tool-$dbg-$cap"; out=$S/replay/$id; cache=$S/replay-cache/$id; work=$S/replay-work
rm -rf "$out" "$cache"; mkdir -p "$out" "$cache"

env_=(CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=$dbg CARGO_PROFILE_TEST_DEBUG=$dbg)
case $tool in
  kache)   env_+=(RUSTC_WRAPPER=$T/kache KACHE_CACHE_DIR=$cache KACHE_LOCAL_ONLY=1)
           [ "$cap" != none ] && env_+=(KACHE_MAX_SIZE=$cap) ;;
  sccache) env_+=(RUSTC_WRAPPER=$T/sccache SCCACHE_DIR=$cache)
           [ "$cap" != none ] && env_+=(SCCACHE_CACHE_SIZE=${cap%iB}) ;;
  zccache) env_+=(RUSTC_WRAPPER=$T/zccache ZCCACHE_CACHE_DIR=$cache ZCCACHE_DAEMON_NAMESPACE=$id)
           [ "$cap" != none ] && env_+=(ZCCACHE_CACHE_SIZE_BYTES=$(numfmt --from=iec-i "${cap%B}")) ;;
  builddir) env_+=(CARGO_BUILD_BUILD_DIR=$cache) ;;
esac
stop() { pkill -x kache-engine; $T/sccache --stop-server >/dev/null 2>&1; pkill -x zccache-daemon; pkill -f "^$T/zccache"; sleep 1; }
stop

for c in $(git -C $SRC rev-list --reverse -n "$N" HEAD); do
  rm -rf $work; git clone -q $SRC $work; git -C $work checkout -q "$c"
  t0=$(date +%s.%N)
  (cd $work && env "${env_[@]}" cargo build -q && env "${env_[@]}" cargo test --no-run -q) >/dev/null 2>&1; ok=$?
  echo "$c $(echo "$(date +%s.%N) - $t0" | bc) $ok $(du -sb "$cache" | cut -f1)" >> "$out/runs.txt"
done

case $tool in
  kache)   env "${env_[@]}" $T/kache stats --json --since 2h > "$out/stats.json" 2>/dev/null
           env "${env_[@]}" $T/kache list --json > "$out/entries.json" 2>/dev/null ;;
  sccache) env "${env_[@]}" $T/sccache --show-stats --stats-format json > "$out/stats.json" 2>/dev/null ;;
  zccache) env "${env_[@]}" $T/zccache status --json > "$out/zstatus.json" 2>/dev/null ;;
esac
stop
echo "$id done: $(wc -l < "$out/runs.txt") commits, cache $(du -sh "$cache" | cut -f1)"
