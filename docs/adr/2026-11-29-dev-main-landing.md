---
status: superseded by 2026-12-07-serial-main-landing.md
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: a change in who acts with the operator's credentials, or breakage rate forcing a merge queue
switch: none
binds: plexus, lymph
---
# Changes land on `dev`; `main` moves only to ranges lymph passed

## Context and Problem Statement

Supersedes vascular-v1 `docs/adr/2026-10-30-protect-main.md`. v1 protected
`main` with "PR plus green CI". The rework lands agent changes continuously, so
landing and verifying are split (rework map, "Landing: dev → main").

## Decision Drivers

* Agents act with credentials, so protection must hold for every actor
* A red `dev` must never reach `main` or poison new runs
* Landing must stay fast without a merge queue

## Considered Options

* Two branches: plexus lands on `dev` (rebase, fast-forward only); lymph verifies ranges; `main` fast-forwards to passed ranges; failing ranges revert automatically
* PR plus CI on `main` only (the v1 choice): every land waits for the full suite
* A merge queue: serializes lands; not needed below hundreds of lands an hour

## Decision Outcome

Chosen option: "two branches". `main` is protected: only plexus's token
pushes, no force-push, linear history. Every fix reaches `main` through `dev`.
Runs branch from `main` as `vascular/<goal>/<milestone>-<run>` and carry a
`Vascular-Run:` trailer.

### Consequences

* Good, because `main` is always verified and always an ancestor of `dev`.
* Bad, because an emergency fix still waits for a post-land range verdict.

### Confirmation

Not built. Lands at self-hosting (build plan 3.1–3.3); proven by
`git merge-base --is-ancestor main dev` before every promotion.
