#!/usr/bin/env bash
# 2-second sandbox preflight: launches a real --read-only --network none --cap-drop ALL container
# with HOME=/tmp on VASCULAR_DOCKER_HOST and verifies every toolchain/offline invariant.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/sandbox-env.sh"

IMAGE="${1:-$VASCULAR_SANDBOX_IMAGE}"

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "[sandbox-doctor] FAIL: image '$IMAGE' not found on $DOCKER_HOST." >&2
  echo "[sandbox-doctor] Run: ./scripts/build-sandbox-image.sh" >&2
  exit 1
fi

EXPECTED_RUST="$(sed -n 's/^channel *= *"\([^"]*\)"/\1/p' "$REPO_ROOT/rust-toolchain.toml")"

docker run --rm \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --network none \
  --user 1000:1000 \
  --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  --tmpfs /work:rw,nosuid,nodev,size=64m,uid=1000,gid=1000 \
  -e HOME=/tmp \
  -w /work \
  "$IMAGE" \
  bash -euo pipefail -c "
    rustc --version | grep -q '^rustc ${EXPECTED_RUST} '
    cargo --version >/dev/null
    cargo fmt --version >/dev/null
    cargo clippy --version >/dev/null
    node --version >/dev/null
    npm --version >/dev/null
    initdb --version >/dev/null
    pg_ctl --version >/dev/null
    test -L /var/run/postgresql
    test -f /.cargo/config.toml
    test -d /opt/vascular-deps/vendor
    test -d \"\$VASCULAR_ROOT_NODE_MODULES\"
    test -d \"\$VASCULAR_WEB_NODE_MODULES\"
    touch /tmp/probe-ok /work/probe-ok
  "

echo "[sandbox-doctor] OK: $IMAGE passed read-only/network-off preflight on $DOCKER_HOST (rustc $EXPECTED_RUST)"
