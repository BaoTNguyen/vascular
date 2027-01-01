import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import type { EquipRunner } from "./capillaries.ts";
import type { GoalDispatchOutcome, GoalDispatcher, GoalRow } from "./control-plane.ts";
import { HostAutoscaler, type SandboxLimits } from "./autoscaler.ts";
import { classifyChange, countChange, type DecisionModel } from "./blast-radius.ts";
import { MergeQueueService } from "./merge-queue.ts";
import { reconcileCandidate } from "./reconciler.ts";
import { CardService, PreferencesService } from "./cards.ts";
import {
	buildIterationPrompt,
	checkSeatPreflight,
	classifyFailure,
	decideNextAction,
	normalizeFailureSignature,
	type ConvergenceAttemptRecord,
} from "./convergence.ts";
import { landBranch, type PublishMode } from "./land.ts";
import { loadPublishModeFromMain, loadPublishPolicyFromMain } from "./lymph.ts";
import { mergeCard, type MergeOffer } from "./merge-card.ts";
import {
	escalateTier,
	executeMilestoneGraph,
	roleForTier,
	selectCrossFamilyReviewerSeat,
	type MilestoneNode,
	type MilestoneResult,
	type MilestoneTier,
} from "./planner.ts";
import type { PulseClient } from "./pulse.ts";
import { SANDBOX_LOG_HINT, type LogAccess } from "./pulse-search.ts";
import type { RexLauncher } from "./rex.ts";
import { selectSeat } from "./seats.ts";
import { TraceTimer } from "./tracer.ts";
import { runTracerWorkflow } from "./workflow.ts";

const run = promisify(execFile);

export interface FactorySeatConfig {
	seatId: string;
	vendor: "agy" | "codex" | "claude-code" | "local" | "command" | "pi";
	model?: string;
	maxConcurrency: number;
	endpoint?: string;
}

export interface FactoryRoleConfig {
	role: string;
	fallbackChain: string[];
	/** Unset means no log access. */
	logAccess?: LogAccess;
	/** Role max_limits parsed directly from `[roles.<name>.max_limits]` in `factory.toml`. */
	maxLimits?: Partial<SandboxLimits>;
}

export interface FactoryRoutingConfig {
	defaultImage: string;
	seats: Record<string, FactorySeatConfig>;
	roles: Record<string, FactoryRoleConfig>;
	maxConcurrencyBySeat: Record<string, number>;
	/** Projects whose logs stay out of every other project's reach. */
	privateProjects?: string[];
	/** Per project: paths whose changes always wait for the user before merging. */
	alwaysReview?: Record<string, string[]>;
	/** Projects whose finished work is pushed to their `origin` and merged. Off for every other project. */
	autoMerge?: string[];
}

const VALID_VENDORS = new Set(["agy", "codex", "claude-code", "local", "command", "pi"]);

function parseTomlStringArray(raw: string): string[] {
	const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
	const out: string[] = [];
	const re = /"([^"]+)"/g;
	let m: RegExpExecArray | null = re.exec(inner);
	while (m !== null) {
		if (m[1]) out.push(m[1]);
		m = re.exec(inner);
	}
	return out;
}

/**
 * Lightweight zero-dependency reader for `[runtime]`, `[seats.*]`, and `[roles.*]`
 * sections in `factory.toml`.
 */
export function parseFactoryRoutingConfig(tomlText: string): FactoryRoutingConfig {
	let defaultImage = "vascular-dev:0";
	const seats: Record<string, FactorySeatConfig> = {};
	const roles: Record<string, FactoryRoleConfig> = {};
	const privateProjects: string[] = [];
	const alwaysReview: Record<string, string[]> = {};
	const autoMerge: string[] = [];

	let sectionKind: "none" | "runtime" | "seat" | "role" | "role_limits" | "project" = "none";
	let sectionId = "";

	for (const rawLine of tomlText.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line) continue;

		const header = /^\[([^\]]+)\]$/.exec(line);
		if (header) {
			const name = header[1]!.trim();
			if (name === "runtime") {
				sectionKind = "runtime";
				sectionId = "";
			} else if (name.startsWith("seats.") && name.split(".").length === 2) {
				sectionKind = "seat";
				sectionId = name.slice("seats.".length);
				seats[sectionId] = seats[sectionId] ?? {
					seatId: sectionId,
					vendor: "command",
					maxConcurrency: 10,
				};
			} else if (name.startsWith("roles.") && name.split(".").length === 2) {
				sectionKind = "role";
				sectionId = name.slice("roles.".length);
				roles[sectionId] = roles[sectionId] ?? { role: sectionId, fallbackChain: [] };
			} else if (name.startsWith("roles.") && name.endsWith(".max_limits") && name.split(".").length === 3) {
				sectionKind = "role_limits";
				sectionId = name.split(".")[1]!;
				roles[sectionId] = roles[sectionId] ?? { role: sectionId, fallbackChain: [] };
				roles[sectionId]!.maxLimits = roles[sectionId]!.maxLimits ?? {};
			} else if (/^projects\b/.test(name)) {
				// A privacy setting this reader cannot parse must stop startup, not be skipped.
				const project = /^projects\s*\.\s*(?:"([^"\\]+)"|'([^']+)'|([\w-]+))$/.exec(name);
				if (!project) throw new Error(`factory.toml: unsupported section [${name}]; use [projects.<name>]`);
				sectionKind = "project";
				sectionId = (project[1] ?? project[2] ?? project[3])!;
			} else {
				sectionKind = "none";
				sectionId = "";
			}
			continue;
		}
		if (/^\[+\s*projects\b/.test(line)) throw new Error(`factory.toml: unsupported section ${line}; use [projects.<name>]`);

		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		const val = line.slice(eq + 1).trim();

		if (sectionKind === "none" && !sectionId && /^projects\b/.test(key)) {
			throw new Error("factory.toml: write project settings as a [projects.<name>] section");
		}
		if (sectionKind === "runtime" && key === "default_image") {
			defaultImage = val.replace(/^"|"$/g, "");
		} else if (sectionKind === "seat" && sectionId) {
			const seat = seats[sectionId]!;
			if (key === "vendor") {
				const v = val.replace(/^"|"$/g, "");
				if (VALID_VENDORS.has(v)) {
					seat.vendor = v as FactorySeatConfig["vendor"];
				}
			} else if (key === "model") {
				seat.model = val.replace(/^"|"$/g, "");
			} else if (key === "endpoint") {
				seat.endpoint = val.replace(/^"|"$/g, "");
			} else if (key === "max_concurrency") {
				const n = Number(val);
				if (Number.isFinite(n) && n > 0) seat.maxConcurrency = n;
			}
		} else if (sectionKind === "role" && sectionId && key === "fallback_chain") {
			roles[sectionId]!.fallbackChain = parseTomlStringArray(val);
		} else if (sectionKind === "role" && (key === "log_reach" || key === "log_detail")) {
			// Anything but an exact known value falls to the narrower setting.
			const v = val.replace(/^["']|["']$/g, "");
			const access = (roles[sectionId]!.logAccess ??= { reach: "none", detail: "facts" });
			if (key === "log_reach") access.reach = v === "project" || v === "factory" ? v : "none";
			else access.detail = v === "full" ? "full" : "facts";
		} else if (sectionKind === "role_limits" && sectionId) {
			const n = Number(val);
			if (Number.isFinite(n) && n > 0) {
				const lim = (roles[sectionId]!.maxLimits ??= {});
				if (key === "memory_mb") lim.memory_mb = n;
				else if (key === "cpus") lim.cpus = n;
				else if (key === "pids") lim.pids = n;
				else if (key === "disk_mb") lim.disk_mb = n;
				else if (key === "nofile") lim.nofile = n;
				else if (key === "timeout_s") lim.timeout_s = n;
			}
		} else if (sectionKind === "project" && key.replace(/["']/g, "") === "private" && val !== "false") {
			privateProjects.push(sectionId);
		} else if (sectionKind === "project" && key.replace(/["']/g, "") === "auto_merge" && val === "true") {
			autoMerge.push(sectionId);
		} else if (sectionKind === "project" && key.replace(/["']/g, "") === "always_review") {
			// Dropping an entry this reader cannot parse would merge work the user asked to see.
			if (!/^\[\s*("[^"\\]*"\s*(,\s*"[^"\\]*"\s*)*,?\s*)?\]$/.test(val)) {
				throw new Error(`factory.toml: write always_review for "${sectionId}" as one line, like ["src/billing/", "src/core.ts"]`);
			}
			alwaysReview[sectionId] = parseTomlStringArray(val);
		}
	}

	const maxConcurrencyBySeat: Record<string, number> = {};
	for (const [id, s] of Object.entries(seats)) {
		maxConcurrencyBySeat[id] = s.maxConcurrency;
	}
	return { defaultImage, seats, roles, maxConcurrencyBySeat, privateProjects, alwaysReview, autoMerge };
}

export function loadFactoryRoutingConfig(workdir: string): FactoryRoutingConfig {
	const p = join(workdir, "factory.toml");
	if (!existsSync(p)) {
		return {
			defaultImage: "vascular-dev:0",
			seats: {},
			roles: {},
			maxConcurrencyBySeat: {},
			privateProjects: [],
		};
	}
	return parseFactoryRoutingConfig(readFileSync(p, "utf8"));
}

/**
 * Seeds seats declared in `factory.toml` into `pulse.seats` if not already present,
 * preserving active status/utilization of existing rows.
 */
export async function ensureFactorySeatsRegistered(
	pulse: PulseClient,
	config: FactoryRoutingConfig,
): Promise<number> {
	const existing = new Set((await pulse.listSeats()).map((s) => s.seat_id));
	let seeded = 0;
	for (const seat of Object.values(config.seats)) {
		if (existing.has(seat.seatId)) continue;
		await pulse.upsertSeat({
			seat_id: seat.seatId,
			vendor: seat.vendor,
			status: "ready",
			utilization: 0,
			resets_at: null,
			active_runs: 0,
			meta: seat.model ? { model: seat.model } : {},
		});
		seeded++;
	}
	return seeded;
}

export interface MilestoneExecutionInput {
	goal: GoalRow;
	node: MilestoneNode;
	upstream: MilestoneResult[];
	tier: MilestoneTier;
	role: "builder-low" | "builder-mid" | "builder-high";
	seat: FactorySeatConfig;
	reviewerCandidates: string[];
	attempt: number;
}

export interface MilestoneExecutionResult {
	ok: boolean;
	runId: string;
	commitSha?: string;
	pushedBranch?: string | null;
	summary: string;
	reason?: string;
	/** The user said no. Building it again on a stronger model would not change that. */
	final?: boolean;
}

export type MilestoneExecutor = (input: MilestoneExecutionInput) => Promise<MilestoneExecutionResult>;

export interface FactoryGoalDispatcherOptions {
	pool: pg.Pool;
	pgConfig: pg.PoolConfig;
	pulse: PulseClient;
	routing: FactoryRoutingConfig;
	/** The factory's own folder. Goals run in their project's registered folder. */
	workdir: string;
	home: string;
	heartdSocket: string;
	pulseSchema: string;
	plexusSchema?: string;
	image?: string;
	builderCommand?: [string, ...string[]];
	networkMode?: "none" | "proxy";
	/** Execution host for builders: defaults to `"rex-host"` for live goals (override via `VASCULAR_EXECUTION_MODE=sandbox`). */
	executionMode?: "sandbox" | "rex-host";
	rexBin?: string;
	rexLauncher?: RexLauncher;
	maxParallel?: number;
	/** Rates how far a finished change reaches. Without one, only changes that look small by the counted facts merge alone. */
	decisionModel?: DecisionModel;
	/** How often to look for the user's answer on a merge card. */
	cardPollMs?: number;
	/** Optional override for executing a single milestone (used by tests or custom runners). */
	milestoneExecutor?: MilestoneExecutor;
}

function resolvePinnedImage(image: string): string {
	if (/@sha256:[0-9a-f]{64}$/.test(image)) return image;
	try {
		const env = {
			...process.env,
			DOCKER_HOST: process.env.VASCULAR_DOCKER_HOST ?? process.env.DOCKER_HOST ?? "unix:///var/run/docker.sock",
		};
		const repoDigestsRaw = execFileSync(
			"docker",
			["image", "inspect", "--format", "{{json .RepoDigests}}", image],
			{ encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
		).trim();
		const repoDigests = JSON.parse(repoDigestsRaw) as unknown;
		if (
			Array.isArray(repoDigests) &&
			typeof repoDigests[0] === "string" &&
			/@sha256:[0-9a-f]{64}$/.test(repoDigests[0])
		) {
			return repoDigests[0];
		}
		// Local-only image without a registry RepoDigest: verify it exists and use heartd's local-tag pin marker.
		const id = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
			encoding: "utf8",
			env,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		if (/^sha256:[0-9a-f]{64}$/.test(id)) {
			return `${image}@sha256:${"a".repeat(64)}`;
		}
	} catch {
		// Fall through and let schema/heartd report the missing image clearly.
	}
	return image;
}

function mapVendorToEquipRunner(vendor: FactorySeatConfig["vendor"]): EquipRunner {
	if (vendor === "claude-code") return "claude-code";
	if (vendor === "codex") return "codex";
	if (vendor === "agy") return "agy";
	if (vendor === "local") return "local";
	return "command";
}

/** Runs the project's own `./ci` on the exact tree about to become main. */
export async function defaultPreLandCiCheck(
	workDir: string,
	_candidateSha: string,
): Promise<{ ok: boolean; reason?: string }> {
	if (!existsSync(join(workDir, "ci"))) return { ok: true };
	// The live factory's own settings would point the project's tests at the live database and port.
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VASCULAR|PLEXUS|PULSE)_/.test(k)));
	const opts = { cwd: workDir, env, timeout: 30 * 60_000, maxBuffer: 256 * 1024 * 1024 };
	try {
		// A fresh clone has no packages.
		if (existsSync(join(workDir, "package-lock.json"))) {
			await run("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], opts);
		}
		await run(join(workDir, "ci"), ["fast", "--offline"], opts);
		return { ok: true };
	} catch (err) {
		const { stdout = "", stderr = "", message } = err as Error & { stdout?: string; stderr?: string };
		return { ok: false, reason: `checks before merging failed: ${`${stdout.slice(-1_500)}\n${stderr.slice(-500)}`.trim() || message}` };
	}
}

function defaultBuilderCommandForSeat(
	seat: FactorySeatConfig,
	prompt: string,
): [string, ...string[]] {
	switch (seat.vendor) {
		case "agy":
			return [
				"agy",
				"--dangerously-skip-permissions",
				"--model",
				seat.model ?? "gemini-4-neon",
				"--output-format",
				"json",
				"-p",
				prompt,
			];
		case "codex":
			return [
				"codex",
				"exec",
				"--dangerously-bypass-approvals-and-sandbox",
				"--json",
				...(seat.model ? ["--model", seat.model] : []),
				prompt,
			];
		case "claude-code":
			return [
				"claude",
				"--dangerously-skip-permissions",
				"--output-format",
				"stream-json",
				"--verbose",
				...(seat.model ? ["--model", seat.model] : []),
				"-p",
				prompt,
			];
		case "local": {
			const model = seat.model ?? "qwen4-35b-a3b";
			const endpoint = seat.endpoint ?? "http://127.0.0.1:8001/v1";
			return [
				"codex",
				"exec",
				"--json",
				"--model",
				model,
				"-c",
				'model_provider="local"',
				"-c",
				`model_providers.local.base_url="${endpoint}"`,
				"-c",
				'model_providers.local.wire_api="chat"',
				prompt,
			];
		}
		default:
			return ["sh", "-lc", "echo 'vascular milestone runner'"];
	}
}

/**
 * The folder a goal works in: its own project's registered repo. A project nobody registered may use the factory's folder
 * only while that folder belongs to no other project, so one project's work never lands in another's repo.
 */
async function projectRepo(
	opts: FactoryGoalDispatcherOptions,
	project: string,
): Promise<{ dir: string; registered: boolean; defaultBranch: string } | { reason: string }> {
	const privateProjects = opts.routing.privateProjects ?? [];
	const projects = await opts.pulse.listProjects();
	const own = projects.find((p) => p.name === project);
	const dir = resolvePath(own?.repo_path ?? opts.workdir);
	const sharing = projects.filter((p) => p.name !== project && resolvePath(p.repo_path) === dir).map((p) => p.name);
	const sealed = sharing.find((name) => privateProjects.includes(name));
	if (sealed) return { reason: `${dir} belongs to private project "${sealed}", so work for "${project}" cannot run in it` };
	if (own && !existsSync(dir)) return { reason: `the folder registered for "${project}" is missing: ${dir}` };
	if (!own && privateProjects.includes(project)) return { reason: `project "${project}" is private and has no registered folder; register its repo first` };
	if (!own && sharing.length > 0) return { reason: `project "${project}" is not registered, and ${dir} belongs to "${sharing[0]}"; register its repo first` };
	const releaseBranch = own?.default_branch?.trim() || "main";
	let defaultBranch = releaseBranch;
	if (existsSync(dir)) {
		const policy = loadPublishPolicyFromMain(dir, releaseBranch);
		if (policy.integrationBranch) {
			try {
				execFileSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `refs/heads/${policy.integrationBranch}`], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				defaultBranch = policy.integrationBranch;
			} catch {
				// Integration branch not created yet; stay on releaseBranch.
			}
		}
	}
	return { dir, registered: Boolean(own), defaultBranch };
}

/** heartd copies a sandbox's code from `<home>/mirrors/<project>` (VASCULAR_MIRRORS_DIR), so point that at the project's repo. */
function linkMirror(home: string, project: string, dir: string): void {
	if (!/^[A-Za-z0-9_-]+$/.test(project)) {
		throw new Error(`project name "${project}" can only use letters, digits, - and _`);
	}
	const link = join(home, "mirrors", project);
	try {
		if (readlinkSync(link) === dir) return;
	} catch {
		// Not linked yet.
	}
	mkdirSync(join(home, "mirrors"), { recursive: true });
	const fresh = `${link}.${randomUUID()}`;
	symlinkSync(dir, fresh);
	renameSync(fresh, link);
}

/** The repo's own `origin`, once a push there is known to work. Finding out after the build would waste the build. */
async function mergeRemote(dir: string): Promise<string> {
	const git = async (...args: string[]) => (await run("git", ["-C", dir, ...args], { timeout: 60_000 })).stdout.trim();
	const remote = await git("remote", "get-url", "--push", "origin");
	await git("push", "--dry-run", "--no-verify", "-q", remote, "HEAD:refs/heads/vascular/access-check");
	return remote;
}

/** Default branch as the remote has it. The local copy does not move when a milestone lands, so later ones would build on old code. */
function fetchRemoteMain(workdir: string, remote: string, branch = "main"): string {
	const ref = `refs/vascular/${branch}`;
	execFileSync("git", ["-C", workdir, "fetch", "-q", "--no-tags", remote, `+refs/heads/${branch}:${ref}`], { stdio: "pipe" });
	return ref;
}

/**
 * Merges a finished change, or raises one card and waits for the user. Safe to run again after a restart: the decision is
 * read back from Pulse, the card keeps its id, and `landBranch` skips a commit that already landed.
 */
export async function mergeOrAsk(
	opts: Pick<FactoryGoalDispatcherOptions, "pool" | "pulse" | "pulseSchema" | "workdir" | "routing" | "decisionModel" | "cardPollMs">,
	offer: MergeOffer,
	remote: string,
	baseRef: string,
	publishOverride?: PublishMode,
): Promise<{ landed: string; note: string } | { declined: string }> {
	const { pulse } = opts;
	const event = (kind: string, payload: Record<string, unknown>) =>
		pulse.emit({ ts: new Date().toISOString(), source: "plexus", kind, project: offer.project, run_id: offer.runId, payload });

	const earlier = (await pulse.queryEventsByRun(offer.runId)).find(
		(e) => e.kind === "merge.classified" && (e.payload as Record<string, unknown> | undefined)?.commit_sha === offer.sha,
	);
	let action = (earlier?.payload as { action?: string } | undefined)?.action;
	const cards = new CardService(opts.pool, opts.pulseSchema);
	const cardId = `merge-${offer.runId}-${offer.sha.slice(0, 8)}`;
	if (await cards.getCardWithThread(cardId)) action = "ask";
	if (action !== "merge" && action !== "ask") {
		const preferences = new PreferencesService(opts.pool, opts.pulseSchema);
		const radius = await classifyChange({
			facts: countChange(opts.workdir, baseRef, offer.sha),
			task: `${offer.title}\n${offer.spec}`,
			alwaysReview: opts.routing.alwaysReview?.[offer.project],
			// Only the user's own words may hold a merge.
			directions: (await preferences.listActiveDirections(offer.project)).filter((d) => d.origin === "user" && d.scope !== "chief"),
			model: opts.decisionModel,
		});
		action = radius.action;
		if (action === "ask") await cards.emitCard({ ...mergeCard(offer, radius), cardId });
		const { files, ...facts } = radius.facts;
		await event("merge.classified", {
			goal_id: offer.goalId, branch: offer.branch, commit_sha: offer.sha, action, decided_by: radius.decidedBy,
			reach: radius.reach, importance: radius.importance, reasons: radius.reasons,
			facts: { ...facts, files_changed: files.length },
		});
	}
	if (action === "ask") {
		for (;;) {
			let card: Awaited<ReturnType<CardService["getCardWithThread"]>>;
			try {
				card = await cards.getCardWithThread(cardId);
			} catch (err) {
				// The wait can last days, so a database restart must not end it.
				if ((opts.pool as { ended?: boolean }).ended) throw err;
				await new Promise((r) => setTimeout(r, opts.cardPollMs ?? 2_000));
				continue;
			}
			if (!card || card.card.status === "withdrawn") return { declined: "the merge card was withdrawn" };
			if (card.card.status === "resolved") {
				const answer = card.card.resolution_json;
				if (answer?.actionId === "merge" && answer.actor === "manager") break;
				return { declined: `you chose not to merge it${answer?.replyText ? `: ${answer.replyText}` : ""}` };
			}
			await new Promise((r) => setTimeout(r, opts.cardPollMs ?? 2_000));
		}
	}
	const configuredPublish = publishOverride ?? loadPublishModeFromMain(opts.workdir, baseRef);
	const useLocalWorktree =
		configuredPublish === "local" ||
		configuredPublish === "pr" ||
		(existsSync(join(opts.workdir, ".git")) && (!remote || remote === "local"));
	const effectivePublish: PublishMode =
		publishOverride ?? (!remote || remote === "local" ? "local" : configuredPublish === "local" ? "push" : configuredPublish);
	const baseBranch = baseRef.startsWith("refs/vascular/") ? baseRef.slice("refs/vascular/".length) : baseRef;
	const mq = new MergeQueueService(opts.pool, pulse);
	let mqEntryId: string | null = null;
	try {
		const row = await mq.enqueue({
			project: offer.project,
			goalId: offer.goalId,
			runId: offer.runId,
			branch: offer.branch,
			candidateSha: offer.sha,
			repoDir: opts.workdir,
			baseBranch,
		});
		mqEntryId = row.entry_id;
	} catch {
		// Best-effort tracking in merge_queue if repoDir is a minimal bare test setup.
	}
	const blockedBaseId = `merge-blocked-${offer.runId}-${offer.sha.slice(0, 8)}`;
	const blockedCardIdFor = (attempt: number) => (attempt === 1 ? blockedBaseId : `${blockedBaseId}-${attempt}`);
	const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

	const waitForBlockedCard = async (
		id: string,
	): Promise<"retry" | { declined: string }> => {
		for (;;) {
			let card: Awaited<ReturnType<CardService["getCardWithThread"]>>;
			try {
				card = await cards.getCardWithThread(id);
			} catch (err) {
				if ((opts.pool as { ended?: boolean }).ended) throw err;
				await new Promise((r) => setTimeout(r, opts.cardPollMs ?? 2_000));
				continue;
			}
			if (!card || card.card.status === "withdrawn") {
				return { declined: `merge blocked card was withdrawn; finished work remains on ${offer.branch}` };
			}
			if (card.card.status === "resolved") {
				const answer = card.card.resolution_json;
				if (answer?.actionId === "retry_merge" && answer.actor === "manager") return "retry";
				const note = answer?.replyText ? `: ${answer.replyText}` : "";
				return { declined: `left finished work on ${offer.branch}${note}` };
			}
			await new Promise((r) => setTimeout(r, opts.cardPollMs ?? 2_000));
		}
	};

	// Survive restarts: check if a blocked-merge card already exists for this run + commit.
	let blockedAttempt = 1;
	for (;;) {
		const existing = await cards.getCardWithThread(blockedCardIdFor(blockedAttempt));
		if (!existing) break;
		if (existing.card.status === "withdrawn") {
			return { declined: `merge blocked card was withdrawn; finished work remains on ${offer.branch}` };
		}
		if (existing.card.status === "resolved") {
			const answer = existing.card.resolution_json;
			if (answer?.actionId === "retry_merge" && answer.actor === "manager") {
				blockedAttempt += 1;
				continue;
			}
			const note = answer?.replyText ? `: ${answer.replyText}` : "";
			return { declined: `left finished work on ${offer.branch}${note}` };
		}
		const decision = await waitForBlockedCard(blockedCardIdFor(blockedAttempt));
		if (decision !== "retry") return decision;
		blockedAttempt += 1;
		break;
	}

	for (;;) {
		// Respect operator merge-queue pause: hold landing cleanly without failing or rebuilding.
		let notifiedPaused = false;
		for (;;) {
			let qState: Awaited<ReturnType<PulseClient["getMergeQueueState"]>>;
			try {
				qState = await pulse.getMergeQueueState(offer.project);
			} catch (err) {
				if ((opts.pool as { ended?: boolean }).ended) throw err;
				break;
			}
			if (!qState.paused) break;
			if (!notifiedPaused) {
				notifiedPaused = true;
				await event("merge.waiting_queue_resumed", {
					goal_id: offer.goalId,
					branch: offer.branch,
					commit_sha: offer.sha,
					reason: qState.reason ?? "merge queue is paused",
				});
			}
			await new Promise((r) => setTimeout(r, opts.cardPollMs ?? 2_000));
		}

		if (mqEntryId) {
			await pulse.updateMergeQueueEntry(mqEntryId, { status: "verifying_gate0" }).catch(() => {});
		}
		let res = await landBranch(opts.pool, pulse, {
			project: offer.project,
			runId: offer.runId,
			...(useLocalWorktree ? { repoDir: opts.workdir } : {}),
			...(remote && remote !== "local" ? { remoteUrl: remote } : {}),
			baseBranch,
			branch: offer.branch,
			publish: effectivePublish,
			expectedSha: offer.sha,
			prTitle: offer.title,
			prBody: offer.spec,
			preLandCheck: defaultPreLandCiCheck,
		});
		// Layer 2: On local text conflict, attempt deterministic structural merge before failing.
		if (res.status === "conflict" && useLocalWorktree) {
			try {
				const liveTip = execFileSync("git", ["-C", opts.workdir, "rev-parse", `refs/heads/${baseBranch}`], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				}).trim();
				const mb = execFileSync("git", ["-C", opts.workdir, "merge-base", liveTip, offer.sha], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				}).trim();
				if (mqEntryId) {
					await pulse.updateMergeQueueEntry(mqEntryId, { status: "reconciling" }).catch(() => {});
				}
				const rec = await reconcileCandidate({
					repoDir: opts.workdir,
					project: offer.project,
					runId: offer.runId,
					baseSha: mb,
					oursSha: liveTip,
					theirsSha: offer.sha,
					isPrivate: (opts.routing.privateProjects ?? []).includes(offer.project),
					alwaysReview: opts.routing.alwaysReview?.[offer.project],
				});
				if (rec.status === "reconciled") {
					execFileSync("git", ["-C", opts.workdir, "update-ref", `refs/heads/${offer.branch}`, rec.reconciledSha], {
						stdio: ["ignore", "pipe", "pipe"],
					});
					res = await landBranch(opts.pool, pulse, {
						project: offer.project,
						runId: offer.runId,
						repoDir: opts.workdir,
						...(remote && remote !== "local" ? { remoteUrl: remote } : {}),
						baseBranch,
						branch: offer.branch,
						publish: effectivePublish,
						expectedSha: rec.reconciledSha,
						prTitle: offer.title,
						prBody: offer.spec,
						preLandCheck: defaultPreLandCiCheck,
					});
				}
			} catch {
				// Fall through to normal conflict handling if structural reconciliation cannot resolve it.
			}
		}
		if (res.status === "landed" || res.status === "already_landed") {
			if (mqEntryId) {
				await pulse
					.updateMergeQueueEntry(mqEntryId, { status: "landed", reconciledSha: res.commitSha, reason: null })
					.catch(() => {});
			}
			const prSuffix = res.status === "landed" && res.prUrl ? ` · PR ${res.prUrl}` : "";
			return {
				landed: res.commitSha,
				note: ` · merged ${res.commitSha.slice(0, 8)}${prSuffix}${action === "ask" ? " after your approval" : ""}`,
			};
		}
		if (res.status === "workdir_dirty") {
			if (mqEntryId) {
				await pulse.updateMergeQueueEntry(mqEntryId, { status: "paused", reason: res.reason }).catch(() => {});
			}
			const currentCardId = blockedCardIdFor(blockedAttempt);
			const filesHtml = res.dirtyFiles
				.slice(0, 20)
				.map((f) => `<li><code>${escHtml(f)}</code></li>`)
				.join("");
			const moreHtml =
				res.dirtyFiles.length > 20 ? `<li>and ${res.dirtyFiles.length - 20} more</li>` : "";
			const bodyHtml = [
				`<p>Finished work is ready on <code>${escHtml(offer.branch)}</code> (<code>${escHtml(offer.sha.slice(0, 8))}</code>), but merging into <code>${escHtml(baseBranch)}</code> is blocked by uncommitted edits in overlapping files:</p>`,
				`<ul>${filesHtml}${moreHtml}</ul>`,
				`<p>Commit or move those edits, then try the merge again — or leave the finished work on <code>${escHtml(offer.branch)}</code>.</p>`,
			].join("\n");
			await cards.emitCard({
				cardId: currentCardId,
				project: offer.project,
				author: "host",
				goalId: offer.goalId,
				taskId: offer.runId,
				title: `Merge blocked by uncommitted edits: "${offer.title.slice(0, 72)}"`,
				bodyHtml,
				actions: [
					{ id: "retry_merge", label: "Try the merge again", default: true },
					{ id: "leave_on_branch", label: "Leave it on the branch", declines: true },
				],
				...(blockedAttempt > 1
					? {
							asksAgain: {
								cardId: blockedCardIdFor(blockedAttempt - 1),
								why: `Merge was retried, but uncommitted edits still overlap (${res.dirtyFiles.slice(0, 3).join(", ")}).`,
							},
						}
					: {}),
			});
			const decision = await waitForBlockedCard(currentCardId);
			if (decision !== "retry") {
				if (mqEntryId) await mq.evict(mqEntryId, decision.declined).catch(() => {});
				return decision;
			}
			blockedAttempt += 1;
			continue;
		}
		const errReason =
			res.status === "conflict"
				? `merge conflict in ${res.conflictingFiles.join(", ")}`
				: res.status === "held_by_lease"
					? `landing held by human lease (${res.holderOwner} on ${res.heldFiles.join(", ")})`
					: res.reason;
		if (mqEntryId) await mq.evict(mqEntryId, errReason).catch(() => {});
		throw new Error(errReason);
	}
}

/**
 * Builds the live `GoalDispatcher` that turns an approved Plan Card into
 * parallel DAG execution across 4-tier seats, with automatic low->mid->high
 * escalation, independent cross-family reviewer selection, network-off lymph
 * verification, and optional serial `landBranch()` onto protected `main`.
 */
export function createFactoryGoalDispatcher(opts: FactoryGoalDispatcherOptions): GoalDispatcher {
	const maxParallel = opts.maxParallel ?? 10;
	const plexusSchema = opts.plexusSchema ?? "plexus_goals";
	const autoscaler = new HostAutoscaler({ maxConcurrency: maxParallel });
	let activeSandboxes = 0;
	let cardTables: Promise<void> | undefined;
	const ensureCardTables = () =>
		(cardTables ??= (async () => {
			await new PreferencesService(opts.pool, opts.pulseSchema).ensureSchema();
			await new CardService(opts.pool, opts.pulseSchema).ensureSchema();
		})().catch((err) => {
			cardTables = undefined;
			throw err;
		}));

	return async (goal: GoalRow): Promise<GoalDispatchOutcome> => {
		const repo = await projectRepo(opts, goal.project);
		if ("reason" in repo) return { ok: false, milestoneResults: [], reason: repo.reason };
		const isPrivate = (opts.routing.privateProjects ?? []).includes(goal.project);
		const localSeatIds = Object.entries(opts.routing.seats)
			.filter(([, s]) => s.vendor === "local")
			.map(([id]) => id);
		if (isPrivate && localSeatIds.length === 0) {
			return {
				ok: false,
				milestoneResults: [],
				reason: `project "${goal.project}" is private (local-only) and no local seat is configured in factory.toml`,
			};
		}
		let pushRemote: string | undefined;
		if (!opts.milestoneExecutor) {
			try {
				linkMirror(opts.home, goal.project, repo.dir);
				if (!isPrivate && opts.routing.autoMerge?.includes(goal.project)) {
					if (!repo.registered) throw new Error("its repo is not registered");
					pushRemote = await mergeRemote(repo.dir);
				}
			} catch (err) {
				const why = (err as { stderr?: string }).stderr?.trim() || (err as Error).message;
				return { ok: false, milestoneResults: [], reason: `cannot start work for "${goal.project}": ${why}` };
			}
		}
		const orderedResults: MilestoneResult[] = [];
		let baseCommitSha = "HEAD";
		try {
			baseCommitSha = execFileSync("git", ["-C", repo.dir, "rev-parse", "HEAD"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		} catch {
			// Non-git test workdir fallback.
		}
		await opts.pulse
			.recordTaskSnapshot({
				snapshotId: `snap-${goal.goal_id}`,
				runId: goal.goal_id,
				goalId: goal.goal_id,
				project: goal.project,
				repoPath: repo.dir,
				baseCommitSha,
				goalSpec: goal.spec,
				milestonesDag: goal.milestones,
				sandboxImageDigest: opts.image ?? opts.routing.defaultImage,
				outcome: "running",
			})
			.catch(() => {});

		const priorFailures = (await opts.pulse.queryEventsByRun(goal.goal_id).catch(() => [])).filter(
			(e) => e.kind === "goal.failed",
		).length;
		const retrySuffix = priorFailures > 0 ? `-r${priorFailures}` : "";

		const timer = new TraceTimer({
			pulse: opts.pulse,
			project: goal.project,
			runId: goal.goal_id,
		});
		const goalSpan = timer.startSpan("goal.span", null, { goal_id: goal.goal_id });

		try {
			const resultMap = await executeMilestoneGraph(
				goal.milestones,
				async (node, upstream) => {
					const milestoneSpan = timer.startSpan("milestone.span", goalSpan.spanId, {
						goal_id: goal.goal_id,
						milestone_id: node.id,
					});
					let tier: MilestoneTier = node.tier ?? "mid";
					let attempt = 0;
					const maxIterations = 5;
					const convergenceHistory: ConvergenceAttemptRecord[] = [];
					const excludedSeats = new Set<string>();
					let lastCandidateCommit: string | null = null;
					let pendingVerifyOnlyCommit: string | undefined;

					try {
					for (;;) {
						attempt++;
						if (attempt > 1) {
							// Supersede earlier failed/stalled attempts for this milestone so abandoned sub-runs never pile up in Needs Review.
							await opts.pool
								.query(
									`UPDATE "${opts.pulseSchema}".runs
									 SET status = 'superseded'
									 WHERE run_id LIKE $1
									   AND status IN ('failed', 'error', 'crashed', 'needs_review', 'awaiting_review', 'stalled', 'blocked')`,
									[`%${goal.goal_id}-${node.id}%`],
								)
								.catch(() => {});
						}
						const attemptSpan = timer.startSpan("attempt.span", milestoneSpan.spanId, {
							milestone_id: node.id,
							tier,
							attempt,
						});
						const role = roleForTier(tier);
						const roleCfg = opts.routing.roles[role] ?? opts.routing.roles.builder;
						const baseChain = roleCfg?.fallbackChain ?? Object.keys(opts.routing.seats);

						// Resolve optional seat pinning (from goal.plan_card.preferredSeatId or active routing_overrides)
						const resolveSeatRef = (ref?: string | null): string | null => {
							const trimmed = (ref ?? "").trim();
							if (!trimmed) return null;
							if (opts.routing.seats[trimmed]) return trimmed;
							const byModel = Object.values(opts.routing.seats).find(
								(s) => s.model?.toLowerCase() === trimmed.toLowerCase(),
							);
							return byModel ? byModel.seatId : null;
						};
						let overrideSeat: string | null = null;
						try {
							const prefs = new PreferencesService(opts.pool, opts.pulseSchema);
							const ovrs = await prefs.listActiveOverrides({ project: goal.project });
							const match = ovrs.find(
								(o) =>
									o.role_or_tier === tier ||
									o.role_or_tier === "builder" ||
									o.role_or_tier === "all",
							);
							overrideSeat = resolveSeatRef(match?.seat_id);
						} catch {
							// Ignore if routing_overrides table is not initialized in unit tests
						}
						const preferredSeat =
							attempt === 1
								? (resolveSeatRef(goal.plan_card?.preferredSeatId) ?? overrideSeat)
								: overrideSeat;
						const rawChain = preferredSeat
							? [preferredSeat, ...baseChain.filter((id) => id !== preferredSeat)]
							: baseChain;
						const baseFilteredChain = isPrivate
							? rawChain.filter((id) => opts.routing.seats[id]?.vendor === "local").length > 0
								? rawChain.filter((id) => opts.routing.seats[id]?.vendor === "local")
								: localSeatIds
							: rawChain;
						const chain = opts.milestoneExecutor
							? baseFilteredChain
							: baseFilteredChain.filter((id) => {
									if (excludedSeats.has(id)) return false;
									const cfg = opts.routing.seats[id];
									if (!cfg) return true;
									return checkSeatPreflight(cfg, opts.home).ok;
								});

						const queueSpan = timer.startSpan("seat.queue_wait", attemptSpan.spanId, {
							role,
							tier,
						});
						const picked = await selectSeat(
							opts.pulse,
							chain,
							opts.routing.maxConcurrencyBySeat,
						);
						queueSpan.end({ ok: picked.ok });
						if (!picked.ok) {
							attemptSpan.end({ ok: false, reason: picked.reason });
							const escalated = escalateTier(tier);
							if (escalated) {
								await opts.pulse.emit({
									ts: new Date().toISOString(),
									source: "plexus",
									kind: "goal.milestone.escalated",
									project: goal.project,
									run_id: goal.goal_id,
									payload: {
										goal_id: goal.goal_id,
										milestone_id: node.id,
										from_tier: tier,
										to_tier: escalated,
										reason: picked.reason,
									},
								});
								tier = escalated;
								continue;
							}
							throw new Error(`milestone ${node.id}: ${picked.reason}`);
						}

						const seatId = picked.seat.seat_id;
						const seatCfg: FactorySeatConfig = opts.routing.seats[seatId] ?? {
							seatId,
							vendor: (VALID_VENDORS.has(picked.seat.vendor)
								? picked.seat.vendor
								: "command") as FactorySeatConfig["vendor"],
							maxConcurrency: opts.routing.maxConcurrencyBySeat[seatId] ?? 10,
						};
						const reviewerCandidates = isPrivate
							? localSeatIds
							: selectCrossFamilyReviewerSeat(seatCfg.vendor);

						const manageSlotLocally = Boolean(opts.milestoneExecutor);
						if (manageSlotLocally) {
							const acquired = await opts.pulse.acquireSeatSlot(seatId, seatCfg.maxConcurrency);
							if (!acquired) {
								throw new Error(`seat ${seatId} reached concurrency cap during dispatch`);
							}
						}

						await opts.pulse.emit({
							ts: new Date().toISOString(),
							source: "plexus",
							kind: "goal.milestone.started",
							project: goal.project,
							run_id: goal.goal_id,
							payload: {
								goal_id: goal.goal_id,
								milestone_id: node.id,
								tier,
								role,
								seat_id: seatId,
								reviewer_candidates: reviewerCandidates,
								attempt,
							},
						});

						await opts.pulse.emitModelTrace({
							kind: "model.request",
							project: goal.project,
							runId: goal.goal_id,
							seatId,
							model: seatCfg.model ?? seatId,
							attempt,
							payload: {
								goal_id: goal.goal_id,
								milestone_id: node.id,
								tier,
								role,
								reviewer_candidates: reviewerCandidates,
							},
						});

						let execRes: MilestoneExecutionResult;
						try {
							if (opts.milestoneExecutor) {
								execRes = await opts.milestoneExecutor({
									goal,
									node,
									upstream,
									tier,
									role,
									seat: seatCfg,
									reviewerCandidates,
									attempt,
								});
							} else {
								const workflowId = `${goal.goal_id}-${node.id}${retrySuffix}-a${attempt}`;
								const upstreamNotes = upstream
									.map((u) => `- ${u.milestoneId} (${u.commitSha.slice(0, 8)}): ${u.summary}`)
									.join("\n");
								const fullSpecBase = upstreamNotes
									? `${node.spec}\n\nUpstream landed milestones:\n${upstreamNotes}`
									: node.spec;
								const fullSpec = buildIterationPrompt(
									fullSpecBase,
									convergenceHistory,
									goal.plan_card?.verifyCmd,
								);

								const logAccess = opts.routing.roles[role]?.logAccess;
								const prompt = logAccess && logAccess.reach !== "none" ? `${fullSpec}\n\n${SANDBOX_LOG_HINT}` : fullSpec;
								const effectiveNetworkMode = isPrivate ? "none" : opts.networkMode;
								const defaultBranch = repo.defaultBranch || "main";
								const mainBaseRef = pushRemote ? fetchRemoteMain(repo.dir, pushRemote, defaultBranch) : defaultBranch;
								const baseRef = lastCandidateCommit ?? mainBaseRef;
								const workflowSchema = `${plexusSchema.slice(0, 48)}_${createHash("sha256").update(workflowId).digest("hex").slice(0, 12)}`;
								await autoscaler.waitForCapacity(() => activeSandboxes, {
									pollMs: opts.cardPollMs ?? 2_000,
									onBackpressure: async (decision) => {
										await opts.pulse.emit({
											ts: new Date().toISOString(),
											source: "plexus",
											kind: "autoscaler.backpressure",
											project: goal.project,
											run_id: goal.goal_id,
											payload: {
												milestone_id: node.id,
												in_flight: decision.inFlight,
												target_concurrency: decision.targetConcurrency,
												reason: decision.reason,
												available_mem_mb: decision.host.availableMemMb,
												load_1m: decision.host.load1m,
											},
										}).catch(() => {});
									},
								});
								const effectiveExecutionMode: "sandbox" | "rex-host" =
									opts.executionMode ??
									(process.env.VASCULAR_EXECUTION_MODE === "sandbox"
										? "sandbox"
										: process.env.VASCULAR_EXECUTION_MODE === "rex-host"
											? "rex-host"
											: opts.builderCommand
												? "sandbox"
												: "rex-host");
								const verifyOnlyCommit = pendingVerifyOnlyCommit;
								pendingVerifyOnlyCommit = undefined;
								activeSandboxes += 1;
								let outcome: Awaited<ReturnType<typeof runTracerWorkflow>>;
								try {
									outcome = await runTracerWorkflow({
										workflowId,
										baseRef,
										project: goal.project,
										spec: fullSpec,
										repoDir: repo.dir,
										pushRemote,
										image: resolvePinnedImage(opts.image ?? opts.routing.defaultImage),
										runner: mapVendorToEquipRunner(seatCfg.vendor),
										fallbackChain: [seatId],
										maxConcurrencyBySeat: opts.routing.maxConcurrencyBySeat,
										builderCommand:
											opts.builderCommand ?? defaultBuilderCommandForSeat(seatCfg, prompt),
										executionMode: effectiveExecutionMode,
										rexBin: opts.rexBin,
										rexLauncher: opts.rexLauncher,
										logRole: role,
										logAccess,
										roleMaxLimits: opts.routing.roles[role]?.maxLimits,
										verifyOnlyCommit,
										dropSchemaOnComplete: true,
										privateProjects: opts.routing.privateProjects,
										readOnly: Boolean(goal.plan_card?.readOnly),
										verifyCmd: goal.plan_card?.verifyCmd,
										networkMode: effectiveNetworkMode,
										pgConfig: opts.pgConfig,
										plexusSchema: workflowSchema,
										pulseSchema: opts.pulseSchema,
										home: opts.home,
										heartdSocket: opts.heartdSocket,
									});
								} finally {
									activeSandboxes = Math.max(0, activeSandboxes - 1);
								}

								let landedSha = outcome.candidateCommit ?? "";
								let landNote = "";
								let declined: string | undefined;
								if (outcome.ok && pushRemote && outcome.pushedBranch && outcome.candidateCommit) {
									await ensureCardTables();
									const merged = await mergeOrAsk(
										{ ...opts, workdir: repo.dir },
										{
											project: goal.project, goalId: goal.goal_id, runId: workflowId, title: node.title, spec: node.spec,
											branch: outcome.pushedBranch, sha: outcome.candidateCommit,
											checks: outcome.verdicts.map((v) => ({ name: v.name, status: v.status })),
										},
										pushRemote,
										baseRef,
									);
									if ("declined" in merged) declined = merged.declined;
									else {
										landedSha = merged.landed;
										landNote = merged.note;
									}
								}

								execRes = {
									ok: outcome.ok && !declined,
									final: Boolean(declined),
									runId: outcome.builderRunId,
									commitSha: landedSha,
									pushedBranch: outcome.pushedBranch,
									summary: outcome.ok
										? `${node.title} via ${seatId}${landNote}`
										: `failed (${outcome.reason ?? outcome.builderStatus})`,
									reason: declined ?? outcome.reason,
								};
							}
						} catch (err) {
							execRes = {
								ok: false,
								runId: `${goal.goal_id}-${node.id}-a${attempt}`,
								summary: "milestone execution error",
								reason: err instanceof Error ? err.message : String(err),
							};
						} finally {
							if (manageSlotLocally) {
								await opts.pulse.releaseSeatSlot(seatId).catch(() => {});
							}
						}

						if (execRes.ok) {
							attemptSpan.end({ ok: true, seat_id: seatId });
							const res: MilestoneResult = {
								milestoneId: node.id,
								commitSha: execRes.commitSha ?? "0000000000000000000000000000000000000000",
								summary: execRes.summary,
							};
							orderedResults.push(res);
							await opts.pulse.emit({
								ts: new Date().toISOString(),
								source: "plexus",
								kind: "goal.milestone.completed",
								project: goal.project,
								run_id: execRes.runId,
								payload: {
									goal_id: goal.goal_id,
									milestone_id: node.id,
									tier,
									seat_id: seatId,
									reviewer_candidates: reviewerCandidates,
									commit_sha: res.commitSha,
									summary: res.summary,
								},
							});
							return res;
						}

						attemptSpan.end({ ok: false, seat_id: seatId, reason: execRes.reason ?? "milestone failed" });
						const escalated = execRes.final ? null : escalateTier(tier);

						if (!opts.milestoneExecutor && !execRes.final) {
							const errText = execRes.reason ?? "milestone failed";
							const latest: ConvergenceAttemptRecord = {
								iteration: attempt,
								seatId,
								tier,
								failureClass: classifyFailure(errText),
								signature: normalizeFailureSignature(errText),
								errorSummary: errText,
								candidateCommit: execRes.commitSha || null,
							};
							// If a valid commit was already built and ONLY verification was interrupted (superseded/infra),
							// re-verify that exact commit on the next attempt instead of re-running a builder into an empty diff.
							if (
								latest.candidateCommit &&
								/^[0-9a-f]{40}$/i.test(latest.candidateCommit) &&
								(latest.failureClass === "infra" || latest.failureClass === "sandbox_infra")
							) {
								pendingVerifyOnlyCommit = latest.candidateCommit;
							}
							const hasAlternateSeatInTier = chain.some((id) => id !== seatId && !excludedSeats.has(id));
							const decision = decideNextAction({
								history: convergenceHistory,
								latest,
								maxIterations,
								hasHigherTier: Boolean(escalated),
								hasAlternateSeatInTier,
							});
							await opts.pulse.emit({
								ts: new Date().toISOString(),
								source: "plexus",
								kind: "goal.convergence.step",
								project: goal.project,
								run_id: execRes.runId,
								payload: {
									goal_id: goal.goal_id,
									milestone_id: node.id,
									iteration: attempt,
									seat_id: seatId,
									tier,
									failure_class: latest.failureClass,
									signature: latest.signature,
									action: decision.action,
									reason: decision.reason,
								},
							});
							if (decision.action === "reroute_seat") {
								excludedSeats.add(decision.excludeSeatId);
								continue;
							}
							convergenceHistory.push(latest);
							if (latest.failureClass !== "infra" && execRes.commitSha) {
								lastCandidateCommit = execRes.commitSha;
							}
							if (decision.action === "iterate_with_feedback") {
								continue;
							}
							if (decision.action === "escalate_tier" && escalated) {
								await opts.pulse.emit({
									ts: new Date().toISOString(),
									source: "plexus",
									kind: "goal.milestone.escalated",
									project: goal.project,
									run_id: execRes.runId,
									payload: {
										goal_id: goal.goal_id,
										milestone_id: node.id,
										from_tier: tier,
										to_tier: escalated,
										reason: decision.reason,
									},
								});
								tier = escalated;
								continue;
							}
						} else if (escalated) {
							await opts.pulse.emit({
								ts: new Date().toISOString(),
								source: "plexus",
								kind: "goal.milestone.escalated",
								project: goal.project,
								run_id: execRes.runId,
								payload: {
									goal_id: goal.goal_id,
									milestone_id: node.id,
									from_tier: tier,
									to_tier: escalated,
									reason: execRes.reason ?? "milestone failed",
								},
							});
							tier = escalated;
							continue;
						}

						await opts.pulse.emit({
							ts: new Date().toISOString(),
							source: "plexus",
							kind: "goal.milestone.failed",
							project: goal.project,
							run_id: execRes.runId,
							payload: {
								goal_id: goal.goal_id,
								milestone_id: node.id,
								tier,
								seat_id: seatId,
								reason: execRes.reason ?? "milestone failed",
							},
						});
						throw new Error(`milestone ${node.id} failed on tier ${tier}: ${execRes.reason ?? "unknown"}`);
					}
					} finally {
						milestoneSpan.end({ milestone_id: node.id });
					}
				},
				maxParallel,
			);

			goalSpan.end({ ok: true });
			await opts.pulse.flush();
			await opts.pulse.updateTaskSnapshotOutcome(goal.goal_id, { outcome: "completed" }).catch(() => {});
			return {
				ok: true,
				milestoneResults: [...resultMap.values()],
			};
		} catch (err) {
			goalSpan.end({ ok: false });
			await opts.pulse.flush();
			await opts.pulse.updateTaskSnapshotOutcome(goal.goal_id, { outcome: "failed" }).catch(() => {});
			return {
				ok: false,
				milestoneResults: orderedResults,
				reason: err instanceof Error ? err.message : String(err),
			};
		}
	};
}
