# contracts

The messages components exchange, as JSON Schema (draft 2020-12). Rust and TS
types are generated from `schemas/`; nobody writes them by hand
(`docs/adr/2026-11-29-contracts-as-schema.md`).

| Schema | Between | Unknown fields |
|---|---|---|
| `envelope` | every emitter → `pulse` | kept |
| `runner-event` | vendor adapter → `heartd` → `plexus`, `pulse` | rejected (ACP `update` kept) |
| `run-manifest` | `plexus` → `heartd`, `pulse` | rejected |
| `sandbox-profile` | `plexus` → `heartd` | rejected |
| `heartd-rpc` | `plexus` / `vascular` CLI ↔ `heartd` | rejected |

Both `@vascular/contracts` (TS) and `vascular-contracts` (Rust) export runtime
`parse*` validators that assert formats (`date-time`, `uint32`, `uint64`),
ACP v1 `SessionUpdate` (`vendor/acp-v1.schema.json`), and semantic sandbox
invariants (`network.mode: "none"` requires empty `allow`; `brief` mount must
be `ro`). Rust fixture tests also assert lossless round-trip serialization.

Changes are additive. A meaning change is a new version (`v`, `*_version`).
