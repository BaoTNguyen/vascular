import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { num, obj, str } from "@earendil-works/pi-schema";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineSignal,
	defineTask,
	Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodePostgresStorage } from "@gscode1/pi-durable-postgres";
import { computeElasticSandboxLimits, type SandboxLimits } from "./autoscaler.ts";
import {
	DEFAULT_CAPILLARIES_SKILLS_DIR,
	equip,
	materializeKitDir,
	type EquipRunner,
} from "./capillaries.ts";
import { HeartdClient } from "./heartd-client.ts";
import {
	filterChecksByPaths,
	filterChecksByPhase,
	hasCommittedProjectToml,
	loadChecksFromMain,
	runVerificationPipeline,
	type LymphCheckResult,
} from "./lymph.ts";
import { assertSchemaName, PulseClient, TERMINAL_RUN_STATES } from "./pulse.ts";
import { LOG_ROLE_LABEL, openSandboxLog, SANDBOX_LOG_HINT, type LogAccess } from "./pulse-search.ts";
import { selectSeat } from "./seats.ts";
import { ensureTaskSession, waitTaskBlock, type RexLauncher } from "./rex.ts";
import { commitPatchToTaskBranch, materializeTaskWorktree, taskBranchName } from "./worktree.ts";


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

export interface TracerWorkflowConfig {
	workflowId: string;
	project: string;
	spec: string;
	repoDir: string;
	baseRef?: string;
	pushRemote?: string;
	image: string;
	runner?: EquipRunner;
	fallbackChain?: string[];
	maxConcurrencyBySeat?: Record<string, number>;
	builderCommand?: [string, ...string[]];
	builderEnv?: Record<string, string>;
	networkMode?: "none" | "proxy";
	networkAllowOverride?: { host: string; port: number }[];
	secretsOverride?: Array<string | { name: string; via: "file" | "proxy" }>;
	includeSkills?: string[];
	pgConfig: pg.PoolConfig;
	plexusSchema: string;
	pulseSchema: string;
	home: string;
	heartdSocket: string;
	vascularCommit?: string;
	markerFile?: string;
	checkTimeoutMs?: number;
	/** Inactivity/stall watchdog threshold in ms (default 20 minutes; 0 disables). */
	stallTimeoutMs?: number;
	/** Role max_limits read directly from factory.toml so workflow never hardcodes duplicated ceilings. */
	roleMaxLimits?: Partial<SandboxLimits>;
	/** When set, skips spawning a builder and re-verifies this existing candidate commit SHA directly. */
	verifyOnlyCommit?: string;
	/** When true, drops the ephemeral per-workflow Postgres schema after a clean terminal outcome. */
	dropSchemaOnComplete?: boolean;
	/** What the builder may search in Pulse. Unset means nothing. */
	logAccess?: LogAccess;
	/** The factory.toml role `logAccess` came from; a steered follow-up run looks its access up again by it. */
	logRole?: string;
	privateProjects?: string[];
	/** Read-only / investigation workflow: exit 0 with empty diff completes cleanly instead of failing. */
	readOnly?: boolean;
	/** Optional deterministic verification oracle command run as a blocking Lymph check on the candidate commit. */
	verifyCmd?: string;
	/** Execution host for the builder: isolated `sandbox` (default) or durable 1:1 `rex-host` terminal. */
	executionMode?: "sandbox" | "rex-host";
	/** Optional Rex binary / launcher override when `executionMode === "rex-host"`. */
	rexBin?: string;
	rexLauncher?: RexLauncher;
}

export interface TracerWorkflowOutcome {
	ok: boolean;
	workflowId: string;
	builderRunId: string;
	seatId: string | null;
	kitLock: string;
	candidateCommit: string | null;
	pushedBranch: string | null;
	builderStatus: string;
	verdicts: LymphCheckResult[];
	reason?: string;
}

const HeartdDone = defineSignal({
	name: "vascular.heartd_done",
	version: 1,
	schema: obj({
		run_id: str(),
		idempotency_key: str(),
		status: str(),
		exit_code: num(),
		diff_patch_hash: str(),
		report_md_hash: str(),
		tokens_in: num(),
		tokens_out: num(),
		cost_usd: num(),
	}),
});

type WorkflowState =
	| { phase: "brief" }
	| { phase: "equip"; briefDir: string; baseCommit: string }
	| {
			phase: "launch";
			briefDir: string;
			kitDir: string | null;
			baseCommit: string;
			seatId: string | null;
			kitLock: string;
			runner: EquipRunner;
			networkAllow: { host: string; port: number }[];
			secrets: string[];
	  }
	| {
			phase: "verify_and_push";
			briefDir: string;
			baseCommit: string;
			seatId: string | null;
			kitLock: string;
			builderRunId: string;
			builderKey: string;
			rexWorktreePath?: string;
			rexBranch?: string;
			rexExitCode?: number | null;
	  };

const WorkflowDoc = defineDoc<{
	tasksByWorkflowId?: Record<string, TaskId<TracerWorkflowOutcome>>;
}>({
	kind: "vascular.workflow_doc",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ tasksByWorkflowId: {} }),
	checkpointWhen: () => false,
});

function sha256Prefixed(input: string | Buffer): string {
	return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function gitOut(repoDir: string, args: string[]): string {
	return execFileSync("git", ["-C", repoDir, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function hasUncommittedProjectTomlDiff(repoDir: string, baseRef: string): boolean {
	try {
		const out = execFileSync("git", ["-C", repoDir, "diff", "--name-only", baseRef, "--", "vascular.toml"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out.length > 0;
	} catch {
		return false;
	}
}

function buildPoolConfig(base: pg.PoolConfig, searchPath?: string): pg.PoolConfig {
	return {
		...base,
		max: base.max ?? 4,
		keepAlive: true,
		keepAliveInitialDelayMillis: 5_000,
		connectionTimeoutMillis: 5_000,
		...(searchPath ? { options: `-c search_path=${searchPath}` } : {}),
	};
}

function hasLogAccess(cfg: TracerWorkflowConfig): boolean {
	return cfg.logAccess !== undefined && cfg.logAccess.reach !== "none";
}

function builderRunIdFor(workflowId: string): string {
	return `bld-${workflowId}`.replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
}

function makeTracerTask(
	cfg: TracerWorkflowConfig,
	pulse: PulseClient,
	heartd: HeartdClient,
	closeSandboxLog: () => Promise<void>,
) {
	const vascularCommit = cfg.vascularCommit ?? "0000000000000000000000000000000000000000";
	const baseRef = cfg.baseRef ?? "main";
	const runner: EquipRunner = cfg.runner ?? "command";
	const specWithHint = hasLogAccess(cfg) ? `${cfg.spec}\n\n${SANDBOX_LOG_HINT}` : cfg.spec;

	return defineTask<{ workflowId: string }, WorkflowState, TracerWorkflowOutcome>({
		name: "vascular.tracer",
		version: 1,
		initial: () => ({ phase: "brief" }),
		phases: {
			brief: async (task, runtime, ctx) => {
				const briefDir = join(cfg.home, "briefs", task.input.workflowId);
				let memo = await runtime.memo<{ briefDir: string; baseCommit: string }>("brief", ctx);
				if (memo === undefined) {
					mkdirSync(briefDir, { recursive: true });
					const baseCommit = gitOut(cfg.repoDir, ["rev-parse", baseRef]);
					writeFileSync(join(briefDir, "task.md"), `# Task ${task.input.workflowId}\n\n${specWithHint}\n`);
					writeFileSync(
						join(briefDir, "spec.json"),
						`${JSON.stringify({ workflow_id: task.input.workflowId, project: cfg.project, base_commit: baseCommit, spec: cfg.spec }, null, 2)}\n`,
					);
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "workflow.started",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: { base_commit: baseCommit, spec: cfg.spec },
					});
					memo = await runtime.memo("brief", { briefDir, baseCommit }, ctx);
				}
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "equip", ...memo } }),
					ctx,
				);
			},
			equip: async (task, runtime, ctx) => {
				const cp = task.state.checkpoint as Extract<WorkflowState, { phase: "equip" }>;
				let memo = await runtime.memo<{
					seatId: string | null;
					kitLock: string;
					kitDir: string | null;
					networkAllow: { host: string; port: number }[];
					secrets: string[];
				}>("equip", ctx);
				if (memo === undefined) {
					const kit = equip({
						project: cfg.project,
						role: "builder",
						runner,
						skillsDir: DEFAULT_CAPILLARIES_SKILLS_DIR,
						...(cfg.includeSkills !== undefined ? { includeSkills: cfg.includeSkills } : {}),
					});
					let kitDir: string | null = null;
					if (Object.keys(kit.files).length > 0) {
						kitDir = join(cfg.home, "kits", task.input.workflowId);
						materializeKitDir(kitDir, kit.files);
					}
					let seatId: string | null = null;
					if (cfg.fallbackChain && cfg.fallbackChain.length > 0) {
						const maxMap = cfg.maxConcurrencyBySeat ?? {};
						const sel = await selectSeat(pulse, cfg.fallbackChain, maxMap);
						if (!sel.ok) {
							const parsedReset = sel.earliestResetAt ? Date.parse(sel.earliestResetAt) : NaN;
							const wakeAt =
								Number.isFinite(parsedReset) && parsedReset > runtime.now()
									? Math.min(parsedReset, runtime.now() + 60_000)
									: runtime.now() + 500;
							await pulse.emit({
								ts: new Date().toISOString(),
								source: "plexus",
								kind: "workflow.parked_quota",
								project: cfg.project,
								run_id: task.input.workflowId,
								vascular_commit: vascularCommit,
								payload: { reason: sel.reason, wake_at_ms: wakeAt },
							});
							await runtime.sleepUntil(wakeAt, cp, ctx);
							return;
						}
						const seatCap = maxMap[sel.seat.seat_id] ?? 10;
						const acquired = await pulse.acquireSeatSlot(sel.seat.seat_id, seatCap);
						if (!acquired) {
							await runtime.sleepUntil(runtime.now() + 250, cp, ctx);
							return;
						}
						seatId = sel.seat.seat_id;
					}
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "workflow.equipped",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: { seat_id: seatId, kit_lock: kit.lock_hash, runner },
					});
					memo = await runtime.memo(
						"equip",
						{
							seatId,
							kitLock: kit.lock_hash,
							kitDir,
							networkAllow: kit.requested_grants.network_allow,
							secrets: kit.requested_grants.secrets,
						},
						ctx,
					);
				}
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: {
							phase: "launch",
							briefDir: cp.briefDir,
							kitDir: memo.kitDir,
							baseCommit: cp.baseCommit,
							seatId: memo.seatId,
							kitLock: memo.kitLock,
							runner,
							networkAllow: memo.networkAllow,
							secrets: memo.secrets,
						},
					}),
					ctx,
				);
			},
			launch: async (task, runtime, ctx) => {
				const cp = task.state.checkpoint as Extract<WorkflowState, { phase: "launch" }>;
				const builderRunId = builderRunIdFor(task.input.workflowId);
				const builderKey = `builder/${task.input.workflowId}/1`;
				const command: [string, ...string[]] = cfg.builderCommand ?? [
					"claude",
					"-p",
					"--output-format",
					"stream-json",
					"--verbose",
					specWithHint,
				];

				// Durable 1:1 Rex-hosted execution mode: runs the CLI directly in the task's
				// persistent Rex session (`vascular-<workflowId>`) on its host worktree, then
				// verifies the resulting commit inside a strict `--network none` heartd sandbox.
				if (cfg.executionMode === "rex-host") {
					const branchName = taskBranchName(task.input.workflowId);
					const wt = materializeTaskWorktree(cfg.repoDir, branchName, cp.baseCommit);
					const session = await ensureTaskSession(
						{
							runId: task.input.workflowId,
							cwd: wt.worktreePath,
							branch: wt.branch,
							headSha: wt.headSha,
							command,
							keepOpen: true,
							withContextPane: false,
							rexBin: cfg.rexBin,
						},
						cfg.rexLauncher,
					);
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "rex.task_started",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: {
							rex_session_id: session.rexSessionId,
							rex_block_id: session.blockId,
							rex_label: session.label,
							worktree_path: wt.worktreePath,
							branch: wt.branch,
						},
					});
					const waited = session.blockId
						? await waitTaskBlock(session.blockId, { rexBin: cfg.rexBin }, cfg.rexLauncher)
						: { ended: true, alreadyClosed: false, exitCode: 0, rawPayload: null };
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: {
								phase: "verify_and_push",
								briefDir: cp.briefDir,
								baseCommit: cp.baseCommit,
								seatId: cp.seatId,
								kitLock: cp.kitLock,
								builderRunId,
								builderKey,
								rexWorktreePath: wt.worktreePath,
								rexBranch: wt.branch,
								rexExitCode: waited.exitCode,
							},
						}),
						ctx,
					);
					return;
				}

				const netMode = cfg.networkMode ?? (cp.runner === "command" ? "none" : "proxy");
				const rawSecrets = cfg.secretsOverride ?? (cp.runner === "command" ? [] : cp.secrets);
				const profileSecrets = rawSecrets.map((s) =>
					typeof s === "string" ? { name: s, via: "file" as const } : s,
				);
				const profile = {
					profile_version: 1,
					runtime: "runc",
					image: cfg.image,
					user: { uid: 1000, gid: 1000 },
					mounts: [
						{ source: "worktree", target: "/work", mode: "rw" },
						{ source: "brief", target: "/vascular/brief", mode: "ro" },
						{ source: "out", target: "/vascular/out", mode: "rw" },
					],
					network: {
						mode: netMode,
						allow: netMode === "proxy" ? (cfg.networkAllowOverride ?? cp.networkAllow) : [],
					},
					secrets: profileSecrets,
					env: cfg.builderEnv ?? {},
					limits: computeElasticSandboxLimits({
						ceiling: cfg.roleMaxLimits,
					}),
					readonly_paths: PROTECTED_READONLY_PATHS,
				};
				const manifest = {
					manifest_version: 1,
					run_id: builderRunId,
					idempotency_key: builderKey,
					project: cfg.project,
					role: "builder",
					...(cp.seatId ? { seat_id: cp.seatId } : {}),
					attempt: 1,
					labels: {
						workflow_id: task.input.workflowId,
						stage: "builder",
						...(cfg.logRole ? { [LOG_ROLE_LABEL]: cfg.logRole } : {}),
					},
					runner: { vendor: cp.runner, cli_version: cp.runner === "command" ? "builtin" : "2.1.339" },
					base_commit: cp.baseCommit,
					vascular_commit: vascularCommit,
					definition_hash: sha256Prefixed("vascular.tracer.v1"),
					profile_hash: sha256Prefixed(JSON.stringify(profile)),
					kit_lock: cp.kitLock,
					brief_hash: sha256Prefixed(cfg.spec),
					traceparent: "00-55555555555555555555555555555555-8888888888888888-01",
					created_at: new Date().toISOString(),
				};
				const reply = await heartd.call({
					v: 1,
					op: "start_run",
					idempotency_key: builderKey,
					manifest,
					profile,
					brief_dir: cp.briefDir,
					...(cp.kitDir ? { kit_dir: cp.kitDir } : {}),
					...(cp.seatId ? { seat_id: cp.seatId } : {}),
					command,
				});
				if (reply.op !== "ok") {
					throw new Error(`heartd start_run failed: ${JSON.stringify(reply)}`);
				}
				await runtime.commit(
					() => ({
						status: "sleeping",
						signals: [HeartdDone.key(builderKey)],
						checkpoint: {
							phase: "verify_and_push",
							briefDir: cp.briefDir,
							baseCommit: cp.baseCommit,
							seatId: cp.seatId,
							kitLock: cp.kitLock,
							builderRunId,
							builderKey,
						},
					}),
					ctx,
				);
				if (cfg.markerFile) {
					writeFileSync(cfg.markerFile, JSON.stringify({ phase: "parked", builderRunId, builderKey }) + "\n");
				}
			},
			verify_and_push: async (task, runtime, ctx) => {
				const cp = task.state.checkpoint as Extract<WorkflowState, { phase: "verify_and_push" }>;
				// Checkers mount the same brief directory; they judge the code and get no log access.
				await closeSandboxLog();

				let done: {
					status: string;
					exit_code: number;
					diff_patch_hash: string;
					report_md_hash: string;
					tokens_in: number;
					tokens_out: number;
					cost_usd: number;
				};
				let candidateCommit: string | null = null;
				const branchName = cp.rexBranch ?? taskBranchName(task.input.workflowId);

				if (cp.rexWorktreePath) {
					const exitCode = cp.rexExitCode ?? 0;
					done = {
						status: exitCode === 0 ? "completed" : "failed",
						exit_code: exitCode,
						diff_patch_hash: "",
						report_md_hash: "",
						tokens_in: 0,
						tokens_out: 0,
						cost_usd: 0,
					};
					if (exitCode === 0) {
						// Stage & commit any dirty edits in the task's Rex worktree with the Vascular-Run trailer.
						const porcelain = gitOut(cp.rexWorktreePath, ["status", "--porcelain"]);
						if (porcelain.length > 0) {
							execFileSync("git", ["-C", cp.rexWorktreePath, "add", "-A"], { stdio: "pipe" });
							execFileSync(
								"git",
								[
									"-C",
									cp.rexWorktreePath,
									"-c",
									"user.name=vascular-plexus",
									"-c",
									"user.email=plexus@vascular.invalid",
									"commit",
									"-q",
									"-m",
									`vascular: ${task.input.workflowId}\n\nVascular-Run: ${task.input.workflowId}`,
								],
								{ stdio: "pipe" },
							);
						}
						const wtHead = gitOut(cp.rexWorktreePath, ["rev-parse", "HEAD"]);
						if (wtHead !== cp.baseCommit) {
							candidateCommit = wtHead;
							done.diff_patch_hash = "rex-worktree-commit";
						}
					}
				} else {
					const sig = await runtime.readSignal(HeartdDone, cp.builderKey, ctx);
					if (!sig || !("value" in sig)) {
						throw new Error(`missing HeartdDone signal for ${cp.builderKey}`);
					}
					done = sig.value;
				}
				if (cp.seatId) {
					await pulse.releaseSeatSlot(cp.seatId);
					await pulse.recordSeatUsage({
						seat_id: cp.seatId,
						run_id: task.input.workflowId,
						project: cfg.project,
						tokens_in: done.tokens_in,
						tokens_out: done.tokens_out,
						cost_usd: done.cost_usd,
					});
				}
				if (cfg.readOnly && done.status === "completed" && done.exit_code === 0 && !done.diff_patch_hash) {
					const outcome: TracerWorkflowOutcome = {
						ok: true,
						workflowId: task.input.workflowId,
						builderRunId: cp.builderRunId,
						seatId: cp.seatId,
						kitLock: cp.kitLock,
						candidateCommit: null,
						pushedBranch: null,
						builderStatus: done.status,
						verdicts: [],
					};
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "workflow.completed",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: outcome as unknown as Record<string, unknown>,
					});
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: outcome } }),
						ctx,
					);
					return;
				}
				if (done.status !== "completed" || done.exit_code !== 0 || !done.diff_patch_hash) {
					const outcome: TracerWorkflowOutcome = {
						ok: false,
						workflowId: task.input.workflowId,
						builderRunId: cp.builderRunId,
						seatId: cp.seatId,
						kitLock: cp.kitLock,
						candidateCommit: null,
						pushedBranch: null,
						builderStatus: done.status,
						verdicts: [],
						reason: !done.diff_patch_hash ? "builder produced empty diff" : `builder status=${done.status}`,
					};
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "workflow.failed",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: outcome as unknown as Record<string, unknown>,
					});
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: outcome } }),
						ctx,
					);
					return;
				}

				if (!candidateCommit) {
					const patchBytes = pulse.readArtifactBytes(done.diff_patch_hash);
					candidateCommit = commitPatchToTaskBranch({
						repoDir: cfg.repoDir,
						baseCommit: cp.baseCommit,
						branchName,
						runId: task.input.workflowId,
						patchBytes,
					});
				}

				if (hasUncommittedProjectTomlDiff(cfg.repoDir, baseRef)) {
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "config.uncommitted_vascular_toml",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: {
							base_ref: baseRef,
							warning: `working tree vascular.toml differs from ${baseRef}:vascular.toml; verifier uses committed ${baseRef}:vascular.toml`,
						},
					});
				}

				// Rules ALWAYS come from trusted baseRef (`main`), never the candidate branch.
				let changedFiles: string[] = [];
				try {
					changedFiles = execFileSync(
						"git",
						["-C", cfg.repoDir, "diff", "--name-only", `${baseRef}..${candidateCommit}`],
						{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
					)
						.split(/\r?\n/)
						.map((s) => s.trim())
						.filter(Boolean);
				} catch {
					changedFiles = [];
				}
				if (!hasCommittedProjectToml(cfg.repoDir, baseRef)) {
					await pulse.emit({
						ts: new Date().toISOString(),
						source: "plexus",
						kind: "config.missing_vascular_toml",
						project: cfg.project,
						run_id: task.input.workflowId,
						vascular_commit: vascularCommit,
						payload: {
							base_ref: baseRef,
							warning: `no committed vascular.toml found on ${baseRef}; skipping repo-defined checks`,
						},
					});
				}
				const checks = filterChecksByPaths(
					filterChecksByPhase(loadChecksFromMain(cfg.repoDir, baseRef), "pre_land"),
					changedFiles,
				);
				if (cfg.verifyCmd?.trim()) {
					checks.push({
						name: "oracle",
						command: ["sh", "-lc", cfg.verifyCmd.trim()],
						parser: "exit_code",
						blocking: true,
					});
				}
				const lymph = await runVerificationPipeline({
					project: cfg.project,
					parentRunId: task.input.workflowId,
					baseCommit: candidateCommit,
					vascularCommit,
					briefDir: cp.briefDir,
					image: cfg.image,
					checks,
					heartd,
					pulse,
					repoDir: cfg.repoDir,
					timeoutMs: cfg.checkTimeoutMs ?? 300_000,
				});

				let pushedBranch: string | null = null;
				if (lymph.passed && cfg.pushRemote) {
					execFileSync(
						"git",
						["-C", cfg.repoDir, "push", "-q", cfg.pushRemote, `${branchName}:refs/heads/${branchName}`],
						{ stdio: "pipe" },
					);
					pushedBranch = branchName;
				}

				const outcome: TracerWorkflowOutcome = {
					ok: lymph.passed,
					workflowId: task.input.workflowId,
					builderRunId: cp.builderRunId,
					seatId: cp.seatId,
					kitLock: cp.kitLock,
					candidateCommit,
					pushedBranch,
					builderStatus: done.status,
					verdicts: lymph.verdicts,
					...(lymph.passed
						? {}
						: {
								reason: (() => {
									const failed = lymph.verdicts.filter((v) => v.blocking && v.status !== "pass");
									if (failed.length === 0) return "lymph blocking check failed";
									const hasInfra = failed.some((v) => v.infra_error);
									const prefix = hasInfra ? "sandbox infra failure" : "lymph blocking check failed";
									return `${prefix} (${failed.map((v) => `${v.name}: exit=${v.exit_code ?? v.status}`).join("; ")})`;
								})(),
							}),
				};
				await pulse.emit({
					ts: new Date().toISOString(),
					source: "plexus",
					kind: lymph.passed ? "workflow.completed" : "workflow.rejected",
					project: cfg.project,
					run_id: task.input.workflowId,
					vascular_commit: vascularCommit,
					payload: {
						...outcome,
						diff_patch_hash: done.diff_patch_hash,
						report_md_hash: done.report_md_hash || null,
					},
				});
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: outcome } }),
					ctx,
				);
			},
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
}

export async function runTracerWorkflow(cfg: TracerWorkflowConfig): Promise<TracerWorkflowOutcome> {
	const plexusSchema = assertSchemaName(cfg.plexusSchema);
	const pulseSchema = assertSchemaName(cfg.pulseSchema);

	const pool = new pg.Pool(buildPoolConfig(cfg.pgConfig));
	const pulse = new PulseClient({ pool, schema: pulseSchema, home: cfg.home });
	await pulse.ensureSchema();

	const heartd = new HeartdClient(cfg.heartdSocket);

	// Fast verify-only path: when a prior attempt already produced a valid commit and ONLY verification
	// was interrupted (e.g. superseded by a Plexus hot-reload), re-verify that exact commit without
	// spawning a duplicate builder that would hit "builder produced empty diff".
	if (cfg.verifyOnlyCommit && /^[0-9a-f]{40}$/i.test(cfg.verifyOnlyCommit)) {
		const briefDir = mkdtempSync(join(tmpdir(), "vascular-reverify-brief-"));
		try {
			const candidateCommit = cfg.verifyOnlyCommit;
			const baseRef = cfg.baseRef ?? "main";
			const vascularCommit = gitOut(cfg.repoDir, ["rev-parse", "HEAD"]);
			let changedFiles: string[] = [];
			try {
				changedFiles = execFileSync(
					"git",
					["-C", cfg.repoDir, "diff", "--name-only", `${baseRef}..${candidateCommit}`],
					{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
				)
					.split(/\r?\n/)
					.map((s) => s.trim())
					.filter(Boolean);
			} catch {
				changedFiles = [];
			}
			const checks = filterChecksByPaths(
				filterChecksByPhase(loadChecksFromMain(cfg.repoDir, baseRef), "pre_land"),
				changedFiles,
			);
			if (cfg.verifyCmd?.trim()) {
				checks.push({
					name: "oracle",
					command: ["sh", "-lc", cfg.verifyCmd.trim()],
					parser: "exit_code",
					blocking: true,
				});
			}
			const lymph = await runVerificationPipeline({
				project: cfg.project,
				parentRunId: cfg.workflowId,
				baseCommit: candidateCommit,
				vascularCommit,
				briefDir,
				image: cfg.image,
				checks,
				heartd,
				pulse,
				repoDir: cfg.repoDir,
				timeoutMs: cfg.checkTimeoutMs ?? 300_000,
			});
			const branchName = taskBranchName(cfg.workflowId);
			const failingChecks = lymph.verdicts.filter((v) => v.blocking && v.status !== "pass");
			const hasInfra = failingChecks.some((v) => v.infra_error);
			return {
				ok: lymph.passed,
				workflowId: cfg.workflowId,
				builderRunId: `reverify-${cfg.workflowId}`,
				seatId: "reverify",
				kitLock: "reverify",
				candidateCommit,
				pushedBranch: branchName,
				builderStatus: "completed",
				verdicts: lymph.verdicts,
				...(lymph.passed
					? {}
					: {
							reason: hasInfra
								? `sandbox infra failure during re-verification (${failingChecks.map((v) => `${v.name}:exit=${v.exit_code}`).join(", ")})`
								: `lymph blocking check failed (${failingChecks.map((v) => `${v.name}:exit=${v.exit_code}`).join(", ")})`,
						}),
			};
		} finally {
			rmSync(briefDir, { recursive: true, force: true, maxRetries: 3 });
			await pulse.close().catch(() => {});
		}
	}

	await pool.query(`CREATE SCHEMA IF NOT EXISTS "${plexusSchema}"`);
	const builderRunId = builderRunIdFor(cfg.workflowId);
	// Opened before the task so a restarted Plexus serves a sandbox that outlived it.
	const noLog = { close: async () => {} };
	const sandboxLog = !hasLogAccess(cfg) ? noLog : await openSandboxLog(join(cfg.home, "briefs", cfg.workflowId), {
		pulse,
		project: cfg.project,
		access: cfg.logAccess!,
		privateProjects: cfg.privateProjects ?? [],
		caller: { role: cfg.logRole ?? "builder", runId: builderRunId },
		excludeRuns: [cfg.workflowId, builderRunId],
	}).catch(async (err: Error) => {
		await pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "pulse_log.unavailable",
			project: cfg.project,
			run_id: cfg.workflowId,
			payload: { error: err.message },
		});
		return noLog;
	});
	const taskDef = makeTracerTask(cfg, pulse, heartd, sandboxLog.close);

	const storage = await openNodePostgresStorage({
		config: buildPoolConfig(cfg.pgConfig, plexusSchema),
	});
	const registry = createRegistry();
	registry.install(defineExtension({ name: "vascular", tasks: [taskDef] }));
	let harness: Awaited<ReturnType<typeof Harness.open>> | null = null;
	let listener: pg.Client | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	let completedCleanly = false;

	try {
		harness = await Harness.open(storage, { models: createModels(), registry }, BACKGROUND_CONTEXT);
		const root = await harness.root(BACKGROUND_CONTEXT);

		const taskId = await root.commit(async (tx) => {
			const doc = await tx.doc(WorkflowDoc, root.id);
			if (!doc.tasksByWorkflowId) doc.tasksByWorkflowId = {};
			const existing = doc.tasksByWorkflowId[cfg.workflowId];
			if (existing !== undefined) return existing;
			const created = await tx.createTask(
				taskDef,
				{ workflowId: cfg.workflowId },
				{ ownership: { kind: "conversation" } },
			);
			doc.tasksByWorkflowId[cfg.workflowId] = created;
			return created;
		}, BACKGROUND_CONTEXT);

		const builderKey = `builder/${cfg.workflowId}/1`;
		listener = new pg.Client(buildPoolConfig(cfg.pgConfig));
		await listener.connect();

		let delivered = false;
		let reconciling = false;
		let stallCancelSent = false;
		let lastStallCheckMs = 0;
		const stallTimeoutMs = cfg.stallTimeoutMs ?? 20 * 60 * 1000;
		async function reconcileBuilderDone() {
			if (delivered || reconciling || !harness) return;
			reconciling = true;
			try {
				const row = await pulse.getRunByKey(builderKey);
				if (!row) return;
				if (!TERMINAL_RUN_STATES.has(row.status)) {
					// Activity/stall watchdog: check every 30s and confirm live heartd status before cancelling.
					const now = Date.now();
					if (!stallCancelSent && row.status === "running" && stallTimeoutMs > 0 && now - lastStallCheckMs >= 30_000) {
						lastStallCheckMs = now;
						const evs = await pulse.queryEventsByRun(row.run_id).catch(() => []);
						const lastTs = evs.length > 0 ? evs[evs.length - 1]!.ts : null;
						const lastActivityMs = lastTs ? Date.parse(lastTs) : NaN;
						const idleMs = Number.isFinite(lastActivityMs) ? now - lastActivityMs : 0;
						if (idleMs >= stallTimeoutMs) {
							const live = await heartd.call({ v: 1, op: "get_status", idempotency_key: builderKey }).catch(() => null);
							const stillRunning = live !== null && live.op === "ok" && live.status === "running";
							if (stillRunning) {
								stallCancelSent = true;
								const idleMin = Math.round(idleMs / 60_000);
								await pulse.emit({
									ts: new Date().toISOString(),
									source: "plexus",
									kind: "builder.stall_killed",
									project: cfg.project,
									run_id: row.run_id,
									payload: { workflow_id: cfg.workflowId, idle_ms: idleMs, reason: `no activity for ${idleMin}m` },
								}).catch(() => {});
								await heartd.call({ v: 1, op: "cancel_run", run_id: row.run_id }).catch(() => {});
							}
						}
					}
					return;
				}
				const arts = row.artifact_hashes ?? {};
				const res = await harness.signal(
					taskId,
					HeartdDone,
					builderKey,
					{
						run_id: row.run_id,
						idempotency_key: row.idempotency_key,
						status: row.status,
						exit_code: row.exit_code ?? -1,
						diff_patch_hash: typeof arts.diff_patch === "string" ? arts.diff_patch : "",
						report_md_hash: typeof arts.report_md === "string" ? arts.report_md : "",
						tokens_in: row.tokens_in ?? 0,
						tokens_out: row.tokens_out ?? 0,
						cost_usd: row.cost_usd ?? 0,
					},
					BACKGROUND_CONTEXT,
				);
				const state = String(res);
				if (state === "delivered" || state === "duplicate" || state === "closed") {
					delivered = true;
				}
			} finally {
				reconciling = false;
			}
		}

		listener.on("notification", () => {
			void reconcileBuilderDone();
		});
		await listener.query(`LISTEN heartd_run_done`);
		await reconcileBuilderDone();
		timer = setInterval(() => {
			void reconcileBuilderDone();
		}, 200);

		const done = await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
		completedCleanly = true;
		if (done.state.outcome?.status === "completed") {
			return done.state.outcome.result;
		}
		throw new Error(`workflow did not complete cleanly: ${JSON.stringify(done.state.outcome)}`);
	} finally {
		if (timer) clearInterval(timer);
		await sandboxLog.close();
		if (listener) await listener.end().catch(() => {});
		if (harness) await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		await storage.close(BACKGROUND_CONTEXT).catch(() => {});
		if (cfg.dropSchemaOnComplete && completedCleanly) {
			await pool.query(`DROP SCHEMA IF EXISTS "${plexusSchema}" CASCADE`).catch(() => {});
		}
		await pulse.close().catch(() => {});
	}
}
