---
status: superseded by 2026-12-07-postgres-three-process-option-1.md
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: a Rust durable runtime passing pi durable's conformance suites and the same kill drill
switch: none
binds: plexus, heart, lymph, valve
---
# The kernel runs on pi durable; outside effects use replay policies

## Context and Problem Statement

Nothing in the rework is real until a run survives a kernel kill and resumes
(build plan 0.2). Spike A (`spikes/durable-kill/`) killed a pi durable 1.7.0
worker on SQLite at random points: 94 kills over 40 trials, all resumed and
completed. 32 kills landed between a journaled effect and its record, and that
effect ran again. With the `once()` guard removed, 3 of 20 trials repeated the
outside effect.

## Decision Drivers

* A crash may land between any outside effect and the checkpoint that records it
* Landing, pushing and opening PRs must never happen twice
* Model calls may repeat at a cost, but their recorded result must be what replay uses

## Considered Options

* pi durable (SQLite storage), with a replay policy on every outside call
* Trust checkpoints and memos alone: the control run repeated a landing in 3 of 20 trials
* Wait for a Rust durable runtime: none passes the conformance suites yet

## Decision Outcome

Chosen option: "pi durable with replay policies". `journal` calls are
at-least-once: a crash after the call and before its memo re-calls it. `once`
calls check an idempotency key in the system they act on before acting (for
landing: the remote ref already at the target sha), never only a memo. One
kernel process per store. Task ids are created and stored in the same commit.

### Consequences

* Good, because restarts need no recovery code: open the store and wait.
* Bad, because every outside effect needs a key the outside system can check.

### Confirmation

`spikes/durable-kill/controller.ts` (20/20 pass; the guard-off control fails).
Stage 4.2 repeats the drill on the real kernel and `heartd`.
