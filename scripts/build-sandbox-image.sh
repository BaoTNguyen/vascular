#!/usr/bin/env bash
# Builds the self-contained, content-addressed Vascular sandbox image on VASCULAR_DOCKER_HOST.
# Everything (Rust 1.99.1 + rustfmt/clippy, vendored Cargo crates, container-ABI node_modules
# and web/node_modules) is baked inside the container's own ABI so --read-only --network none
# runs never depend on host glibc, host node_modules, or network downloads.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/sandbox-env.sh"

cd "$REPO_ROOT"

FORCE="${1:-}"
if [[ "$FORCE" != "--force" ]] && docker image inspect "$VASCULAR_SANDBOX_IMAGE" >/dev/null 2>&1; then
  docker tag "$VASCULAR_SANDBOX_IMAGE" "vascular-dev:0"
  echo "[sandbox-image] up-to-date: $VASCULAR_SANDBOX_IMAGE (aliased to vascular-dev:0 on $DOCKER_HOST)"
  exit 0
fi

echo "[sandbox-image] building $VASCULAR_SANDBOX_IMAGE on $DOCKER_HOST..."

# 1. Build the base devcontainer toolchain image (Node 22 + Rust 1.99.1 + rustfmt + clippy).
BASE_TAG="vascular-base:${VASCULAR_SANDBOX_HASH}"
docker build -f .devcontainer/Dockerfile -t "$BASE_TAG" .devcontainer

# 2. Layer vendored Cargo crates + container-ABI node_modules in an isolated build context.
TMP_CTX="$(mktemp -d)"
trap 'rm -rf "$TMP_CTX"' EXIT

# Vendor crates offline from host cargo cache into the temp build context (read-only inside image).
echo "[sandbox-image] vendoring Cargo dependencies..."
cargo vendor --locked --offline "$TMP_CTX/vendor" >/dev/null 2>&1 \
  || cargo vendor --locked "$TMP_CTX/vendor" >/dev/null

cp package.json package-lock.json "$TMP_CTX/"
mkdir -p "$TMP_CTX/contracts/ts" "$TMP_CTX/plexus" "$TMP_CTX/web"
cp contracts/ts/package.json "$TMP_CTX/contracts/ts/"
cp plexus/package.json "$TMP_CTX/plexus/"
cp web/package.json web/package-lock.json "$TMP_CTX/web/"

cat >"$TMP_CTX/Dockerfile" <<EOF
FROM ${BASE_TAG}

USER root
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends postgresql \
 && rm -rf /var/lib/apt/lists/* \
 && PG_BIN="\$(dirname "\$(find /usr/lib/postgresql -name initdb -type f | head -n 1)")" \
 && ln -sf "\$PG_BIN/initdb" /usr/local/bin/initdb \
 && ln -sf "\$PG_BIN/pg_ctl" /usr/local/bin/pg_ctl \
 && ln -sf "\$PG_BIN/postgres" /usr/local/bin/postgres \
 && ln -sf "\$PG_BIN/createdb" /usr/local/bin/createdb \
 && ln -sf "\$PG_BIN/psql" /usr/local/bin/psql \
 && rm -rf /var/run/postgresql \
 && ln -s /tmp/pgsock /var/run/postgresql \
 && mkdir -p /opt/vascular-deps/root /opt/vascular-deps/web /opt/vascular-deps/vendor /.cargo \
 && chown -R node:node /opt/vascular-deps /.cargo

USER node
WORKDIR /opt/vascular-deps/root
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node contracts/ts/package.json contracts/ts/package.json
COPY --chown=node:node plexus/package.json plexus/package.json
RUN npm ci --no-audit --no-fund --silent

WORKDIR /opt/vascular-deps/web
COPY --chown=node:node web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund --silent

COPY --chown=node:node vendor /opt/vascular-deps/vendor

# Cargo walks up from /work to / looking for .cargo/config.toml — putting the vendored-sources
# config at /.cargo/config.toml works cleanly with --read-only, HOME=/tmp, and CARGO_HOME=/tmp/.cargo.
RUN printf '[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "/opt/vascular-deps/vendor"\n' > /.cargo/config.toml

# Self-contained offline + read-only environment contract (works with HOME=/tmp and --read-only).
# Low-RAM Rust settings prevent tmpfs /work/target + parallel rustc from OOM-killing inside container cgroups;
# VITE_CACHE_DIR / npm_config_cache prevent EROFS writes against read-only /opt/vascular-deps/*/node_modules.
ENV RUSTUP_HOME=/home/node/.rustup
ENV CARGO_HOME=/tmp/.cargo
ENV CARGO_TARGET_DIR=/work/target
ENV CARGO_NET_OFFLINE=true
ENV CARGO_BUILD_JOBS=2
ENV CARGO_INCREMENTAL=0
ENV CARGO_PROFILE_DEV_DEBUG=0
ENV VITE_CACHE_DIR=/tmp/.vite
ENV npm_config_cache=/tmp/.npm
ENV VASCULAR_ROOT_NODE_MODULES=/opt/vascular-deps/root/node_modules
ENV VASCULAR_WEB_NODE_MODULES=/opt/vascular-deps/web/node_modules

WORKDIR /work
EOF

docker build -f "$TMP_CTX/Dockerfile" -t "$VASCULAR_SANDBOX_IMAGE" "$TMP_CTX"
docker tag "$VASCULAR_SANDBOX_IMAGE" "vascular-dev:0"

# 3. Auto-GC old vascular-dev:* and vascular-base:* tags (keep latest 3 to prevent SSD bloat).
for repo in vascular-dev vascular-base; do
  docker images "$repo" --format '{{.Tag}} {{.CreatedAt}}' \
    | grep -v '^0 ' \
    | grep -v '^<none> ' \
    | sort -k2,3r \
    | tail -n +4 \
    | awk -v r="$repo" '{print r ":" $1}' \
    | xargs -r docker rmi >/dev/null 2>&1 || true
done

echo "[sandbox-image] ready: $VASCULAR_SANDBOX_IMAGE (aliased to vascular-dev:0 on $DOCKER_HOST)"
