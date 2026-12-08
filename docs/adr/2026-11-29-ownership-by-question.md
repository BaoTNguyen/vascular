---
status: accepted
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: repeated features that no component's question fits
switch: none
binds: all components
---
# A feature lives in the component whose question it answers

## Context and Problem Statement

Restates vascular-v1 `docs/adr/2026-07-20-ownership-by-question.md` with the
rework's components. Without a rule, features land twice.

## Decision Drivers

* No feature built twice, in two components
* A component outlives its mechanisms; it dies only when another absorbs its question

## Considered Options

* Ownership by question:
  * plexus (kernel): what work runs, in what order, under whose approval?
  * heart (`heartd`): how does one agent run execute, survive and stay contained?
  * pulse: what happened?
  * arteries: what does the agent need to know that isn't in its weights or workspace?
  * capillaries: what is the agent equipped with, and is it allowed to use it?
  * lymph: is this change correct and safe to land?
  * valve: is A better than B, here, on our suites?
  * sentinel: what's out there worth knowing?
  * marrow (parked): can the factory optimize its own policies from its own trajectories?
* Ownership by mechanism: a component per technique churns as techniques change

## Decision Outcome

Chosen option: "ownership by question". Splits that look alike stay split on
purpose: lymph judges one change, valve compares the factory across many runs;
sentinel watches the outside world, lymph watches the factory's own body.

### Consequences

* Good, because "where does this go" has one answer.
* Bad, because a feature spanning two questions needs a contract between components.

### Confirmation

Fitness functions in lymph (verification stage), starting with "`heartd`
never imports the kernel".
