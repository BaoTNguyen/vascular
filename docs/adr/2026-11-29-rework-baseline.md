---
status: accepted
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: a later ADR superseding a section of the rework map
switch: none
binds: all components
---
# Build vascular from scratch in one monorepo, following the rework map

## Context and Problem Statement

The first factory (vascular-v1 and six component repos) took long to build and
aged as practices changed. The rework map (`docs/rework-map.md`) places every
component, and the build plan (`docs/build-plan.md`) orders the work.

## Decision Drivers

* Phased rebuild without old code traces, to cut slop carried over from v1
* Components stay separate processes and releases, but share one repo, one `./ci` and one set of contracts
* What can't be retrofitted (sandbox boundary, contracts, record format, durability) lands first

## Considered Options

* Rebuild from scratch in one monorepo, in the build plan's stages
* Refactor the v1 repos in place: carries v1's coupling and Python into the new design
* Keep a polyrepo: every contract change becomes a multi-repo release

## Decision Outcome

Chosen option: "rebuild from scratch in one monorepo". The map is the design of
record; a section changes only through an ADR that supersedes it. v1 stays
runnable until cutover (build plan step 0.7). pulse is the one component whose
code is carried over, as the map says.

### Consequences

* Good, because each stage proves itself end to end before the next starts.
* Bad, because v1 and the rebuild run side by side until cutover.

### Confirmation

`docs/build-plan.md`: each step has a done-when test, checked off in the same
commit that makes it pass.
