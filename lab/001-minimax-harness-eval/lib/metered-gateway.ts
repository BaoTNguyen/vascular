import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { ModelRequestUsage } from "./minimax-eval.ts";

export interface GatewayPinnedControls {
	/** Force every proxied chat/messages request onto this exact model checkpoint (Appendix D.2). */
	pinnedModel?: string;
	/** Cap max_tokens / max_completion_tokens identically across arms. */
	maxOutputTokens?: number;
	/** Per-request upstream timeout in ms. */
	upstreamTimeoutMs?: number;
	/** Strip/normalize client reasoning_effort & output_config.effort fields when targeting local servers. */
	normalizeReasoningEffort?: boolean;
}

export interface MeteredRequestRecord {
	ts: string;
	harness: string;
	taskId: string;
	attempt: number;
	role: "coordinator" | "worker" | "solo";
	callKind: "solver" | "judge" | "sim_user";
	protocol: "openai" | "anthropic";
	requestedModel: string;
	servedModel: string;
	statusCode: number;
	latencyMs: number;
	inputTokens: number;
	uncachedInputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	rawTokens: number;
	excludedFromCandidateTotals: boolean;
	error?: string;
}

export interface ParsedRouteContext {
	harness: string;
	taskId: string;
	attempt: number;
	role: "coordinator" | "worker" | "solo";
	callKind: "solver" | "judge" | "sim_user";
	upstreamPath: string;
}

/**
 * Extracts per-arm attribution from either URL path prefix:
 *   /arm/<harness>/task/<taskId>/attempt/<attempt>/role/<role>/v1/chat/completions
 * or HTTP headers (`x-vascular-harness`, `x-vascular-task-id`, `x-vascular-attempt`,
 * `x-vascular-role`, `x-vascular-call-kind`), allowing unmodified third-party CLI harnesses
 * (claude, codex, pi, opencode, minimax-code) to be metered purely via BASE_URL.
 */
export function parseGatewayRouteContext(
	rawUrl: string,
	headers: IncomingMessage["headers"],
): ParsedRouteContext {
	const url = new URL(rawUrl, "http://localhost");
	let pathname = url.pathname;

	let harness = String(headers["x-vascular-harness"] ?? "default");
	let taskId = String(headers["x-vascular-task-id"] ?? "untagged");
	let attempt = Math.max(1, Number(headers["x-vascular-attempt"] ?? 1) || 1);
	let roleRaw = String(headers["x-vascular-role"] ?? "solo");
	let callKindRaw = String(headers["x-vascular-call-kind"] ?? "solver");

	// Optional path prefix: /arm/:harness/task/:taskId/attempt/:attempt/role/:role(/kind/:kind)?/...
	const prefixRe =
		/^\/arm\/([^/]+)\/task\/([^/]+)\/attempt\/(\d+)\/role\/([^/]+)(?:\/kind\/([^/]+))?(\/.*)$/;
	const match = prefixRe.exec(pathname);
	if (match) {
		harness = decodeURIComponent(match[1]!);
		taskId = decodeURIComponent(match[2]!);
		attempt = Math.max(1, Number(match[3]!) || 1);
		roleRaw = decodeURIComponent(match[4]!);
		if (match[5]) callKindRaw = decodeURIComponent(match[5]);
		pathname = match[6]!;
	}

	const role: ParsedRouteContext["role"] =
		roleRaw === "coordinator" || roleRaw === "worker" ? roleRaw : "solo";
	const callKind: ParsedRouteContext["callKind"] =
		callKindRaw === "judge" || callKindRaw === "sim_user" ? callKindRaw : "solver";

	const upstreamPath = `${pathname}${url.search}`;
	return { harness, taskId, attempt, role, callKind, upstreamPath };
}

export interface ExtractedUsage {
	protocol: "openai" | "anthropic";
	servedModel: string;
	inputTokens: number;
	uncachedInputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
}

/**
 * Extracts exact token and prefix-cache usage from both OpenAI/llama.cpp and Anthropic responses.
 */
export function extractProviderUsage(
	body: Record<string, unknown>,
	fallbackModel: string,
): ExtractedUsage {
	const servedModel = typeof body.model === "string" && body.model ? body.model : fallbackModel;
	const usage = (body.usage ?? {}) as Record<string, unknown>;
	const timings = (body.timings ?? {}) as Record<string, unknown>;

	// Anthropic Messages API shape: input_tokens (uncached), cache_read_input_tokens, cache_creation_input_tokens, output_tokens
	if (
		typeof usage.input_tokens === "number" ||
		typeof usage.cache_read_input_tokens === "number" ||
		typeof usage.cache_creation_input_tokens === "number"
	) {
		const uncached = Math.max(0, Number(usage.input_tokens ?? 0));
		const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens ?? 0));
		const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens ?? 0));
		const output = Math.max(0, Number(usage.output_tokens ?? 0));
		const totalInput = uncached + cacheRead + cacheWrite;
		return {
			protocol: "anthropic",
			servedModel,
			inputTokens: totalInput,
			uncachedInputTokens: uncached + cacheWrite,
			cacheReadTokens: cacheRead,
			cacheWriteTokens: cacheWrite,
			outputTokens: output,
		};
	}

	// OpenAI / llama.cpp Chat Completions & Responses API shape
	const promptTokens = Math.max(0, Number(usage.prompt_tokens ?? 0));
	const completionTokens = Math.max(0, Number(usage.completion_tokens ?? 0));
	const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
	const rawCacheRead =
		typeof details.cached_tokens === "number"
			? details.cached_tokens
			: typeof timings.cache_n === "number"
				? timings.cache_n
				: 0;
	const cacheRead = Math.max(0, Math.min(promptTokens, Math.round(rawCacheRead)));
	const uncached = Math.max(0, promptTokens - cacheRead);

	return {
		protocol: "openai",
		servedModel,
		inputTokens: promptTokens,
		uncachedInputTokens: uncached,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: 0,
		outputTokens: completionTokens,
	};
}

/**
 * Extracts token and prefix-cache usage from SSE streaming responses
 * (Anthropic `message_start`/`message_delta`, OpenAI `chat.completion.chunk` + `timings`,
 * and OpenAI Responses API `response.completed`).
 */
export function extractSseProviderUsage(
	sseText: string,
	fallbackModel: string,
	isAnthropicPath: boolean,
): ExtractedUsage {
	let protocol: "openai" | "anthropic" = isAnthropicPath ? "anthropic" : "openai";
	let servedModel = fallbackModel;
	let uncached = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let sawAnthropicUsage = false;

	for (const rawLine of sseText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("data:")) continue;
		const data = line.slice(5).trim();
		if (!data || data === "[DONE]") continue;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(data) as Record<string, unknown>;
		} catch {
			continue;
		}

		// Anthropic message_start carries input/cache usage; message_delta carries final output_tokens
		if (obj.type === "message_start" && obj.message && typeof obj.message === "object") {
			protocol = "anthropic";
			const msg = obj.message as Record<string, unknown>;
			if (typeof msg.model === "string" && msg.model) servedModel = msg.model;
			if (msg.usage && typeof msg.usage === "object") {
				const ex = extractProviderUsage({ model: servedModel, usage: msg.usage }, servedModel);
				inputTokens = ex.inputTokens;
				uncached = ex.uncachedInputTokens;
				cacheRead = ex.cacheReadTokens;
				cacheWrite = ex.cacheWriteTokens;
				outputTokens = Math.max(outputTokens, ex.outputTokens);
				sawAnthropicUsage = true;
			}
			continue;
		}
		if (obj.type === "message_delta" && obj.usage && typeof obj.usage === "object") {
			protocol = "anthropic";
			const u = obj.usage as Record<string, unknown>;
			if (typeof u.output_tokens === "number") outputTokens = Math.max(outputTokens, u.output_tokens);
			if (typeof u.input_tokens === "number" && !sawAnthropicUsage) {
				const ex = extractProviderUsage({ model: servedModel, usage: u }, servedModel);
				inputTokens = ex.inputTokens;
				uncached = ex.uncachedInputTokens;
				cacheRead = ex.cacheReadTokens;
				cacheWrite = ex.cacheWriteTokens;
			}
			continue;
		}

		// OpenAI Responses API `response.completed`
		if (obj.type === "response.completed" && obj.response && typeof obj.response === "object") {
			const resp = obj.response as Record<string, unknown>;
			if (typeof resp.model === "string" && resp.model) servedModel = resp.model;
			const u = (resp.usage ?? {}) as Record<string, unknown>;
			const inTok = Math.max(0, Number(u.input_tokens ?? u.prompt_tokens ?? 0));
			const outTok = Math.max(0, Number(u.output_tokens ?? u.completion_tokens ?? 0));
			const det = (u.input_tokens_details ?? u.prompt_tokens_details ?? {}) as Record<string, unknown>;
			const cached = Math.max(0, Math.min(inTok, Number(det.cached_tokens ?? 0)));
			inputTokens = inTok;
			cacheRead = cached;
			uncached = inTok - cached;
			outputTokens = outTok;
			continue;
		}

		// OpenAI / llama.cpp chat.completion.chunk with usage/timings
		if (typeof obj.model === "string" && obj.model) servedModel = obj.model;
		if (obj.usage || obj.timings) {
			const ex = extractProviderUsage(obj, servedModel);
			if (ex.inputTokens > 0 || ex.outputTokens > 0) {
				protocol = ex.protocol;
				servedModel = ex.servedModel;
				inputTokens = Math.max(inputTokens, ex.inputTokens);
				cacheRead = Math.max(cacheRead, ex.cacheReadTokens);
				cacheWrite = Math.max(cacheWrite, ex.cacheWriteTokens);
				uncached = Math.max(0, inputTokens - cacheRead);
				outputTokens = Math.max(outputTokens, ex.outputTokens);
			}
		}
	}

	return {
		protocol,
		servedModel,
		inputTokens,
		uncachedInputTokens: uncached,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
		outputTokens,
	};
}

export interface MeteredGatewayOptions {
	/** Upstream OpenAI/Anthropic-compatible base URL (e.g. http://127.0.0.1:8001 or LiteLLM). */
	upstreamBaseUrl: string;
	/** Optional API key forwarded upstream if client did not provide one. */
	upstreamApiKey?: string;
	/** Host/port to bind (port 0 for ephemeral). */
	host?: string;
	port?: number;
	/** Optional append-only JSONL ledger path for every metered request. */
	ledgerPath?: string;
	/** Pinned model/output/timeout controls enforced uniformly across all arms (Appendix D.2). */
	controls?: GatewayPinnedControls;
}

export interface MeteredGatewayHandle {
	server: Server;
	baseUrl: string;
	/** Build a per-arm/task base URL that auto-tags unmodified CLI harnesses. */
	armBaseUrl: (params: {
		harness: string;
		taskId: string;
		attempt?: number;
		role?: "coordinator" | "worker" | "solo";
		callKind?: "solver" | "judge" | "sim_user";
		suffix?: string;
	}) => string;
	/** Returns all metered records recorded by this gateway instance. */
	getRecords: () => MeteredRequestRecord[];
	/** Returns candidate solver ModelRequestUsage rows for a specific harness+task (excluding judge/sim_user). */
	getCandidateUsage: (filter?: { harness?: string; taskId?: string }) => ModelRequestUsage[];
	/** Clear in-memory records (JSONL file on disk remains append-only). */
	resetMemory: () => void;
	close: () => Promise<void>;
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

/**
 * Starts the single Metered Model Gateway (Section 2 & Appendix D.2 control):
 * routes every harness (Vascular, claude, codex, pi, opencode, minimax-code) through one
 * transparent metering proxy with pinned controls and append-only token/cache logging.
 */
export async function startMeteredGateway(
	opts: MeteredGatewayOptions,
): Promise<MeteredGatewayHandle> {
	const upstreamBase = opts.upstreamBaseUrl.replace(/\/+$/, "");
	const records: MeteredRequestRecord[] = [];
	if (opts.ledgerPath) {
		mkdirSync(dirname(opts.ledgerPath), { recursive: true });
	}

	const appendRecord = (rec: MeteredRequestRecord) => {
		records.push(rec);
		if (opts.ledgerPath) {
			appendFileSync(opts.ledgerPath, `${JSON.stringify(rec)}\n`, "utf8");
		}
	};

	const server = createServer(async (req, res) => {
		const t0 = performance.now();
		const method = req.method ?? "GET";
		const urlObj = new URL(req.url ?? "/", "http://localhost");

		// Gateway self-inspection endpoint for live telemetry / auditing
		if (method === "GET" && urlObj.pathname === "/_gateway/ledger") {
			const payload = JSON.stringify({
				upstreamBase,
				controls: opts.controls ?? {},
				recordCount: records.length,
				records,
			});
			res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
			res.end(payload);
			return;
		}

		const ctx = parseGatewayRouteContext(req.url ?? "/", req.headers);
		const rawReqBody = await readBodyBuffer(req);
		let forwardBody = rawReqBody;
		let requestedModel = opts.controls?.pinnedModel ?? "unknown";
		const isJson = (req.headers["content-type"] ?? "").includes("application/json");
		const isInferencePost =
			method === "POST" &&
			(/\/chat\/completions\b/.test(ctx.upstreamPath) ||
				/\/messages\b/.test(ctx.upstreamPath) ||
				/\/responses\b/.test(ctx.upstreamPath));

		if (isInferencePost && isJson && rawReqBody.length > 0) {
			try {
				const parsed = JSON.parse(rawReqBody.toString("utf8")) as Record<string, unknown>;
				if (typeof parsed.model === "string") requestedModel = parsed.model;
				if (opts.controls?.pinnedModel) {
					parsed.model = opts.controls.pinnedModel;
					requestedModel = opts.controls.pinnedModel;
				}
				if (opts.controls?.maxOutputTokens) {
					const cap = opts.controls.maxOutputTokens;
					if (typeof parsed.max_tokens === "number") {
						parsed.max_tokens = Math.min(parsed.max_tokens, cap);
					} else if (typeof parsed.max_completion_tokens === "number") {
						parsed.max_completion_tokens = Math.min(parsed.max_completion_tokens, cap);
					} else {
						parsed.max_tokens = cap;
					}
				}
				if (opts.controls?.normalizeReasoningEffort) {
					delete parsed.reasoning_effort;
					delete parsed.thinking;
					if (parsed.output_config && typeof parsed.output_config === "object") {
						const oc = { ...(parsed.output_config as Record<string, unknown>) };
						delete oc.effort;
						parsed.output_config = oc;
					}
				}
				if (parsed.stream === true && /\/chat\/completions\b/.test(ctx.upstreamPath)) {
					parsed.stream_options = {
						...((parsed.stream_options as Record<string, unknown> | undefined) ?? {}),
						include_usage: true,
					};
				}
				forwardBody = Buffer.from(JSON.stringify(parsed), "utf8");
			} catch {
				// Forward raw body if not valid JSON.
			}
		}

		const forwardHeaders: Record<string, string> = {};
		for (const [k, v] of Object.entries(req.headers)) {
			if (!v) continue;
			const lk = k.toLowerCase();
			if (
				lk === "host" ||
				lk === "content-length" ||
				lk === "connection" ||
				lk === "accept-encoding" ||
				lk.startsWith("x-vascular-")
			) {
				continue;
			}
			forwardHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
		}
		if (opts.upstreamApiKey && !forwardHeaders.authorization && !forwardHeaders["x-api-key"]) {
			forwardHeaders.authorization = `Bearer ${opts.upstreamApiKey}`;
		}

		const upstreamUrl = `${upstreamBase}${ctx.upstreamPath.startsWith("/") ? "" : "/"}${ctx.upstreamPath}`;
		const controller = new AbortController();
		const timeoutMs = opts.controls?.upstreamTimeoutMs ?? 120_000;
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		try {
			const upstreamRes = await fetch(upstreamUrl, {
				method,
				headers: forwardHeaders,
				body: method === "GET" || method === "HEAD" ? undefined : new Uint8Array(forwardBody),
				signal: controller.signal,
			});
			const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
			const respContentType = upstreamRes.headers.get("content-type") ?? "application/json";

			if (isInferencePost) {
				let extracted: ExtractedUsage = {
					protocol: /\/messages\b/.test(ctx.upstreamPath) ? "anthropic" : "openai",
					servedModel: requestedModel,
					inputTokens: 0,
					uncachedInputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					outputTokens: 0,
				};
				if (respContentType.includes("application/json")) {
					try {
						const parsedResp = JSON.parse(respBuf.toString("utf8")) as Record<string, unknown>;
						extracted = extractProviderUsage(parsedResp, requestedModel);
					} catch {
						// Ignore JSON parse errors on error payloads.
					}
				} else if (respContentType.includes("text/event-stream")) {
					extracted = extractSseProviderUsage(
						respBuf.toString("utf8"),
						requestedModel,
						/\/messages\b/.test(ctx.upstreamPath),
					);
				}
				appendRecord({
					ts: new Date().toISOString(),
					harness: ctx.harness,
					taskId: ctx.taskId,
					attempt: ctx.attempt,
					role: ctx.role,
					callKind: ctx.callKind,
					protocol: extracted.protocol,
					requestedModel,
					servedModel: extracted.servedModel,
					statusCode: upstreamRes.status,
					latencyMs: Math.round(performance.now() - t0),
					inputTokens: extracted.inputTokens,
					uncachedInputTokens: extracted.uncachedInputTokens,
					cacheReadTokens: extracted.cacheReadTokens,
					cacheWriteTokens: extracted.cacheWriteTokens,
					outputTokens: extracted.outputTokens,
					rawTokens: extracted.inputTokens + extracted.outputTokens,
					excludedFromCandidateTotals: ctx.callKind !== "solver",
					...(upstreamRes.ok ? {} : { error: respBuf.toString("utf8").slice(0, 240) }),
				});
			}

			res.writeHead(upstreamRes.status, {
				"content-type": respContentType,
				"content-length": respBuf.length,
			});
			res.end(respBuf);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (isInferencePost) {
				appendRecord({
					ts: new Date().toISOString(),
					harness: ctx.harness,
					taskId: ctx.taskId,
					attempt: ctx.attempt,
					role: ctx.role,
					callKind: ctx.callKind,
					protocol: /\/messages\b/.test(ctx.upstreamPath) ? "anthropic" : "openai",
					requestedModel,
					servedModel: requestedModel,
					statusCode: 502,
					latencyMs: Math.round(performance.now() - t0),
					inputTokens: 0,
					uncachedInputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					outputTokens: 0,
					rawTokens: 0,
					excludedFromCandidateTotals: ctx.callKind !== "solver",
					error: msg,
				});
			}
			const errBody = JSON.stringify({ error: { message: `metered-gateway upstream error: ${msg}` } });
			res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(errBody) });
			res.end(errBody);
		} finally {
			clearTimeout(timer);
		}
	});

	await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("failed to bind metered gateway");
	const baseUrl = `http://${opts.host ?? "127.0.0.1"}:${addr.port}`;

	return {
		server,
		baseUrl,
		armBaseUrl: ({ harness, taskId, attempt = 1, role = "solo", callKind = "solver", suffix = "/v1" }) => {
			const kindSeg = callKind === "solver" ? "" : `/kind/${encodeURIComponent(callKind)}`;
			const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
			return `${baseUrl}/arm/${encodeURIComponent(harness)}/task/${encodeURIComponent(taskId)}/attempt/${attempt}/role/${encodeURIComponent(role)}${kindSeg}${cleanSuffix}`;
		},
		getRecords: () => [...records],
		getCandidateUsage: (filter) =>
			records
				.filter((r) => !r.excludedFromCandidateTotals)
				.filter((r) => (!filter?.harness || r.harness === filter.harness))
				.filter((r) => (!filter?.taskId || r.taskId === filter.taskId))
				.map((r) => ({
					model: r.servedModel,
					role: r.role,
					inputTokens: r.inputTokens,
					cachedInputTokens: r.cacheReadTokens,
					outputTokens: r.outputTokens,
				})),
		resetMemory: () => {
			records.length = 0;
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/**
 * Loads a previously persisted JSONL gateway ledger from disk for offline re-analysis.
 */
export function loadGatewayLedgerJsonl(path: string): MeteredRequestRecord[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l) => JSON.parse(l) as MeteredRequestRecord);
}
