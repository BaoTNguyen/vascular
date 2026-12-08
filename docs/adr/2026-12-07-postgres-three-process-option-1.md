---
status: accepted
date: 2026-12-07
approved-by: operator
drafted-by: operator
retire-evidence: a production-hardened Rust durable agent runtime replacing pi-durable, or throughput requiring a separate pulse collector
switch: none
binds: all components
---
# Three-process Option 1: Postgres only, thin TS plexus on pi-durable, Rust heartd

## Context and Problem Statement

Supersedes `2026-11-29-kernel-on-pi-durable.md` and the process, storage, config,
and IPC sections of `docs/rework-map.md`. The original map split work across 6
daemons, 5 Rust CLIs, SQLite plus Postgres, and a reverse signal socket.

## Decision Drivers

* One database (`Postgres`) for all state; no SQLite
* Keep `pi-durable`'s agent-OS primitives (parking tools, `beforeTool`/`onYield`
  gates, forks, `watchTaskGraph`) without rebuilding them in Rust
* Minimize cross-language seams and daemons while keeping enforcement in Rust

## Considered Options

* Option 1: 3 processes (`Postgres`, TS `plexus` on `pi-durable@1.6.0` +
  `@gscode1/pi-durable-postgres@0.4.0`, Rust `heartd`) + 1 `vascular` Rust CLI
* Pure Rust + Postgres (`absurd-sdk` or DIY `sqlx` FSM): forfeits `pi-durable`'s
  agent loop and reactive UI primitives
* Restate + Rust SDK: adds a second stateful BSL server and replay versioning tax
* Original 6-daemon + 5-CLI map: unnecessary IPC and dual-DB overhead

## Decision Outcome

Chosen option: "Option 1 (3 processes, Postgres only)":
* **Postgres schemas:** instance-scoped `pi_durable`, `pulse`, and `ledger`;
  large artifacts live as content-addressed files on disk.
* **Single seam (`plexus ↔ heartd`):** one Unix socket plus Postgres
  `LISTEN/NOTIFY` and startup reconciliation (no reverse signal socket). `heartd`
  is orchestration-agnostic (`claude-code`, `codex`, `pi`, `command`; opaque
  `labels`) and stateless on disk (reconciles Docker labels with `pulse.runs`).
* **Modules, not daemons:** `pulse` writes directly to Postgres with local NDJSON
  fallback spool; `capillaries` and `lymph` are modules, with `security-scanner`
  standalone; policy resolution `(env ∪ kit) ∩ ceiling ∩ hard_floor` runs in Rust
  inside `heartd`. Start with one `factory.toml` and one `vascular.toml` per
  project. Pin `pi-durable` versions and configure Postgres TCP keepalives.

### Consequences

* Good, because 6 daemons + 2 DBs collapse to 3 processes + 1 DB + 1 seam.
* Bad, because `pi-durable` is experimental and its Postgres adapter is community-maintained.

### Confirmation

`docs/build-plan.md` steps `0.2b`, `0.6b`, and Stage 1; proven by `./ci` and
20/20 `kill -9` trials on `@gscode1/pi-durable-postgres@0.4.0` +
`@earendil-works/pi-durable@1.6.0` (`spikes/durable-kill-pg/`, verified 2026-12-07;
`@netzlabor/pi-durable-postgres@0.2.0` stopped at `pi-durable@1.1.0` before
`defineSignal` and broke on `1.2.0+`).
