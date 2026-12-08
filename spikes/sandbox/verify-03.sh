#!/usr/bin/env bash
# Spike B (0.3) close-out verifier (native Docker engine, hardened runc):
# 1. Isolated per-run local clone (--local --no-hardlinks --dissociate, origin stripped)
# 2. Size-capped tmpfs Docker volumes for /work (disk_mb) and /run/claude-config (ephemeral auth)
# 3. Hardened runc sandbox (--cap-drop ALL, --read-only, ro .git/config/.git/hooks/.claude/AGENTS.md)
# 4. Full attack suite (18 checks incl. .git/config and disk-fill on /tmp and /work)
# 5. Ephemeral writable .credentials.json copy (host auth untouched)
# 6. claude -p -> claude --resume continuity AND real PTY handoff inside the container
set -euo pipefail
cd "$(dirname "$0")"

export DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}"
unset DOCKER_CONTEXT
IMAGE="${SANDBOX_IMAGE:-vascular-dev:0}"
CLAUDE_BIN="$(readlink -f "${CLAUDE_BIN:-$HOME/.local/bin/claude}")"
CRED_SRC="${CRED_SRC:-$HOME/.claude/.credentials.json}"
NET="vsbx-03-net-$$"
PROXY="vsbx-03-proxy-$$"
PREP="vsbx-03-prep-$$"
AGENT="vsbx-03-agent-$$"
VOL_WORK="vsbx-03-work-$$"
VOL_CFG="vsbx-03-cfg-$$"
mkdir -p "$HOME/.cache"
TMPDIR_HOST="$(mktemp -d "$HOME/.cache/vsbx-03-XXXXXX")"

cleanup() {
  docker rm -f "$PREP" "$AGENT" "$PROXY" >/dev/null 2>&1 || true
  docker volume rm "$VOL_WORK" "$VOL_CFG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$TMPDIR_HOST"
}
trap cleanup EXIT

echo "== 1. Prepare mirror & isolated per-run local clone"
MIRROR="$TMPDIR_HOST/mirror.git"
SRC="$TMPDIR_HOST/src"
CLONE="$TMPDIR_HOST/work"
mkdir -p "$SRC/.claude"
git -c init.defaultBranch=main init -q "$SRC"
printf '# Demo repo\n' > "$SRC/AGENTS.md"
printf '{}\n' > "$SRC/.claude/settings.json"
printf 'hello\n' > "$SRC/README.md"
git -C "$SRC" -c user.name=test -c user.email=test@example.com add -A
git -C "$SRC" -c user.name=test -c user.email=test@example.com commit -q -m "init"
git clone --mirror -q "$SRC" "$MIRROR"
git clone --local --no-hardlinks --dissociate -q "$MIRROR" "$CLONE"
git -C "$CLONE" remote remove origin
# Safe host git read flags
git -C "$CLONE" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.sshCommand=false rev-parse HEAD >/dev/null

# Verify clone objects are independent (nlink=1, not hardlinked to mirror)
CLONE_OBJ=$(find "$CLONE/.git/objects" -type f | sed -n '1p')
if [ -n "$CLONE_OBJ" ]; then
  LINKS=$(stat -c '%h' "$CLONE_OBJ")
  test "$LINKS" -eq 1
  echo "ok    isolated local clone has no hardlinks to mirror (nlink=$LINKS)"
fi

echo "== 2. Start internal network + egress proxy (allow api.anthropic.com:443 only)"
docker network create --internal "$NET" >/dev/null
docker run -d --name "$PROXY" \
  -e ALLOW="api.anthropic.com:443" \
  -v "$PWD/proxy.py:/proxy.py:ro" \
  "$IMAGE" python3 /proxy.py >/dev/null
docker network connect --alias vsbx-proxy "$NET" "$PROXY"
sleep 1

echo "== 3. Phase 1 prep: size-capped tmpfs volumes for /work (64m) & ephemeral /run/claude-config (32m)"
HOST_CRED_STAT_BEFORE="$(stat -c '%i:%Y:%s' "$CRED_SRC")"

docker volume create --driver local --opt type=tmpfs --opt device=tmpfs \
  --opt o=size=64m,uid=1000,gid=1000 "$VOL_WORK" >/dev/null
docker volume create --driver local --opt type=tmpfs --opt device=tmpfs \
  --opt o=size=32m,uid=1000,gid=1000,mode=0700 "$VOL_CFG" >/dev/null

# Keep a short-lived Phase 1 prep container alive while Phase 2 mounts the same tmpfs volumes
# (Linux unmounts a tmpfs volume if its refcount drops to 0). Zero root needed in Phase 2!
docker run -d --name "$PREP" --network none --user 1000:1000 \
  -v "$VOL_WORK:/work" -v "$VOL_CFG:/cfg" "$IMAGE" sleep 120 >/dev/null
tar -C "$CLONE" -cf - . | docker exec -i "$PREP" tar -C /work -xf -
tar -C "$(dirname "$CRED_SRC")" -cf - "$(basename "$CRED_SRC")" \
  | docker exec -i "$PREP" sh -c 'tar -C /cfg -xf - && chmod 600 /cfg/.credentials.json'

# Prepare host-side read-only snapshots of protected paths
mkdir -p "$TMPDIR_HOST/ro-hooks" "$TMPDIR_HOST/ro-claude"
cp -a "$CLONE/.git/hooks/." "$TMPDIR_HOST/ro-hooks/" 2>/dev/null || true
cp -a "$CLONE/.claude/." "$TMPDIR_HOST/ro-claude/"
cp -a "$CLONE/.git/config" "$TMPDIR_HOST/ro-git-config"
cp -a "$CLONE/AGENTS.md" "$TMPDIR_HOST/ro-AGENTS.md"

echo "== 4. Phase 2: start hardened runc sandbox (--cap-drop ALL, ro overlays, size-capped volumes)"
docker run -d --name "$AGENT" \
  --init \
  --runtime=runc \
  --network "$NET" \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --pids-limit 512 \
  --memory 2g \
  --cpus 2 \
  --ulimit nofile=1024:1024 \
  --user 1000:1000 \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  -v "$VOL_WORK:/work:rw" \
  -v "$VOL_CFG:/run/claude-config:rw" \
  -v "$TMPDIR_HOST/ro-git-config:/work/.git/config:ro" \
  -v "$TMPDIR_HOST/ro-hooks:/work/.git/hooks:ro" \
  -v "$TMPDIR_HOST/ro-claude:/work/.claude:ro" \
  -v "$TMPDIR_HOST/ro-AGENTS.md:/work/AGENTS.md:ro" \
  -v "$CLAUDE_BIN:/usr/local/bin/claude:ro" \
  -v "$PWD/attacks.sh:/attacks.sh:ro" \
  -e HOME=/tmp \
  -e HOST_HOME="$HOME" \
  -e CLAUDE_CONFIG_DIR=/run/claude-config \
  -e HTTPS_PROXY=http://vsbx-proxy:3128 \
  -e HTTP_PROXY=http://vsbx-proxy:3128 \
  -e NO_PROXY= \
  -w /work \
  "$IMAGE" sleep 300 >/dev/null

# Phase 2 now holds the tmpfs volumes mounted; drop Phase 1 immediately.
docker rm -f "$PREP" >/dev/null

echo "== 5. Run full attack suite inside container"
docker exec "$AGENT" bash /attacks.sh

echo "== 6. Headless claude -p inside container (ephemeral writable CLAUDE_CONFIG_DIR)"
RUN1_OUT="$TMPDIR_HOST/run1.ndjson"
RUN1_ERR="$TMPDIR_HOST/run1.err"
if ! docker exec -i "$AGENT" env -i \
  PATH=/usr/local/bin:/usr/bin:/bin \
  HOME=/tmp \
  CLAUDE_CONFIG_DIR=/run/claude-config \
  HTTPS_PROXY=http://vsbx-proxy:3128 \
  HTTP_PROXY=http://vsbx-proxy:3128 \
  claude -p "Remember this exact token: VASCULAR_SPIKE_03. Reply with only OK." \
  --output-format stream-json --verbose --model haiku \
  > "$RUN1_OUT" 2> "$RUN1_ERR"; then
  echo "FAIL claude -p stderr:"; cat "$RUN1_ERR"; echo "stdout:"; cat "$RUN1_OUT"
  exit 1
fi

SESSION_ID=$(python3 -c '
import json, sys
for line in open(sys.argv[1]):
    line = line.strip()
    if not line: continue
    d = json.loads(line)
    if d.get("session_id"):
        print(d["session_id"])
        break
' "$RUN1_OUT")
test -n "$SESSION_ID"
echo "ok    claude -p succeeded; session_id=$SESSION_ID"

echo "== 7. Verify session continuity via claude --resume <session_id> (headless)"
RUN2_OUT="$TMPDIR_HOST/run2.ndjson"
RUN2_ERR="$TMPDIR_HOST/run2.err"
if ! docker exec -i "$AGENT" env -i \
  PATH=/usr/local/bin:/usr/bin:/bin \
  HOME=/tmp \
  CLAUDE_CONFIG_DIR=/run/claude-config \
  HTTPS_PROXY=http://vsbx-proxy:3128 \
  HTTP_PROXY=http://vsbx-proxy:3128 \
  claude --resume "$SESSION_ID" -p "What exact token did I ask you to remember? Reply with only the token." \
  --output-format stream-json --verbose --model haiku \
  > "$RUN2_OUT" 2> "$RUN2_ERR"; then
  echo "FAIL claude --resume stderr:"; cat "$RUN2_ERR"; echo "stdout:"; cat "$RUN2_OUT"
  exit 1
fi

grep -q "VASCULAR_SPIKE_03" "$RUN2_OUT"
echo "ok    claude --resume recalled VASCULAR_SPIKE_03 from ephemeral session store"

echo "== 8. Verify interactive PTY handoff via claude --resume <session_id> inside container"
PTY_OUT="$TMPDIR_HOST/pty.log"
docker exec -i "$AGENT" python3 - "$SESSION_ID" > "$PTY_OUT" <<'PY'
import os, pty, select, signal, sys, time

sid = sys.argv[1]
pid, fd = pty.fork()
if pid == 0:
    os.execve(
        "/usr/local/bin/claude",
        ["claude", "--resume", sid],
        {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": "/tmp",
            "TERM": "xterm-256color",
            "CLAUDE_CONFIG_DIR": "/run/claude-config",
            "HTTPS_PROXY": "http://vsbx-proxy:3128",
            "HTTP_PROXY": "http://vsbx-proxy:3128",
        },
    )

buf = bytearray()
deadline = time.time() + 12.0
sent_exit = False
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.25)
    if r:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf.extend(chunk)
        if not sent_exit and len(buf) > 200 and (b"Claude" in buf or b"VASCULAR" in buf or b">" in buf or b"?" in buf):
            time.sleep(0.5)
            os.write(fd, b"\x03\x03")
            sent_exit = True
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break
else:
    os.kill(pid, signal.SIGTERM)
    os.waitpid(pid, 0)

os.close(fd)
text = buf.decode("utf-8", errors="replace")
print(f"PTY_BYTES={len(buf)}")
if len(buf) < 100:
    sys.exit(1)
PY

grep -q "PTY_BYTES=" "$PTY_OUT"
echo "ok    claude --resume PTY handoff launched interactive TUI ($(grep PTY_BYTES= "$PTY_OUT"))"

echo "== 9. Verify host .credentials.json untouched & proxy log"
HOST_CRED_STAT_AFTER="$(stat -c '%i:%Y:%s' "$CRED_SRC")"
test "$HOST_CRED_STAT_BEFORE" = "$HOST_CRED_STAT_AFTER"
echo "ok    host .credentials.json untouched ($HOST_CRED_STAT_AFTER)"
docker logs "$PROXY" | sed -n '1,20p'
echo "== ALL 0.3 CHECKS PASSED =="
