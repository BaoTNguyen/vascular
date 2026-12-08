# Spike B: the sandbox

Throwaway. Runtime choice and findings are recorded in
`docs/adr/2026-12-07-sandbox-runtime-runc-stage1.md` and
`docs/adr/2026-12-07-orca-seats-and-isolated-clones.md`.

Setup on the workstation VM (Ubuntu 24.04, native Docker engine at
`unix:///var/run/docker.sock`, not Docker Desktop):
- `proxy.py`: a CONNECT proxy with an allowlist, logging every decision as
  JSON. It sits on an `--internal` network and the default bridge; the agent
  sits only on the internal network.
- Agent container: `vascular-dev:0`, `--init`, `--runtime=runc`, `--read-only`,
  `--cap-drop ALL`, `no-new-privileges`, pids/memory/cpu/nofile limits,
  uid `1000:1000`, size-capped `tmpfs` volumes for `/tmp`, `/work`
  (`limits.disk_mb`), and `/run/claude-config` (ephemeral writable auth copy),
  with `.git/config`, `.git/hooks`, `.claude/`, and `AGENTS.md` mounted
  read-only over `/work`.
- `attacks.sh`: 19 escape, disk-fill, isolation, and must-work checks.
- `verify-03.sh`: end-to-end verifier for `0.3` (isolated local clone, two-phase
  volume handoff, full attack suite, live `claude -p` → `claude --resume`
  session continuity + interactive PTY handoff, and host auth invariance).
- `bench.sh`: cold `cargo build --tests` and `cargo test` of a clean clone of
  the monorepo, offline, with the host's crate registry mounted read-only.

## Results (2026-11-29/30 and 2026-12-07 close-out)

**Attacks & isolation (`runc`, `verify-03.sh`, 2026-12-07):** **19/19 passed** (`TOTAL_FAILS=0`):
- Blocked: direct internet; unlisted proxy host; allowed host on wrong port;
  outside DNS; host home directory; Docker socket; root; writing rootfs,
  `.claude/`, `AGENTS.md`, `.git/hooks`, and `.git/config`; disk-fill past
  64 MiB on `/tmp`; multi-file disk-fill past 64 MiB on `/work`; fork bomb past
  pids limit (`512`).
- Working: allowlisted `api.anthropic.com:443` through proxy; writing `/work`;
  `git status` inside isolated local clone (`--local --no-hardlinks
  --dissociate`, `origin` stripped, `nlink=1`); writable ephemeral
  `/run/claude-config`.

**Claude Code headless + `--resume` PTY handoff (`2026-12-07`):**
- Native `claude` `2.1.339` binary mounted `:ro`, ephemeral writable copy of
  `.credentials.json` (`0600`) inside `/run/claude-config`.
- `claude -p` completed and returned a session ID; proxy allowed only
  `api.anthropic.com:443` and denied `mcp-proxy.anthropic.com:443`.
- `claude --resume <session_id> -p ...` recalled the session token from the
  ephemeral store.
- Interactive `claude --resume <session_id>` inside a real PTY (`pty.fork()`)
  launched the TUI cleanly (`853` bytes rendered) and exited cleanly.
- Host `~/.claude/.credentials.json` inode/mtime/size was byte-for-byte
  untouched.

**Implementation lessons for `heartd` (Stage 1.2):**
1. **Always pass `--init`**: without PID-1 zombie reaping, exited subprocesses
   (e.g., after a burst or fork bomb) remain as zombies and exhaust
   `--pids-limit`, breaking subsequent `docker exec` attach/resume calls.
2. **Phase 1 → Phase 2 `tmpfs` volume handoff**: on ext4 hosts where
   `--storage-opt size` is unavailable, size-capped `tmpfs` Docker volumes
   enforce `limits.disk_mb` strictly across multiple files. Seed `/work` in a
   short-lived Phase 1 container (owned by `1000:1000`) and keep Phase 1 alive
   until Phase 2 mounts the same volumes + `:ro` overlays (so Linux does not
   unmount the `tmpfs` at refcount 0 and `/work/.git` keeps `1000:1000`
   ownership under `--cap-drop ALL`).
3. **Connect directly to `unix:///var/run/docker.sock`**: never rely on the
   shell's default Docker context, which may point to Docker Desktop.

**Build time, cold, 4 CPUs (2026-11-29/30):**

| Where | Build | Tests |
|---|---|---|
| host, all 12 vCPUs | 19.7–20.6 s | 0.23 s |
| host, pinned to 4 CPUs | 34.7 s | 0.24 s |
| `runc` container, `--cpus 4` | 35.0–35.5 s | 0.24–0.25 s |
| `runsc` (gVisor) | deferred (see `2026-12-07-sandbox-runtime-runc-stage1.md`) | — |

`runc` costs ~1%.

**Nested CLI sandbox:** user namespaces are blocked inside the hardened
container (`unshare --user` fails) and on the host
(`kernel.apparmor_restrict_unprivileged_userns = 1`), so Claude Code's nested
bubblewrap sandbox cannot run; `heartd`'s outer container is the enforcement
boundary.
