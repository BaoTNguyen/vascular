import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fingerprintToolResult } from "./session.ts";
import type { ChiefToolRegistry, ToolContext } from "./tools.ts";

const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY_BYTES = 256 * 1024;

export interface ChiefMcpCallHook {
	onToolCall?: (callId: string, name: string, args: unknown) => void;
	onToolResult?: (info: {
		callId: string;
		name: string;
		ok: boolean;
		fingerprint: string;
		summary: string;
	}) => void;
}

export interface ChiefMcpServerHandle {
	url: string;
	/** Token of the default thread. */
	token: string;
	/** Each thread has its own token, so a call is always answered for the project of the chat that made it. */
	tokenFor(threadId: string): string;
	setActiveContext(ctx: ToolContext, hook?: ChiefMcpCallHook): void;
	close(): Promise<void>;
}

function tokenMatches(actual: string, expected: string): boolean {
	const a = Buffer.from(actual, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Loopback Streamable HTTP MCP server exposing ChiefToolRegistry to CLI adapters
 * (`claude -p --mcp-config`, `codex exec`, etc.) with a per-boot, per-thread 256-bit bearer token.
 */
export async function startChiefMcpServer(
	registry: ChiefToolRegistry,
): Promise<ChiefMcpServerHandle> {
	const threads = new Map<string, { token: string; ctx?: ToolContext; hook?: ChiefMcpCallHook }>();
	const threadOf = (threadId: string) => {
		let thread = threads.get(threadId);
		if (!thread) {
			thread = { token: randomBytes(32).toString("hex") };
			threads.set(threadId, thread);
		}
		return thread;
	};
	let callSeq = 0;

	const send = (res: ServerResponse, status: number, body?: unknown) => {
		const raw = body === undefined ? "" : JSON.stringify(body);
		res.writeHead(status, {
			"content-type": "application/json",
			"content-length": Buffer.byteLength(raw),
		});
		res.end(raw);
	};

	const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		try {
			const origin = req.headers.origin;
			if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
				return send(res, 403, { error: "forbidden origin" });
			}
			const auth = String(req.headers.authorization ?? "");
			const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
			const thread = [...threads.values()].find((t) => tokenMatches(bearer, t.token));
			if (!thread) {
				return send(res, 401, { error: "unauthorized" });
			}
			if (req.method !== "POST") {
				return send(res, 405, { error: "use POST" });
			}

			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of req) {
				size += (chunk as Buffer).length;
				if (size > MAX_BODY_BYTES) {
					res.setHeader("connection", "close");
					return send(res, 413, { error: "request too large" });
				}
				chunks.push(chunk as Buffer);
			}

			let message: unknown;
			try {
				message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				return send(res, 400, {
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "invalid JSON" },
				});
			}

			const msg = (
				message !== null && typeof message === "object" && !Array.isArray(message) ? message : {}
			) as {
				id?: string | number;
				method?: unknown;
				params?: Record<string, unknown>;
			};
			const reply = (body: Record<string, unknown>) => ({
				jsonrpc: "2.0",
				id: msg.id ?? null,
				...body,
			});

			if (typeof msg.method !== "string") {
				return send(res, 200, reply({ error: { code: -32600, message: "invalid request" } }));
			}
			// Notifications have no id and receive 202.
			if (msg.id === undefined || msg.id === null) {
				return send(res, 202);
			}

			if (msg.method === "ping") {
				return send(res, 200, reply({ result: {} }));
			}
			if (msg.method === "initialize") {
				const asked = String(msg.params?.protocolVersion ?? "");
				return send(
					res,
					200,
					reply({
						result: {
							protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
							capabilities: { tools: {} },
							serverInfo: { name: "vascular-chief", version: "1.0.0" },
						},
					}),
				);
			}
			if (msg.method === "tools/list") {
				return send(res, 200, reply({ result: { tools: registry.descriptors() } }));
			}
			if (msg.method !== "tools/call") {
				return send(
					res,
					200,
					reply({ error: { code: -32601, message: `unknown method: ${msg.method}` } }),
				);
			}

			const toolName = String(msg.params?.name ?? "");
			const rawArgs = msg.params?.arguments ?? {};
			const callId = `mcp-${++callSeq}`;
			const { ctx, hook } = thread;
			if (!ctx) return send(res, 200, reply({ error: { code: -32600, message: "no turn has started" } }));
			hook?.onToolCall?.(callId, toolName, rawArgs);

			const result = await registry.execute(toolName, rawArgs, ctx);
			const text = result.ok
				? JSON.stringify(result.data ?? { ok: true })
				: `REFUSED: ${result.refusal ?? "action not allowed"}`;
			const fp = fingerprintToolResult(toolName, rawArgs, result.ok);
			hook?.onToolResult?.({
				callId,
				name: toolName,
				ok: result.ok,
				fingerprint: fp,
				summary: text.slice(0, 200),
			});

			return send(
				res,
				200,
				reply({
					result: {
						content: [{ type: "text", text }],
						...(result.ok ? {} : { isError: true }),
					},
				}),
			);
		} catch (err) {
			send(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("failed to bind Chief MCP server");

	return {
		url: `http://127.0.0.1:${addr.port}/mcp`,
		token: threadOf("default").token,
		tokenFor: (threadId) => threadOf(threadId).token,
		setActiveContext(ctx, hook) {
			Object.assign(threadOf(ctx.threadId), { ctx, hook });
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			}),
	};
}
