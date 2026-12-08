---
status: accepted
date: 2026-11-29
approved-by: operator
drafted-by: operator
retire-evidence: a seam breaking at run time that no contract fixture covers
switch: none
binds: all components
---
# Contracts are JSON Schema in `contracts/`, with generated types and shared fixtures

## Context and Problem Statement

Supersedes vascular-v1 `docs/adr/2026-07-20-contract-tests.md`. In the
polyrepo, each repo pinned its seams with its own contract tests to avoid a
shared library every repo released against. The monorepo removes that reason,
and the kernel (TS) and the components (Rust) must agree on every message.

## Decision Drivers

* A refactor must fail `./ci`, not a run
* TS and Rust types must not drift
* heart rejects unknown fields, so the schema is the enforcement boundary

## Considered Options

* JSON Schema per contract in `contracts/`; Rust and TS types generated from it; one set of fixture files validated by both sides
* Contract tests per component, no shared schema (the v1 choice): drift between TS and Rust shows up only at run time
* Hand-written types on both sides: two sources of truth

## Decision Outcome

Chosen option: "JSON Schema with generated types and shared fixtures". The
first contracts are `runner-events` (ACP `session/update` shapes),
`sandbox-profile`, `run-manifest` and pulse's `envelope`. Changes are additive;
a meaning change is a new version.

### Consequences

* Good, because a contract change shows up in both languages at compile time.
* Bad, because two code generators must be kept working.

### Confirmation

`./ci`: Rust types are generated at build time from the schemas; TS types are
regenerated and compared, failing when stale; every fixture validates in both
languages.
