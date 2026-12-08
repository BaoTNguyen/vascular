---
status: accepted
date: 2026-12-07
approved-by: operator
drafted-by: operator
retire-evidence: vendor subscription CLIs supporting credential-brokered *_BASE_URL proxies, or moving to API-key-only untrusted execution
switch: none
binds: heart, plexus, pulse
---
# Orca-style BYO subscription seats, isolated clones, and two-phase sandboxes

## Context and Problem Statement

Supersedes the worktree, OAuth-mount, CONNECT-token-binding, and flat-policy
sections of `docs/rework-map.md`. Binding a host `git worktree` breaks git inside
containers, `:ro` `.credentials.json` breaks OAuth refresh, a `CONNECT` proxy
cannot read TLS headers, and a flat network policy breaks dependency installs.

## Decision Drivers

* Respect vendor subscription ToS by running native CLIs under their own logins
* Avoid brittle PTY prompt injection while keeping interactive steering
* Isolate containers from host git, host `~/.claude`, and runaway disk use
* Keep the threat model honest about what a `CONNECT` proxy enforces

## Considered Options

* Headless native CLIs in isolated clones, ephemeral auth copies, Postgres
  `seats` pool, `--resume` PTY handoff for `--steer`, and two-phase sandboxes
* Host `git worktree` mounts + `:ro` OAuth + raw PTY driving: breaks in
  containers, breaks OAuth refresh, and lacks isolation
* TLS MITM proxy with custom CA: fragile across runtimes for trusted personal repos

## Decision Outcome

Chosen option: "Orca-style seats + isolated clones + two-phase sandboxes":
* **Workspaces:** per-run local clones (`git clone --local --no-hardlinks
  --dissociate`, `origin` stripped); host git reads use `core.hooksPath=/dev/null`,
  `core.fsmonitor=false`, and `core.sshCommand=false`.
* **Two-phase sandbox:** Phase 1 prepares images/deps online with no LLM (never
  running untrusted PR `build.rs` into shared caches); Phase 2 runs agents
  offline except allowlisted model APIs, with disk/tmpfs/nofile caps.
* **Seats & attach:** isolated host seat dirs (`$VASCULAR_HOME/seats/<id>`),
  ephemeral writable auth copy in container tmpfs, headless JSON streams by
  default, native `--resume` PTY handoff for `--steer`, and synchronous
  `pulse.seats` tracking with role fallback chains.
* **Threat model:** `CONNECT` proxy blocks arbitrary egress, host FS, and push
  creds; vendor-API exfiltration on subscription OAuth is an accepted residual
  risk on trusted repos (API-key brokering is for untrusted repos).

### Consequences

* Good, because runs stay ToS-compliant, crash-safe, attachable, and honest.
* Bad, because subscription seats cannot use a pure proxy credential broker yet.

### Confirmation

`spikes/sandbox/` attack suite (incl. `.git/config` and disk-fill) and Stage 1.2 tests.
