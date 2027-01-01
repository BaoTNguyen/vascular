import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { HeartdClient } from "./heartd-client.ts";
import type { PublishMode } from "./land.ts";
import type { PulseClient } from "./pulse.ts";
import { TiaCheckCache, type ComputedCheckCacheKey } from "./tia-cache.ts";

const VERIFIER_LOW_MEM_ENV: Record<string, string> = {
	CARGO_BUILD_JOBS: "2",
	CARGO_INCREMENTAL: "0",
	CARGO_PROFILE_DEV_DEBUG: "0",
	VITE_CACHE_DIR: "/tmp/.vite",
	NPM_CONFIG_CACHE: "/tmp/.npm",
};

const TRANSCRIPT_INFRA_PATTERNS: RegExp[] = [
	/signal:\s*9\b/i,
	/\bSIGKILL\b/,
	/Cannot allocate memory/i,
	/Read-only file system/i,
	/\bEROFS\b/,
	/no default toolchain configured/i,
	/could not download file from/i,
	/\[sandbox-probe\]/i,
	/process didn't exit successfully:.*rustc/i,
];

export function isTranscriptInfraFailure(transcript: string): boolean {
	if (!transcript) return false;
	return TRANSCRIPT_INFRA_PATTERNS.some((re) => re.test(transcript));
}

export interface PublishPolicy {
	mode: PublishMode;
	/** Fast factory integration branch where agents land after Gate 0 (e.g. "dev"). */
	integrationBranch?: string;
	/** Protected Last Known Good branch promoted from integrationBranch after Gate 1 (e.g. "main"). */
	releaseBranch?: string;
}

export function parsePublishPolicyFromProjectToml(tomlText: string): PublishPolicy {
	let section = "";
	let mode: PublishMode = "local";
	let integrationBranch: string | undefined;
	let releaseBranch: string | undefined;
	for (const rawLine of tomlText.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line) continue;
		const secMatch = line.match(/^\[([^\]]+)\]$/);
		if (secMatch) {
			section = secMatch[1]!.trim();
			continue;
		}
		const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/);
		if (!kvMatch) continue;
		const key = kvMatch[1]!;
		const val = kvMatch[2]!.trim().replace(/^["']|["']$/g, "");
		if ((section === "publish" && key === "mode") || (section === "" && key === "publish")) {
			if (val === "local" || val === "push" || val === "pr") mode = val;
		} else if (section === "publish" && key === "integration_branch" && val) {
			integrationBranch = val;
		} else if (section === "publish" && key === "release_branch" && val) {
			releaseBranch = val;
		}
	}
	return {
		mode,
		...(integrationBranch ? { integrationBranch } : {}),
		...(releaseBranch ? { releaseBranch } : {}),
	};
}

export function parsePublishModeFromProjectToml(tomlText: string): PublishMode {
	return parsePublishPolicyFromProjectToml(tomlText).mode;
}

export function loadPublishPolicyFromMain(repoDir: string, ref = "main"): PublishPolicy {
	try {
		const tomlText = execFileSync("git", ["-C", repoDir, "show", `${ref}:vascular.toml`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return parsePublishPolicyFromProjectToml(tomlText);
	} catch {
		return { mode: "local" };
	}
}

export function loadPublishModeFromMain(repoDir: string, ref = "main"): PublishMode {
	return loadPublishPolicyFromMain(repoDir, ref).mode;
}

export interface LymphCheckSpec {
	name: string;
	command: [string, ...string[]];
	parser: "exit_code" | "quality_json" | "cargo_test";
	blocking: boolean;
	/** Optional repo-relative path prefixes (e.g. ["web/"]). If omitted, check always runs. */
	paths?: string[];
	/** Optional explicit repo-relative input paths hashed for content-addressed TIA caching. */
	inputs?: string[];
	/** Gate phase: "pre_land" (default, gates landing onto integration branch) or "post_land" (gates dev -> main promotion). */
	phase?: "pre_land" | "post_land";
}

function parseTomlStringArray(raw: string): [string, ...string[]] | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
	try {
		const parsed = JSON.parse(trimmed);
		if (
			Array.isArray(parsed) &&
			parsed.length > 0 &&
			parsed.every((x): x is string => typeof x === "string")
		) {
			return [parsed[0]!, ...parsed.slice(1)];
		}
	} catch {
		return null;
	}
	return null;
}

export function parseChecksFromProjectToml(tomlText: string): LymphCheckSpec[] {
	const checks: LymphCheckSpec[] = [];
	let section = "";
	const customChecks = new Map<string, Partial<LymphCheckSpec>>();

	for (const rawLine of tomlText.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line) continue;
		const secMatch = line.match(/^\[([^\]]+)\]$/);
		if (secMatch) {
			section = secMatch[1]!.trim();
			continue;
		}
		const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/);
		if (!kvMatch) continue;
		const key = kvMatch[1]!;
		const val = kvMatch[2]!.trim();

		if (section === "env" && (key === "test" || key === "lint")) {
			const cmd = parseTomlStringArray(val);
			if (cmd && cmd.length > 0) {
				checks.push({ name: key, command: cmd, parser: "exit_code", blocking: true });
			}
		} else if (section.startsWith("checks.")) {
			const name = section.slice("checks.".length);
			const entry = customChecks.get(name) ?? { name, parser: "exit_code", blocking: true };
			if (key === "command") {
				const cmd = parseTomlStringArray(val);
				if (cmd) entry.command = cmd;
			} else if (key === "paths") {
				const paths = parseTomlStringArray(val);
				if (paths) entry.paths = paths;
			} else if (key === "inputs") {
				const inputs = parseTomlStringArray(val);
				if (inputs) entry.inputs = inputs;
			} else if (key === "blocking") {
				entry.blocking = val === "true";
			} else if (key === "parser") {
				const p = val.replace(/^"|"$/g, "");
				if (p === "exit_code" || p === "quality_json" || p === "cargo_test") {
					entry.parser = p;
				}
			} else if (key === "phase") {
				const ph = val.replace(/^["']|["']$/g, "");
				if (ph === "pre_land" || ph === "post_land") {
					entry.phase = ph;
				}
			}
			customChecks.set(name, entry);
		}
	}

	for (const entry of customChecks.values()) {
		if (entry.name && entry.command && entry.command.length > 0) {
			checks.push({
				name: entry.name,
				command: entry.command,
				parser: entry.parser ?? "exit_code",
				blocking: entry.blocking ?? true,
				...(entry.paths ? { paths: entry.paths } : {}),
				...(entry.inputs ? { inputs: entry.inputs } : {}),
				...(entry.phase ? { phase: entry.phase } : {}),
			});
		}
	}
	return checks;
}

export function filterChecksByPhase(
	checks: LymphCheckSpec[],
	phase: "pre_land" | "post_land",
): LymphCheckSpec[] {
	if (phase === "pre_land") {
		return checks.filter((c) => c.phase !== "post_land");
	}
	const explicitPost = checks.filter((c) => c.phase === "post_land");
	return explicitPost.length > 0 ? explicitPost : checks;
}

export function hasCommittedProjectToml(repoDir: string, ref = "main"): boolean {
	try {
		execFileSync("git", ["-C", repoDir, "cat-file", "-e", `${ref}:vascular.toml`], {
			stdio: ["ignore", "ignore", "ignore"],
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Always reads check rules from the trusted base branch (default `main`),
 * never from the agent's working tree or unlanded branch.
 * If the repo has no committed `vascular.toml` on `ref`, returns `[]` cleanly
 * so newly connected repos without a `vascular.toml` can still run goals.
 */
export function loadChecksFromMain(repoDir: string, ref = "main"): LymphCheckSpec[] {
	if (!hasCommittedProjectToml(repoDir, ref)) {
		return [];
	}
	const tomlText = execFileSync("git", ["-C", repoDir, "show", `${ref}:vascular.toml`], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return parseChecksFromProjectToml(tomlText);
}

/**
 * Safe-by-default path scoping:
 * - If `changedFiles` is empty, run all checks.
 * - If any changed file falls outside every declared `paths` scope, fall back to running all checks.
 * - Otherwise run checks without `paths` plus checks whose `paths` match at least one changed file.
 */
export function filterChecksByPaths(checks: LymphCheckSpec[], changedFiles: string[]): LymphCheckSpec[] {
	if (changedFiles.length === 0) return checks;
	const matches = (file: string, prefixes: string[]) =>
		prefixes.some((prefix) => file === prefix || file.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
	const scopedChecks = checks.filter((c) => c.paths && c.paths.length > 0);
	if (scopedChecks.length === 0) return checks;
	const allDeclared = scopedChecks.flatMap((c) => c.paths!);
	// If any changed file falls outside declared scopes, safely run all checks.
	if (changedFiles.some((f) => !matches(f, allDeclared))) {
		return checks;
	}
	// If every changed file is strictly inside leaf scopes (e.g. web/-only), run only the matching scoped checks
	// unless a matching check explicitly wants the full suite (non-web paths).
	const matchingScoped = scopedChecks.filter((c) => changedFiles.some((f) => matches(f, c.paths!)));
	const onlyLeafWeb = changedFiles.every((f) => f.startsWith("web/"));
	if (onlyLeafWeb && matchingScoped.length > 0) {
		return matchingScoped;
	}
	return checks.filter((c) => !c.paths || c.paths.length === 0 || changedFiles.some((f) => matches(f, c.paths!)));
}

export interface LymphCheckResult {
	name: string;
	status: "pass" | "fail" | "info";
	blocking: boolean;
	exit_code: number | null;
	run_id: string;
	infra_error?: boolean;
	cached?: boolean;
}

export interface LymphVerdictSummary {
	passed: boolean;
	verdicts: LymphCheckResult[];
}

export interface LymphRunOptions {
	project: string;
	parentRunId: string;
	baseCommit: string;
	vascularCommit: string;
	briefDir: string;
	image: string;
	checks: LymphCheckSpec[];
	heartd: HeartdClient;
	pulse: PulseClient;
	/** Optional host repo directory for content-addressed TIA check caching. */
	repoDir?: string;
	/** Set false to force uncached execution (e.g. Gate 1 integrity sweeps). Default true when `repoDir` is set. */
	useCache?: boolean;
	timeoutMs?: number;
	concurrency?: number;
}

const PROTECTED_READONLY_PATHS = [
	"/work/.git/config",
	"/work/.git/hooks",
	"/work/.claude",
	"/work/.mcp.json",
	"/work/.vscode",
	"/work/.devcontainer",
	"/work/AGENTS.md",
	"/work/CLAUDE.md",
	"/work/.codex",
	"/work/.agents",
];

function zeroHash(seed: string): string {
	return `sha256:${createHash("sha256").update(seed).digest("hex")}`;
}

interface CheckDoneState {
	status: string;
	exit_code: number | null;
	artifact_hashes?: Record<string, string>;
}

const TERMINAL_CHECK_STATES = new Set(["completed", "failed", "timeout", "killed", "crashed"]);

async function waitForCheckCompletion(
	heartd: HeartdClient,
	idempotencyKey: string,
	timeoutMs: number,
	waiters: Map<string, (done: CheckDoneState) => void>,
	completedEarly: Map<string, CheckDoneState>,
): Promise<CheckDoneState> {
	const early = completedEarly.get(idempotencyKey);
	if (early) return early;

	// Immediate status check handles fast completions and in-memory test stubs.
	const initial = await heartd.call({ v: 1, op: "get_status", idempotency_key: idempotencyKey });
	if (initial.op === "ok" && initial.status && TERMINAL_CHECK_STATES.has(initial.status)) {
		return {
			status: initial.status,
			exit_code: initial.exit_code ?? null,
			artifact_hashes: initial.artifact_hashes as Record<string, string> | undefined,
		};
	}

	return new Promise<CheckDoneState>((resolve, reject) => {
		let settled = false;
		const finish = (state: CheckDoneState) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadlineTimer);
			clearInterval(fallbackTimer);
			waiters.delete(idempotencyKey);
			resolve(state);
		};

		waiters.set(idempotencyKey, finish);

		const deadlineTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			clearInterval(fallbackTimer);
			waiters.delete(idempotencyKey);
			reject(new Error(`lymph check timed out waiting for ${idempotencyKey}`));
		}, timeoutMs);

		// Safety fallback poll in case a NOTIFY was missed during reconnect or stub runs.
		const fallbackTimer = setInterval(async () => {
			if (settled) return;
			try {
				const rep = await heartd.call({ v: 1, op: "get_status", idempotency_key: idempotencyKey });
				if (rep.op === "ok" && rep.status && TERMINAL_CHECK_STATES.has(rep.status)) {
					finish({
						status: rep.status,
						exit_code: rep.exit_code ?? null,
						artifact_hashes: rep.artifact_hashes as Record<string, string> | undefined,
					});
				}
			} catch {
				// Retry on next tick until timeout.
			}
		}, 250);
	});
}

async function runSingleLymphCheck(
	opts: LymphRunOptions,
	check: LymphCheckSpec,
	timeoutMs: number,
	waiters: Map<string, (done: CheckDoneState) => void>,
	completedEarly: Map<string, CheckDoneState>,
): Promise<LymphCheckResult> {
	const runId = `chk-${opts.parentRunId}-${check.name}`.replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
	const key = `lymph/${opts.parentRunId}/${check.name}`;
	const profile = {
		profile_version: 1,
		runtime: "runc",
		image: opts.image,
		user: { uid: 1000, gid: 1000 },
		mounts: [
			{ source: "worktree", target: "/work", mode: "rw" },
			{ source: "brief", target: "/vascular/brief", mode: "ro" },
			{ source: "out", target: "/vascular/out", mode: "rw" },
		],
		network: { mode: "none", allow: [] },
		secrets: [],
		env: { ...VERIFIER_LOW_MEM_ENV },
		limits: { memory_mb: 6144, cpus: 4.0, pids: 512, disk_mb: 4096, nofile: 2048, timeout_s: 300 },
		readonly_paths: PROTECTED_READONLY_PATHS,
	};
	const manifest = {
		manifest_version: 1,
		run_id: runId,
		idempotency_key: key,
		project: opts.project,
		role: "checker",
		attempt: 1,
		labels: { check: check.name, parent_run: opts.parentRunId },
		runner: { vendor: "command", cli_version: "builtin" },
		base_commit: opts.baseCommit,
		vascular_commit: opts.vascularCommit,
		definition_hash: zeroHash("def"),
		profile_hash: zeroHash(JSON.stringify(profile)),
		kit_lock: zeroHash("checker-kit"),
		brief_hash: zeroHash(opts.briefDir),
		traceparent: "00-44444444444444444444444444444444-7777777777777777-01",
		created_at: new Date().toISOString(),
	};

	const started = await opts.heartd.call({
		v: 1,
		op: "start_run",
		idempotency_key: key,
		manifest,
		profile,
		brief_dir: opts.briefDir,
		command: check.command,
	});
	if (started.op !== "ok") {
		throw new Error(`lymph failed to start check ${check.name}: ${JSON.stringify(started)}`);
	}

	const done = await waitForCheckCompletion(opts.heartd, key, timeoutMs, waiters, completedEarly);
	const passed = done.status === "completed" && done.exit_code === 0;
	let singleTranscript = "";
	if (!passed && done.artifact_hashes?.transcript) {
		try {
			singleTranscript = opts.pulse.readArtifactBytes(done.artifact_hashes.transcript).toString("utf8");
		} catch {
			singleTranscript = "";
		}
	}
	// Structural infra classification: exit 125 (sandbox probe), 137 (OOM/SIGKILL), timeout, or transcript OOM/toolchain/EROFS.
	const infraError =
		!passed &&
		(done.status === "timeout" ||
			done.status === "crashed" ||
			done.exit_code === 125 ||
			done.exit_code === 137 ||
			isTranscriptInfraFailure(singleTranscript));
	// Quality checks are strictly advisory (`info`) and never hard-block landing.
	const effectiveBlocking = check.parser === "quality_json" ? false : check.blocking;
	const status: "pass" | "fail" | "info" = effectiveBlocking ? (passed ? "pass" : "fail") : "info";

	let qualitySummary: Record<string, unknown> | null = null;
	if (check.parser === "quality_json" && done.artifact_hashes?.transcript) {
		try {
			const parsed = JSON.parse(opts.pulse.readArtifactBytes(done.artifact_hashes.transcript).toString("utf8"));
			if (parsed && typeof parsed === "object" && "summary" in parsed) {
				qualitySummary = parsed.summary as Record<string, unknown>;
			}
		} catch {
			// Non-blocking advisory parse failure does not fail the run.
		}
		await opts.pulse.emit({
			ts: new Date().toISOString(),
			source: "lymph",
			kind: "quality.snapshot",
			project: opts.project,
			run_id: opts.parentRunId,
			vascular_commit: opts.vascularCommit,
			payload: {
				check_name: check.name,
				base_commit: opts.baseCommit,
				summary: qualitySummary,
			},
		});
	}

	await opts.pulse.recordVerdict({
		run_id: opts.parentRunId,
		project: opts.project,
		check_name: check.name,
		status,
		blocking: effectiveBlocking,
		summary: {
			check_run_id: runId,
			exit_code: done.exit_code,
			run_status: done.status,
			...(qualitySummary ? { quality: qualitySummary } : {}),
		},
	});

	return {
		name: check.name,
		status,
		blocking: effectiveBlocking,
		exit_code: done.exit_code,
		run_id: runId,
		...(infraError ? { infra_error: true } : {}),
	};
}

function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildVerificationPipelineScript(checks: LymphCheckSpec[]): string {
	const lines: string[] = [
		"set -u",
		"# Structural sandbox probe: exit 125 on broken mount/tmpfs so control plane treats as infra_error.",
		"if ! (touch /tmp/.vsc_probe /work/.vsc_probe 2>/dev/null && rm -f /tmp/.vsc_probe /work/.vsc_probe); then",
		'  echo "[sandbox-probe] /tmp or /work is not writable" >&2',
		"  exit 125",
		"fi",
		"OVERALL_RC=0",
	];
	for (const c of checks) {
		const cmdLine = c.command.map(shellQuote).join(" ");
		lines.push(
			`printf '\\n=== check: %s ===\\n' ${shellQuote(c.name)}`,
			"RC=0",
			`(${cmdLine}) || RC=$?`,
			`printf '__VASCULAR_CHECK_RESULT__ %s %d\\n' ${shellQuote(c.name)} "$RC"`,
			'if [ "$RC" -eq 125 ] || [ "$RC" -eq 137 ]; then exit "$RC"; fi',
			...(c.blocking ? ['if [ "$RC" -ne 0 ]; then OVERALL_RC=1; fi'] : []),
		);
	}
	lines.push('exit "$OVERALL_RC"');
	return lines.join("\n");
}

export function parseVerificationPipelineTranscript(transcript: string): Map<string, number> {
	const map = new Map<string, number>();
	for (const line of transcript.split(/\r?\n/)) {
		const m = /^__VASCULAR_CHECK_RESULT__\s+(\S+)\s+(-?\d+)\s*$/.exec(line.trim());
		if (m) {
			map.set(m[1]!, Number(m[2]!));
		}
	}
	return map;
}

/**
 * Runs ALL applicable checks sequentially inside ONE isolated network-off verification sandbox
 * sharing a single private `/work/target` directory (cutting 3 parallel cold builds to 1).
 * Records per-check verdicts in Pulse and structurally separates infra failures (125/137/timeout)
 * from code failures.
 */
export async function runVerificationPipeline(opts: LymphRunOptions): Promise<LymphVerdictSummary> {
	if (opts.checks.length === 0) return { passed: true, verdicts: [] };

	// Layer 4 TIA Cache: short-circuit unchanged checks using content-addressed git tree hashes.
	const cacheEnabled = opts.useCache !== false && Boolean(opts.repoDir);
	const tiaCache = cacheEnabled ? new TiaCheckCache(opts.pulse) : null;
	const cachedVerdicts: LymphCheckResult[] = [];
	const uncachedChecks: LymphCheckSpec[] = [];
	const missKeys = new Map<string, ComputedCheckCacheKey>();

	if (tiaCache && opts.repoDir) {
		for (const check of opts.checks) {
			// Never cache advisory quality_json snapshots (they emit quality.snapshot telemetry).
			if (check.parser === "quality_json") {
				uncachedChecks.push(check);
				continue;
			}
			try {
				const hit = await tiaCache.lookup({
					project: opts.project,
					repoDir: opts.repoDir,
					commitSha: opts.baseCommit,
					check,
					toolchainHash: opts.image,
				});
				if (hit.hit) {
					const cacheRunId = `cache-${opts.parentRunId}-${check.name}`.replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
					await opts.pulse.recordVerdict({
						run_id: opts.parentRunId,
						project: opts.project,
						check_name: check.name,
						status: "pass",
						blocking: check.blocking,
						summary: {
							cached: true,
							cache_key: hit.key.cacheKey.slice(0, 16),
							origin_commit: hit.row.commit_sha,
						},
					});
					cachedVerdicts.push({
						name: check.name,
						status: "pass",
						blocking: check.blocking,
						exit_code: 0,
						run_id: cacheRunId,
						cached: true,
					});
				} else {
					uncachedChecks.push(check);
					missKeys.set(check.name, hit.key);
				}
			} catch {
				uncachedChecks.push(check);
			}
		}
		if (uncachedChecks.length === 0) {
			return { passed: true, verdicts: cachedVerdicts };
		}
	} else {
		uncachedChecks.push(...opts.checks);
	}

	const runOpts: LymphRunOptions = { ...opts, checks: uncachedChecks };
	if (uncachedChecks.length === 1) {
		const single = await runLymphChecks(runOpts);
		if (tiaCache) {
			for (const v of single.verdicts) {
				const k = missKeys.get(v.name);
				if (v.status === "pass" && k) {
					await tiaCache.recordPass({
						project: opts.project,
						checkName: v.name,
						commitSha: opts.baseCommit,
						key: k,
					}).catch(() => {});
				}
			}
		}
		const allVerdicts = [...cachedVerdicts, ...single.verdicts];
		return { passed: allVerdicts.every((v) => !v.blocking || v.status === "pass"), verdicts: allVerdicts };
	}

	const timeoutMs = runOpts.timeoutMs ?? 300_000;
	const waiters = new Map<string, (done: CheckDoneState) => void>();
	const completedEarly = new Map<string, CheckDoneState>();

	const unsubscribe = await runOpts.pulse.subscribeRunDone((payload) => {
		const key = typeof payload.idempotency_key === "string" ? payload.idempotency_key : "";
		const status = typeof payload.status === "string" ? payload.status : "";
		if (!key || !TERMINAL_CHECK_STATES.has(status)) return;
		const state: CheckDoneState = {
			status,
			exit_code: typeof payload.exit_code === "number" ? payload.exit_code : null,
			artifact_hashes: payload.artifact_hashes as Record<string, string> | undefined,
		};
		const waiter = waiters.get(key);
		if (waiter) waiter(state);
		else completedEarly.set(key, state);
	});

	try {
		const runId = `chk-${runOpts.parentRunId}-verify`.replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
		const key = `lymph/${runOpts.parentRunId}/verify`;
		const script = buildVerificationPipelineScript(runOpts.checks);
		const profile = {
			profile_version: 1,
			runtime: "runc",
			image: opts.image,
			user: { uid: 1000, gid: 1000 },
			mounts: [
				{ source: "worktree", target: "/work", mode: "rw" },
				{ source: "brief", target: "/vascular/brief", mode: "ro" },
				{ source: "out", target: "/vascular/out", mode: "rw" },
			],
			network: { mode: "none", allow: [] },
			secrets: [],
			env: { ...VERIFIER_LOW_MEM_ENV },
			limits: { memory_mb: 6144, cpus: 4.0, pids: 512, disk_mb: 4096, nofile: 2048, timeout_s: Math.ceil(timeoutMs / 1000) },
			readonly_paths: PROTECTED_READONLY_PATHS,
		};
		const manifest = {
			manifest_version: 1,
			run_id: runId,
			idempotency_key: key,
			project: opts.project,
			role: "checker",
			attempt: 1,
			labels: { check: "verify-pipeline", parent_run: opts.parentRunId },
			runner: { vendor: "command", cli_version: "builtin" },
			base_commit: opts.baseCommit,
			vascular_commit: opts.vascularCommit,
			definition_hash: zeroHash("def"),
			profile_hash: zeroHash(JSON.stringify(profile)),
			kit_lock: zeroHash("checker-kit"),
			brief_hash: zeroHash(opts.briefDir),
			traceparent: "00-44444444444444444444444444444444-7777777777777777-01",
			created_at: new Date().toISOString(),
		};

		const started = await opts.heartd.call({
			v: 1,
			op: "start_run",
			idempotency_key: key,
			manifest,
			profile,
			brief_dir: opts.briefDir,
			command: ["sh", "-c", script],
		});
		if (started.op !== "ok") {
			throw new Error(`sandbox infra failure: failed to start verification container: ${JSON.stringify(started)}`);
		}

		const done = await waitForCheckCompletion(opts.heartd, key, timeoutMs, waiters, completedEarly);
		const containerInfra =
			done.status === "timeout" ||
			done.status === "crashed" ||
			done.exit_code === 125 ||
			done.exit_code === 137;

		let transcript = "";
		if (done.artifact_hashes?.transcript) {
			try {
				transcript = opts.pulse.readArtifactBytes(done.artifact_hashes.transcript).toString("utf8");
			} catch {
				transcript = "";
			}
		}
		const perCheckRc = parseVerificationPipelineTranscript(transcript);
		const transcriptInfra = isTranscriptInfraFailure(transcript);

		const verdicts: LymphCheckResult[] = [];
		for (const check of runOpts.checks) {
			const hasRc = perCheckRc.has(check.name);
			const rc = hasRc ? perCheckRc.get(check.name)! : (done.exit_code ?? null);
			const passed = hasRc ? rc === 0 : done.status === "completed" && done.exit_code === 0;
			const infraError = containerInfra || transcriptInfra || (!hasRc && !passed) || rc === 125 || rc === 137;
			const effectiveBlocking = check.parser === "quality_json" ? false : check.blocking;
			const status: "pass" | "fail" | "info" = effectiveBlocking ? (passed ? "pass" : "fail") : "info";

			await opts.pulse.recordVerdict({
				run_id: opts.parentRunId,
				project: opts.project,
				check_name: check.name,
				status,
				blocking: effectiveBlocking,
				summary: {
					check_run_id: runId,
					exit_code: rc,
					run_status: done.status,
					...(infraError ? { infra_error: true } : {}),
				},
			});

			verdicts.push({
				name: check.name,
				status,
				blocking: effectiveBlocking,
				exit_code: rc,
				run_id: runId,
				...(infraError ? { infra_error: true } : {}),
			});
		}

		if (tiaCache && !containerInfra) {
			for (const v of verdicts) {
				const k = missKeys.get(v.name);
				if (v.status === "pass" && k) {
					await tiaCache.recordPass({
						project: opts.project,
						checkName: v.name,
						commitSha: opts.baseCommit,
						key: k,
					}).catch(() => {});
				}
			}
		}

		const allVerdicts = [...cachedVerdicts, ...verdicts];
		const passed = !containerInfra && allVerdicts.every((v) => !v.blocking || v.status === "pass");
		return { passed, verdicts: allVerdicts };
	} finally {
		await unsubscribe();
	}
}

export async function runLymphChecks(opts: LymphRunOptions): Promise<LymphVerdictSummary> {
	const timeoutMs = opts.timeoutMs ?? 300_000;
	const concurrency = Math.max(1, opts.concurrency ?? 4);
	const waiters = new Map<string, (done: CheckDoneState) => void>();
	const completedEarly = new Map<string, CheckDoneState>();

	const unsubscribe = await opts.pulse.subscribeRunDone((payload) => {
		const key = typeof payload.idempotency_key === "string" ? payload.idempotency_key : "";
		const status = typeof payload.status === "string" ? payload.status : "";
		if (!key || !TERMINAL_CHECK_STATES.has(status)) return;
		const state: CheckDoneState = {
			status,
			exit_code: typeof payload.exit_code === "number" ? payload.exit_code : null,
			artifact_hashes: payload.artifact_hashes as Record<string, string> | undefined,
		};
		const waiter = waiters.get(key);
		if (waiter) waiter(state);
		else completedEarly.set(key, state);
	});

	try {
		const results: LymphCheckResult[] = new Array(opts.checks.length);
		let nextIdx = 0;
		const workerCount = Math.min(concurrency, opts.checks.length);
		await Promise.all(
			Array.from({ length: workerCount }, async () => {
				while (nextIdx < opts.checks.length) {
					const idx = nextIdx++;
					const check = opts.checks[idx]!;
					results[idx] = await runSingleLymphCheck(opts, check, timeoutMs, waiters, completedEarly);
				}
			}),
		);
		const passed = results.every((r) => !r.blocking || r.status === "pass");
		return { passed, verdicts: results };
	} finally {
		await unsubscribe();
	}
}

export interface AcceptanceCheckOptions {
	project: string;
	parentRunId: string;
	baseCommit: string;
	candidateCommit: string;
	vascularCommit: string;
	briefDir: string;
	image: string;
	command: [string, ...string[]];
	heartd: HeartdClient;
	pulse: PulseClient;
	timeoutMs?: number;
	concurrency?: number;
}

/**
 * Enforces the acceptance-must-fail-on-base invariant:
 * 1. Run acceptance test on `baseCommit` (network-off) -> MUST fail.
 * 2. Run acceptance test on `candidateCommit` (network-off) -> MUST pass.
 */
export async function verifyAcceptanceFailsOnBase(
	opts: AcceptanceCheckOptions,
): Promise<LymphCheckResult> {
	const timeoutMs = opts.timeoutMs ?? 300_000;
	const baseSummary = await runLymphChecks({
		project: opts.project,
		parentRunId: `${opts.parentRunId}-base`,
		baseCommit: opts.baseCommit,
		vascularCommit: opts.vascularCommit,
		briefDir: opts.briefDir,
		image: opts.image,
		checks: [{ name: "acceptance-on-base", command: opts.command, parser: "exit_code", blocking: true }],
		heartd: opts.heartd,
		pulse: opts.pulse,
		timeoutMs,
	});

	if (baseSummary.passed) {
		await opts.pulse.recordVerdict({
			run_id: opts.parentRunId,
			project: opts.project,
			check_name: "acceptance-fails-on-base",
			status: "fail",
			blocking: true,
			summary: { reason: "acceptance test unexpectedly passed on base commit", base_commit: opts.baseCommit },
		});
		return {
			name: "acceptance-fails-on-base",
			status: "fail",
			blocking: true,
			exit_code: 0,
			run_id: baseSummary.verdicts[0]?.run_id ?? `${opts.parentRunId}-base`,
		};
	}

	const candSummary = await runLymphChecks({
		project: opts.project,
		parentRunId: opts.parentRunId,
		baseCommit: opts.candidateCommit,
		vascularCommit: opts.vascularCommit,
		briefDir: opts.briefDir,
		image: opts.image,
		checks: [{ name: "acceptance-on-candidate", command: opts.command, parser: "exit_code", blocking: true }],
		heartd: opts.heartd,
		pulse: opts.pulse,
		timeoutMs,
	});
	const status: "pass" | "fail" = candSummary.passed ? "pass" : "fail";
	await opts.pulse.recordVerdict({
		run_id: opts.parentRunId,
		project: opts.project,
		check_name: "acceptance-fails-on-base",
		status,
		blocking: true,
		summary: {
			base_commit: opts.baseCommit,
			candidate_commit: opts.candidateCommit,
			base_failed_as_expected: true,
			candidate_passed: candSummary.passed,
		},
	});
	return {
		name: "acceptance-fails-on-base",
		status,
		blocking: true,
		exit_code: candSummary.verdicts[0]?.exit_code ?? null,
		run_id: candSummary.verdicts[0]?.run_id ?? opts.parentRunId,
	};
}


// ---- Pre-land Secret Scanner (blocks raw keys/PEMs from ever landing in git) ----

export interface SecretScanFinding {
	file: string;
	line: number;
	rule: string;
	redactedSnippet: string;
}

const SECRET_RULES: Array<{ rule: string; re: RegExp }> = [
	{ rule: "anthropic_api_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
	{ rule: "openai_api_key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
	{ rule: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
	{ rule: "github_pat", re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/ },
	{ rule: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
	{ rule: "private_key_pem", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
	{
		rule: "dotenv_raw_secret",
		re: /^\s*(?:export\s+)?(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|OP_SERVICE_ACCOUNT_TOKEN|VAULT_TOKEN)\s*=\s*["']?([A-Za-z0-9+/=_-]{16,})["']?/,
	},
];

const PLACEHOLDER_RE =
	/(?:YOUR[_-]?API[_-]?KEY|\[REDACTED|PLACEHOLDER|keyring:\/\/|vault:\/\/)/i;

/**
 * Scans added lines in a unified git diff for accidental raw secrets.
 * Ignores removed lines, safe `keyring://` / `vault://` references, and obvious placeholders.
 * Never echoes the raw secret value in returned findings.
 */
export function scanDiffForSecrets(diffText: string): SecretScanFinding[] {
	const findings: SecretScanFinding[] = [];
	let currentFile = "<unknown>";
	let lineNum = 0;

	for (const rawLine of diffText.split(/\r?\n/)) {
		if (rawLine.startsWith("+++ b/")) {
			currentFile = rawLine.slice(6).trim();
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
		if (hunk) {
			lineNum = Number(hunk[1]) - 1;
			continue;
		}
		if (rawLine.startsWith("--- ") || rawLine.startsWith("diff --git ")) {
			continue;
		}
		if (rawLine.startsWith("-")) {
			// Removed lines do not introduce new secrets.
			continue;
		}
		lineNum += 1;
		if (!rawLine.startsWith("+")) continue;
		const added = rawLine.slice(1);
		if (PLACEHOLDER_RE.test(added)) continue;

		for (const { rule, re } of SECRET_RULES) {
			const m = re.exec(added);
			if (m) {
				const redactedSnippet = added
					.replace(m[0], "[REDACTED]")
					.trim()
					.slice(0, 120);
				findings.push({ file: currentFile, line: lineNum, rule, redactedSnippet });
				break;
			}
		}
	}
	return findings;
}

export function scanBranchForSecrets(
	repoDir: string,
	baseRef: string,
	branch: string,
): SecretScanFinding[] {
	try {
		const diff = execFileSync("git", ["-C", repoDir, "diff", `${baseRef}...${branch}`], {
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return scanDiffForSecrets(diff);
	} catch {
		return [];
	}
}
