import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join, relative } from "node:path";
import type pg from "pg";
import { ArteriesClient } from "./arteries.ts";
import type { ControlPlane } from "./control-plane.ts";
import { discoverInstalledEditors, launchEditor, loadWorktreeGitDiff } from "./editors.ts";
import { buildLabOverview, exportTaskSnapshotsJsonl } from "./evals.ts";
import { computeLiveOperationsMetrics, pollCodexBarQuotas } from "./metrics.ts";
import type { PulseClient } from "./pulse.ts";
import type { WormCheckpointerHandle } from "./pulse-worm.ts";
import { buildPerfettoChromeTrace, classifySpanCategory, computeSpanDepths } from "./tracer.ts";

export interface ExtendedApiContext {
	pool: pg.Pool;
	pulse: PulseClient;
	controlPlane?: ControlPlane;
	wormCheckpointer?: WormCheckpointerHandle;
	defaultWorkdir: string;
	readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
	sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

const INDEXABLE_EXTS = new Set([".rs", ".ts", ".tsx", ".js", ".py", ".md", ".toml", ".sql"]);
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", ".venv", "__pycache__"]);

function collectLightweightRepoChunks(
	project: string,
	repoPath: string,
	maxFiles = 80,
): { chunkId: string; project: string; sourceKind: "code" | "doc"; path: string; symbol: string | null; content: string }[] {
	if (!existsSync(repoPath)) return [];
	const out: { chunkId: string; project: string; sourceKind: "code" | "doc"; path: string; symbol: string | null; content: string }[] = [];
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
			const dotIdx = name.lastIndexOf(".");
			const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
			if (!INDEXABLE_EXTS.has(ext) || st.size > 128_000) continue;
			try {
				const content = readFileSync(full, "utf8").slice(0, 6000);
				const rel = relative(repoPath, full);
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

	if (method === "GET" && path === "/api/editors") {
		ctx.sendJson(res, 200, { editors: discoverInstalledEditors() });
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
		const repoPath = String(body.repo_path ?? body.path ?? "").trim();
		if (!repoPath) {
			ctx.sendJson(res, 400, { error: "repo_path is required" });
			return true;
		}
		const name =
			typeof body.name === "string" && body.name.trim()
				? body.name.trim()
				: basename(repoPath.replace(/\/+$/, "").replace(/\.git$/, "")) || "project";
		const defaultBranch = typeof body.default_branch === "string" && body.default_branch.trim() ? body.default_branch.trim() : "main";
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
			payload: { repo_path: repoPath, indexed_chunks: chunks.length, arteries_indexed: arteriesIndexed },
		});
		ctx.sendJson(res, 201, { project: row, indexed_chunks: chunks.length, arteries_indexed: arteriesIndexed });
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

	return handleRunExtendedRoutes(req, res, path, ctx);
}

async function handleRunExtendedRoutes(
	req: IncomingMessage,
	res: ServerResponse,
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

	const edOpenMatch = /^\/api\/runs\/([^/]+)\/editor\/open$/.exec(path);
	if (method === "POST" && edOpenMatch) {
		const runId = decodeURIComponent(edOpenMatch[1]!);
		const body = await ctx.readJsonBody(req);
		const run = await ctx.pulse.getRun(runId);
		const project = run?.project ?? (typeof body.project === "string" ? body.project : "vascular");
		const worktree =
			typeof body.worktree === "string" && existsSync(body.worktree)
				? body.worktree
				: resolveRunWorktree(run?.manifest ?? {}, ctx.defaultWorkdir);
		const editorId = String(body.editor_id ?? "codium");
		const owner = `editor:${editorId}`;
		const files = Array.isArray(body.files)
			? (body.files as string[])
			: detectChangedFiles(worktree);

		const launch = launchEditor({
			editorId,
			worktreePath: worktree,
			targetFile: typeof body.target_file === "string" ? body.target_file : undefined,
			customCommand: typeof body.custom_command === "string" ? body.custom_command : undefined,
		});
		if (!launch.ok) {
			ctx.sendJson(res, 400, launch);
			return true;
		}

		await ctx.pulse.acquireWriterLock(runId, owner).catch(() => {});
		const lease = await ctx.pulse.acquireFileLease({ project, runId, owner, mode: "editor", files });
		await ctx.pulse.updateTaskSnapshotOutcome(runId, { riskLabel: "high" }).catch(() => {});
		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "editor.opened",
			project,
			run_id: runId,
			payload: { editor_id: launch.editorId, label: launch.label, worktree, pid: launch.pid, leased_files: lease.files },
		});
		ctx.sendJson(res, 200, { ...launch, lease });
		return true;
	}

	const edReturnMatch = /^\/api\/runs\/([^/]+)\/editor\/return$/.exec(path);
	if (method === "POST" && edReturnMatch) {
		const runId = decodeURIComponent(edReturnMatch[1]!);
		const run = await ctx.pulse.getRun(runId);
		const project = run?.project ?? "vascular";
		const worktree = resolveRunWorktree(run?.manifest ?? {}, ctx.defaultWorkdir);
		if (run?.writer_owner) await ctx.pulse.releaseWriterLock(runId, run.writer_owner).catch(() => {});
		const released = await ctx.pulse.releaseFileLease(runId);
		const changed = detectChangedFiles(worktree);
		await ctx.pulse.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: "editor.returned",
			project,
			run_id: runId,
			payload: { worktree, released_leases: released, changed_files: changed },
		});
		ctx.sendJson(res, 200, { ok: true, run_id: runId, released_leases: released, changed_files: changed });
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

	return false;
}
