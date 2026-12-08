import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type pg from "pg";
import type { PulseClient } from "./pulse.ts";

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

function renderDashboardHtml(health: CodeHealthReport): string {
	const badgeClass = health.driftBadge.level === "yellow" ? "#eab308" : "#22c55e";
	const points = health.points
		.map((p, i) => `${i * 40 + 10},${100 - Math.min(90, p.p90_cognitive * 3)}`)
		.join(" ");
	return `<!doctype html>
<html><head><meta charset="utf-8"><title>Vascular Manager</title></head>
<body>
<h1>Vascular Manager</h1>
<section id="code-health" data-drift="${health.driftBadge.level}">
  <h2>Code Health: ${health.project} <span style="background:${badgeClass}">${health.driftBadge.level}</span></h2>
  <svg width="320" height="110"><polyline fill="none" stroke="#2563eb" stroke-width="2" points="${points}"/></svg>
  <p>${health.driftBadge.reasons.join("; ") || "Within baseline"}</p>
</section>
</body></html>`;
}

export async function startManagerServer(opts: {
	pool: pg.Pool;
	pulse: PulseClient;
	approvals: PasskeyApprovalStore;
	host?: string;
	port?: number;
	stallThresholdMs?: number;
}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
	const schema = opts.pulse.schema;
	const stallMs = opts.stallThresholdMs ?? 300_000;

	async function loadCodeHealth(project: string): Promise<CodeHealthReport> {
		const res = await opts.pool.query<{ ts: string; envelope: Record<string, unknown> }>(
			`SELECT ts::text, envelope FROM "${schema}".events
			 WHERE project = $1 AND kind = 'quality.snapshot'
			 ORDER BY ts ASC LIMIT 60`,
			[project],
		);
		const points: QualitySnapshotPoint[] = res.rows
			.map((row) => {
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
			if (req.method === "GET" && url.pathname === "/") {
				const project = url.searchParams.get("project") ?? "vascular";
				const health = await loadCodeHealth(project);
				const html = renderDashboardHtml(health);
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end(html);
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
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
