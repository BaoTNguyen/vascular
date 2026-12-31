import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type pg from "pg";
import type { CardService, PreferencesService } from "./cards.ts";
import type { ChiefRunner } from "./chief/runner.ts";
import type { ControlPlane } from "./control-plane.ts";
import { handleExtendedApiRoute } from "./api-extended.ts";
import type { ModelDiscoveryService } from "./model-discovery.ts";
import type { PulseClient } from "./pulse.ts";
import type { WormCheckpointerHandle } from "./pulse-worm.ts";
import type { SelfUpdateService } from "./self-update.ts";
import type { TaskGraphStore } from "./task-graph.ts";

export interface QualitySnapshotPoint {
	ts: string;
	worst_cognitive: number;
	p90_cognitive: number;
	cognitive_per_ksloc: number;
	max_nesting: number;
	worst_log2_npath: number;
	structural_erosion: number;
	dead_functions: number;
	top_outliers: { file: string; name: string; line: number; cognitive: number }[];
}

export interface CodeHealthReport {
	project: string;
	snapshotCount: number;
	points: QualitySnapshotPoint[];
	topWorstFunctions: { file: string; name: string; line: number; cognitive: number }[];
	driftBadge: {
		level: "ok" | "yellow";
		nonBlocking: true;
		reasons: string[];
	};
}

export interface LivenessEntry {
	run_id: string;
	project: string;
	status: string;
	updated_at: string;
	age_ms: number;
	stalled: boolean;
}

/**
 * Computes per-project Code Health trends and soft visual drift flags (yellow, strictly non-blocking)
 * when `p90_cognitive` or `cognitive_per_ksloc` rises across 3+ consecutive lands or >20% over rolling baseline.
 */
export function computeCodeHealth(project: string, points: QualitySnapshotPoint[]): CodeHealthReport {
	const reasons: string[] = [];

	if (points.length >= 4) {
		const tail = points.slice(-4);
		const p90Rising3 =
			tail[1]!.p90_cognitive > tail[0]!.p90_cognitive &&
			tail[2]!.p90_cognitive > tail[1]!.p90_cognitive &&
			tail[3]!.p90_cognitive > tail[2]!.p90_cognitive;
		if (p90Rising3) reasons.push("p90_cognitive rose across 3 consecutive lands");

		const densityRising3 =
			tail[1]!.cognitive_per_ksloc > tail[0]!.cognitive_per_ksloc &&
			tail[2]!.cognitive_per_ksloc > tail[1]!.cognitive_per_ksloc &&
			tail[3]!.cognitive_per_ksloc > tail[2]!.cognitive_per_ksloc;
		if (densityRising3) reasons.push("cognitive_per_ksloc rose across 3 consecutive lands");
	}

	if (points.length >= 2) {
		const latest = points.at(-1)!;
		const prior = points.slice(0, -1);
		const baseP90 = prior.reduce((a, p) => a + p.p90_cognitive, 0) / prior.length;
		const baseDensity = prior.reduce((a, p) => a + p.cognitive_per_ksloc, 0) / prior.length;
		if (baseP90 > 0 && latest.p90_cognitive > baseP90 * 1.2) {
			reasons.push("p90_cognitive exceeded rolling baseline by >20%");
		}
		if (baseDensity > 0 && latest.cognitive_per_ksloc > baseDensity * 1.2) {
			reasons.push("cognitive_per_ksloc exceeded rolling baseline by >20%");
		}
	}

	const topWorstFunctions = points.at(-1)?.top_outliers.slice(0, 5) ?? [];
	return {
		project,
		snapshotCount: points.length,
		points,
		topWorstFunctions,
		driftBadge: {
			level: reasons.length > 0 ? "yellow" : "ok",
			nonBlocking: true,
			reasons,
		},
	};
}

export function computeLiveness(
	runs: { run_id: string; project: string; status: string; updated_at: string }[],
	nowMs = Date.now(),
	stallThresholdMs = 300_000,
): LivenessEntry[] {
	return runs.map((r) => {
		const ageMs = Math.max(0, nowMs - Date.parse(r.updated_at));
		const stalled = r.status === "running" && ageMs > stallThresholdMs;
		return { ...r, age_ms: ageMs, stalled };
	});
}

export class PasskeyApprovalStore {
	readonly #publicKeys = new Map<string, KeyObject>();
	readonly #challenges = new Map<string, string>();
	readonly #approved = new Map<string, { approvedBy: string; approvedAt: string }>();

	registerPasskey(userId: string, publicKey: KeyObject): void {
		this.#publicKeys.set(userId, publicKey);
	}

	issueChallenge(approvalId: string): string {
		const nonce = randomBytes(24).toString("base64url");
		this.#challenges.set(approvalId, nonce);
		return nonce;
	}

	verifyAndApprove(approvalId: string, userId: string, signatureBase64Url: string): boolean {
		const pub = this.#publicKeys.get(userId);
		const challenge = this.#challenges.get(approvalId);
		if (!pub || !challenge) return false;
		const sig = Buffer.from(signatureBase64Url, "base64url");
		const payload = Buffer.from(`${approvalId}:${challenge}`, "utf8");
		const ok = cryptoVerify(null, payload, pub, sig);
		if (!ok) return false;
		this.#challenges.delete(approvalId);
		this.#approved.set(approvalId, { approvedBy: userId, approvedAt: new Date().toISOString() });
		return true;
	}

	getApproval(approvalId: string): { approvedBy: string; approvedAt: string } | null {
		return this.#approved.get(approvalId) ?? null;
	}
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const raw = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(raw) });
	res.end(raw);
}

function escapeHtml(raw: string): string {
	return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderDashboardHtml(health: CodeHealthReport): string {
	const badgeClass = health.driftBadge.level === "yellow" ? "#eab308" : "#22c55e";
	const points = health.points
		.map((p, i) => `${i * 40 + 10},${100 - Math.min(90, p.p90_cognitive * 3)}`)
		.join(" ");
	const proj = escapeHtml(health.project);
	return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vascular Manager</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:1rem auto;padding:0 1rem;background:#0f172a;color:#e2e8f0}
section{background:#1e293b;border-radius:10px;padding:1rem;margin:.75rem 0}button{background:#38bdf8;color:#0f172a;border:0;border-radius:6px;padding:.4rem .75rem;font-weight:600;cursor:pointer}
input{background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:.45rem;width:72%}</style></head>
<body>
<h1>Vascular Manager</h1>
<section id="code-health" data-drift="${health.driftBadge.level}">
  <h2>Code Health: ${proj} <span style="background:${badgeClass};color:#0f172a;padding:2px 8px;border-radius:999px">${health.driftBadge.level}</span></h2>
  <svg width="320" height="110"><polyline fill="none" stroke="#38bdf8" stroke-width="2" points="${points}"/></svg>
  <p>${escapeHtml(health.driftBadge.reasons.join("; ") || "Within baseline")}</p>
</section>
<section id="briefing"><h2>Needs Me &amp; Fleet</h2><pre id="brief-out">Loading live feed...</pre></section>
<section id="chief"><h2>Chief of Staff</h2>
  <form id="chief-form"><input id="chief-in" placeholder="Talk to Chief of Staff (plan ..., briefing)..." /> <button type="submit">Send</button></form>
  <pre id="chief-out"></pre>
</section>
<script>
async function refresh(){const r=await fetch('/api/briefing?project=${encodeURIComponent(health.project)}');if(r.ok)document.getElementById('brief-out').textContent=JSON.stringify(await r.json(),null,2);}
refresh();
const es=new EventSource('/api/events');es.onmessage=()=>refresh();
document.getElementById('chief-form').onsubmit=async(e)=>{e.preventDefault();const inp=document.getElementById('chief-in');const m=inp.value.trim();if(!m)return;inp.value='';
const r=await fetch('/api/chief/message',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message:m,project:'${proj}'})});
document.getElementById('chief-out').textContent=JSON.stringify(await r.json(),null,2);refresh();};
</script>
</body></html>`;
}

async function handleControlPlaneRoute(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	cp: ControlPlane,
	chiefRunner?: ChiefRunner,
): Promise<boolean> {
	const method = req.method ?? "GET";
	const path = url.pathname;
	const threadOf = (threadId: unknown, project: unknown): string =>
		(chiefRunner?.threadFor.bind(chiefRunner) ?? cp.chiefThread.bind(cp))(
			typeof threadId === "string" ? threadId : "default",
			typeof project === "string" ? project : "vascular",
		);

	if (method === "GET" && path === "/api/briefing") {
		const project = url.searchParams.get("project") ?? "vascular";
		sendJson(res, 200, await cp.buildMorningBriefing(project));
		return true;
	}
	if (method === "GET" && path === "/api/goals") {
		sendJson(res, 200, { goals: await cp.listGoals() });
		return true;
	}
	if (method === "POST" && path === "/api/goals") {
		const body = await readJsonBody(req);
		const goal = await cp.createGoal({
			project: String(body.project ?? "vascular"),
			spec: String(body.spec ?? ""),
			decisions: Array.isArray(body.decisions) ? (body.decisions as never) : undefined,
			milestones: Array.isArray(body.milestones) ? (body.milestones as never) : undefined,
			preferredSeatId: typeof body.seat_id === "string" ? body.seat_id : undefined,
			readOnly: body.read_only === true,
			verifyCmd: typeof body.verify_cmd === "string" ? body.verify_cmd : undefined,
			autoApprove: body.auto_approve === true,
		});
		sendJson(res, 201, goal);
		return true;
	}
	const decMatch = /^\/api\/goals\/([^/]+)\/decisions\/([^/]+)$/.exec(path);
	if (method === "POST" && decMatch) {
		const body = await readJsonBody(req);
		const updated = await cp.editGoalDecision(
			decodeURIComponent(decMatch[1]!),
			decodeURIComponent(decMatch[2]!),
			String(body.choice ?? ""),
		);
		sendJson(res, 200, updated);
		return true;
	}
	const appGoalMatch = /^\/api\/goals\/([^/]+)\/approve$/.exec(path);
	if (method === "POST" && appGoalMatch) {
		const body = await readJsonBody(req);
		const approved = await cp.approveGoal(
			decodeURIComponent(appGoalMatch[1]!),
			String(body.approved_by ?? "operator"),
		);
		sendJson(res, 200, approved);
		return true;
	}
	const dispatchGoalMatch = /^\/api\/goals\/([^/]+)\/dispatch$/.exec(path);
	if (method === "POST" && dispatchGoalMatch) {
		const outcome = await cp.dispatchGoal(decodeURIComponent(dispatchGoalMatch[1]!));
		sendJson(res, 200, outcome);
		return true;
	}
	const dismissGoalMatch = /^\/api\/goals\/([^/]+)\/dismiss$/.exec(path);
	if (method === "POST" && dismissGoalMatch) {
		const body = await readJsonBody(req);
		const dismissed = await cp.dismissGoal(
			decodeURIComponent(dismissGoalMatch[1]!),
			typeof body.reason === "string" ? body.reason : undefined,
		);
		sendJson(res, 200, dismissed);
		return true;
	}
	if (method === "GET" && path === "/api/ledger") {
		const project = url.searchParams.get("project") ?? "vascular";
		sendJson(res, 200, await cp.listLedger(project));
		return true;
	}
	const ledgerMatch = /^\/api\/ledger\/(\d+)\/(accept|reject)$/.exec(path);
	if (method === "POST" && ledgerMatch) {
		const id = Number(ledgerMatch[1]);
		if (ledgerMatch[2] === "accept") await cp.acceptLedger(id);
		else await cp.rejectLedger(id);
		sendJson(res, 200, { ok: true, id, action: ledgerMatch[2] });
		return true;
	}
	if (method === "GET" && path === "/api/chief/messages") {
		const threadId = threadOf(url.searchParams.get("thread_id"), url.searchParams.get("project"));
		sendJson(res, 200, { thread_id: threadId, messages: await cp.listChiefMessages(threadId) });
		return true;
	}
	if (method === "GET" && path === "/api/chief/status" && chiefRunner) {
		const threadId = threadOf(url.searchParams.get("thread_id"), url.searchParams.get("project"));
		sendJson(res, 200, await chiefRunner.getThreadStatus(threadId));
		return true;
	}
	if (method === "POST" && path === "/api/chief/interrupt" && chiefRunner) {
		const body = await readJsonBody(req);
		const threadId = threadOf(body.thread_id, body.project);
		const reason = typeof body.reason === "string" ? body.reason : "Interrupted by operator";
		const interrupted = await chiefRunner.interruptThread(threadId, reason);
		sendJson(res, 200, { ok: true, interrupted, thread_id: threadId });
		return true;
	}
	if (method === "POST" && path === "/api/chief/retry" && chiefRunner) {
		const body = await readJsonBody(req);
		const threadId = threadOf(body.thread_id, body.project);
		await chiefRunner.retryThread(threadId);
		sendJson(res, 200, { ok: true, thread_id: threadId });
		return true;
	}
	if (method === "GET" && path === "/api/chief/schedules" && chiefRunner) {
		sendJson(res, 200, { schedules: await chiefRunner.listSchedules() });
		return true;
	}
	const schedMatch = /^\/api\/chief\/schedules\/([^/]+)\/status$/.exec(path);
	if (method === "POST" && schedMatch && chiefRunner) {
		const body = await readJsonBody(req);
		const status = body.status === "active" ? "active" : body.status === "paused" ? "paused" : null;
		if (!status) {
			sendJson(res, 400, { error: 'status must be "active" or "paused"' });
			return true;
		}
		const updated = await chiefRunner.setScheduleStatus(decodeURIComponent(schedMatch[1]!), status);
		if (!updated) {
			sendJson(res, 404, { error: "schedule_not_found" });
			return true;
		}
		sendJson(res, 200, { ok: true, schedule: updated });
		return true;
	}
	if (method === "POST" && path === "/api/chief/message") {
		const body = await readJsonBody(req);
		const message = String(body.message ?? "");
		const threadId = threadOf(body.thread_id, body.project);
		const project = typeof body.project === "string" ? body.project : "vascular";
		if (chiefRunner) {
			const accepted = await chiefRunner.enqueueUserMessage({ message, threadId, project });
			sendJson(res, 202, accepted);
			return true;
		}
		const out = await cp.sendChiefMessage({ message, threadId, project });
		sendJson(res, 200, out);
		return true;
	}
	return handleRunControlRoute(req, res, path, cp);
}

async function handleRunControlRoute(
	req: IncomingMessage,
	res: ServerResponse,
	path: string,
	cp: ControlPlane,
): Promise<boolean> {
	const method = req.method ?? "GET";
	const runAction = /^\/api\/runs\/([^/]+)\/(queue|queue\/resume|queue\/drain|steer|stop|fork|handoff|reflect)$/.exec(
		path,
	);
	if (!runAction) return false;
	const runId = decodeURIComponent(runAction[1]!);
	const action = runAction[2]!;

	if (method === "GET" && action === "queue") {
		sendJson(res, 200, { items: await cp.listQueue(runId) });
		return true;
	}
	if (method !== "POST") return false;
	const body = await readJsonBody(req);

	if (action === "queue") {
		sendJson(res, 201, await cp.enqueueTurn(runId, String(body.message ?? "")));
		return true;
	}
	if (action === "queue/resume") {
		sendJson(res, 200, { resumed: await cp.resumeQueue(runId) });
		return true;
	}
	if (action === "queue/drain") {
		sendJson(res, 200, await cp.drainNextQueuedTurn(runId));
		return true;
	}
	if (action === "steer") {
		sendJson(res, 200, await cp.steerRun(runId, String(body.message ?? "")));
		return true;
	}
	if (action === "stop") {
		sendJson(res, 200, await cp.stopRun(runId, typeof body.reason === "string" ? body.reason : undefined));
		return true;
	}
	if (action === "fork") {
		sendJson(res, 200, await cp.forkRun(runId, typeof body.message === "string" ? body.message : undefined));
		return true;
	}
	if (action === "terminal/open") {
		const opened = await cp.openTaskTerminal(runId, {
			cwd: typeof body.cwd === "string" ? body.cwd : undefined,
			withContextPane: body.with_context_pane === true,
		});
		sendJson(res, 200, opened);
		return true;
	}
	if (action === "terminal/close") {
		sendJson(res, 200, await cp.closeTaskTerminal(runId));
		return true;
	}
	if (action === "terminal/inspect") {
		sendJson(res, 200, await cp.inspectTaskTerminal(runId));
		return true;
	}
	if (action === "handoff") {
		const handoff = await cp.handoffToRex(runId, typeof body.cwd === "string" ? body.cwd : undefined);
		sendJson(res, 200, handoff);
		return true;
	}
	if (action === "return-rex") {
		const returned = await cp.returnFromRex(runId);
		sendJson(res, 200, returned);
		return true;
	}
	if (action === "reflect") {
		sendJson(res, 200, await cp.reflectOnRun(runId));
		return true;
	}
	return false;
}

export async function startManagerServer(opts: {
	pool: pg.Pool;
	pulse: PulseClient;
	approvals: PasskeyApprovalStore;
	controlPlane?: ControlPlane;
	chiefRunner?: ChiefRunner;
	wormCheckpointer?: WormCheckpointerHandle;
	cards?: CardService;
	preferences?: PreferencesService;
	taskGraph?: TaskGraphStore;
	selfUpdate?: SelfUpdateService;
	modelDiscovery?: ModelDiscoveryService;
	defaultWorkdir?: string;
	host?: string;
	port?: number;
	stallThresholdMs?: number;
}): Promise<{
	server: Server;
	url: string;
	broadcastSse: (event: string, data: unknown) => void;
	close: () => Promise<void>;
}> {
	const schema = opts.pulse.schema;
	const stallMs = opts.stallThresholdMs ?? 300_000;
	const sseClients = new Set<ServerResponse>();
	let unsubscribeEvents: (() => Promise<void>) | null = null;

	function broadcastSse(event: string, data: unknown): void {
		const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const client of sseClients) {
			if (!client.writableEnded) client.write(frame);
		}
	}

	async function ensureEventSub(): Promise<void> {
		if (unsubscribeEvents) return;
		unsubscribeEvents = await opts.pulse.subscribeEvents((channel, payload) => {
			broadcastSse(channel, payload);
			if (typeof payload.kind === "string" && payload.kind !== channel) {
				broadcastSse(payload.kind, payload);
			}
			// Orca rule: automatically pause queued follow-ups when a run fails.
			if (
				opts.controlPlane &&
				channel === "heartd_run_done" &&
				typeof payload.run_id === "string" &&
				typeof payload.status === "string" &&
				["failed", "timeout", "killed", "crashed"].includes(payload.status)
			) {
				void opts.controlPlane.pauseQueueOnFailure(payload.run_id, `run ended: ${payload.status}`);
				const { run_id: runId, status } = payload;
				const { chiefRunner } = opts;
				if (chiefRunner) {
					// heartd leaves the project out of some notices. Guessing could tell one project's chat about another's run.
					void opts.pulse
						.getRun(runId)
						.then((run) =>
							run &&
							chiefRunner.enqueueEvent({
								project: run.project,
								kind: "run_event",
								priority: 10,
								dedupeKey: `run_failed:${runId}:${status}`,
								payload: { run_id: runId, status, summary: `Run ${runId} ended with status=${status}` },
							}),
						)
						.catch((err: Error) => {
							console.error(JSON.stringify({ service: "plexus", event: "chief_wake_failed", run_id: runId, error: err.message }));
						});
				}
			}
		});
	}

	const heartbeat = setInterval(() => {
		for (const client of sseClients) {
			if (!client.writableEnded) client.write(": keepalive\n\n");
		}
	}, 15_000);
	heartbeat.unref();

	async function loadCodeHealth(project: string): Promise<CodeHealthReport> {
		const isAll = !project || project === "all";
		const res = await opts.pool.query<{ ts: string; envelope: Record<string, unknown> }>(
			isAll
				? `SELECT ts::text, envelope FROM "${schema}".events
			 WHERE kind = 'quality.snapshot'
			 ORDER BY ts ASC LIMIT 60`
				: `SELECT ts::text, envelope FROM "${schema}".events
			 WHERE project = $1 AND kind = 'quality.snapshot'
			 ORDER BY ts ASC LIMIT 60`,
			isAll ? [] : [project],
		);
		const points: QualitySnapshotPoint[] = res.rows.map((row) => {
			const payload = (row.envelope.payload ?? {}) as Record<string, unknown>;
			const sum = (payload.summary ?? {}) as Record<string, unknown>;
			return {
				ts: row.ts,
				worst_cognitive: Number(sum.worst_cognitive ?? 0),
				p90_cognitive: Number(sum.p90_cognitive ?? 0),
				cognitive_per_ksloc: Number(sum.cognitive_per_ksloc ?? 0),
				max_nesting: Number(sum.max_nesting ?? 0),
				worst_log2_npath: Number(sum.worst_log2_npath ?? 0),
				structural_erosion: Number(sum.structural_erosion ?? 0),
				dead_functions: Number(sum.dead_functions ?? 0),
				top_outliers: Array.isArray(sum.top_outliers)
					? (sum.top_outliers as QualitySnapshotPoint["top_outliers"])
					: [],
			};
		});
		return computeCodeHealth(project, points);
	}

	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? "/", "http://localhost");
			if (req.method === "GET" && url.pathname === "/legacy") {
				const project = url.searchParams.get("project") ?? "vascular";
				const health = await loadCodeHealth(project);
				const html = renderDashboardHtml(health);
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end(html);
				return;
			}
			if (req.method === "GET" && url.pathname === "/") {
				const webIndex = resolve(opts.defaultWorkdir ?? process.cwd(), "web", "dist", "index.html");
				if (existsSync(webIndex)) {
					res.writeHead(200, {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "no-store, no-cache, must-revalidate",
					});
					res.end(readFileSync(webIndex));
					return;
				}
				const project = url.searchParams.get("project") ?? "vascular";
				const health = await loadCodeHealth(project);
				const html = renderDashboardHtml(health);
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end(html);
				return;
			}
			if (req.method === "GET" && url.pathname === "/api/events") {
				await ensureEventSub();
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					connection: "keep-alive",
				});
				res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: new Date().toISOString() })}\n\n`);
				sseClients.add(res);
				req.on("close", () => sseClients.delete(res));
				return;
			}
			if (req.method === "GET" && url.pathname === "/api/runs") {
				sendJson(res, 200, { runs: await opts.pulse.listRuns(50) });
				return;
			}
			if (req.method === "GET" && /^\/api\/runs\/[^/]+$/.test(url.pathname)) {
				const runId = decodeURIComponent(url.pathname.slice("/api/runs/".length));
				const run = await opts.pulse.getRun(runId);
				if (!run) {
					sendJson(res, 404, { error: "not_found" });
					return;
				}
				const [events, verdicts] = await Promise.all([
					opts.pulse.queryEventsByRun(runId),
					opts.pulse.listVerdicts(runId),
				]);
				sendJson(res, 200, { run, events, verdicts });
				return;
			}
			if (req.method === "GET" && url.pathname.startsWith("/api/code-health/")) {
				const project = decodeURIComponent(url.pathname.slice("/api/code-health/".length));
				sendJson(res, 200, await loadCodeHealth(project));
				return;
			}
			if (req.method === "GET" && url.pathname === "/api/liveness") {
				const q = await opts.pool.query<{
					run_id: string;
					project: string;
					status: string;
					updated_at: string;
				}>(
					`SELECT run_id, project, status, updated_at::text FROM "${schema}".runs ORDER BY updated_at DESC LIMIT 50`,
				);
				sendJson(res, 200, { runs: computeLiveness(q.rows, Date.now(), stallMs) });
				return;
			}
			if (req.method === "POST" && url.pathname.startsWith("/api/approvals/") && url.pathname.endsWith("/challenge")) {
				const id = url.pathname.slice("/api/approvals/".length, -"/challenge".length);
				const challenge = opts.approvals.issueChallenge(id);
				sendJson(res, 200, { approval_id: id, challenge });
				return;
			}
			if (req.method === "POST" && url.pathname.startsWith("/api/approvals/") && url.pathname.endsWith("/approve")) {
				const id = url.pathname.slice("/api/approvals/".length, -"/approve".length);
				const body = await readJsonBody(req);
				const ok = opts.approvals.verifyAndApprove(
					id,
					String(body.user_id ?? ""),
					String(body.signature ?? ""),
				);
				if (!ok) {
					sendJson(res, 403, { ok: false, error: "invalid passkey signature" });
					return;
				}
				await opts.pulse.emit({
					ts: new Date().toISOString(),
					source: "manager",
					kind: "approval.granted",
					project: String(body.project ?? "vascular"),
					payload: { approval_id: id, user_id: String(body.user_id ?? "") },
				});
				sendJson(res, 200, { ok: true, approval_id: id });
				return;
			}
			if (
				await handleExtendedApiRoute(req, res, url, {
					pool: opts.pool,
					pulse: opts.pulse,
					controlPlane: opts.controlPlane,
					wormCheckpointer: opts.wormCheckpointer,
					cards: opts.cards,
					onCardAnswered: opts.chiefRunner?.cardAnswered.bind(opts.chiefRunner),
					preferences: opts.preferences,
					taskGraph: opts.taskGraph,
					selfUpdate: opts.selfUpdate,
					modelDiscovery: opts.modelDiscovery,
					defaultWorkdir: opts.defaultWorkdir ?? process.cwd(),
					readJsonBody,
					sendJson,
				})
			) {
				return;
			}
			if (
				opts.controlPlane &&
				(await handleControlPlaneRoute(req, res, url, opts.controlPlane, opts.chiefRunner))
			) {
				return;
			}
			if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
				const webDist = resolve(opts.defaultWorkdir ?? process.cwd(), "web", "dist");
				if (existsSync(webDist)) {
					const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
					const candidate = resolve(webDist, relPath);
					const isAsset = relPath.startsWith("assets/");
					const hasCandidate =
						candidate.startsWith(webDist) && existsSync(candidate) && statSync(candidate).isFile();
					if (isAsset && !hasCandidate) {
						sendJson(res, 404, { error: "asset_not_found" });
						return;
					}
					const target = hasCandidate ? candidate : join(webDist, "index.html");
					if (existsSync(target)) {
						const mimeMap: Record<string, string> = {
							".html": "text/html; charset=utf-8",
							".js": "application/javascript; charset=utf-8",
							".css": "text/css; charset=utf-8",
							".json": "application/json; charset=utf-8",
							".svg": "image/svg+xml",
							".png": "image/png",
							".ico": "image/x-icon",
						};
						res.statusCode = 200;
						res.setHeader("content-type", mimeMap[extname(target)] ?? "application/octet-stream");
						if (extname(target) === ".html") {
							res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
						}
						res.end(readFileSync(target));
						return;
					}
				}
			}
			sendJson(res, 404, { error: "not_found" });
		} catch (err) {
			sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
	});

	await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("failed to bind manager server");
	const baseUrl = `http://${opts.host ?? "127.0.0.1"}:${addr.port}`;
	return {
		server,
		url: baseUrl,
		broadcastSse,
		close: async () => {
			clearInterval(heartbeat);
			for (const client of sseClients) client.end();
			sseClients.clear();
			if (unsubscribeEvents) {
				await unsubscribeEvents().catch(() => {});
				unsubscribeEvents = null;
			}
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
