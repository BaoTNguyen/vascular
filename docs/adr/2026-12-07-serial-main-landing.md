---
status: accepted
date: 2026-12-07
approved-by: operator
drafted-by: operator
retire-evidence: pulse showing landing queue wait times or local CI duration regularly exceeding several minutes
switch: none
binds: plexus, lymph
---
# Land serially onto `main` after pre-land checks; defer `dev`/auto-revert

## Context and Problem Statement

Supersedes `2026-11-29-dev-main-landing.md` for Stages 1–3. The two-branch
`dev`→`main` design with range verdicts, mechanical range revert, and a bisect
agent solves high-throughput contention (hundreds of lands/hour) that a
one-operator factory on a fast workstation does not have.

## Decision Drivers

* `main` must stay verified and linear with minimal machinery
* Landing must be idempotent under `kill -9` retries even if another PR lands
* Local `./ci` runs in seconds on the workstation, not tens of minutes

## Considered Options

* Serial rebase onto `main` → pre-land `lymph` checks → fast-forward `main`
* Two-branch `dev`→`main` optimistic CAS with range verdicts, automatic range
  revert, and bisect: high engineering cost before any measured contention

## Decision Outcome

Chosen option: "serial rebase + pre-land checks → fast-forward `main`".
`plexus` serializes lands per repository, rebases the branch onto `main`, runs
pre-land `lymph` checks in a clean sandbox, and fast-forwards `main` using a
`Vascular-Run: <run-id>` commit trailer. Before acting, `land()` checks whether
that `Vascular-Run` trailer is already in `main`'s ancestry (not only whether
`main` equals the target sha), preventing duplicate commits after a crash.

### Consequences

* Good, because `main` never breaks and Stages 1–3 skip range-revert/bisect code.
* Bad, because concurrent lands wait in a short per-repo queue until evidence
  justifies splitting `dev` and `main`.

### Confirmation

Stage 3.1–3.2 landing tests: linear history, concurrent land serialization, and
`kill -9` retry produces zero duplicate commits.
