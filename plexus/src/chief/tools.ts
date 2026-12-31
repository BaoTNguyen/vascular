import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import type pg from "pg";
import type { CardAction, CardService, CardStatus, PreferencesService, StandingDirectionScope } from "../cards.ts";
import type { ControlPlane } from "../control-plane.ts";
import type { PulseClient } from "../pulse.ts";
import { assertSchemaName } from "../pulse.ts";
import { canSee } from "../project-view.ts";
import { LOG_TOOLS, runLogTool, type LogScope } from "../pulse-search.ts";
import type { ToolSchemaDescriptor } from "./session.ts";

export type ActionTier = "read" | "judgment" | "asked" | "yours";

export interface ToolContext {
	threadId: string;
	project: string;
	trigger: "user" | "operation";
	userMessageId?: number;
	cardId?: string;
}

export interface ToolExecutionResult {
	ok: boolean;
	data?: unknown;
	refusal?: string;
}

export interface ChiefToolDefinition {
	name: string;
	description: string;
	tier: ActionTier;
	inputSchema: Record<string, unknown>;
	execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult>;
}

export interface ChiefToolDeps {
	pool: pg.Pool;
	schema: string;
	controlPlane: ControlPlane;
	cards: CardService;
	preferences: PreferencesService;
	pulse: PulseClient;
	/** What the Chief may search in Pulse while working in `project`. */
	logScope: (project: string) => LogScope;
	privateProjects: string[];
	homeDir?: string;
	/** Called when a heartbeat row is addressed (moved/asked/let_wait) during a turn. */
	onHeartbeatAction?: (info: {
		subjectId: string;
		outcome: "moved" | "asked" | "let_wait";
		reason: string;
		alternativeWeighed?: string;
	}) => Promise<void> | void;
}

function asObj(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function reqStr(args: Record<string, unknown>, key: string): string | null {
	const v = args[key];
	if (typeof v !== "string" || !v.trim()) return null;
	return v.trim();
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
	const v = args[key];
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

const SKIP_FOLDERS = new Set(["node_modules", "target", "dist", "venv", "__pycache__"]);
const MAX_FOLDERS = 10_000;
const MAX_MATCHES = 20;

function normalizeRepoName(name: string): string {
	return name.toLowerCase().replace(/[ _-]+/g, "-");
}

async function isGitRepo(path: string): Promise<boolean> {
	const marker = await lstat(join(path, ".git")).catch(() => null);
	return !!marker && (marker.isDirectory() || marker.isFile());
}

async function findLocalRepos(home: string, query: string, registered: Set<string>) {
	const matches: { name: string; path: string; registered: boolean }[] = [];
	const needle = normalizeRepoName(query);
	let visited = 0;

	async function search(parent: string, depth: number): Promise<boolean> {
		const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const { name } = entry;
			if (!entry.isDirectory() || name.startsWith(".") || SKIP_FOLDERS.has(name)) continue;
			const path = join(parent, name);
			visited++;
			const repo = await isGitRepo(path);
			if (repo && normalizeRepoName(name).includes(needle)) {
				matches.push({ name, path, registered: registered.has(path) });
			}
			if (visited >= MAX_FOLDERS || matches.length >= MAX_MATCHES) return true;
			if (!repo && depth < 6 && await search(path, depth + 1)) return true;
		}
		return false;
	}

	const truncated = await search(home, 1);
	return { matches, truncated };
}

function projectsUrl(): string {
	const host = process.env.PLEXUS_HOST ?? "127.0.0.1";
	const port = Number(process.env.PLEXUS_PORT ?? "8787");
	if (["::", "::1", "[::1]"].includes(host)) return `http://[::1]:${port}/api/projects`;
	const loopback = isIPv4(host) && host.startsWith("127.") ? host : "127.0.0.1";
	return `http://${loopback}:${port}/api/projects`;
}

/** Every argument that names a run, goal or card. `execute` checks them all before any tool runs. */
const ID_ARGS = ["run_id", "goal_id", "card_id", "task_id", "subject_id", "until_task_id"];

export class ChiefToolRegistry {
	readonly #tools = new Map<string, ChiefToolDefinition>();
	readonly #deps: ChiefToolDeps;

	constructor(deps: ChiefToolDeps) {
		this.#deps = deps;
		/**
		 * Where the user agreed. A reference the model names is looked up, never taken on its word: it must be one of the
		 * user's own messages in this chat, or a card this chat can see that the user answered with something other than no.
		 */
		const consentCitation = async (args: Record<string, unknown>, ctx: ToolContext): Promise<string | null> => {
			if (ctx.trigger === "user" && ctx.userMessageId) return `turn:${ctx.userMessageId}`;
			const schema = assertSchemaName(deps.schema);
			const named = /^(turn|card):(.+)$/.exec(optStr(args, "consent_ref") ?? (ctx.cardId ? `card:${ctx.cardId}` : ""));
			if (named?.[1] === "turn" && /^\d{1,15}$/.test(named[2]!)) {
				const said = await deps.pool.query(
					`SELECT 1 FROM "${schema}".chief_messages WHERE id = $1 AND thread_id = $2 AND role = 'user'`,
					[named[2], ctx.threadId],
				);
				if (said.rowCount) return named[0]!;
			} else if (named?.[1] === "card") {
				const answered = await deps.pool.query<{ project: string }>(
					`SELECT project FROM "${schema}".cards
					 WHERE card_id = $1 AND status = 'resolved' AND resolution_json->>'actor' = 'manager'
					   AND COALESCE(resolution_json->>'declined', 'false') <> 'true'`,
					[named[2]],
				);
				if (answered.rows[0] && canSee(viewOf(ctx), answered.rows[0].project)) return named[0]!;
			}
			return null;
		};
		const viewOf = (ctx: ToolContext) => ({ project: ctx.project, privateProjects: deps.privateProjects });
		const s = assertSchemaName(deps.schema);
		const defs: ChiefToolDefinition[] = [
			{
				name: "query_runs",
				description:
					"List recent factory runs with live status and stalled flag. Use this instead of guessing fleet state.",
				tier: "read",
				inputSchema: {
					type: "object",
					properties: {
						limit: { type: "integer", description: "Max runs to return (1-100, default 25)." },
						status: { type: "string", description: "Optional status filter (running, failed, completed, etc.)." },
					},
				},
				execute: async (args, ctx) => {
					const limit = Math.min(100, Math.max(1, Number(args.limit ?? 25) || 25));
					const statusFilter = optStr(args, "status");
					const runs = await deps.pulse.listRuns(limit, viewOf(ctx));
					const filtered = statusFilter ? runs.filter((r) => r.status === statusFilter) : runs;
					return {
						ok: true,
						data: filtered.map((r) => ({
							run_id: r.run_id,
							project: r.project,
							role: r.role,
							status: r.status,
							seat_id: r.seat_id,
							exit_code: r.exit_code,
						})),
					};
				},
			},
			{
				name: "query_goals",
				description: "List current factory goals and their milestone/approval states.",
				tier: "read",
				inputSchema: {
					type: "object",
					properties: {
						limit: { type: "integer", description: "Max goals to return (1-50, default 20)." },
					},
				},
				execute: async (args, ctx) => {
					const limit = Math.min(50, Math.max(1, Number(args.limit ?? 20) || 20));
					const goals = await deps.controlPlane.listGoals(limit, viewOf(ctx));
					return {
						ok: true,
						data: goals.map((g) => ({
							goal_id: g.goal_id,
							project: g.project,
							status: g.status,
							spec: g.spec,
							milestones: g.milestones.length,
							approved_by: g.approved_by,
							updated_at: g.updated_at,
						})),
					};
				},
			},
			{
				name: "query_cards",
				description: "List open or recent decision/attention cards so you never emit duplicate cards.",
				tier: "read",
				inputSchema: {
					type: "object",
					properties: {
						status: { type: "string", description: "Filter by status: open, resolved, put_off, withdrawn." },
						project: { type: "string", description: "Optional project filter." },
					},
				},
				execute: async (args, ctx) => {
					const project = optStr(args, "project") ?? ctx.project;
					const status = optStr(args, "status");
					if (status && !["open", "resolved", "put_off", "withdrawn"].includes(status)) {
						return { ok: false, refusal: "`status` must be open, resolved, put_off or withdrawn." };
					}
					const cards = await deps.cards.listOpenCards(
						project === "all" ? undefined : project,
						viewOf(ctx),
						status ? [status as CardStatus] : undefined,
					);
					return {
						ok: true,
						data: cards.slice(0, 30).map((c) => ({
							card_id: c.card_id,
							task_id: c.task_id,
							goal_id: c.goal_id,
							title: c.title,
							status: c.status,
							awaiting: c.awaiting,
							answer: c.resolution_json
								? { choice: c.resolution_json.actionLabel, note: c.resolution_json.replyText, declined: c.resolution_json.declined }
								: undefined,
							updated_at: c.updated_at,
						})),
					};
				},
			},
			{
				name: "query_ledger",
				description: "Inspect accepted and proposed ledger rules/decisions for the project.",
				tier: "read",
				inputSchema: {
					type: "object",
					properties: {
						project: { type: "string", description: "Project name (default current project)." },
					},
				},
				execute: async (args, ctx) => {
					const project = optStr(args, "project") ?? ctx.project;
					const ledger = await deps.controlPlane.listLedger(project);
					return { ok: true, data: ledger };
				},
			},
			{
				name: "create_goal",
				description:
					"Create a new factory goal. When the operator asked for the work in this turn, `auto_approve` defaults to true so execution starts right away (merges and destructive actions still pause for approval). Pass `seat_id` to pin a specific seat or model (e.g. `agy-neon`, `gpt-6.3-astra`, `claude-opus-5-6`), and `read_only: true` for read-only investigations that do not modify repo files.",
				tier: "asked",
				inputSchema: {
					type: "object",
					required: ["spec"],
					properties: {
						spec: { type: "string", description: "Clear specification of what to build or investigate." },
						project: { type: "string", description: "Target project (default current project)." },
						seat_id: {
							type: "string",
							description: "Optional seat ID or model name to pin this goal to (e.g. agy-neon, gpt-6.3-astra, claude-opus-5-6).",
						},
						read_only: {
							type: "boolean",
							description: "Set true for read-only investigations so an empty git diff succeeds cleanly.",
						},
						verify_cmd: {
							type: "string",
							description:
								"Optional deterministic shell command (oracle) that must exit 0 in the repo sandbox to consider the goal done (e.g. 'npm test -- foo.test.ts').",
						},
						auto_approve: {
							type: "boolean",
							description: "Start immediately without an upfront approval pause (defaults to true on direct user requests).",
						},
						consent_ref: { type: "string", description: "Source citation if creating from a prior card/turn." },
					},
				},
				execute: async (args, ctx) => {
					const spec = reqStr(args, "spec");
					if (!spec) {
						return { ok: false, refusal: "create_goal requires a non-empty `spec` string." };
					}
					const consent = await consentCitation(args, ctx);
					if (!consent) {
						return {
							ok: false,
							refusal:
								"create_goal is an `asked` tier action and cannot run on an unprompted background wake without consent_ref. Emit a decision card with emit_card proposing the goal instead.",
						};
					}
					const project = optStr(args, "project") ?? ctx.project;
					const preferredSeatId = optStr(args, "seat_id");
					const readOnly = args.read_only === true;
					const verifyCmd = optStr(args, "verify_cmd");
					const autoApprove =
						typeof args.auto_approve === "boolean"
							? args.auto_approve
							: ctx.trigger === "user";
					const goal = await deps.controlPlane.createGoal({
						project,
						spec,
						preferredSeatId,
						readOnly,
						verifyCmd,
						autoApprove,
					});
					return {
						ok: true,
						data: {
							goal_id: goal.goal_id,
							project: goal.project,
							status: goal.status,
							preferred_seat_id: preferredSeatId ?? null,
							read_only: readOnly,
							auto_approved: autoApprove,
							milestones: goal.milestones,
							consent_ref: consent,
						},
					};
				},
			},
			{
				name: "dismiss_goal",
				description:
					"Dismiss/archive a failed or obsolete goal so it no longer blocks the stage or Needs Review list.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["goal_id"],
					properties: {
						goal_id: { type: "string", description: "Goal ID to dismiss." },
						reason: { type: "string", description: "Brief reason for dismissing." },
					},
				},
				execute: async (args) => {
					const goalId = reqStr(args, "goal_id");
					if (!goalId) return { ok: false, refusal: "dismiss_goal requires `goal_id`." };
					const dismissed = await deps.controlPlane.dismissGoal(goalId, optStr(args, "reason"));
					return { ok: true, data: { goal_id: dismissed.goal_id, status: dismissed.status } };
				},
			},
			{
				name: "set_routing_override",
				description:
					"Set a scoped seat/model routing override for a builder role or tier (e.g. to route around a failing seat or honor the operator's model preference).",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["role_or_tier", "seat_id"],
					properties: {
						role_or_tier: {
							type: "string",
							enum: ["all", "low", "mid", "high", "builder", "reviewer"],
							description: "Target role or tier (e.g. builder, high, mid, low, reviewer, all).",
						},
						seat_id: {
							type: "string",
							description: "Target seat ID or model name (e.g. agy-neon, claude-primary, codex-high, gpt-6.3-astra).",
						},
						scope: {
							type: "string",
							enum: ["task", "until_reset", "until_task", "permanent"],
							description: "Override lifetime (default until_reset).",
						},
						reason: { type: "string" },
						project: { type: "string" },
					},
				},
				execute: async (args, ctx) => {
					const roleRaw = reqStr(args, "role_or_tier")?.toLowerCase();
					const seatId = reqStr(args, "seat_id");
					if (!roleRaw || !seatId) {
						return { ok: false, refusal: "set_routing_override requires `role_or_tier` and `seat_id`." };
					}
					if (roleRaw === "chief") {
						return { ok: false, refusal: "Chief driver model must be switched by the operator in the UI." };
					}
					const validRoles = new Set(["all", "low", "mid", "high", "builder", "reviewer"]);
					const normalizedRole = roleRaw.replace(/^builder-/, "");
					if (!validRoles.has(normalizedRole)) {
						return {
							ok: false,
							refusal: `Invalid role_or_tier "${roleRaw}". Use one of: all, low, mid, high, builder, reviewer.`,
						};
					}
					const scopeRaw = optStr(args, "scope");
					const scope =
						scopeRaw === "task" ||
						scopeRaw === "until_reset" ||
						scopeRaw === "until_task" ||
						scopeRaw === "permanent"
							? scopeRaw
							: "until_reset";
					const row = await deps.preferences.setRoutingOverride({
						scope,
						roleOrTier: normalizedRole as "all" | "low" | "mid" | "high" | "builder" | "reviewer",
						seatId,
						project: optStr(args, "project") ?? ctx.project,
						reason: optStr(args, "reason") ?? "Set by Chief of Staff",
					});
					return { ok: true, data: row };
				},
			},
			{
				name: "find_local_repos",
				description: "Find local Git repositories by folder name under the operator's home directory and check which are registered.",
				tier: "read",
				inputSchema: {
					type: "object",
					required: ["query"],
					properties: { query: { type: "string", minLength: 1 } },
				},
				execute: async (args) => {
					const query = reqStr(args, "query");
					if (!query) return { ok: false, refusal: "find_local_repos requires a non-empty query." };
					const projects = await deps.pulse.listProjects();
					const registered = new Set(projects.map((p) => resolvePath(p.repo_path)));
					return { ok: true, data: await findLocalRepos(await realpath(deps.homeDir ?? homedir()), query, registered) };
				},
			},
			{
				name: "connect_project",
				description:
					"Connect a local Git repository to Vascular. Connecting a project lets cloud models read its code unless it is marked private in factory.toml.",
				tier: "asked",
				inputSchema: {
					type: "object",
					required: ["path"],
					properties: {
						path: { type: "string", description: "Local repository path from find_local_repos." },
						name: { type: "string", description: "Project name (defaults to the folder name)." },
						default_branch: { type: "string" },
						consent_ref: { type: "string", description: "Source citation if connecting from a prior card/turn." },
					},
				},
				execute: async (args, ctx) => {
					const path = reqStr(args, "path");
					if (!path) return { ok: false, refusal: "connect_project requires a path." };
					const consent = await consentCitation(args, ctx);
					if (!consent) {
						return { ok: false, refusal: "connect_project requires operator consent. Supply consent_ref or emit a decision card." };
					}
					const home = await realpath(deps.homeDir ?? homedir());
					const repo = await realpath(path.startsWith("~/") ? join(home, path.slice(2)) : path).catch(() => null);
					const rel = repo && relative(home, repo);
					if (!repo || !rel || isAbsolute(rel) || rel.split(sep).some((part) => part.startsWith(".")) || !(await isGitRepo(repo))) {
						return { ok: false, refusal: "Choose a Git repository inside the home directory with no hidden folders." };
					}
					const name = args.name === undefined ? basename(repo) : args.name;
					if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) {
						const suggestion = (typeof name === "string" && name ? name : basename(repo)).replace(/[^A-Za-z0-9_-]+/g, "-");
						return { ok: false, refusal: `Use only letters, digits, underscores and hyphens. Try "${suggestion}".` };
					}
					const existing = (await deps.pulse.listProjects()).find((p) => p.name === name);
					if (existing && resolvePath(existing.repo_path) !== repo) {
						return { ok: false, refusal: `Project "${name}" is already registered to another path. Choose another name.` };
					}
					const response = await fetch(projectsUrl(), {
						method: "POST",
						redirect: "error",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ repo_path: repo, name, default_branch: optStr(args, "default_branch") }),
					});
					if (!response.ok) {
						const error = await response.text();
						let message: unknown;
						try {
							message = asObj(JSON.parse(error)).error;
						} catch {
							// The route may return plain text.
						}
						return { ok: false, refusal: typeof message === "string" ? message : error || response.statusText };
					}
					return { ok: true, data: await response.json() };
				},
			},
			{
				name: "read_repo_file",
				description:
					"Read lines from a file inside the project's registered repository (read-only). Use this to inspect code or configs before dispatching a builder.",
				tier: "read",
				inputSchema: {
					type: "object",
					required: ["path"],
					properties: {
						path: { type: "string", description: "Repo-relative file path (e.g. factory.toml, plexus/src/dispatcher.ts)." },
						start_line: { type: "integer", description: "1-indexed start line (default 1)." },
						end_line: { type: "integer", description: "1-indexed end line (max 200 lines per call)." },
						project: { type: "string" },
					},
				},
				execute: async (args, ctx) => {
					const relPath = reqStr(args, "path");
					if (!relPath) return { ok: false, refusal: "read_repo_file requires `path`." };
					const project = optStr(args, "project") ?? ctx.project;
					const projects = await deps.pulse.listProjects();
					const repo = projects.find((p) => p.name === project)?.repo_path;
					if (!repo) return { ok: false, refusal: `No registered repository path for project "${project}".` };
					const full = resolvePath(repo, relPath);
					const rel = relative(repo, full);
					if (rel.startsWith("..") || rel.startsWith("/") || /(^|\/)(\.env|.*credentials.*|auth\.json|.*\.(pem|key))$/.test(rel.toLowerCase())) {
						return { ok: false, refusal: "Path is outside the repository or points to a restricted secret file." };
					}
					if (!existsSync(full) || !statSync(full).isFile()) {
						return { ok: false, refusal: `File not found: ${rel}` };
					}
					const lines = readFileSync(full, "utf8").split(/\r?\n/);
					const start = Math.max(1, Number(args.start_line ?? 1) || 1);
					const end = Math.min(lines.length, Math.max(start, Number(args.end_line ?? start + 199) || start + 199), start + 199);
					return {
						ok: true,
						data: {
							path: rel,
							start_line: start,
							end_line: end,
							total_lines: lines.length,
							content: lines.slice(start - 1, end).join("\n"),
						},
					};
				},
			},
			{
				name: "search_repo_code",
				description:
					"Search code in the project's registered repository with `git grep` (read-only). Returns up to 40 matching lines.",
				tier: "read",
				inputSchema: {
					type: "object",
					required: ["query"],
					properties: {
						query: { type: "string", description: "Fixed-string search query." },
						path: { type: "string", description: "Optional repo-relative subdirectory or file filter." },
						project: { type: "string" },
					},
				},
				execute: async (args, ctx) => {
					const query = reqStr(args, "query");
					if (!query) return { ok: false, refusal: "search_repo_code requires `query`." };
					const project = optStr(args, "project") ?? ctx.project;
					const projects = await deps.pulse.listProjects();
					const repo = projects.find((p) => p.name === project)?.repo_path;
					if (!repo) return { ok: false, refusal: `No registered repository path for project "${project}".` };
					const sub = optStr(args, "path");
					const grepArgs = ["-C", repo, "grep", "-n", "-F", "--max-count=5", "--", query];
					if (sub && !sub.includes("..")) grepArgs.push(sub);
					try {
						const out = execFileSync("git", grepArgs, { encoding: "utf8", maxBuffer: 256 * 1024 });
						const matches = out.trim().split(/\r?\n/).filter(Boolean).slice(0, 40);
						return { ok: true, data: { matches, truncated: out.trim().split(/\r?\n/).length > 40 } };
					} catch {
						return { ok: true, data: { matches: [], truncated: false } };
					}
				},
			},
			{
				name: "steer_run",
				description: "Send steering guidance to a running worker run_id without killing it.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["run_id", "message"],
					properties: {
						run_id: { type: "string", description: "Active run_id to steer." },
						message: { type: "string", description: "Concise steering instruction." },
					},
				},
				execute: async (args) => {
					const runId = reqStr(args, "run_id");
					const message = reqStr(args, "message");
					if (!runId || !message) {
						return { ok: false, refusal: "steer_run requires both `run_id` and `message` strings." };
					}
					const reply = await deps.controlPlane.steerRun(runId, message, "chief");
					await deps.onHeartbeatAction?.({
						subjectId: runId,
						outcome: "moved",
						reason: `steered run ${runId}`,
					});
					return { ok: true, data: reply };
				},
			},
			{
				name: "handoff_rex",
				description: "Hand off a run's worktree to an interactive Rex terminal session for the operator.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["run_id"],
					properties: {
						run_id: { type: "string", description: "Run ID to hand off." },
					},
				},
				execute: async (args) => {
					const runId = reqStr(args, "run_id");
					if (!runId) return { ok: false, refusal: "handoff_rex requires `run_id`." };
					const handoff = await deps.controlPlane.handoffToRex(runId);
					return { ok: true, data: handoff };
				},
			},
			{
				name: "emit_card",
				description:
					"Emit or revise a card for the operator. Only two reasons justify one: work cannot move without their decision, or they must know a fact they would act on. Progress, finished work and passing checks are never a card. For decision cards (awaiting='answer'), provide 2-3 actions with exactly one `default: true`. Revise existing cards by passing `card_id`.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["title", "body"],
					properties: {
						card_id: { type: "string", description: "Existing card_id to revise in place." },
						task_id: { type: "string", description: "Related task or run id." },
						goal_id: { type: "string", description: "Related goal id." },
						title: { type: "string", description: "Concise card title." },
						body: { type: "string", description: "HTML. Say what is being decided, what each choice leads to and what you recommend, so it can be answered without looking anything up." },
						what_changed: { type: "string", description: "When revising: one line on what is different now." },
						awaiting: { type: "string", enum: ["answer", "close-out", "none"] },
						actions: {
							type: "array",
							items: {
								type: "object",
								required: ["id", "label"],
								properties: {
									id: { type: "string" },
									label: { type: "string" },
									default: { type: "boolean" },
									declines: { type: "boolean" },
									description: { type: "string" },
								},
							},
						},
					},
				},
				execute: async (args, ctx) => {
					const title = reqStr(args, "title");
					const body = reqStr(args, "body");
					if (!title || !body) {
						return { ok: false, refusal: "emit_card requires both `title` and `body`." };
					}
					const awaitingRaw = optStr(args, "awaiting");
					const awaiting =
						awaitingRaw === "answer" ? "answer" : awaitingRaw === "close-out" ? "close-out" : null;
					const rawActions = Array.isArray(args.actions) ? args.actions : [];
					const actions: CardAction[] = rawActions.map((a) => {
						const o = asObj(a);
						return {
							id: String(o.id ?? randomUUID().slice(0, 8)),
							label: String(o.label ?? "Proceed"),
							default: Boolean(o.default),
							declines: Boolean(o.declines),
							description: typeof o.description === "string" ? o.description : undefined,
						};
					});
					if (awaiting === "answer") {
						if (actions.length < 2 || actions.length > 3) {
							return {
								ok: false,
								refusal:
									"Decision cards (awaiting='answer') must include 2 or 3 actions so the operator has a clear choice. Provide 2-3 actions with exactly one `default: true`.",
							};
						}
						const defaults = actions.filter((a) => a.default);
						if (defaults.length !== 1) {
							return {
								ok: false,
								refusal:
									"Decision cards (awaiting='answer') must mark exactly one action with `default: true`.",
							};
						}
					}
					const cardId = optStr(args, "card_id");
					const taskId = optStr(args, "task_id") ?? null;
					const goalId = optStr(args, "goal_id") ?? null;
					const emitted = await deps.cards.emitCard({
						cardId,
						taskId,
						goalId,
						project: optStr(args, "project") ?? ctx.project,
						author: "chief",
						title,
						bodyHtml: body,
						actions,
						awaiting,
						whatChanged: optStr(args, "what_changed"),
					});
					if (taskId) {
						await deps.onHeartbeatAction?.({
							subjectId: taskId,
							outcome: "asked",
							reason: `emitted card ${emitted.card_id}: ${title}`,
						});
					}
					return { ok: true, data: { card_id: emitted.card_id, status: emitted.status } };
				},
			},
			{
				name: "reply_card",
				description:
					"Answer a question the operator asked on a card. The card stays open for their choice. If the answer changes what is on offer, revise the card with emit_card as well.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["card_id", "body"],
					properties: {
						card_id: { type: "string" },
						body: { type: "string", description: "Plain-text answer." },
						interim: { type: "boolean", description: "True if this only says you are looking into it." },
					},
				},
				execute: async (args) => {
					const cardId = reqStr(args, "card_id");
					const body = reqStr(args, "body");
					if (!cardId || !body) return { ok: false, refusal: "reply_card requires `card_id` and `body`." };
					const res = await deps.cards.replyToCard({ cardId, author: "chief", body, interim: args.interim === true });
					return { ok: true, data: { card_id: cardId, message_id: res.message.id } };
				},
			},
			{
				name: "close_card",
				description: "Withdraw one of your own cards when it is no longer relevant.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["card_id"],
					properties: {
						card_id: { type: "string" },
						reason: { type: "string" },
					},
				},
				execute: async (args) => {
					const cardId = reqStr(args, "card_id");
					if (!cardId) return { ok: false, refusal: "close_card requires `card_id`." };
					const res = await deps.pool.query<{ card_id: string; status: string }>(
						`UPDATE "${s}".cards
						 SET status = 'withdrawn', resolved_at = NOW(), updated_at = NOW()
						 WHERE card_id = $1 AND author = 'chief' AND status IN ('open', 'put_off')
						 RETURNING card_id, status`,
						[cardId],
					);
					if (res.rows.length === 0) {
						return { ok: false, refusal: `Card "${cardId}" is not one of your open cards.` };
					}
					return { ok: true, data: res.rows[0] };
				},
			},
			{
				name: "set_direction",
				description:
					"Save a persistent standing direction (preference/rule). On user turns it saves directly with consent citation; on unprompted wakes without consent it emits a Keep decision card instead.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["title", "body"],
					properties: {
						scope: { type: "string", enum: ["everywhere", "chief", "project"] },
						project: { type: "string" },
						title: { type: "string" },
						body: { type: "string" },
						until_task_id: { type: "string" },
						consent_ref: { type: "string" },
					},
				},
				execute: async (args, ctx) => {
					const title = reqStr(args, "title");
					const body = reqStr(args, "body");
					if (!title || !body) {
						return { ok: false, refusal: "set_direction requires `title` and `body`." };
					}
					const scopeRaw = optStr(args, "scope");
					const scope: StandingDirectionScope =
						scopeRaw === "everywhere" || scopeRaw === "chief" ? scopeRaw : "project";
					if (scope !== "project" && deps.privateProjects.includes(ctx.project)) {
						return {
							ok: false,
							refusal: `Project "${ctx.project}" is private, so a direction set here can only have scope "project".`,
						};
					}
					const consent = await consentCitation(args, ctx);
					if (!consent) {
						const card = await deps.cards.emitCard({
							project: optStr(args, "project") ?? ctx.project,
							author: "chief",
							title: `Keep direction: ${title}`,
							bodyHtml: `<p>${body}</p><p><em>Scope: ${scope}</em></p>`,
							awaiting: "answer",
							actions: [
								{
									id: "keep",
									label: `Keep (${scope})`,
									default: true,
									promoteAdr: true,
									adrScope: scope,
									adrTitle: title,
								},
								{ id: "just-once", label: "Just this time", declines: true },
							],
						});
						return {
							ok: true,
							data: {
								proposed_via_card: card.card_id,
								note: "No operator consent in this wake; emitted a Keep decision card.",
							},
						};
					}
					const direction = await deps.preferences.setStandingDirection({
						scope,
						project: scope === "project" ? (optStr(args, "project") ?? ctx.project) : undefined,
						title,
						body: `${body}\n\n[consent: ${consent}]`,
						untilTaskId: optStr(args, "until_task_id"),
						sourceCardId: ctx.cardId,
						origin: "user",
					});
					return { ok: true, data: direction };
				},
			},
			{
				name: "schedule_prompt",
				description:
					"Schedule a one-shot or recurring prompt wake. Recurring schedules created without operator consent are saved as `draft` until the operator activates them.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["name", "prompt", "cadence"],
					properties: {
						name: { type: "string" },
						prompt: { type: "string" },
						cadence: {
							type: "object",
							required: ["kind"],
							properties: {
								kind: { type: "string", enum: ["interval", "once"] },
								minutes: { type: "integer", description: "Minimum 15 minutes for interval." },
								at: { type: "string", description: "ISO timestamp for one-shot." },
							},
						},
						consent_ref: { type: "string" },
					},
				},
				execute: async (args, ctx) => {
					const name = reqStr(args, "name");
					const prompt = reqStr(args, "prompt");
					const cadence = asObj(args.cadence);
					if (!name || !prompt || (cadence.kind !== "interval" && cadence.kind !== "once")) {
						return {
							ok: false,
							refusal:
								"schedule_prompt requires `name`, `prompt`, and `cadence: { kind: 'interval', minutes: >=15 } | { kind: 'once', at: ISO }`.",
						};
					}
					let nextRunAt: Date;
					if (cadence.kind === "interval") {
						const mins = Number(cadence.minutes ?? 0);
						if (!Number.isFinite(mins) || mins < 15) {
							return { ok: false, refusal: "Interval schedules must have `minutes >= 15`." };
						}
						nextRunAt = new Date(Date.now() + mins * 60_000);
					} else {
						const ts = Date.parse(String(cadence.at ?? ""));
						if (Number.isNaN(ts)) {
							return { ok: false, refusal: "One-shot schedule requires a valid ISO 8601 `cadence.at`." };
						}
						nextRunAt = new Date(ts);
					}
					const consent = await consentCitation(args, ctx);
					const status = cadence.kind === "interval" && !consent ? "draft" : "active";
					const scheduleId = `sched-${randomUUID().slice(0, 8)}`;
					await deps.pool.query(
						`INSERT INTO "${s}".chief_schedules
						 (schedule_id, thread_id, project, name, prompt, cadence_json, status, created_by, consent_ref, next_run_at)
						 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'chief', $8, $9)`,
						[
							scheduleId,
							ctx.threadId,
							ctx.project,
							name,
							prompt,
							JSON.stringify(cadence),
							status,
							consent,
							nextRunAt.toISOString(),
						],
					);
					return {
						ok: true,
						data: { schedule_id: scheduleId, status, next_run_at: nextRunAt.toISOString() },
					};
				},
			},
			{
				name: "let_wait",
				description:
					"Record a conscious decision to let a stalled run or goal wait during a heartbeat check, naming the alternative weighed and why waiting wins.",
				tier: "judgment",
				inputSchema: {
					type: "object",
					required: ["subject_id", "alternative_weighed", "reason"],
					properties: {
						subject_id: { type: "string", description: "run_id or goal_id being evaluated." },
						alternative_weighed: { type: "string", description: "What action you considered instead." },
						reason: { type: "string", description: "Why waiting wins over acting now." },
					},
				},
				execute: async (args) => {
					const subjectId = reqStr(args, "subject_id");
					const alternativeWeighed = reqStr(args, "alternative_weighed");
					const reason = reqStr(args, "reason");
					if (!subjectId || !alternativeWeighed || !reason) {
						return {
							ok: false,
							refusal: "let_wait requires `subject_id`, `alternative_weighed`, and `reason`.",
						};
					}
					await deps.onHeartbeatAction?.({
						subjectId,
						outcome: "let_wait",
						reason,
						alternativeWeighed,
					});
					return { ok: true, data: { subject_id: subjectId, outcome: "let_wait" } };
				},
			},
			...LOG_TOOLS.map((tool): ChiefToolDefinition => ({
				name: tool.name,
				description: tool.description,
				tier: "read",
				inputSchema: tool.inputSchema,
				execute: async (args, ctx) => {
					const { text, isError } = await runLogTool(deps.logScope(ctx.project), tool.name, args);
					return isError ? { ok: false, refusal: text } : { ok: true, data: { text } };
				},
			})),
		];

		for (const def of defs) {
			this.#tools.set(def.name, def);
		}
	}

	descriptors(): ToolSchemaDescriptor[] {
		return [...this.#tools.values()].map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: t.inputSchema,
		}));
	}

	has(name: string): boolean {
		return this.#tools.has(name);
	}

	/** Refuses arguments that name a project this chat may not see, or a run, goal or card inside one. */
	async #outsideView(args: Record<string, unknown>, ctx: ToolContext): Promise<string | null> {
		const { pool, schema, privateProjects } = this.#deps;
		if (privateProjects.length === 0) return null;
		const view = { project: ctx.project, privateProjects };
		const project = optStr(args, "project");
		if (project && !canSee(view, project)) return `Project "${project}" is not available in this chat.`;
		const ids = ID_ARGS.flatMap((key) => optStr(args, key) ?? []);
		if (ids.length === 0) return null;
		const s = assertSchemaName(schema);
		const owners = await pool.query<{ id: string; project: string }>(
			`SELECT run_id AS id, project FROM "${s}".runs WHERE run_id = ANY($1::text[])
			 UNION ALL SELECT goal_id, project FROM "${s}".goals WHERE goal_id = ANY($1::text[])
			 UNION ALL SELECT card_id, project FROM "${s}".cards WHERE card_id = ANY($1::text[])`,
			[ids],
		);
		const hidden = owners.rows.find((r) => !canSee(view, r.project));
		return hidden ? `"${hidden.id}" is not available in this chat.` : null;
	}

	async execute(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolExecutionResult> {
		const def = this.#tools.get(name);
		if (!def) {
			return {
				ok: false,
				refusal: `Unknown tool "${name}". Available tools: ${[...this.#tools.keys()].join(", ")}.`,
			};
		}
		if (def.tier === "yours") {
			return {
				ok: false,
				refusal: `Tool "${name}" is operator-only. Emit a decision card asking the operator to perform it.`,
			};
		}
		try {
			const args = asObj(rawArgs);
			// The log tools apply the same rule themselves and record what they refuse.
			if (!LOG_TOOLS.some((t) => t.name === name)) {
				const refusal = await this.#outsideView(args, ctx);
				if (refusal) return { ok: false, refusal };
			}
			return await def.execute(args, ctx);
		} catch (err) {
			return {
				ok: false,
				refusal: `Tool "${name}" failed: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}
}
