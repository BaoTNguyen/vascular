#!/usr/bin/env bash
# Builds and tags a lockfile-keyed dev image (`vascular-cache:<sha12>`) pre-seeded
# with compiled Rust dependencies and node_modules for fast sandbox test loops.
set -euo pipefail
cd "$(dirname "$0")/.."

BASE_IMAGE="${VASCULAR_BASE_IMAGE:-vascular-dev:0}"
DOCKER_HOST="${VASCULAR_DOCKER_HOST:-unix:///var/run/docker.sock}"
export DOCKER_HOST

LOCK_HASH=$(cat Cargo.lock package-lock.json 2>/dev/null | sha256sum | cut -c1-12)
TAG="vascular-cache:${LOCK_HASH}"

if docker image inspect "$TAG" >/dev/null 2>&1; then
  echo "$TAG (cached)"
  exit 0
fi

TMP_DF=$(mktemp)
trap 'rm -f "$TMP_DF"' EXIT
cat >"$TMP_DF" <<EOF
FROM ${BASE_IMAGE}
WORKDIR /cache-seed
COPY Cargo.toml Cargo.lock ./
COPY package.json package-lock.json ./
COPY contracts/ts/package.json contracts/ts/package.json
COPY plexus/package.json plexus/package.json
RUN npm ci --no-audit --no-fund --silent
EOF

docker build -q -f "$TMP_DF" -t "$TAG" .
echo "$TAG (built)"
