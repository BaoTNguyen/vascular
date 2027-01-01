import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LymphCheckSpec } from "./lymph.ts";
import type { CheckCacheRow, PulseClient } from "./pulse.ts";

/**
 * Conservative global invalidation set (PM-5):
 * Any modification to root lockfiles, toolchain pins, or shared contracts salts
 * every check cache key for that commit so stale false-greens are impossible.
 */
const GLOBAL_INVALIDATION_PATHS = [
	"Cargo.toml",
	"Cargo.lock",
	"rust-toolchain.toml",
	"package.json",
	"package-lock.json",
	"vascular.toml",
	"factory.toml",
	"contracts",
];

function gitTreeHash(repoDir: string, commitSha: string, relPath: string): string {
	const cleaned = relPath.replace(/^\/+|\/+$/g, "");
	try {
		return execFileSync("git", ["-C", repoDir, "rev-parse", `${commitSha}:${cleaned}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return "absent";
	}
}

export interface ComputedCheckCacheKey {
	cacheKey: string;
	commandHash: string;
	inputsHash: string;
	toolchainHash: string;
}

/**
 * Computes a project-namespaced (PM-9), content-addressed check cache key
 * from git tree hashes of the check's inputs + global invalidation salt (PM-5).
 */
export function computeCheckCacheKey(opts: {
	project: string;
	repoDir: string;
	commitSha: string;
	check: LymphCheckSpec;
	toolchainHash?: string;
}): ComputedCheckCacheKey {
	const absRepo = resolve(opts.repoDir);
	const commandHash = createHash("sha256")
		.update(JSON.stringify({ name: opts.check.name, command: opts.check.command, parser: opts.check.parser }))
		.digest("hex")
		.slice(0, 24);

	const inputPaths =
		opts.check.inputs && opts.check.inputs.length > 0
			? opts.check.inputs
			: opts.check.paths && opts.check.paths.length > 0
				? opts.check.paths
				: [""];

	const inputHashes = inputPaths.map((p) => {
		if (!p || p === "." || p === "/") {
			return `ROOT:${gitTreeHash(absRepo, opts.commitSha, "")}`;
		}
		return `${p}:${gitTreeHash(absRepo, opts.commitSha, p)}`;
	});

	const globalSalt = GLOBAL_INVALIDATION_PATHS.map((p) => `${p}:${gitTreeHash(absRepo, opts.commitSha, p)}`);

	const inputsHash = createHash("sha256")
		.update(JSON.stringify({ inputs: inputHashes, globalSalt }))
		.digest("hex")
		.slice(0, 32);

	const toolchainHash = createHash("sha256")
		.update(opts.toolchainHash ?? "default-toolchain-v1")
		.digest("hex")
		.slice(0, 16);

	// PM-9: Always prefix with project so caches are strictly isolated per project.
	const cacheKey = createHash("sha256")
		.update(`${opts.project}:${opts.check.name}:${commandHash}:${inputsHash}:${toolchainHash}`)
		.digest("hex");

	return { cacheKey, commandHash, inputsHash, toolchainHash };
}

/**
 * Parses `[structure.allowed_crate_deps]` from `vascular.toml` into a crate dependency map:
 * `{ crateName -> directDependencies[] }`.
 */
export function parseCrateDepsFromProjectToml(tomlText: string): Record<string, string[]> {
	const deps: Record<string, string[]> = {};
	let section = "";
	for (const rawLine of tomlText.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line) continue;
		const secMatch = line.match(/^\[([^\]]+)\]$/);
		if (secMatch) {
			section = secMatch[1]!.trim();
			continue;
		}
		if (section !== "structure.allowed_crate_deps") continue;
		const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/);
		if (!kvMatch) continue;
		const crateName = kvMatch[1]!;
		const val = kvMatch[2]!.trim();
		try {
			const parsed = JSON.parse(val);
			if (Array.isArray(parsed) && parsed.every((x): x is string => typeof x === "string")) {
				deps[crateName] = parsed;
			}
		} catch {
			// Ignore malformed array lines.
		}
	}
	return deps;
}

/**
 * Computes the transitive set of workspace crates affected by `changedFiles` using
 * `[structure.allowed_crate_deps]`.
 *
 * Safe-by-default: returns `null` (= run full workspace) if `changedFiles` is empty,
 * `crateDeps` is empty, or any changed file sits outside `crates/<crate>/` (e.g. Cargo.lock, contracts/).
 */
export function computeAffectedCrates(
	changedFiles: string[],
	crateDeps: Record<string, string[]>,
): string[] | null {
	const knownCrates = new Set(Object.keys(crateDeps));
	if (changedFiles.length === 0 || knownCrates.size === 0) return null;

	// Build folder -> crateName map (handles both `crates/heartd` and `crates/vascular-pulse` or `crates/pulse`).
	const folderToCrate = new Map<string, string>();
	for (const crate of knownCrates) {
		folderToCrate.set(crate, crate);
		if (crate.startsWith("vascular-")) {
			folderToCrate.set(crate.slice("vascular-".length), crate);
		}
	}

	// Build reverse dependency graph: dep -> dependents[].
	const reverseDeps = new Map<string, string[]>();
	for (const [crate, deps] of Object.entries(crateDeps)) {
		for (const dep of deps) {
			const list = reverseDeps.get(dep) ?? [];
			list.push(crate);
			reverseDeps.set(dep, list);
		}
	}

	const directlyChanged = new Set<string>();
	for (const file of changedFiles) {
		const norm = file.replace(/^\/+/, "");
		const m = /^crates\/([^/]+)\//.exec(norm);
		if (!m) {
			// File outside crates/ (e.g. Cargo.lock, contracts/, root config) -> safe fallback to full workspace.
			return null;
		}
		const mapped = folderToCrate.get(m[1]!);
		if (!mapped) return null;
		directlyChanged.add(mapped);
	}

	// BFS over reverse dependencies to find all transitive dependents.
	const affected = new Set<string>(directlyChanged);
	const queue = Array.from(directlyChanged);
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const dependent of reverseDeps.get(cur) ?? []) {
			if (!affected.has(dependent)) {
				affected.add(dependent);
				queue.push(dependent);
			}
		}
	}
	return Array.from(affected).sort();
}

export interface FastRustToolchain {
	linker: "mold" | "lld" | "default";
	hasNextest: boolean;
	hasFuseOverlayfs: boolean;
	env: Record<string, string>;
}

function hasBin(bin: string): boolean {
	try {
		execFileSync("which", [bin], { stdio: ["ignore", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
}

/**
 * Auto-detects the fastest available Linux Rust linker (`mold` > `lld` > default `ld`),
 * `cargo-nextest`, and `fuse-overlayfs`, returning safe Cargo env vars with zero breakage
 * on hosts where optional accelerators aren't installed yet.
 */
export function detectFastRustToolchain(): FastRustToolchain {
	const hasClang = hasBin("clang");
	const hasMold = hasBin("mold");
	const hasLld = hasBin("ld.lld") || hasBin("lld");
	const hasNextest = hasBin("cargo-nextest");
	const hasFuseOverlayfs = hasBin("fuse-overlayfs");

	let linker: "mold" | "lld" | "default" = "default";
	const env: Record<string, string> = {};
	if (hasClang && hasMold) {
		linker = "mold";
		env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER = "clang";
		env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=mold";
	} else if (hasClang && hasLld) {
		linker = "lld";
		env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER = "clang";
		env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS = "-C link-arg=-fuse-ld=lld";
	}
	return { linker, hasNextest, hasFuseOverlayfs, env };
}

export interface WarmTargetOverlayHandle {
	project: string;
	mode: "fuse-overlayfs" | "cow-copy" | "isolated-dir";
	targetDir: string;
	scratchRoot: string;
}

/**
 * Prepares a strictly project-namespaced (PM-9) warm Rust `target/` workspace for a verifier run:
 * - Uses `fuse-overlayfs` (0ms mount, read-only lowerdir) when available and lowerdir exists.
 * - Falls back to `cp --reflink=auto -a` (instant CoW on Btrfs/XFS) or a clean isolated dir.
 * Always pair with `cleanupWarmTargetOverlay(handle)` in a `finally` block (PM-8).
 */
export function prepareWarmTargetOverlay(opts: {
	project: string;
	cacheBaseDir?: string;
}): WarmTargetOverlayHandle {
	const safeProj = opts.project.replace(/[^a-zA-Z0-9_-]/g, "_");
	const base = opts.cacheBaseDir ?? join(process.env.VASCULAR_HOME ?? join(homedir(), ".vascular"), "target-cache");
	const lowerDir = join(base, safeProj, "target");
	const scratchRoot = mkdtempSync(join(tmpdir(), `vascular-target-${safeProj}-`));

	if (existsSync(lowerDir) && hasBin("fuse-overlayfs")) {
		const upperDir = join(scratchRoot, "upper");
		const workDir = join(scratchRoot, "work");
		const mergedDir = join(scratchRoot, "merged");
		mkdirSync(upperDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		mkdirSync(mergedDir, { recursive: true });
		try {
			execFileSync(
				"fuse-overlayfs",
				["-o", `lowerdir=${lowerDir},upperdir=${upperDir},workdir=${workDir}`, mergedDir],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			return { project: opts.project, mode: "fuse-overlayfs", targetDir: mergedDir, scratchRoot };
		} catch {
			// Fall through to CoW copy / isolated dir if FUSE is unavailable in container.
		}
	}

	const targetDir = join(scratchRoot, "target");
	if (existsSync(lowerDir)) {
		try {
			execFileSync("cp", ["--reflink=auto", "-a", lowerDir, targetDir], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			return { project: opts.project, mode: "cow-copy", targetDir, scratchRoot };
		} catch {
			// Fall back to empty isolated target dir.
		}
	}

	mkdirSync(targetDir, { recursive: true });
	return { project: opts.project, mode: "isolated-dir", targetDir, scratchRoot };
}

export function cleanupWarmTargetOverlay(handle: WarmTargetOverlayHandle): void {
	let unmounted = true;
	if (handle.mode === "fuse-overlayfs") {
		try {
			execFileSync("fusermount3", ["-u", handle.targetDir], { stdio: ["ignore", "ignore", "ignore"] });
		} catch {
			try {
				execFileSync("fusermount", ["-u", handle.targetDir], { stdio: ["ignore", "ignore", "ignore"] });
			} catch {
				unmounted = false;
			}
		}
	}
	if (unmounted) {
		try {
			rmSync(handle.scratchRoot, { recursive: true, force: true, maxRetries: 3 });
		} catch {
			// Best-effort scratch cleanup.
		}
	}
}

export class TiaCheckCache {
	readonly #pulse: PulseClient;

	constructor(pulse: PulseClient) {
		this.#pulse = pulse;
	}

	async lookup(opts: {
		project: string;
		repoDir: string;
		commitSha: string;
		check: LymphCheckSpec;
		toolchainHash?: string;
	}): Promise<{ hit: true; row: CheckCacheRow; key: ComputedCheckCacheKey } | { hit: false; key: ComputedCheckCacheKey }> {
		const key = computeCheckCacheKey(opts);
		const row = await this.#pulse.getCheckCache(key.cacheKey);
		if (row && row.passed) {
			return { hit: true, row, key };
		}
		return { hit: false, key };
	}

	async recordPass(opts: {
		project: string;
		checkName: string;
		commitSha: string;
		key: ComputedCheckCacheKey;
		logSummary?: string;
	}): Promise<void> {
		await this.#pulse.putCheckCache({
			cacheKey: opts.key.cacheKey,
			project: opts.project,
			checkName: opts.checkName,
			passed: true,
			commandHash: opts.key.commandHash,
			inputsHash: opts.key.inputsHash,
			toolchainHash: opts.key.toolchainHash,
			commitSha: opts.commitSha,
			logSummary: opts.logSummary ?? null,
		});
	}

	/**
	 * PM-5 Cache Integrity Audit:
	 * Called whenever an uncached Gate 1 run fails on `commitSha`. If Gate 0 had recorded a
	 * cached pass for this commit, emits `cache.false_green` and flushes that project's cache.
	 */
	async auditGate1Failure(project: string, commitSha: string, reason: string): Promise<number> {
		const cachedPasses = await this.#pulse.findCachedPassForCommit(project, commitSha);
		if (cachedPasses.length === 0) return 0;
		const flushed = await this.#pulse.invalidateCheckCache(project);
		await this.#pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "cache.false_green",
			project,
			payload: {
				commit_sha: commitSha,
				cached_checks: cachedPasses.map((r) => r.check_name),
				flushed_entries: flushed,
				reason,
			},
		});
		return flushed;
	}
}
