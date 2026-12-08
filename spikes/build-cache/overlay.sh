#!/usr/bin/env bash
# overlay.sh <fill|sandbox> <commit>
# fill:    trusted build writes the shared build-dir (out/ov/lower) directly.
# sandbox: the build-dir is the read-only lower layer of an overlay; writes go
#          to a tmpfs upper layer that dies with the container.
# Both run in the same image with the host toolchain and registry mounted
# read-only, so build fingerprints match. Run `fill` twice; see README.
set -u
O=$(cd "$(dirname "$0")" && pwd)/out/ov; mkdir -p "$O/lower"
SRC=${SRC:?set SRC to the repo}; H=$HOME; IMG=${IMG:-heart-agent:vascular}
mode=$1 commit=$2
# ponytail: runs as container root. Docker shows host uid 1000 files as root
# here, so uid 1000 can't open Cargo's lock. Fix the uid mapping before production.
docker run --rm --user 0 --network none --cap-add SYS_ADMIN --security-opt apparmor=unconfined --entrypoint bash \
  -v "$O/lower:/ovl/lower:$([ "$mode" = fill ] && echo rw || echo ro)" -v "$SRC:/src:ro" \
  -v "$H/.rustup:$H/.rustup:ro" -v "$H/.cargo:$H/.cargo:ro" --tmpfs /work:exec --tmpfs /ovl/rw:exec \
  -e HOME=/work -e PATH="$H/.cargo/bin:/usr/bin:/bin" -e RUSTUP_HOME="$H/.rustup" -e CARGO_HOME="$H/.cargo" \
  -e CARGO_NET_OFFLINE=true -e CARGO_INCREMENTAL=0 -e CARGO_PROFILE_DEV_DEBUG=false -e CARGO_PROFILE_TEST_DEBUG=false \
  -e CARGO_BUILD_BUILD_DIR=/cache/bd "$IMG" -c '
  unset CARGO_TARGET_DIR; mkdir -p /cache/bd
  if [ '"$mode"' = fill ]; then mount --bind /ovl/lower /cache/bd
  else mkdir -p /ovl/rw/u /ovl/rw/w; mount -t overlay overlay -o lowerdir=/ovl/lower,upperdir=/ovl/rw/u,workdir=/ovl/rw/w /cache/bd; fi
  git -c safe.directory=* clone -q /src /work/r && cd /work/r && git checkout -q '"$commit"' && t0=$EPOCHREALTIME
  { cargo build -v && cargo test --no-run -v; } > /work/log 2>&1; echo exit $?
  echo secs $(awk "BEGIN{print $EPOCHREALTIME - $t0}") compiling: $(grep -E "^\s+Compiling" /work/log | awk "{print \$2}" | paste -sd" ")
  grep -E "^\s+Dirty" /work/log | grep -v "was rebuilt" | cut -c1-200
  [ -d /ovl/rw/u ] && echo upper $(du -sh /ovl/rw/u | cut -f1); true'
