---
status: accepted
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: authoring friction (ADRs skipped, or growing past the cap)
switch: none
binds: all components
---
# Record decisions as trimmed MADR 4, one file per decision

## Context and Problem Statement

Restates vascular-v1 `docs/adr/2026-10-30-adr-format.md` for the monorepo.
Agents can read the code; they can't read the alternatives that were rejected.

## Decision Drivers

* Parallel runs land at once, so one shared decision file conflicts
* Agents draft these, and invented "alternatives considered" are the main risk
* Any decision may be revisited; what differs is which evidence may retire it

## Considered Options

* MADR 4, trimmed: front matter plus Context, Drivers, Options, Outcome, Confirmation
* One decision-log file: merge conflicts between parallel landings
* MADR 4 in full: pros and cons per option push records past 100 lines

## Decision Outcome

Chosen option: "MADR 4, trimmed", using `template.md`.

Rules:
* One file per decision in `docs/adr/`, named `YYYY-MM-DD-topic.md`; never
  edited except its status. Changing a decision means a new ADR that supersedes it.
* At most 40 non-blank lines below the front matter, and at least one rejected
  option. Rejected options come from the spec, the review or the operator,
  never from an agent after the fact.
* `retire-evidence` says what may retire the decision. Replay ablation is not
  valid evidence for a guardrail.
* A `switch` must be out of agents' reach (operator env, not repo config).
* ADRs are project-scoped ledger entries promoted into the repo (rework map,
  "The ledger").

### Consequences

* Good, because each record stays small and the in-force set stays readable.
* Bad, because the folder grows forever; superseded records stay as history.

### Confirmation

By review until lymph's docs check exists (verification stage).
