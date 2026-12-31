import { createHash } from "node:crypto";

export type SessionBackend = "claude-cli" | "pi-api" | "codex-cli";
export type ThinkingLevel = "low" | "medium" | "high";

export type SessionResume =
	| { backend: "claude-cli"; sessionId: string }
	| { backend: "pi-api"; sessionId: string }
	| { backend: "codex-cli"; threadId: string };

export interface ContractStamp {
	version: string;
	promptSha: string;
	toolsSha: string;
	combinedSha: string;
}

export interface SeatTarget {
	seatId: string;
	backend: SessionBackend;
	provider: string;
	model: string;
	endpoint?: string;
	bin?: string;
}

export interface SessionBounds {
	/** Hard wall-clock limit for one uninterrupted model inference (resets at tool boundaries). */
	requestTimeoutMs: number;
	/** Whole-turn wall-clock backstop. */
	turnTimeoutMs: number;
	/** Maximum model round trips in one prompt turn. */
	maxModelTurns: number;
	/** Output token cap per assistant message. */
	maxOutputTokens: number;
	/** Detach threshold for slow tool calls. */
	commandWaitMs: number;
}

export const DEFAULT_SESSION_BOUNDS: SessionBounds = {
	requestTimeoutMs: 300_000,
	turnTimeoutMs: 20 * 60_000,
	maxModelTurns: 40,
	maxOutputTokens: 8_192,
	commandWaitMs: 120_000,
};

export const REPETITION_FAIL_AT = 3;
export const REPETITION_SUCCESS_AT = 10;

export type SessionEvent =
	| { type: "request_started" }
	| { type: "input_read"; orderId: string }
	| { type: "text_delta"; text: string }
	| { type: "tool_call"; callId: string; name: string; args: unknown }
	| {
			type: "tool_result";
			callId: string;
			name: string;
			ok: boolean;
			fingerprint: string;
			summary: string;
	  }
	| { type: "context_compacted"; newTokens: number }
	| { type: "model_served"; provider: string; model: string }
	| { type: "turn_closed"; text?: string; tokensUsed?: number; error?: string };

export interface ModelSession {
	readonly backend: SessionBackend;
	resume(): SessionResume | undefined;
	isStreaming(): boolean;
	subscribe(listener: (event: SessionEvent) => void): () => void;
	prompt(text: string, orderId: string): Promise<void>;
	steer(text: string, orderId: string): Promise<void>;
	setThinkingLevel(level: ThinkingLevel): void;
	abort(reason: string): Promise<void>;
	dispose(): void;
}

export interface ToolSchemaDescriptor {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface SessionSpec {
	threadId: string;
	target: SeatTarget;
	systemPrompt: string;
	contract: ContractStamp;
	resume?: SessionResume;
	tools: ToolSchemaDescriptor[];
	mcpEndpoint?: string;
	mcpToken?: string;
	bounds: SessionBounds;
	thinkingLevel: ThinkingLevel;
	/** Tool executor for in-process backends (e.g. pi-api). CLI backends call over MCP. */
	executeTool?: (name: string, args: unknown) => Promise<{ ok: boolean; text: string }>;
}

export interface SessionFactory {
	readonly backend: SessionBackend;
	open(spec: SessionSpec): Promise<ModelSession>;
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys
		.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
		.join(",")}}`;
}

export function sha256Hex(input: string): string {
	return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computeContractStamp(
	version: string,
	systemPrompt: string,
	tools: ToolSchemaDescriptor[],
): ContractStamp {
	const promptSha = sha256Hex(systemPrompt).slice(0, 16);
	const normalizedTools = [...tools]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
	const toolsSha = sha256Hex(canonicalJson(normalizedTools)).slice(0, 16);
	const combinedSha = sha256Hex(`${version}:${promptSha}:${toolsSha}`).slice(0, 24);
	return { version, promptSha, toolsSha, combinedSha };
}

export function fingerprintToolResult(name: string, args: unknown, ok: boolean): string {
	return sha256Hex(`${name}:${ok ? "1" : "0"}:${canonicalJson(args)}`).slice(0, 16);
}

export interface NeutralGuardCallbacks {
	onTimeout: (bound: "request" | "turn" | "max_turns", reason: string) => void;
	onRepetition?: (info: { fingerprint: string; name: string; count: number; ok: boolean }) => void;
}

/**
 * Provider-neutral runaway & repetition watcher attached to any ModelSession.
 * Enforces request timeout (reset at tool boundaries), whole-turn timeout,
 * max model turns, and identical tool-call repetition detection.
 */
export class NeutralGuard {
	readonly #session: ModelSession;
	readonly #bounds: SessionBounds;
	readonly #callbacks: NeutralGuardCallbacks;
	#unsub: (() => void) | null = null;
	#requestTimer: ReturnType<typeof setTimeout> | null = null;
	#turnTimer: ReturnType<typeof setTimeout> | null = null;
	#modelTurns = 0;
	#inFlightTools = 0;
	#repCounts = new Map<string, number>();
	#tripped = false;

	constructor(session: ModelSession, bounds: SessionBounds, callbacks: NeutralGuardCallbacks) {
		this.#session = session;
		this.#bounds = bounds;
		this.#callbacks = callbacks;
	}

	start(): void {
		this.stop();
		this.#tripped = false;
		this.#modelTurns = 0;
		this.#inFlightTools = 0;
		this.#repCounts.clear();

		this.#turnTimer = setTimeout(() => {
			this.#trip("turn", `Chief turn exceeded whole-turn limit (${this.#bounds.turnTimeoutMs}ms)`);
		}, this.#bounds.turnTimeoutMs);
		this.#turnTimer.unref?.();

		this.#armRequestTimer();
		this.#unsub = this.#session.subscribe((ev) => this.#onEvent(ev));
	}

	stop(): void {
		if (this.#unsub) {
			this.#unsub();
			this.#unsub = null;
		}
		this.#clearRequestTimer();
		if (this.#turnTimer) {
			clearTimeout(this.#turnTimer);
			this.#turnTimer = null;
		}
	}

	get tripped(): boolean {
		return this.#tripped;
	}

	get modelTurns(): number {
		return this.#modelTurns;
	}

	#armRequestTimer(): void {
		this.#clearRequestTimer();
		if (this.#tripped) return;
		this.#requestTimer = setTimeout(() => {
			this.#trip(
				"request",
				`Chief inference exceeded request timeout (${this.#bounds.requestTimeoutMs}ms)`,
			);
		}, this.#bounds.requestTimeoutMs);
		this.#requestTimer.unref?.();
	}

	#clearRequestTimer(): void {
		if (this.#requestTimer) {
			clearTimeout(this.#requestTimer);
			this.#requestTimer = null;
		}
	}

	#trip(bound: "request" | "turn" | "max_turns", reason: string): void {
		if (this.#tripped) return;
		this.#tripped = true;
		this.stop();
		this.#callbacks.onTimeout(bound, reason);
		void this.#session.abort(reason).catch(() => {});
	}

	#onEvent(ev: SessionEvent): void {
		if (this.#tripped) return;
		switch (ev.type) {
			case "request_started":
				this.#modelTurns += 1;
				if (this.#modelTurns > this.#bounds.maxModelTurns) {
					this.#trip(
						"max_turns",
						`Chief exceeded max model turns (${this.#bounds.maxModelTurns}) in one prompt`,
					);
					return;
				}
				this.#armRequestTimer();
				break;
			case "tool_call":
				this.#inFlightTools += 1;
				// Pause inference timer while a tool is executing.
				this.#clearRequestTimer();
				break;
			case "tool_result": {
				this.#inFlightTools = Math.max(0, this.#inFlightTools - 1);
				if (this.#inFlightTools === 0) {
					this.#armRequestTimer();
				}
				const count = (this.#repCounts.get(ev.fingerprint) ?? 0) + 1;
				this.#repCounts.set(ev.fingerprint, count);
				const threshold = ev.ok ? REPETITION_SUCCESS_AT : REPETITION_FAIL_AT;
				if (count === threshold) {
					this.#callbacks.onRepetition?.({
						fingerprint: ev.fingerprint,
						name: ev.name,
						count,
						ok: ev.ok,
					});
				}
				break;
			}
			case "turn_closed":
				this.stop();
				break;
			default:
				break;
		}
	}
}
