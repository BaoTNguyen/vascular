import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, join, relative, resolve as resolvePath } from "node:path";
import type pg from "pg";
import { ArteriesClient } from "./arteries.ts";
import {
	CardService,
	PreferencesService,
	renderCardFrameHtml,
	type CardAction,
	type CardEvidence,
	type CardMessageAuthor,
	type DecoratedCard,
} from "./cards.ts";
import type { ControlPlane } from "./control-plane.ts";
import { loadFactoryRoutingConfig } from "./dispatcher.ts";
import { loadPublishPolicyFromMain } from "./lymph.ts";
import { MergeQueueService } from "./merge-queue.ts";
import { promoteIntegrationBranch } from "./promoter.ts";
import { loadWorktreeGitDiff } from "./worktree.ts";
import { buildLabOverview, exportTaskSnapshotsJsonl } from "./evals.ts";
import { computeLiveOperationsMetrics, pollCodexBarQuotas } from "./metrics.ts";
import { ModelDiscoveryService } from "./model-discovery.ts";
import type { PulseClient } from "./pulse.ts";
import { logScopeForHost, serveLogMcp } from "./pulse-search.ts";
import type { WormCheckpointerHandle } from "./pulse-worm.ts";
import { SelfUpdateService } from "./self-update.ts";
import { TaskGraphStore } from "./task-graph.ts";
import { buildPerfettoChromeTrace, classifySpanCategory, computeSpanDepths } from "./tracer.ts";

export interface ExtendedApiContext {
	pool: pg.Pool;
	pulse: PulseClient;
	controlPlane?: ControlPlane;
	wormCheckpointer?: WormCheckpointerHandle;
	cards?: CardService;
	/** Tells whoever raised the card what the user chose or asked. */
	onCardAnswered?: (card: DecoratedCard, said: { choice?: CardAction; note?: string; messageId?: number }) => Promise<void>;
	preferences?: PreferencesService;
	taskGraph?: TaskGraphStore;
	selfUpdate?: SelfUpdateService;
	modelDiscovery?: ModelDiscoveryService;
	defaultWorkdir: string;
	readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
	sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

const PROJECT_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const INDEXABLE_EXTS = new Set([".rs", ".ts", ".tsx", ".js", ".jsx", ".svelte", ".py", ".go", ".md", ".toml", ".sql", ".json", ".yaml", ".yml"]);
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", ".venv", "__pycache__"]);

export function expandRepoPath(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return resolvePath(homedir(), trimmed.slice(2));
	return resolvePath(trimmed);
}

export function slugifyProjectName(raw: string): string {
	let slug = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug || !/^[a-z]/.test(slug)) {
		slug = `p-${slug || "project"}`;
	}
	return slug.slice(0, 64);
}

function isGitRepo(repoPath: string): boolean {
	try {
		execFileSync("git", ["-C", repoPath, "rev-parse", "--git-dir"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		return true;
	} catch {
		return false;
	}
}

function detectGitBranch(repoPath: string): string {
	try {
		const current = execFileSync("git", ["-C", repoPath, "branch", "--show-current"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (current) return current;
	} catch {
		// Fall through to symbolic-ref.
	}
	try {
		const sym = execFileSync("git", ["-C", repoPath, "symbolic-ref", "--short", "HEAD"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (sym) return sym;
	} catch {
		// Fall through to default.
	}
	return "main";
}

function collectLightweightRepoChunks(
	project: string,
	repoPath: string,
	maxFiles = 500,
	maxChars = 16_000,
): { chunkId: string; project: string; sourceKind: "code" | "doc"; path: string; symbol: string | null; content: string }[] {
	if (!existsSync(repoPath)) return [];
	const out: { chunkId: string; project: string; sourceKind: "code" | "doc"; path: string; symbol: string | null; content: string }[] = [];

	const addFile = (full: string, rel: string) => {
		if (out.length >= maxFiles) return;
		const dotIdx = rel.lastIndexOf(".");
		const ext = dotIdx >= 0 ? rel.slice(dotIdx).toLowerCase() : "";
		if (!INDEXABLE_EXTS.has(ext)) return;
		let st;
		try {
			st = statSync(full);
		} catch {
			return;
		}
		if (!st.isFile() || st.size > 256_000) return;
		try {
			const content = readFileSync(full, "utf8").slice(0, maxChars);
			const chunkId = createHash("sha256").update(`${project}:${rel}`).digest("hex").slice(0, 24);
			out.push({
				chunkId,
				project,
				sourceKind: ext === ".md" ? "doc" : "code",
				path: rel,
				symbol: null,
				content,
			});
		} catch {
			// Skip unreadable files.
		}
	};

	// Prefer tracked git files so .gitignore is respected automatically.
	let tracked: string[] = [];
	try {
		const raw = execFileSync("git", ["-C", repoPath, "ls-files"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 4 * 1024 * 1024,
		});
		tracked = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	} catch {
		tracked = [];
	}

	if (tracked.length > 0) {
		for (const rel of tracked) {
			if (out.length >= maxFiles) break;
			addFile(join(repoPath, rel), rel);
		}
		return out;
	}

	const queue: string[] = [repoPath];
	while (queue.length > 0 && out.length < maxFiles) {
		const dir = queue.shift()!;
		let entries: string[] = [];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of entries) {
			if (out.length >= maxFiles) break;
			if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
			const full = join(dir, name);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				queue.push(full);
				continue;
			}
			addFile(full, relative(repoPath, full));
		}
	}
	return out;
}

function resolveRunWorktree(runManifest: Record<string, unknown>, defaultWorkdir: string): string {
	const candidates = [runManifest.worktree, runManifest.cwd, runManifest.repo_path, defaultWorkdir];
	for (const c of candidates) {
		if (typeof c === "string" && c.trim() && existsSync(c.trim())) return c.trim();
	}
	return defaultWorkdir;
}

function detectChangedFiles(worktreePath: string): string[] {
	try {
		const out = execFileSync("git", ["-C", worktreePath, "status", "--porcelain"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const dirty = out
			.split("\n")
			.map((l) => l.slice(3).trim())
			.filter(Boolean);
		if (dirty.length > 0) return dirty;
		const lastCommit = execFileSync("git", ["-C", worktreePath, "diff", "--name-only", "HEAD~1", "HEAD"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		return lastCommit.split("\n").map((s) => s.trim()).filter(Boolean);
	} catch {
		return [];
	}
}

export async function handleExtendedApiRoute(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	ctx: ExtendedApiContext,
): Promise<boolean> {
	const method = req.method ?? "GET";
	const path = url.pathname;

	if (method === "GET" && path === "/api/metrics") {
		const project = url.searchParams.get("project") ?? "all";
		const metrics = await computeLiveOperationsMetrics(ctx.pool, ctx.pulse.schema, project);
		ctx.sendJson(res, 200, metrics);
		return true;
	}

	if (method === "GET" && path === "/api/quotas") {
		const quotas = await pollCodexBarQuotas();
		ctx.sendJson(res, 200, { quotas, polledAt: new Date().toISOString() });
		return true;
	}

	if (method === "GET" && path === "/api/leases") {
		const project = url.searchParams.get("project") ?? undefined;
		ctx.sendJson(res, 200, { leases: await ctx.pulse.listActiveFileLeases(project) });
		return true;
	}

	if (method === "GET" && path === "/api/pulse/stats") {
		ctx.sendJson(res, 200, {
			backend: ctx.pulse.usesRustSocket ? "rust_socket" : "ts_direct",
			flush: await ctx.pulse.fetchFlushStats(),
		});
		return true;
	}

	if (method === "GET" && path === "/api/pulse/verify") {
		const verified = await ctx.pulse.verifyHashChain();
		ctx.sendJson(res, verified.ok ? 200 : 409, verified);
		return true;
	}

	if (method === "POST" && path === "/api/pulse/checkpoint") {
		if (!ctx.wormCheckpointer) {
			ctx.sendJson(res, 503, { ok: false, error: "worm checkpointer not configured" });
			return true;
		}
		const cp = await ctx.wormCheckpointer.checkpointNow();
		ctx.sendJson(res, 200, { ok: true, checkpoint: cp, archivePath: ctx.wormCheckpointer.archivePath });
		return true;
	}

	if (method === "GET" && path === "/api/pulse/worm/verify") {
		if (!ctx.wormCheckpointer) {
			ctx.sendJson(res, 503, { ok: false, error: "worm checkpointer not configured" });
			return true;
		}
		const report = await ctx.wormCheckpointer.verifyNow();
		ctx.sendJson(res, report.ok ? 200 : 409, { ...report, archivePath: ctx.wormCheckpointer.archivePath });
		return true;
	}

	if (method === "GET" && path === "/api/projects") {
		const projects = await ctx.pulse.listProjects();
		if (projects.length === 0) {
			const seeded = await ctx.pulse.registerProject({
				name: basename(ctx.defaultWorkdir) || "vascular",
				repoPath: ctx.defaultWorkdir,
				defaultBranch: "main",
			});
			ctx.sendJson(res, 200, { projects: [seeded] });
			return true;
		}
		ctx.sendJson(res, 200, { projects });
		return true;
	}

	if (method === "POST" && path === "/api/projects") {
		const body = await ctx.readJsonBody(req);
		const rawPath = String(body.repo_path ?? body.path ?? "").trim();
		if (!rawPath) {
			ctx.sendJson(res, 400, { error: "repo_path is required" });
			return true;
		}
		const repoPath = expandRepoPath(rawPath);
		if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
			ctx.sendJson(res, 400, { error: `Repository path does not exist or is not a directory: ${repoPath}` });
			return true;
		}
		if (!isGitRepo(repoPath)) {
			ctx.sendJson(res, 400, { error: `Path is not a git repository: ${repoPath}` });
			return true;
		}

		let name: string;
		if (typeof body.name === "string" && body.name.trim()) {
			name = body.name.trim();
			if (!PROJECT_NAME_RE.test(name)) {
				ctx.sendJson(res, 400, {
					error: `Invalid project name "${name}". Use lowercase letters, digits, hyphens, and underscores, starting with a letter (e.g. "${slugifyProjectName(name)}").`,
				});
				return true;
			}
		} else {
			const folder = basename(repoPath.replace(/\/+$/, "").replace(/\.git$/, "")) || "project";
			name = slugifyProjectName(folder);
		}

		const defaultBranch =
			typeof body.default_branch === "string" && body.default_branch.trim()
				? body.default_branch.trim()
				: detectGitBranch(repoPath);
		const chunks = collectLightweightRepoChunks(name, repoPath);
		if (chunks.length > 0) await ctx.pulse.upsertKnowledgeChunks(chunks);

		// Automatically onboard the connected repo into Arteries (bi-temporal memory/RAG search).
		let arteriesIndexed = 0;
		try {
			const arteries = new ArteriesClient({ pool: ctx.pool });
			await arteries.ensureSchema();
			const sourceId = `repo:${name}`;
			await arteries.registerSource({
				sourceId,
				kind: "repo_docs",
				uri: repoPath,
				projects: [name],
			});
			for (const chunk of chunks) {
				await arteries.ingestDocument({
					sourceId,
					docKey: chunk.path,
					path: chunk.path,
					chunks: [{ symbol: chunk.symbol ?? undefined, rawText: chunk.content }],
				});
				arteriesIndexed += 1;
			}
		} catch {
			// Best-effort onboarding if pgvector/arteries schema is unavailable in minimal test DBs.
		}

		const row = await ctx.pulse.registerProject({
			name,
			repoPath,
			defaultBranch,
			symbolCount: chunks.length,
		});
		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "project.registered",
			project: name,
			payload: { repo_path: repoPath, default_branch: defaultBranch, indexed_chunks: chunks.length, arteries_indexed: arteriesIndexed },
		});
		ctx.sendJson(res, 201, { project: row, indexed_chunks: chunks.length, arteries_indexed: arteriesIndexed });
		return true;
	}

	const deleteProjectMatch = /^\/api\/projects\/([^/]+)$/.exec(path);
	if (method === "DELETE" && deleteProjectMatch) {
		const name = decodeURIComponent(deleteProjectMatch[1]!);
		const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";

		// Guard: refuse disconnecting a project while runs are actively executing (unless ?force=1).
		if (!force) {
			const runs = await ctx.pulse.listRuns(100);
			const activeRuns = runs.filter(
				(r) => r.project === name && (r.status === "running" || r.status === "queued"),
			);
			if (activeRuns.length > 0) {
				ctx.sendJson(res, 409, {
					error: `Cannot disconnect "${name}" while ${activeRuns.length} run(s) are active (${activeRuns.map((r) => r.run_id).slice(0, 3).join(", ")}). Stop them first or pass ?force=1.`,
				});
				return true;
			}
		}

		const deleted = await ctx.pulse.deleteProject(name);
		if (!deleted) {
			ctx.sendJson(res, 404, { error: `Project not found: ${name}` });
			return true;
		}

		// Best-effort cleanup of Arteries long-term memory source for this repo.
		try {
			await ctx.pool.query(`DELETE FROM "arteries".sources WHERE source_id = $1`, [`repo:${name}`]);
		} catch {
			// Arteries schema may not be initialized in minimal test DBs.
		}

		// Best-effort cleanup of the host mirror symlink (<VASCULAR_HOME>/mirrors/<name>).
		try {
			const home = process.env.VASCULAR_HOME ?? join(homedir(), ".vascular");
			const mirrorLink = join(home, "mirrors", name);
			if (existsSync(mirrorLink) && lstatSync(mirrorLink).isSymbolicLink()) {
				unlinkSync(mirrorLink);
			}
		} catch {
			// Ignore mirror symlink cleanup errors.
		}

		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "project.disconnected",
			project: name,
			payload: { name, force },
		});
		ctx.sendJson(res, 200, { ok: true, name });
		return true;
	}

	const promoteMatch = /^\/api\/projects\/([^/]+)\/promote$/.exec(path);
	if (method === "POST" && promoteMatch) {
		const name = decodeURIComponent(promoteMatch[1]!);
		const projects = await ctx.pulse.listProjects();
		const proj = projects.find((p) => p.name === name);
		if (!proj) {
			ctx.sendJson(res, 404, { error: `Project not found: ${name}` });
			return true;
		}
		const routing = loadFactoryRoutingConfig(ctx.defaultWorkdir);
		const isPrivate = (routing.privateProjects ?? []).includes(name);
		const policy = loadPublishPolicyFromMain(proj.repo_path, proj.default_branch || "main");
		const integrationBranch = policy.integrationBranch ?? "dev";
		const releaseBranch = policy.releaseBranch ?? (proj.default_branch || "main");
		const result = await promoteIntegrationBranch(ctx.pool, ctx.pulse, {
			project: name,
			repoDir: proj.repo_path,
			integrationBranch,
			releaseBranch,
			push: !isPrivate && (routing.autoMerge ?? []).includes(name),
			isPrivate,
		});
		ctx.sendJson(res, 200, { ok: result.status === "promoted" || result.status === "up_to_date", result });
		return true;
	}

	if (method === "GET" && path === "/api/merge-queue") {
		const project = url.searchParams.get("project") ?? "all";
		const entries = await ctx.pulse.listMergeQueue(project, { limit: 100 });
		if (project === "all") {
			const pausedRows = await ctx.pulse.listPausedMergeQueues();
			const pausedProjects = pausedRows.map((r) => r.project);
			ctx.sendJson(res, 200, {
				entries,
				paused: pausedProjects.length > 0,
				pausedProjects,
				reason: pausedRows[0]?.reason ?? null,
			});
			return true;
		}
		const state = await ctx.pulse.getMergeQueueState(project);
		ctx.sendJson(res, 200, {
			entries,
			paused: state.paused,
			pausedProjects: state.paused ? [project] : [],
			reason: state.reason,
		});
		return true;
	}

	if (method === "POST" && path === "/api/merge-queue/pause") {
		const body = await ctx.readJsonBody(req);
		const project = String(body.project ?? "vascular").trim() || "vascular";
		const paused = Boolean(body.paused);
		const reason = typeof body.reason === "string" ? body.reason : undefined;
		const mq = new MergeQueueService(ctx.pool, ctx.pulse);
		await mq.setPaused(project, paused, reason);
		ctx.sendJson(res, 200, { ok: true, project, paused, reason: reason ?? null });
		return true;
	}

	const evictMatch = /^\/api\/merge-queue\/([^/]+)\/evict$/.exec(path);
	if (method === "POST" && evictMatch) {
		const entryId = decodeURIComponent(evictMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "Evicted by operator";
		const mq = new MergeQueueService(ctx.pool, ctx.pulse);
		const entry = await mq.evict(entryId, reason);
		if (!entry) {
			ctx.sendJson(res, 404, { error: `Merge queue entry not found: ${entryId}` });
			return true;
		}
		ctx.sendJson(res, 200, { ok: true, entry });
		return true;
	}

	const forceSerialMatch = /^\/api\/merge-queue\/([^/]+)\/force-serial$/.exec(path);
	if (method === "POST" && forceSerialMatch) {
		const entryId = decodeURIComponent(forceSerialMatch[1]!);
		const mq = new MergeQueueService(ctx.pool, ctx.pulse);
		const entry = await mq.forceSerial(entryId);
		if (!entry) {
			ctx.sendJson(res, 404, { error: `Merge queue entry not found: ${entryId}` });
			return true;
		}
		ctx.sendJson(res, 200, { ok: true, entry });
		return true;
	}

	if (path === "/mcp") {
		await serveLogMcp(req, res, logScopeForHost(ctx.pulse, loadFactoryRoutingConfig(ctx.defaultWorkdir), url.searchParams));
		return true;
	}

	if (method === "POST" && path === "/api/knowledge/search") {
		const body = await ctx.readJsonBody(req);
		const query = String(body.query ?? "").trim();
		if (!query) {
			ctx.sendJson(res, 400, { error: "query is required" });
			return true;
		}
		const hits = await ctx.pulse.searchKnowledgeHybrid({
			query,
			project: typeof body.project === "string" ? body.project : undefined,
			asOfTs: typeof body.as_of_ts === "string" ? body.as_of_ts : undefined,
			queryEmbedding: Array.isArray(body.embedding) ? (body.embedding as number[]) : undefined,
			limit: typeof body.limit === "number" ? body.limit : 10,
		});
		ctx.sendJson(res, 200, { hits });
		return true;
	}

	if (method === "GET" && path === "/api/lab/overview") {
		const project = url.searchParams.get("project") ?? "all";
		const overview = await buildLabOverview(ctx.pool, ctx.pulse, project);
		ctx.sendJson(res, 200, overview);
		return true;
	}

	if (method === "GET" && path === "/api/lab/snapshots/export") {
		const project = url.searchParams.get("project") ?? "all";
		const goldenOnly = url.searchParams.get("golden") === "1";
		const jsonl = await exportTaskSnapshotsJsonl(ctx.pulse, { project, goldenOnly });
		res.writeHead(200, {
			"content-type": "application/x-ndjson; charset=utf-8",
			"content-length": Buffer.byteLength(jsonl),
		});
		res.end(jsonl);
		return true;
	}

	const goldenMatch = /^\/api\/lab\/snapshots\/([^/]+)\/golden$/.exec(path);
	if (method === "POST" && goldenMatch) {
		const snapId = decodeURIComponent(goldenMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const ok = await ctx.pulse.setTaskSnapshotGolden(snapId, Boolean(body.golden));
		ctx.sendJson(res, ok ? 200 : 404, { ok, snapshot_id: snapId, golden: Boolean(body.golden) });
		return true;
	}

	if (method === "POST" && path === "/api/lab/experiments") {
		const body = await ctx.readJsonBody(req);
		const exp = await ctx.pulse.recordEvalExperiment({
			experimentId:
				typeof body.experiment_id === "string" && body.experiment_id.trim()
					? body.experiment_id.trim()
					: `exp-${Date.now()}`,
			name: String(body.name ?? "Unnamed Experiment"),
			evalType: String(body.eval_type ?? "outcome"),
			armALabel: String(body.arm_a_label ?? "Baseline"),
			armBLabel: String(body.arm_b_label ?? "Candidate"),
			configA: (body.config_a as Record<string, unknown>) ?? {},
			configB: (body.config_b as Record<string, unknown>) ?? {},
			metrics: (body.metrics as Record<string, unknown>) ?? {},
			verdict: String(body.verdict ?? "running"),
			status: String(body.status ?? "completed"),
		});
		ctx.sendJson(res, 201, { experiment: exp });
		return true;
	}

	return handleRunExtendedRoutes(req, res, url, path, ctx);
}

async function handleRunExtendedRoutes(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	path: string,
	ctx: ExtendedApiContext,
): Promise<boolean> {
	const method = req.method ?? "GET";

	const traceMatch = /^\/api\/runs\/([^/]+)\/trace(\.perfetto\.json)?$/.exec(path);
	if (method === "GET" && traceMatch) {
		const runId = decodeURIComponent(traceMatch[1]!);
		const isPerfetto = Boolean(traceMatch[2]);
		const rawSpans = await ctx.pulse.queryTraceSpansByRun(runId);
		const spans = computeSpanDepths(
			rawSpans.map((s) => {
				const payload = (s.envelope.payload ?? {}) as Record<string, unknown>;
				const detail =
					typeof payload.milestone_id === "string"
						? `${s.kind} (${payload.milestone_id})`
						: typeof payload.file === "string"
							? `${s.kind} · ${payload.file}`
							: typeof payload.model === "string"
								? `${s.kind} · ${payload.model}`
								: s.kind;
				return {
					id: s.id,
					ts: s.ts,
					kind: s.kind,
					trace_id: s.trace_id,
					span_id: s.span_id,
					parent_span_id: s.parent_span_id,
					start_offset_us: s.start_offset_us,
					duration_us: s.duration_us,
					category: classifySpanCategory(s.kind),
					label: detail,
					payload,
				};
			}),
		);
		if (isPerfetto) {
			const perfetto = buildPerfettoChromeTrace(runId, spans);
			const raw = JSON.stringify(perfetto);
			res.writeHead(200, {
				"content-type": "application/json",
				"content-disposition": `attachment; filename="${runId}.perfetto.json"`,
				"content-length": Buffer.byteLength(raw),
			});
			res.end(raw);
			return true;
		}
		const totalDurationUs = spans.reduce(
			(max, s) => Math.max(max, s.start_offset_us + s.duration_us),
			0,
		);
		ctx.sendJson(res, 200, {
			run_id: runId,
			totalDurationUs,
			spans,
			flushStats: ctx.pulse.getFlushStats(),
		});
		return true;
	}

	const diffMatch = /^\/api\/runs\/([^/]+)\/diff$/.exec(path);
	if (method === "GET" && diffMatch) {
		const runId = decodeURIComponent(diffMatch[1]!);
		const run = await ctx.pulse.getRun(runId);
		const worktree = resolveRunWorktree(run?.manifest ?? {}, ctx.defaultWorkdir);
		const files = loadWorktreeGitDiff(worktree);
		ctx.sendJson(res, 200, { run_id: runId, worktree, files });
		return true;
	}

	const rexReturnMatch = /^\/api\/runs\/([^/]+)\/rex\/return$/.exec(path);
	if (method === "POST" && rexReturnMatch) {
		const runId = decodeURIComponent(rexReturnMatch[1]!);
		const run = await ctx.pulse.getRun(runId);
		const project = run?.project ?? "vascular";
		await ctx.pulse.releaseWriterLock(runId, run?.writer_owner ?? "rex").catch(() => {});
		const released = await ctx.pulse.releaseFileLease(runId);
		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "rex.released",
			project,
			run_id: runId,
			payload: { released_leases: released },
		});
		ctx.sendJson(res, 200, { ok: true, run_id: runId, released_leases: released });
		return true;
	}

	// ---- Interactive Decision Cards, Sandboxed Card Frames, ADR History & Preferences ----
	const getPreferences = () => ctx.preferences ?? new PreferencesService(ctx.pool);
	const getCards = () => ctx.cards ?? new CardService(ctx.pool, "pulse", getPreferences());
	const getTaskGraph = () => ctx.taskGraph ?? new TaskGraphStore({ pool: ctx.pool });

	const frameMatch = /^\/card-frame\/([^/]+)$/.exec(path);
	if (method === "GET" && frameMatch) {
		const cardId = decodeURIComponent(frameMatch[1]!);
		const found = await getCards().getCardWithThread(cardId);
		if (!found) {
			ctx.sendJson(res, 404, { error: "card_not_found" });
			return true;
		}
		const theme = url.searchParams.get("theme") === "day" ? "day" : "night";
		const { html, csp } = renderCardFrameHtml(found.card, { theme });
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": csp,
			"x-content-type-options": "nosniff",
		});
		res.end(html);
		return true;
	}

	if (method === "GET" && path === "/api/cards") {
		const project = url.searchParams.get("project") ?? undefined;
		const cards = await getCards().listOpenCards(project && project !== "all" ? project : undefined, undefined, ["open", "put_off"]);
		ctx.sendJson(res, 200, { cards });
		return true;
	}

	if (method === "POST" && path === "/api/cards") {
		const body = await ctx.readJsonBody(req);
		const card = await getCards().emitCard({
			cardId: typeof body.card_id === "string" ? body.card_id : undefined,
			taskId: typeof body.task_id === "string" ? body.task_id : undefined,
			goalId: typeof body.goal_id === "string" ? body.goal_id : undefined,
			project: String(body.project ?? "vascular"),
			// Host cards can carry effects, so they are never made from a request.
			author: body.author === "worker" ? "worker" : "chief",
			title: String(body.title ?? "Decision"),
			bodyHtml: String(body.body_html ?? ""),
			actions: Array.isArray(body.actions) ? (body.actions as never[]) : [],
			evidence: Array.isArray(body.evidence) ? (body.evidence as CardEvidence[]) : [],
			dataFiles:
				body.data_files && typeof body.data_files === "object"
					? (body.data_files as Record<string, unknown>)
					: {},
		});
		ctx.sendJson(res, 201, { card });
		return true;
	}

	const cardDataMatch = /^\/api\/cards\/([^/]+)\/data\/([^/]+)$/.exec(path);
	if (method === "GET" && cardDataMatch) {
		const cardId = decodeURIComponent(cardDataMatch[1]!);
		const name = decodeURIComponent(cardDataMatch[2]!);
		const found = await getCards().getCardWithThread(cardId);
		if (!found || !(name in (found.card.data_files_json ?? {}))) {
			ctx.sendJson(res, 404, { error: "card_data_not_found" });
			return true;
		}
		ctx.sendJson(res, 200, { name, data: found.card.data_files_json[name] });
		return true;
	}

	const cardActMatch = /^\/api\/cards\/([^/]+)\/act$/.exec(path);
	if (method === "POST" && cardActMatch) {
		const cardId = decodeURIComponent(cardActMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const result = await getCards().actOnCard({
			cardId,
			actionId: body.action_id ? String(body.action_id) : undefined,
			offerId: typeof body.offer_id === "string" ? body.offer_id : undefined,
			replyText: typeof body.reply_text === "string" ? body.reply_text : undefined,
			formAnswers:
				body.form_answers && typeof body.form_answers === "object"
					? (body.form_answers as Record<string, unknown>)
					: undefined,
			putOffUntil:
				body.put_off_until && typeof body.put_off_until === "object"
					? (body.put_off_until as never)
					: undefined,
			actor:
				body.actor === "chief" || body.actor === "worker" || body.actor === "host"
					? (body.actor as CardMessageAuthor)
					: "manager",
		});
		const { card } = result;
		if (card.status === "resolved" && card.resolution_json?.actor === "manager") {
			const choice = card.displayActions.find((a) => a.id === card.resolution_json?.actionId);
			await ctx.onCardAnswered?.(card, { choice, note: card.resolution_json.replyText });
		}
		ctx.sendJson(res, 200, result);
		return true;
	}

	const cardBackMatch = /^\/api\/cards\/([^/]+)\/bring-back$/.exec(path);
	if (method === "POST" && cardBackMatch) {
		const card = await getCards().bringBack(decodeURIComponent(cardBackMatch[1]!));
		ctx.sendJson(res, card ? 200 : 404, card ? { card } : { error: "card_not_put_off" });
		return true;
	}

	const cardReplyMatch = /^\/api\/cards\/([^/]+)\/reply$/.exec(path);
	if (method === "POST" && cardReplyMatch) {
		const cardId = decodeURIComponent(cardReplyMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const result = await getCards().replyToCard({
			cardId,
			author: body.author === "chief" || body.author === "worker" || body.author === "host" ? body.author : "manager",
			body: String(body.body ?? ""),
			answersMessageId: typeof body.answers_message_id === "number" ? body.answers_message_id : undefined,
			settles: Boolean(body.settles),
		});
		if (result.message.author === "manager") {
			await ctx.onCardAnswered?.(result.card, { note: result.message.body, messageId: result.message.id });
		}
		ctx.sendJson(res, 200, result);
		return true;
	}

	const cardDetailMatch = /^\/api\/cards\/([^/]+)$/.exec(path);
	if (method === "GET" && cardDetailMatch) {
		const cardId = decodeURIComponent(cardDetailMatch[1]!);
		const found = await getCards().getCardWithThread(cardId);
		if (!found) {
			ctx.sendJson(res, 404, { error: "card_not_found" });
			return true;
		}
		ctx.sendJson(res, 200, found);
		return true;
	}

	if (method === "GET" && path === "/api/adr-history") {
		const project = url.searchParams.get("project") ?? undefined;
		const projFilter = project && project !== "all" ? project : undefined;
		const [decisions, directions] = await Promise.all([
			getCards().listAdrHistory(projFilter),
			getPreferences().listActiveDirections(projFilter),
		]);
		ctx.sendJson(res, 200, { decisions, directions });
		return true;
	}

	if (method === "GET" && path === "/api/preferences") {
		const project = url.searchParams.get("project") ?? undefined;
		const projFilter = project && project !== "all" ? project : undefined;
		const [overrides, directions] = await Promise.all([
			getPreferences().listActiveOverrides({ project: projFilter }),
			getPreferences().listActiveDirections(projFilter),
		]);
		ctx.sendJson(res, 200, { overrides, directions });
		return true;
	}

	if (method === "POST" && path === "/api/preferences/override") {
		const body = await ctx.readJsonBody(req);
		const override = await getPreferences().setRoutingOverride({
			scope:
				body.scope === "task" ||
				body.scope === "until_reset" ||
				body.scope === "until_task" ||
				body.scope === "permanent"
					? body.scope
					: "permanent",
			project: typeof body.project === "string" && body.project !== "all" ? body.project : undefined,
			taskId: typeof body.task_id === "string" ? body.task_id : undefined,
			roleOrTier:
				body.role_or_tier === "low" ||
				body.role_or_tier === "mid" ||
				body.role_or_tier === "high" ||
				body.role_or_tier === "builder" ||
				body.role_or_tier === "reviewer" ||
				body.role_or_tier === "chief"
					? body.role_or_tier
					: "all",
			seatId: String(body.seat_id ?? ""),
			reason: typeof body.reason === "string" ? body.reason : undefined,
			expiresAt: typeof body.expires_at === "string" ? body.expires_at : undefined,
			untilTaskId: typeof body.until_task_id === "string" ? body.until_task_id : undefined,
		});
		ctx.sendJson(res, 201, { override });
		return true;
	}

	const delOverrideMatch = /^\/api\/preferences\/override\/(\d+)$/.exec(path);
	if (method === "DELETE" && delOverrideMatch) {
		const id = Number(delOverrideMatch[1]);
		const ok = await getPreferences().revokeRoutingOverride(id);
		ctx.sendJson(res, ok ? 200 : 404, { ok, id });
		return true;
	}

	if (method === "POST" && path === "/api/preferences/direction") {
		const body = await ctx.readJsonBody(req);
		const direction = await getPreferences().setStandingDirection({
			scope: body.scope === "global" ? "everywhere" : body.scope === "everywhere" || body.scope === "chief" ? body.scope : "project",
			project: typeof body.project === "string" && body.project !== "all" ? body.project : undefined,
			title: String(body.title ?? "Standing direction"),
			body: String(body.body ?? ""),
			untilTaskId: typeof body.until_task_id === "string" ? body.until_task_id : undefined,
			supersedesId: typeof body.supersedes_id === "number" ? body.supersedes_id : undefined,
			sourceCardId: typeof body.source_card_id === "string" ? body.source_card_id : undefined,
			origin: "user",
		});
		ctx.sendJson(res, 201, { direction });
		return true;
	}

	// ---- Provider Credential References (zero raw keys in Postgres; blank = subscription seat) ----
	if (method === "GET" && path === "/api/preferences/secrets") {
		const refs = await getPreferences().listSecretRefs();
		const byProv = new Map(refs.map((r) => [r.provider, r]));
		const providers = ["claude", "codex", "gemini"].map((p) => {
			const row = byProv.get(p);
			return {
				provider: p,
				secret_ref: row?.secret_ref ?? null,
				mode: row?.secret_ref ? "secret_ref" : "subscription",
				updated_at: row?.updated_at ?? null,
			};
		});
		ctx.sendJson(res, 200, { providers });
		return true;
	}

	if (method === "PUT" && path === "/api/preferences/secrets") {
		const body = await ctx.readJsonBody(req);
		const provider = String(body.provider ?? "").trim();
		const secretRef = String(body.secret_ref ?? "");
		try {
			const saved = await getPreferences().setSecretRef(provider, secretRef);
			ctx.sendJson(res, 200, {
				ok: true,
				...saved,
				mode: saved.secret_ref ? "secret_ref" : "subscription",
			});
		} catch (err) {
			ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
		}
		return true;
	}

	if (method === "POST" && path === "/api/preferences/secrets/keyring") {
		const body = await ctx.readJsonBody(req);
		const provider = String(body.provider ?? "").trim().toLowerCase();
		const namespace = String(body.namespace ?? "vascular").trim();
		const name = String(body.name ?? provider).trim();
		const value = String(body.value ?? "");
		if (!provider || !value.trim()) {
			ctx.sendJson(res, 400, { error: "provider and non-empty value are required" });
			return true;
		}
		const ref = `keyring://${namespace}/${name}`;
		const check = PreferencesService.validateSecretRef(ref);
		if (!check.ok) {
			ctx.sendJson(res, 400, { error: check.error });
			return true;
		}
		// Pipe secret directly via stdin to OS keyring (never written to disk, Postgres, or argv).
		try {
			await new Promise<void>((resolve, reject) => {
				const child =
					process.platform === "darwin"
						? spawn("security", ["add-generic-password", "-U", "-s", namespace, "-a", name, "-w", value], {
								stdio: ["ignore", "ignore", "pipe"],
							})
						: spawn("secret-tool", ["store", "--label", `Vascular ${provider} API key`, "service", namespace, "account", name], {
								stdio: ["pipe", "ignore", "pipe"],
							});
				let stderr = "";
				child.stderr?.on("data", (d: Buffer) => {
					stderr += d.toString("utf8");
				});
				if (process.platform !== "darwin") {
					child.stdin?.end(value.trim(), "utf8");
				}
				child.on("error", (e) => reject(e));
				child.on("close", (code) => {
					if (code === 0) resolve();
					else reject(new Error(stderr.trim() || `keyring store exited with code ${code}`));
				});
			});
			const saved = await getPreferences().setSecretRef(provider, ref);
			ctx.sendJson(res, 200, { ok: true, ...saved, mode: "secret_ref" });
		} catch (err) {
			ctx.sendJson(res, 500, {
				error: `Could not store in OS keyring (is libsecret-tools/gnome-keyring unlocked?): ${err instanceof Error ? err.message : String(err)}`,
			});
		}
		return true;
	}

	// ---- Chief of Staff Model Switcher (backed by live ModelDiscoveryService) ----
	// Antigravity (`agy`) is reserved strictly for unmodified worker subagents (`agy acp` in heartd).
	if (method === "GET" && path === "/api/chief/models") {
		const routing = loadFactoryRoutingConfig(ctx.defaultWorkdir);
		const requestedProject = url.searchParams.get("project") ?? "";
		const isPrivate = (routing.privateProjects ?? []).includes(requestedProject);
		const snap = ctx.modelDiscovery
			? ctx.modelDiscovery.getSnapshot()
			: new ModelDiscoveryService({ routing }).getSnapshot();
		const chiefModels = snap.models.filter((m) =>
			isPrivate
				? m.vendor === "local"
				: m.vendor !== "agy" && !m.seatId.startsWith("agy-"),
		);
		const overrides = await getPreferences().listActiveOverrides({ roleOrTier: "chief" });
		const activeOverride = overrides.find((o) => {
			if (o.seat_id.startsWith("agy-") || o.seat_id.toLowerCase().includes("gemini-4")) return false;
			if (isPrivate) {
				const matchedSeat = routing.seats[o.seat_id] ?? Object.values(routing.seats).find((s) => s.model === o.seat_id);
				return matchedSeat?.vendor === "local";
			}
			return true;
		}) ?? null;
		const defaultSeatId = isPrivate
			? (chiefModels[0]?.seatId ?? "local")
			: (chiefModels.find((m) => m.isDefault)?.seatId ??
				chiefModels.find((m) => m.seatId === "claude-high")?.seatId ??
				chiefModels[0]?.seatId ??
				"claude-high");
		const activeSeatId = activeOverride?.seat_id ?? defaultSeatId;
		const matched = chiefModels.find((m) => m.seatId === activeSeatId || m.model === activeSeatId);
		ctx.sendJson(res, 200, {
			activeSeatId,
			activeModel: matched?.model ?? activeSeatId,
			activeVendor: matched?.vendor ?? (isPrivate ? "local" : "claude-code"),
			activeScope: activeOverride?.scope ?? "default",
			localOnly: isPrivate,
			expiresAt: activeOverride?.expires_at ?? null,
			overrideId: activeOverride?.id ?? null,
			lastRefreshedAt: snap.lastRefreshedAt,
			sources: snap.sources,
			models: chiefModels,
		});
		return true;
	}

	if (method === "POST" && path === "/api/chief/models/refresh") {
		const routing = loadFactoryRoutingConfig(ctx.defaultWorkdir);
		const svc = ctx.modelDiscovery ?? new ModelDiscoveryService({ routing });
		const snap = await svc.refreshNow();
		ctx.sendJson(res, 200, {
			ok: true,
			...snap,
			models: snap.models.filter((m) => m.vendor !== "agy" && !m.seatId.startsWith("agy-")),
		});
		return true;
	}

	if (method === "POST" && path === "/api/chief/model") {
		const body = await ctx.readJsonBody(req);
		const seatId = String(body.seat_id ?? "").trim();
		if (!seatId) {
			ctx.sendJson(res, 400, { error: "seat_id is required" });
			return true;
		}
		const routing = loadFactoryRoutingConfig(ctx.defaultWorkdir);
		const directSeat = routing.seats[seatId] ?? Object.values(routing.seats).find((s) => s.model === seatId);
		const reqProject = typeof body.project === "string" ? body.project : "";
		if ((routing.privateProjects ?? []).includes(reqProject) && directSeat?.vendor !== "local") {
			ctx.sendJson(res, 400, {
				error: `Private project "${reqProject}" is local-only and cannot use cloud seats. Choose a local seat instead.`,
			});
			return true;
		}
		if (
			directSeat?.vendor === "agy" ||
			seatId.toLowerCase().startsWith("agy-") ||
			seatId.toLowerCase() === "agy"
		) {
			ctx.sendJson(res, 400, {
				error:
					"Antigravity seats are reserved for unmodified worker subagents (agy acp in heartd) and cannot be selected as the Chief of Staff driver. Choose a Claude, Codex, or Local/API seat instead.",
			});
			return true;
		}
		const scope =
			body.scope === "until_reset" || body.scope === "until_task" || body.scope === "task"
				? body.scope
				: "permanent";
		const prefs = getPreferences();
		// Revoke previous active chief overrides so the switcher is deterministic.
		const existing = await prefs.listActiveOverrides({ roleOrTier: "chief" });
		for (const row of existing) {
			await prefs.revokeRoutingOverride(row.id);
		}
		const override = await prefs.setRoutingOverride({
			scope,
			roleOrTier: "chief",
			seatId,
			reason:
				typeof body.reason === "string" && body.reason.trim()
					? body.reason.trim()
					: "Selected in Chief of Staff chat switcher",
			expiresAt: typeof body.expires_at === "string" ? body.expires_at : undefined,
			untilTaskId: typeof body.until_task_id === "string" ? body.until_task_id : undefined,
		});
		const matched = directSeat;
		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "chief.model_changed",
			project: typeof body.project === "string" ? body.project : "vascular",
			payload: { seat_id: seatId, model: matched?.model ?? seatId, scope, override_id: override.id },
		});
		ctx.sendJson(res, 200, {
			ok: true,
			activeSeatId: seatId,
			activeModel: matched?.model ?? seatId,
			activeVendor: matched?.vendor ?? "custom",
			activeScope: override.scope,
			expiresAt: override.expires_at,
			overrideId: override.id,
		});
		return true;
	}

	// ---- Self-Update & Hot-Reload Routes ----
	const getSelfUpdate = () => ctx.selfUpdate ?? new SelfUpdateService({ workdir: ctx.defaultWorkdir });

	if (method === "GET" && path === "/api/self-update/status") {
		ctx.sendJson(res, 200, getSelfUpdate().getStatus());
		return true;
	}

	if (method === "POST" && path === "/api/self-update/apply") {
		const body = await ctx.readJsonBody(req);
		const target = body.target === "web" ? "web" : "all";
		const force = Boolean(body.force);
		const restart = Boolean(body.restart);
		const result = await getSelfUpdate().applyUpdate({ target, force, restart });
		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: result.status === "ok" ? "self_update.applied" : "self_update.failed",
			project: "vascular",
			payload: { ...result },
		}).catch(() => {});
		ctx.sendJson(res, result.status === "rolled_back" || result.status === "failed" ? 500 : 200, result);
		return true;
	}

	// ---- Durable Task DAG Routes ----
	if (method === "GET" && path === "/api/tasks/graph") {
		const project = url.searchParams.get("project") ?? undefined;
		const snapshot = await getTaskGraph().getGraph(project && project !== "all" ? project : undefined);
		ctx.sendJson(res, 200, snapshot);
		return true;
	}

	if (method === "POST" && path === "/api/tasks") {
		const body = await ctx.readJsonBody(req);
		const task = await getTaskGraph().createTask({
			taskId: typeof body.task_id === "string" ? body.task_id : undefined,
			goalId: typeof body.goal_id === "string" ? body.goal_id : undefined,
			parentId: typeof body.parent_id === "string" ? body.parent_id : undefined,
			project: String(body.project ?? "vascular"),
			title: String(body.title ?? "Untitled task"),
			spec: String(body.spec ?? ""),
			kind: typeof body.kind === "string" ? body.kind : undefined,
			tier: body.tier === "low" || body.tier === "high" ? body.tier : "mid",
			priority: typeof body.priority === "number" ? body.priority : undefined,
			startPolicy:
				body.start_policy === "on_request" || body.start_policy === "captain_held"
					? body.start_policy
					: "when_ready",
			overrideSeat: typeof body.override_seat === "string" ? body.override_seat : undefined,
		});
		ctx.sendJson(res, 201, { task });
		return true;
	}

	const taskLinkMatch = /^\/api\/tasks\/([^/]+)\/links$/.exec(path);
	if (method === "POST" && taskLinkMatch) {
		const fromTaskId = decodeURIComponent(taskLinkMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const link = await getTaskGraph().addLink({
			fromTaskId,
			toTaskId: String(body.to_task_id ?? ""),
			linkType:
				body.link_type === "replaced_by" ||
				body.link_type === "discovered_from" ||
				body.link_type === "related"
					? body.link_type
					: "blocks",
			needsMoment: body.needs_moment === "approved" ? "approved" : "done",
			why: typeof body.why === "string" ? body.why : undefined,
		});
		ctx.sendJson(res, 201, { link });
		return true;
	}

	const taskReplaceMatch = /^\/api\/tasks\/([^/]+)\/replace$/.exec(path);
	if (method === "POST" && taskReplaceMatch) {
		const oldTaskId = decodeURIComponent(taskReplaceMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const result = await getTaskGraph().replaceTask(oldTaskId, String(body.new_task_id ?? ""));
		ctx.sendJson(res, 200, result);
		return true;
	}

	const taskStatusMatch = /^\/api\/tasks\/([^/]+)\/status$/.exec(path);
	if (method === "POST" && taskStatusMatch) {
		const taskId = decodeURIComponent(taskStatusMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const status = String(body.status ?? "open") as "open" | "running" | "approved" | "done" | "failed" | "dropped";
		const updated = await getTaskGraph().setTaskStatus(taskId, status, {
			branch: typeof body.branch === "string" ? body.branch : undefined,
			candidateCommit: typeof body.candidate_commit === "string" ? body.candidate_commit : undefined,
		});
		if (status === "done" || status === "dropped") {
			await getPreferences().retireForClosedTask(taskId).catch(() => {});
		}
		ctx.sendJson(res, updated ? 200 : 404, { task: updated });
		return true;
	}

	return false;
}
