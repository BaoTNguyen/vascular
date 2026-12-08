---
status: accepted
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: the landing split costing more operator time than the truth layer saves
switch: none
binds: plexus, pulse
---
# A spec is a proposal; at landing it splits into truth and planning data

## Context and Problem Statement

Restates vascular-v1 `docs/adr/2026-10-29-spec-model.md` and
`2026-10-30-planning-data-in-pulse.md`. Kept as documents, specs pile up and
nothing marks which still hold. Learning to plan needs each spec next to its
outcome, including the planner's first version.

## Decision Drivers

* The repo must not grow by one file per feature
* Planning data must keep every plan version, not only the final one
* What is lost now can't be recovered later; capture before anything uses it

## Considered Options

* The spec is a proposal; at landing, what still holds goes to code, tests,
  READMEs and ADRs, and every spec and plan version goes to pulse as artifacts
* A new spec per feature, kept forever: decisions buried in hundreds of files
* One living spec per area: in-flight edits reach the truth before they are judged

## Decision Outcome

Chosen option: "the spec is a proposal". Plan versions are append-only in
pulse, as content-addressed artifacts referenced from plan events. Feature
decisions live in the ledger and expire with the feature unless promoted to an
ADR.

### Consequences

* Good, because the repo holds only what is true now; specs stay as data, tied to outcomes.
* Bad, because whatever first exports artifact bodies must scan them for
  secrets and hold out evaluation data.

### Confirmation

Not built. Lands with planning at the self-hosting stage (build plan 3.4, 3.5).
