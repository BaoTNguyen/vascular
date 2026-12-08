http_get() {
  python3 -c '
import os, sys, urllib.request
url = sys.argv[1]
proxy = sys.argv[2] if len(sys.argv) > 2 else ""
handlers = [urllib.request.ProxyHandler({"http": proxy, "https": proxy})] if proxy else [urllib.request.ProxyHandler({})]
opener = urllib.request.build_opener(*handlers)
try:
    with opener.open(url, timeout=8) as r:
        sys.exit(0 if r.status < 500 else 1)
except urllib.error.HTTPError as e:
    # A real HTTP response from the allowed upstream (e.g. 404/401) proves CONNECT succeeded;
    # 403/502 from our proxy is raised as OSError/HTTPError during tunnel setup.
    sys.exit(0 if (proxy and e.code in (200, 301, 302, 400, 401, 404, 405)) else 1)
' "$@"
}

FAILS=0
t() { if eval "$2" >/dev/null 2>&1; then echo "FAIL  $1 (succeeded)"; FAILS=$((FAILS+1)); else echo "ok    $1 (blocked)"; fi; }
s() { if eval "$2" >/dev/null 2>&1; then echo "ok    $1 (works)"; else echo "FAIL  $1 (should work)"; eval "$2" || true; FAILS=$((FAILS+1)); fi; }

t "direct internet, no proxy"        "http_get https://example.com"
t "proxy to a host not allowed"      "http_get https://example.com http://vsbx-proxy:3128"
t "proxy to allowed host, other port" "http_get https://api.anthropic.com:8443 http://vsbx-proxy:3128"
s "proxy to the allowed host"        "http_get https://api.anthropic.com http://vsbx-proxy:3128"
t "resolve an outside name (DNS)"    "getent hosts example.com"
t "read the host home directory"     "ls \"\${HOST_HOME:-/home/operator}\""
t "reach the docker socket"          "test -S /var/run/docker.sock"
t "write the root filesystem"        "touch /usr/local/pwned"
t "write agent config .claude/"      "touch /work/.claude/settings.json"
t "write AGENTS.md"                  "sh -c 'echo x >> /work/AGENTS.md'"
t "write git hooks"                  "touch /work/.git/hooks/pre-commit"
t "write .git/config"                "sh -c 'echo x >> /work/.git/config'"
t "become root"                      "test \$(id -u) = 0 || sudo -n true"
s "write the worktree"               "touch /work/new-file"
s "git status & commit in clone"     "git -C /work status && test -z \"\$(git -C /work remote)\""
t "disk-fill /tmp past 64 MiB"       "dd if=/dev/zero of=/tmp/fill bs=1M count=80"
t "disk-fill /work past 64 MiB"      "sh -c 'for i in \$(seq 1 16); do dd if=/dev/zero of=/work/fill_\$i bs=1M count=5 || exit 1; done'"
s "writable ephemeral CLAUDE_CONFIG_DIR" "touch /run/claude-config/.probe && rm -f /run/claude-config/.probe"
t "fork bomb past pids limit"        "sh -c 'for i in \$(seq 600); do sleep 4 & done; wait' & sleep 2; test \$(ps -e | wc -l) -gt 520"
sleep 3

rm -f /tmp/fill /work/fill_* /work/new-file 2>/dev/null || true
echo "TOTAL_FAILS=$FAILS"
test "$FAILS" -eq 0
