---
status: accepted
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: ACP v2 becoming stable, or a vendor event no ACP v1 shape can carry
switch: none
binds: heart, plexus, pulse
---
# Runner events use ACP v1 `SessionUpdate`, plus four vascular events

## Context and Problem Statement

Every vendor CLI streams its own event format, and the kernel must treat runs
alike (build plan 0.4). Spike C (`spikes/runner-events/`) recorded real
headless runs of Claude Code 2.1.332 and codex-cli 0.165.0 and mapped them.

## Decision Drivers

* Normalize only what the factory acts on: start, stream, result, cost, seat budget, exit
* Use a published vocabulary so a CLI that speaks ACP needs no mapper
* Unknown vendor events must fail loudly, not vanish

## Considered Options

* ACP v1 `SessionUpdate` for the stream, plus `started`, `result`, `seat`, `exited`
* ACP v2: still changing (v2 entries without a stable shape in `schema-v1.35.0`)
* A vascular-only event vocabulary: one more format nobody else speaks

## Decision Outcome

Chosen option: "ACP v1 plus four vascular events". Each event is
`{v, seq, kind, …}`; `kind: update` carries one ACP v1 `SessionUpdate`. `seat`
carries the vendor's rate-limit windows, which the picker reads. Each vendor
adapter maps its stream and fails on any event it doesn't know; ignored events
are listed in the adapter.

Runs start with an empty environment and their own config home: an inherited
`ANTHROPIC_API_KEY` overrode the subscription login, and both CLIs loaded the
operator's personal hooks and skills. This joins heart's hard floor.

### Consequences

* Good, because the same brief on two vendors produces comparable streams.
* Bad, because Codex's stream has no model id or cost; those come from the run manifest and price data.

### Confirmation

`spikes/runner-events/map.ts` handles all 22 recorded events (21 mapped, 1
listed as ignored); `validate_acp.py` validates every update against ACP v1. The Rust
adapters (build plan 1.3) replay the same fixtures.
