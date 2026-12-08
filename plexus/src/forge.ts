import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_LANDER_TOKEN = "vascular-lander-v1";

/**
 * Installs a git `pre-receive` hook on a bare repository that protects `refs/heads/main`:
 * - Direct pushes to `main` without VASCULAR_LANDER_TOKEN are rejected.
 * - Non-fast-forward (force) pushes to `main` are rejected.
 * - Every new commit landing on `main` must include a `Vascular-Run: <id>` trailer.
 */
export function installProtectedMainHook(bareRepoDir: string, landerToken = DEFAULT_LANDER_TOKEN): string {
	const hooksDir = join(bareRepoDir, "hooks");
	mkdirSync(hooksDir, { recursive: true });
	const hookPath = join(hooksDir, "pre-receive");
	const script = `#!/usr/bin/env bash
set -euo pipefail
ZERO="0000000000000000000000000000000000000000"
EXPECTED_TOKEN="${landerToken}"

while read -r oldrev newrev refname; do
  if [ "$refname" = "refs/heads/main" ]; then
    if [ "\${VASCULAR_LANDER_TOKEN:-}" != "$EXPECTED_TOKEN" ]; then
      echo "ERROR: direct push to refs/heads/main is forbidden; use serial land()" >&2
      exit 1
    fi
    if [ "$oldrev" != "$ZERO" ]; then
      if ! git merge-base --is-ancestor "$oldrev" "$newrev"; then
        echo "ERROR: non-fast-forward push to refs/heads/main is forbidden" >&2
        exit 1
      fi
      range="\${oldrev}..\${newrev}"
    else
      range="$newrev"
    fi
    for sha in $(git rev-list "$range"); do
      if ! git log -1 --format=%B "$sha" | grep -qE '^Vascular-Run: [a-zA-Z0-9_-]+$'; then
        echo "ERROR: commit $sha missing required Vascular-Run trailer" >&2
        exit 1
      fi
    done
  fi
done
`;
	writeFileSync(hookPath, script, "utf8");
	chmodSync(hookPath, 0o755);
	return hookPath;
}
