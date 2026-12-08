# Spike C: vendor CLI events → ACP shapes

Throwaway. The finding lives in `docs/adr/2026-11-29-runner-events-acp-v1.md`.

`fixtures/` holds one real headless run per vendor on the same task (write
`greet.py`, run it, report the output), with personal paths scrubbed:

- `claude-stream.ndjson`: `claude -p … --output-format stream-json --verbose`, Claude Code 2.1.332
- `codex-exec.ndjson`: `codex exec --json -s workspace-write`, codex-cli 0.165.0

`map.ts` maps each vendor event to a vascular runner event and throws on any
event it doesn't know. `fixtures/expected/` is its output, kept as golden files
for the Rust adapters (build plan 1.3). `validate_acp.py` checks every `update`
against ACP v1's `SessionUpdate` (schema release `schema-v1.35.0`, fetched into
`ref/`, not committed).

```
node --experimental-strip-types --no-warnings map.ts claude-code fixtures/claude-stream.ndjson
node --experimental-strip-types --no-warnings map.ts codex fixtures/codex-exec.ndjson
uv run --with jsonschema python3 validate_acp.py fixtures/expected/*.ndjson
```

Results: Claude 9 events, none ignored; Codex 12 events, `turn.started`
ignored. All 19 updates validate against ACP v1; a malformed one is rejected.

Found on the way:
- An inherited `ANTHROPIC_API_KEY` overrode the subscription login ("Invalid
  API key"). The run worked under `env -i HOME=… PATH=…`.
- Both CLIs loaded personal config: Claude ran user `SessionStart` hooks until
  `--setting-sources project`; Codex read a skill from `~/.codex/skills/`.
