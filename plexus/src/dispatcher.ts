import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import type { EquipRunner } from "./capillaries.ts";
import type { GoalDispatchOutcome, GoalDispatcher, GoalRow } from "./control-plane.ts";
import { evaluateMergeGate, landBranch, type LandRequest, type LandResult } from "./land.ts";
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
import { selectSeat } from "./seats.ts";
import { TraceTimer } from "./tracer.ts";
import { runTracerWorkflow } from "./workflow.ts";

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
}

export interface FactoryRoutingConfig {
	defaultImage: string;
	seats: Record<string, FactorySeatConfig>;
	roles: Record<string, FactoryRoleConfig>;
	maxConcurrencyBySeat: Record<string, number>;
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

	let sectionKind: "none" | "runtime" | "seat" | "role" = "none";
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
			} else {
				sectionKind = "none";
				sectionId = "";
			}
			continue;
		}

		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		const val = line.slice(eq + 1).trim();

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
		}
	}

	const maxConcurrencyBySeat: Record<string, number> = {};
	for (const [id, s] of Object.entries(seats)) {
		maxConcurrencyBySeat[id] = s.maxConcurrency;
	}
	return { defaultImage, seats, roles, maxConcurrencyBySeat };
}

export function loadFactoryRoutingConfig(workdir: string): FactoryRoutingConfig {
	const p = join(workdir, "factory.toml");
	if (!existsSync(p)) {
		return {
			defaultImage: "vascular-dev:0",
			seats: {},
			roles: {},
			maxConcurrencyBySeat: {},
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
}

export type MilestoneExecutor = (input: MilestoneExecutionInput) => Promise<MilestoneExecutionResult>;

export interface FactoryGoalDispatcherOptions {
	pool: pg.Pool;
	pgConfig: pg.PoolConfig;
	pulse: PulseClient;
	routing: FactoryRoutingConfig;
	workdir: string;
	home: string;
	heartdSocket: string;
	pulseSchema: string;
	plexusSchema?: string;
	pushRemote?: string;
	image?: string;
	builderCommand?: [string, ...string[]];
	networkMode?: "none" | "proxy";
	maxParallel?: number;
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
	return "command";
}

function collectBranchTouchedFiles(workdir: string, branch: string): string[] {
	try {
		return execFileSync("git", ["-C", workdir, "diff", "--name-only", `main...${branch}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.split("\n")
			.map((s) => s.trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

async function defaultPreLandCiCheck(
	workDir: string,
	_candidateSha: string,
): Promise<{ ok: boolean; reason?: string }> {
	const ciScript = join(workDir, "ci");
	if (!existsSync(ciScript)) {
		return { ok: true };
	}
	try {
		execFileSync(ciScript, ["fast", "--offline"], {
			cwd: workDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, reason: `post-rebase CI failed: ${msg}` };
	}
}

function defaultBuilderCommandForSeat(
	seat: FactorySeatConfig,
	prompt: string,
): [string, ...string[]] {
	switch (seat.vendor) {
		case "agy":
			return ["agy", "-p", "--model", seat.model ?? "gemini-4-carbon-high", "--output-format", "json", prompt];
		case "codex":
			return ["codex", "exec", "--json", ...(seat.model ? ["--model", seat.model] : []), prompt];
		case "claude-code":
			return [
				"claude",
				"-p",
				"--output-format",
				"stream-json",
				...(seat.model ? ["--model", seat.model] : []),
				prompt,
			];
		case "local":
			return [
				"sh",
				"-lc",
				`echo "Local seat ${seat.seatId} (${seat.model ?? "qwen4-35b-a3b"}) ready"`,
			];
		default:
			return ["sh", "-lc", "echo 'vascular milestone runner'"];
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

	return async (goal: GoalRow): Promise<GoalDispatchOutcome> => {
		const orderedResults: MilestoneResult[] = [];
		let baseCommitSha = "HEAD";
		try {
			baseCommitSha = execFileSync("git", ["-C", opts.workdir, "rev-parse", "HEAD"], {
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
				repoPath: opts.workdir,
				baseCommitSha,
				goalSpec: goal.spec,
				milestonesDag: goal.milestones,
				sandboxImageDigest: opts.image ?? opts.routing.defaultImage,
				outcome: "running",
			})
			.catch(() => {});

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

					try {
					for (;;) {
						attempt++;
						const attemptSpan = timer.startSpan("attempt.span", milestoneSpan.spanId, {
							milestone_id: node.id,
							tier,
							attempt,
						});
						const role = roleForTier(tier);
						const roleCfg = opts.routing.roles[role] ?? opts.routing.roles.builder;
						const chain = roleCfg?.fallbackChain ?? Object.keys(opts.routing.seats);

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
						const reviewerCandidates = selectCrossFamilyReviewerSeat(seatCfg.vendor);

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
								const workflowId = `${goal.goal_id}-${node.id}-a${attempt}`;
								const upstreamNotes = upstream
									.map((u) => `- ${u.milestoneId} (${u.commitSha.slice(0, 8)}): ${u.summary}`)
									.join("\n");
								const fullSpec = upstreamNotes
									? `${node.spec}\n\nUpstream landed milestones:\n${upstreamNotes}`
									: node.spec;

								const outcome = await runTracerWorkflow({
									workflowId,
									project: goal.project,
									spec: fullSpec,
									repoDir: opts.workdir,
									pushRemote: opts.pushRemote,
									image: resolvePinnedImage(opts.image ?? opts.routing.defaultImage),
									runner: mapVendorToEquipRunner(seatCfg.vendor),
									fallbackChain: [seatId],
									maxConcurrencyBySeat: opts.routing.maxConcurrencyBySeat,
									builderCommand:
										opts.builderCommand ?? defaultBuilderCommandForSeat(seatCfg, fullSpec),
									networkMode: opts.networkMode ?? "none",
									pgConfig: opts.pgConfig,
									plexusSchema,
									pulseSchema: opts.pulseSchema,
									home: opts.home,
									heartdSocket: opts.heartdSocket,
								});

								let landedSha = outcome.candidateCommit ?? "";
								let landNote = "";
								if (outcome.ok && opts.pushRemote && outcome.pushedBranch) {
									const touchedFiles = collectBranchTouchedFiles(opts.workdir, outcome.pushedBranch);
									const gate = evaluateMergeGate({
										touchedFiles,
										ciPassed: outcome.ok,
										crossFamilyReviewPassed: outcome.ok,
									});
									if (gate.action === "ask_before_merge") {
										await opts.pulse.emit({
											ts: new Date().toISOString(),
											source: "plexus",
											kind: "land.awaiting_approval",
											project: goal.project,
											run_id: outcome.builderRunId,
											payload: {
												branch: outcome.pushedBranch,
												candidate_commit: outcome.candidateCommit,
												triggers: gate.triggers,
												touched_files: touchedFiles,
												reason: gate.reason,
											},
										});
										landNote = ` · awaiting merge approval (${gate.triggers.join(", ")})`;
									} else if (gate.action === "auto_merge") {
										const preLandCheck: LandRequest["preLandCheck"] = defaultPreLandCiCheck;
										const landRes: LandResult = await landBranch(opts.pool, opts.pulse, {
											project: goal.project,
											runId: outcome.builderRunId,
											remoteUrl: opts.pushRemote,
											branch: outcome.pushedBranch,
											preLandCheck,
										});
										if (landRes.status === "landed" || landRes.status === "already_landed") {
											landedSha = landRes.commitSha;
											landNote = ` · landed ${landRes.commitSha.slice(0, 8)}`;
										} else {
											const reason =
												landRes.status === "conflict"
													? `merge conflict in ${landRes.conflictingFiles.join(", ")}`
													: landRes.status === "held_by_lease"
														? `landing held by human lease (${landRes.holderOwner} on ${landRes.heldFiles.join(", ")})`
														: landRes.reason;
											throw new Error(reason);
										}
									}
								}

								execRes = {
									ok: outcome.ok,
									runId: outcome.builderRunId,
									commitSha: landedSha,
									pushedBranch: outcome.pushedBranch,
									summary: outcome.ok
										? `${node.title} via ${seatId} (reviewer: ${reviewerCandidates[0] ?? "none"})${landNote}`
										: `failed (${outcome.reason ?? outcome.builderStatus})`,
									reason: outcome.reason,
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
						const escalated = escalateTier(tier);
						if (escalated) {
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
