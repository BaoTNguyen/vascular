#!/usr/bin/env bash
# Single source of truth for Vascular's Docker daemon and content-addressed sandbox image tag.
# Sourced by start-factory.sh, build-sandbox-image.sh, and sandbox-doctor.sh so shell commands
# and heartd always talk to the exact same Docker daemon and image version.

_VSC_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export VASCULAR_DOCKER_HOST="${VASCULAR_DOCKER_HOST:-unix:///var/run/docker.sock}"
export DOCKER_HOST="$VASCULAR_DOCKER_HOST"

vascular_sandbox_hash() {
  (
    cd "$_VSC_REPO_ROOT"
    cat \
      .devcontainer/Dockerfile \
      rust-toolchain.toml \
      Cargo.lock \
      package-lock.json \
      web/package-lock.json \
      scripts/build-sandbox-image.sh \
      2>/dev/null | sha256sum | cut -c1-12
  )
}

export VASCULAR_SANDBOX_HASH="$(vascular_sandbox_hash)"
export VASCULAR_SANDBOX_IMAGE="vascular-dev:${VASCULAR_SANDBOX_HASH}"
