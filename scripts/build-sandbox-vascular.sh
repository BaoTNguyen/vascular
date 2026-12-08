#!/usr/bin/env bash
# Builds a container-ABI-compatible `vascular` CLI binary (`target/sandbox/vascular`)
# inside `vascular-dev:0` using the host cargo registry cache offline.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p target/sandbox
DOCKER_HOST="${VASCULAR_DOCKER_HOST:-unix:///var/run/docker.sock}" \
  docker run --rm --network none \
  -v "$(pwd):/src:ro" \
  -v "${HOME}/.cargo/registry:/home/node/.cargo/registry:ro" \
  -v "$(pwd)/target/sandbox:/out:rw" \
  -e CARGO_TARGET_DIR=/tmp/target \
  -w /src \
  vascular-dev:0 \
  sh -c 'cargo build --offline --locked -p vascular && cp /tmp/target/debug/vascular /out/vascular && chmod 0755 /out/vascular'
