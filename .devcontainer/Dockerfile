FROM node:22.23.2-bookworm@sha256:dd5847a04b0deee391fa145f1f4c6d214196668b6bcc7988ebed67249f226844

ARG RUST_TOOLCHAIN=1.99.1
ARG RUSTUP_VERSION=1.29.3
ARG TARGETARCH

USER node
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) target="x86_64-unknown-linux-gnu"; sha="b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55" ;; \
      arm64) target="aarch64-unknown-linux-gnu"; sha="9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282" ;; \
      *) echo "unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl --proto '=https' --tlsv1.2 -fsSL \
      "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${target}/rustup-init" \
      -o /tmp/rustup-init; \
    echo "${sha}  /tmp/rustup-init" | sha256sum -c -; \
    chmod +x /tmp/rustup-init; \
    /tmp/rustup-init -y --profile minimal --default-toolchain "${RUST_TOOLCHAIN}" --component rustfmt,clippy; \
    rm -f /tmp/rustup-init
ENV RUSTUP_HOME=/home/node/.rustup
ENV PATH=/home/node/.cargo/bin:${PATH}
RUN test "$(node --version)" = "v22.23.2" && rustc --version | grep -q "^rustc ${RUST_TOOLCHAIN} "
WORKDIR /workspaces/vascular
