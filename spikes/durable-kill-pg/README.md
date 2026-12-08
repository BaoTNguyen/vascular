# Spike A (Postgres): `pi-durable` on PostgreSQL under `kill -9`

Throwaway. Confirms `docs/adr/2026-12-07-postgres-three-process-option-1.md` (build plan step `0.2b`).

## Key package finding

`@netzlabor/pi-durable-postgres@0.2.0` (last updated `2026-10-08`) only supports
`@earendil-works/pi-durable@1.1.0`, which predates `defineSignal` / `harness.signal`
and fails on import with `pi-durable >= 1.2.0` (removed `StorageRejected` export).

Its active MIT fork **`@gscode1/pi-durable-postgres@0.4.0`** (published `2026-11-22`)
pins exact **`@earendil-works/pi-durable@1.6.0`** (and `chord`/`pi-ai`/`pi-schema`
`1.6.0`), which includes `defineSignal`, `harness.signal`, and parking waits.
*(API note for `1.6.0`: `harness.signal(...)` returns the string `"delivered" | "duplicate" | ...`, and `runtime.readSignal(...)` returns `{ value: T } | { expired: true }`.)*

## Setup

- Database: disposable `vascular_spike_durable` on PostgreSQL 16.15.
- Instance-scoped schema per trial via `options: "-c search_path=<schema>"` (dropped on cleanup).
- TCP keepalives enabled in `pg.PoolConfig` (`keepAlive: true, keepAliveInitialDelayMillis: 5000`).
- Zero polling loops: approvals arrive via a single `INSERT` into an external outbox table + `pg_notify`, delivered by Postgres `LISTEN` + startup reconciliation (`reconcileOutboxOnce`), calling `harness.signal()` once.

```bash
npm install
node --experimental-strip-types --no-warnings signal-test.ts
node --experimental-strip-types --no-warnings controller.ts 20
SLOW_EFFECT_MS=300 node --experimental-strip-types --no-warnings controller.ts 20
```

## Results (2026-12-07, Node 22.23.2, PostgreSQL 16.15)

### Single-delivery signal test (`signal-test.ts`)

| Case | Signal calls | `signal` result | Passed | SQLite files |
|---|---:|---|---|---:|
| `before_sleep` (signal delivered before `approve` phase) | 1 | `delivered` | pass | 0 |
| `during_sleep` (signal delivered via `NOTIFY` while parked) | 1 | `delivered` | pass | 0 |
| `while_dead` (worker `kill -9`'d while parked; `NOTIFY` missed; recovered on restart) | 1 | `delivered` | pass | 0 |

### Random `kill -9` durability trials (`controller.ts`)

| Run | Kills | Journaled steps re-ran | Passed | `once()` > 1 | Lost signals | SQLite files |
|---|---:|---:|---|---:|---:|---:|
| plain | 38 | 1 | **20/20** | 0 | 0 | 0 |
| slow effects (`0–300 ms`) | 59 | 22 | **20/20** | 0 | 0 | 0 |
