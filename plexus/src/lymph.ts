import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { HeartdClient } from "./heartd-client.ts";
import type { PulseClient } from "./pulse.ts";

export interface LymphCheckSpec {
	name: string;
	command: [string, ...string[]];
	parser: "exit_code" | "quality_json" | "cargo_test";
	blocking: boolean;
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
			} else if (key === "blocking") {
				entry.blocking = val === "true";
			} else if (key === "parser") {
				const p = val.replace(/^"|"$/g, "");
				if (p === "exit_code" || p === "quality_json" || p === "cargo_test") {
					entry.parser = p;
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
			});
		}
	}
	return checks;
}

/**
 * Always reads check rules from the trusted base branch (default `main`),
 * never from the agent's working tree or unlanded branch.
 */
export function loadChecksFromMain(repoDir: string, ref = "main"): LymphCheckSpec[] {
	const tomlText = execFileSync("git", ["-C", repoDir, "show", `${ref}:vascular.toml`], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return parseChecksFromProjectToml(tomlText);
}

export interface LymphCheckResult {
	name: string;
	status: "pass" | "fail" | "info";
	blocking: boolean;
	exit_code: number | null;
	run_id: string;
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
	timeoutMs?: number;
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

async function waitForCheckCompletion(
	heartd: HeartdClient,
	idempotencyKey: string,
	timeoutMs: number,
): Promise<{ status: string; exit_code: number | null; artifact_hashes?: Record<string, string> }> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const rep = await heartd.call({ v: 1, op: "get_status", idempotency_key: idempotencyKey });
		if (rep.op === "ok" && rep.status && ["completed", "failed", "timeout", "killed", "crashed"].includes(rep.status)) {
			return {
				status: rep.status,
				exit_code: rep.exit_code ?? null,
				artifact_hashes: rep.artifact_hashes as Record<string, string> | undefined,
			};
		}
		if (Date.now() >= deadline) {
			throw new Error(`lymph check timed out waiting for ${idempotencyKey}`);
		}
		await new Promise((r) => setTimeout(r, 100));
	}
}

export async function runLymphChecks(opts: LymphRunOptions): Promise<LymphVerdictSummary> {
	const verdicts: LymphCheckResult[] = [];
	let allBlockingPassed = true;
	const timeoutMs = opts.timeoutMs ?? 60_000;

	for (const check of opts.checks) {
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
			env: {},
			limits: { memory_mb: 1024, cpus: 1.0, pids: 256, disk_mb: 256, nofile: 1024, timeout_s: 60 },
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

		const done = await waitForCheckCompletion(opts.heartd, key, timeoutMs);
		const passed = done.status === "completed" && done.exit_code === 0;
		// Quality checks are strictly advisory (`info`) and never hard-block landing.
		const effectiveBlocking = check.parser === "quality_json" ? false : check.blocking;
		const status: "pass" | "fail" | "info" = effectiveBlocking ? (passed ? "pass" : "fail") : "info";
		if (effectiveBlocking && !passed) allBlockingPassed = false;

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

		verdicts.push({
			name: check.name,
			status,
			blocking: effectiveBlocking,
			exit_code: done.exit_code,
			run_id: runId,
		});
	}

	return { passed: allBlockingPassed, verdicts };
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
}

/**
 * Enforces the acceptance-must-fail-on-base invariant:
 * 1. Run acceptance test on `baseCommit` (network-off) -> MUST fail.
 * 2. Run acceptance test on `candidateCommit` (network-off) -> MUST pass.
 */
export async function verifyAcceptanceFailsOnBase(
	opts: AcceptanceCheckOptions,
): Promise<LymphCheckResult> {
	const timeoutMs = opts.timeoutMs ?? 60_000;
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
