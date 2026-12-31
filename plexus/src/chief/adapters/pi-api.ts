import { randomUUID } from "node:crypto";
import type pg from "pg";
import { assertSchemaName } from "../../pulse.ts";
import {
	fingerprintToolResult,
	type ModelSession,
	type SessionEvent,
	type SessionFactory,
	type SessionResume,
	type SessionSpec,
	type ThinkingLevel,
} from "../session.ts";

interface OpenAiChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
	tool_call_id?: string;
	tool_calls?: Array<{
		id: string;
		type: "function";
		function: { name: string; arguments: string };
	}>;
}

export interface PiApiFactoryOptions {
	pool: pg.Pool;
	schema: string;
	/** Compact older transcript messages once estimated context exceeds this token budget. */
	compactionThresholdTokens?: number;
	fetchImpl?: typeof fetch;
}

function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Provider-agnostic HTTP/OpenAI-compatible session backed by Postgres (`chief_pi_messages`).
 * Covers `local` (vLLM / SGLang / llama-swap) and any direct API endpoint (OpenAI, OpenRouter,
 * Gemini OpenAI-compat, etc.) with real mid-turn steering, native tool calls, and compaction.
 */
class PiApiSession implements ModelSession {
	readonly backend = "pi-api" as const;
	readonly #spec: SessionSpec;
	readonly #pool: pg.Pool;
	readonly #schema: string;
	readonly #compactionThreshold: number;
	readonly #fetch: typeof fetch;
	readonly #listeners = new Set<(ev: SessionEvent) => void>();
	readonly #sessionId: string;
	#streaming = false;
	#abortCtrl: AbortController | null = null;
	#queuedSteers: Array<{ text: string; orderId: string }> = [];
	#disposed = false;

	constructor(spec: SessionSpec, opts: PiApiFactoryOptions) {
		this.#spec = spec;
		this.#pool = opts.pool;
		this.#schema = assertSchemaName(opts.schema);
		this.#compactionThreshold = opts.compactionThresholdTokens ?? 160_000;
		this.#fetch = opts.fetchImpl ?? fetch;
		this.#sessionId =
			spec.resume?.backend === "pi-api" && spec.resume.sessionId
				? spec.resume.sessionId
				: randomUUID();
	}

	resume(): SessionResume {
		return { backend: "pi-api", sessionId: this.#sessionId };
	}

	isStreaming(): boolean {
		return this.#streaming;
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	setThinkingLevel(_level: ThinkingLevel): void {
		// Mapped per-provider if needed; OpenAI-compatible local models ignore reasoning_effort.
	}

	async steer(text: string, orderId: string): Promise<void> {
		if (!this.#streaming) {
			await this.prompt(text, orderId);
			return;
		}
		this.#queuedSteers.push({ text, orderId });
	}

	async abort(reason: string): Promise<void> {
		this.#abortCtrl?.abort(new Error(reason));
		this.#emit({ type: "turn_closed", error: reason });
	}

	dispose(): void {
		this.#disposed = true;
		this.#abortCtrl?.abort(new Error("disposed"));
	}

	#emit(ev: SessionEvent): void {
		for (const fn of this.#listeners) {
			try {
				fn(ev);
			} catch {
				// Isolate listener failures.
			}
		}
	}

	async #loadHistory(): Promise<{ messages: OpenAiChatMessage[]; nextSeq: number; totalTokens: number }> {
		const res = await this.#pool.query<{
			seq: number;
			role: string;
			content_json: OpenAiChatMessage;
			token_estimate: number;
		}>(
			`SELECT seq, role, content_json, token_estimate
			 FROM "${this.#schema}".chief_pi_messages
			 WHERE session_id = $1 AND compacted = FALSE
			 ORDER BY seq ASC`,
			[this.#sessionId],
		);
		let maxSeq = 0;
		let totalTokens = 0;
		const messages: OpenAiChatMessage[] = [{ role: "system", content: this.#spec.systemPrompt }];
		for (const row of res.rows) {
			maxSeq = Math.max(maxSeq, row.seq);
			totalTokens += row.token_estimate;
			if (row.role === "summary") {
				messages.push({
					role: "system",
					content: `Prior conversation summary:\n${String(row.content_json.content ?? "")}`,
				});
			} else {
				messages.push(row.content_json);
			}
		}
		return { messages, nextSeq: maxSeq + 1, totalTokens };
	}

	async #appendMessage(seq: number, role: "user" | "assistant" | "tool" | "summary", msg: OpenAiChatMessage): Promise<void> {
		const tokens = estimateTokens(JSON.stringify(msg));
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".chief_pi_messages (session_id, seq, role, content_json, token_estimate)
			 VALUES ($1, $2, $3, $4::jsonb, $5)`,
			[this.#sessionId, seq, role, JSON.stringify(msg), tokens],
		);
	}

	async #maybeCompact(totalTokens: number, nextSeq: number): Promise<number> {
		if (totalTokens < this.#compactionThreshold) return nextSeq;
		const old = await this.#pool.query<{ id: number; role: string; content_json: OpenAiChatMessage }>(
			`SELECT id::int, role, content_json
			 FROM "${this.#schema}".chief_pi_messages
			 WHERE session_id = $1 AND compacted = FALSE
			 ORDER BY seq ASC`,
			[this.#sessionId],
		);
		if (old.rows.length <= 6) return nextSeq;
		const toFold = old.rows.slice(0, old.rows.length - 4);
		const summaryLines = toFold.map((r) => {
			const c = String(r.content_json.content ?? "").replace(/\s+/g, " ").slice(0, 220);
			return `- [${r.role}] ${c}`;
		});
		const summaryText = summaryLines.join("\n").slice(0, 4000);
		const ids = toFold.map((r) => r.id);
		await this.#pool.query(
			`UPDATE "${this.#schema}".chief_pi_messages SET compacted = TRUE WHERE id = ANY($1::bigint[])`,
			[ids],
		);
		await this.#appendMessage(nextSeq, "summary", { role: "system", content: summaryText });
		this.#emit({ type: "context_compacted", newTokens: estimateTokens(summaryText) });
		return nextSeq + 1;
	}

	async prompt(text: string, orderId: string): Promise<void> {
		if (this.#disposed) throw new Error("PiApiSession disposed");
		this.#streaming = true;
		this.#abortCtrl = new AbortController();

		const endpoint = (
			this.#spec.target.endpoint ??
			process.env.VASCULAR_LOCAL_LLM_URL ??
			"http://127.0.0.1:8001/v1"
		).replace(/\/$/, "");
		const apiKey =
			process.env.VASCULAR_CHIEF_API_KEY ??
			process.env.OPENAI_API_KEY ??
			process.env.GEMINI_API_KEY ??
			"";

		const toolsPayload = this.#spec.tools.map((t) => ({
			type: "function",
			function: {
				name: t.name,
				description: t.description,
				parameters: t.inputSchema,
			},
		}));

		try {
			const loaded = await this.#loadHistory();
			let nextSeq = await this.#maybeCompact(loaded.totalTokens, loaded.nextSeq);
			const refreshed = nextSeq !== loaded.nextSeq ? await this.#loadHistory() : loaded;
			const messages = refreshed.messages;

			const userMsg: OpenAiChatMessage = { role: "user", content: text };
			messages.push(userMsg);
			await this.#appendMessage(nextSeq++, "user", userMsg);

			let finalText = "";
			let totalUsageTokens = 0;

			for (let step = 0; step < this.#spec.bounds.maxModelTurns; step++) {
				// Inject any mid-turn steers before the next model request.
				while (this.#queuedSteers.length > 0) {
					const s = this.#queuedSteers.shift()!;
					const steerMsg: OpenAiChatMessage = { role: "user", content: s.text };
					messages.push(steerMsg);
					await this.#appendMessage(nextSeq++, "user", steerMsg);
					this.#emit({ type: "input_read", orderId: s.orderId });
				}

				this.#emit({ type: "request_started" });
				const headers: Record<string, string> = { "content-type": "application/json" };
				if (apiKey) headers.authorization = `Bearer ${apiKey}`;

				const res = await this.#fetch(`${endpoint}/chat/completions`, {
					method: "POST",
					headers,
					signal: this.#abortCtrl.signal,
					body: JSON.stringify({
						model: this.#spec.target.model,
						max_tokens: this.#spec.bounds.maxOutputTokens,
						temperature: 0.2,
						messages,
						...(toolsPayload.length > 0 ? { tools: toolsPayload } : {}),
					}),
				});

				if (!res.ok) {
					const errText = await res.text().catch(() => "");
					throw new Error(`pi-api HTTP ${res.status}: ${errText.slice(0, 300)}`);
				}

				if (step === 0) {
					this.#emit({ type: "input_read", orderId });
					this.#emit({
						type: "model_served",
						provider: this.#spec.target.provider,
						model: this.#spec.target.model,
					});
				}

				const data = (await res.json()) as {
					choices?: Array<{ message?: OpenAiChatMessage }>;
					usage?: { total_tokens?: number };
				};
				totalUsageTokens += Number(data.usage?.total_tokens ?? 0);
				const msg = data.choices?.[0]?.message;
				if (!msg) throw new Error("pi-api returned empty choices");

				messages.push(msg);
				await this.#appendMessage(nextSeq++, "assistant", msg);

				if (typeof msg.content === "string" && msg.content.trim()) {
					finalText = msg.content;
					this.#emit({ type: "text_delta", text: msg.content });
				}

				const toolCalls = msg.tool_calls ?? [];
				if (toolCalls.length === 0) {
					break;
				}

				for (const tc of toolCalls) {
					const name = tc.function.name;
					let parsedArgs: unknown = {};
					try {
						parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
					} catch {
						parsedArgs = {};
					}
					this.#emit({ type: "tool_call", callId: tc.id, name, args: parsedArgs });
					const out = this.#spec.executeTool
						? await this.#spec.executeTool(name, parsedArgs)
						: { ok: false, text: "No tool executor bound" };
					const fp = fingerprintToolResult(name, parsedArgs, out.ok);
					this.#emit({
						type: "tool_result",
						callId: tc.id,
						name,
						ok: out.ok,
						fingerprint: fp,
						summary: out.text.slice(0, 200),
					});
					const toolMsg: OpenAiChatMessage = {
						role: "tool",
						tool_call_id: tc.id,
						content: out.text,
					};
					messages.push(toolMsg);
					await this.#appendMessage(nextSeq++, "tool", toolMsg);
				}
			}

			this.#emit({
				type: "turn_closed",
				text: finalText.trim() || undefined,
				tokensUsed: totalUsageTokens || undefined,
			});
		} catch (err) {
			this.#emit({
				type: "turn_closed",
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			this.#streaming = false;
			this.#abortCtrl = null;
		}
	}
}

export function createPiApiSessionFactory(opts: PiApiFactoryOptions): SessionFactory {
	return {
		backend: "pi-api",
		async open(spec: SessionSpec): Promise<ModelSession> {
			return new PiApiSession(spec, opts);
		},
	};
}
