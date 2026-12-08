---
status: accepted
date: 2026-12-07
approved-by: operator
drafted-by: operator
retire-evidence: root installation of gVisor (`runsc`) with acceptable build overhead, or onboarding untrusted third-party repositories requiring kernel-level isolation
switch: none
binds: heart, plexus
---
# Use hardened `runc` on native Docker for Stages 1–3; keep `runsc` behind `SandboxProfile.runtime`

## Context and Problem Statement

Build plan step `0.3` requires closing out the sandbox runtime choice before
Stage 1 (`heartd`) starts. On the Linux host, native Docker
(`unix:///var/run/docker.sock`, `runc v1.5.3`) is installed and measured, while
gVisor (`runsc`) is not installed as a Docker runtime (requires root) and
unprivileged user namespaces are disabled (`kernel.apparmor_restrict_unprivileged_userns = 1`).

## Decision Drivers

* Trusted personal repositories only through Stages 1–3 (untrusted third-party
  repos stay out of scope until Stage 4 hardening / VM isolation)
* Negligible build overhead on Rust workspaces (`runc` costs ~1%: 35.0–35.5 s
  vs. 34.7 s on host at 4 CPUs)
* Strong defense-in-depth inside `runc`: `--init`, `--read-only`, `--cap-drop ALL`,
  `no-new-privileges`, `--pids-limit`, memory/CPU/nofile caps, size-capped
  `tmpfs` volumes for `/work`, `/tmp`, and `/run/claude-config`, read-only
  overlays on `.git/config`, `.git/hooks`, `.claude/`, and `AGENTS.md`, and an
  `--internal` network with allowlisted `CONNECT` egress proxy
* `SandboxProfile.runtime` (`"runc" | "runsc"`) already keeps the runtime choice
  as data, so switching to `runsc` later changes one flag in `heartd`

## Considered Options

* Hardened `runc` on native Docker engine for Stages 1–3, with `runsc` (or
  microVM) gated for Stage 4 / untrusted repos
* Block Stage 1 on root installation and benchmarking of `runsc`: stalls the
  tracer bullet with no threat-model gain on trusted personal repos
* Docker Desktop (`desktop-linux` context): adds a second VM layer (+8–23% CPU,
  ~2× small files, ~40× fsync) and restricts host bind paths; explicitly rejected

## Decision Outcome

Chosen option: "hardened `runc` on native Docker for Stages 1–3". `heartd`
targets `unix:///var/run/docker.sock` directly (never Docker Desktop), always
passes `--init` (so zombie children cannot exhaust `--pids-limit`), uses
size-capped `tmpfs` Docker volumes populated in Phase 1 and handed off to
Phase 2 (enforcing `limits.disk_mb` on ext4 hosts without requiring root inside
Phase 2), mounts `.git/config`, `.git/hooks`, `.claude/`, and `AGENTS.md`
read-only, and runs Claude Code with an ephemeral writable copy of
`.credentials.json` inside `/run/claude-config`.

### Consequences

* Good, because Stage 1 starts immediately with ~1% build overhead and 19/19
  verified containment and `claude --resume` PTY handoff checks.
* Bad, because `runc` shares the host Linux kernel; untrusted third-party repos
  must not run until `runsc` or microVM isolation lands.

### Confirmation

`spikes/sandbox/verify-03.sh` and `spikes/sandbox/attacks.sh`: 19/19 attack and
isolation checks pass (including `.git/config` write block, `/tmp` and `/work`
64 MiB disk-fill blocks, isolated local clone with `nlink=1` and stripped
`origin`), live `claude -p` → `claude --resume` recalls session state from the
ephemeral config store, interactive PTY handoff renders (`853` bytes), and host
`~/.claude/.credentials.json` stays untouched. Enforced in Stage 1.2 (`heartd`)
and `contracts/schemas/sandbox-profile.schema.json`.
