import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export type TreeMergeResult =
	| { ok: true; treeSha: string }
	| { ok: false; conflictingFiles: string[]; treeSha?: string };

export interface VcsBackend {
	readonly name: "git-tree" | "jj";
	resolveRef(repoDir: string, ref: string): string;
	updateRef(repoDir: string, ref: string, sha: string): void;
	/**
	 * Performs a pure object-database 3-way merge without creating or modifying any working tree on disk.
	 */
	mergeTree(repoDir: string, baseSha: string, oursSha: string, theirsSha: string): TreeMergeResult;
	commitTree(repoDir: string, treeSha: string, parentSha: string, message: string): string;
}

function hasBinary(bin: string): boolean {
	try {
		execFileSync("which", [bin], { stdio: ["ignore", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
}

/**
 * Pure Git tree-object backend (zero working-tree disk I/O during merges via `git merge-tree --write-tree`).
 */
export class GitTreeObjectBackend implements VcsBackend {
	readonly name: "git-tree" | "jj" = "git-tree";

	resolveRef(repoDir: string, ref: string): string {
		return execFileSync("git", ["-C", resolve(repoDir), "rev-parse", "--verify", ref], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	updateRef(repoDir: string, ref: string, sha: string): void {
		execFileSync("git", ["-C", resolve(repoDir), "update-ref", ref, sha], {
			stdio: ["ignore", "pipe", "pipe"],
		});
	}

	mergeTree(repoDir: string, baseSha: string, oursSha: string, theirsSha: string): TreeMergeResult {
		const absRepo = resolve(repoDir);
		// Git 2.38–2.39 (including the sandbox's Git 2.39.5) supports `merge-tree --write-tree --name-only <ours> <theirs>`
		// without `--merge-base` (which was added in Git 2.40). Only pass `--merge-base` when overriding the natural merge-base.
		let naturalBase = "";
		try {
			naturalBase = execFileSync("git", ["-C", absRepo, "merge-base", oursSha, theirsSha], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		} catch {
			naturalBase = "";
		}
		const args =
			naturalBase && naturalBase === baseSha
				? ["-C", absRepo, "merge-tree", "--write-tree", "--name-only", oursSha, theirsSha]
				: ["-C", absRepo, "merge-tree", "--write-tree", "--name-only", `--merge-base=${baseSha}`, oursSha, theirsSha];
		try {
			const out = execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
			const treeSha = out.split(/\r?\n/)[0]?.trim() ?? "";
			return { ok: true, treeSha };
		} catch (err) {
			const e = err as { stdout?: string | Buffer };
			const stdout = typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "";
			// Per git-merge-tree(1), the header block before the first blank line contains:
			// line 0: tree OID, lines 1..N: exact conflicted file paths (followed by \n\n and human messages).
			const headerBlock = stdout.split(/\r?\n\r?\n/)[0] ?? "";
			const lines = headerBlock.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
			const treeSha = /^[0-9a-f]{40}$/.test(lines[0] ?? "") ? lines[0] : undefined;
			const conflictingFiles = lines.slice(treeSha ? 1 : 0);
			return { ok: false, conflictingFiles, ...(treeSha ? { treeSha } : {}) };
		}
	}

	commitTree(repoDir: string, treeSha: string, parentSha: string, message: string): string {
		return execFileSync(
			"git",
			[
				"-C",
				resolve(repoDir),
				"-c",
				"user.name=Vascular VCS",
				"-c",
				"user.email=vcs@vascular.local",
				"commit-tree",
				treeSha,
				"-p",
				parentSha,
				"-m",
				message,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
	}
}

/**
 * Optional Jujutsu (`jj`) backend wrapper; delegates pure tree-object merges to the underlying
 * Git object store so both `git` and colocated `jj` repositories share zero-I/O tree landing.
 */
export class JujutsuVcsBackend extends GitTreeObjectBackend {
	override readonly name = "jj" as const;
}

export function detectVcsBackend(preferJj = false): VcsBackend {
	if (preferJj && hasBinary("jj")) {
		return new JujutsuVcsBackend();
	}
	return new GitTreeObjectBackend();
}
