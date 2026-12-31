import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ModelSession,
	SessionEvent,
	SessionFactory,
	SessionResume,
	SessionSpec,
	ThinkingLevel,
} from "../session.ts";

function extractStreamDelta(frame: Record<string, unknown>): string | null {
	// Claude Code `--include-partial-messages` emits `stream_event` frames wrapping Anthropic SSE payloads.
	if (frame.type === "stream_event") {
		const ev = frame.event as Record<string, unknown> | undefined;
		if (ev?.type === "content_block_delta") {
			const delta = ev.delta as Record<string, unknown> | undefined;
			if (delta?.type === "text_delta" && typeof delta.text === "string") {
				return delta.text;
			}
		}
	}
	return null;
}

function extractAssistantText(frame: Record<string, unknown>): string | null {
	if (frame.type === "assistant") {
		const msg = frame.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
		if (Array.isArray(msg?.content)) {
			const joined = msg.content
				.filter((c) => c.type === "text" && typeof c.text === "string")
				.map((c) => c.text!)
				.join("");
			if (joined) return joined;
		}
	}
	return null;
}

class ClaudeCliSession implements ModelSession {
	readonly backend = "claude-cli" as const;
	readonly #spec: SessionSpec;
	readonly #listeners = new Set<(ev: SessionEvent) => void>();
	readonly #tempDir: string;
	readonly #mcpConfigPath: string | null;
	#sessionId: string | undefined;
	#hasResumed: boolean;
	#thinkingLevel: ThinkingLevel;
	#child: ChildProcess | null = null;
	#streaming = false;
	#queuedSteers: Array<{ text: string; orderId: string }> = [];
	#disposed = false;

	constructor(spec: SessionSpec) {
		this.#spec = spec;
		this.#thinkingLevel = spec.thinkingLevel;
		if (spec.resume?.backend === "claude-cli" && spec.resume.sessionId) {
			this.#sessionId = spec.resume.sessionId;
			this.#hasResumed = true;
		} else {
			this.#sessionId = randomUUID();
			this.#hasResumed = false;
		}
		this.#tempDir = mkdtempSync(join(tmpdir(), "vascular-chief-claude-"));
		if (spec.mcpEndpoint && spec.mcpToken) {
			const cfgPath = join(this.#tempDir, "mcp.json");
			const cfg = {
				mcpServers: {
					"vascular-chief": {
						type: "http",
						url: spec.mcpEndpoint,
						headers: {
							Authorization: `Bearer ${spec.mcpToken}`,
						},
					},
				},
			};
			writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
			chmodSync(cfgPath, 0o600);
			this.#mcpConfigPath = cfgPath;
		} else {
			this.#mcpConfigPath = null;
		}
	}

	resume(): SessionResume | undefined {
		return this.#sessionId ? { backend: "claude-cli", sessionId: this.#sessionId } : undefined;
	}

	isStreaming(): boolean {
		return this.#streaming;
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.#thinkingLevel = level;
	}

	async steer(text: string, orderId: string): Promise<void> {
		if (!this.#streaming) {
			await this.prompt(text, orderId);
			return;
		}
		this.#queuedSteers.push({ text, orderId });
	}

	async abort(reason: string): Promise<void> {
		const child = this.#child;
		if (!child || child.killed) return;
		child.kill("SIGTERM");
		const killTimer = setTimeout(() => {
			if (!child.killed) child.kill("SIGKILL");
		}, 5_000);
		killTimer.unref?.();
		this.#emit({ type: "turn_closed", error: reason });
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#child && !this.#child.killed) {
			this.#child.kill("SIGTERM");
		}
		try {
			rmSync(this.#tempDir, { recursive: true, force: true });
		} catch {
			// Best-effort temp cleanup.
		}
	}

	#emit(ev: SessionEvent): void {
		for (const fn of this.#listeners) {
			try {
				fn(ev);
			} catch {
				// Listener errors must never crash the session loop.
			}
		}
	}

	async prompt(text: string, orderId: string): Promise<void> {
		if (this.#disposed) throw new Error("ClaudeCliSession disposed");
		await this.#runOne(text, orderId);
		while (this.#queuedSteers.length > 0 && !this.#disposed) {
			const next = this.#queuedSteers.shift()!;
			await this.#runOne(next.text, next.orderId);
		}
	}

	#buildArgs(promptText: string): string[] {
		const args: string[] = [
			"-p",
			"--output-format",
			"stream-json",
			"--verbose",
			"--include-partial-messages",
			"--model",
			this.#spec.target.model,
			"--max-turns",
			String(this.#spec.bounds.maxModelTurns),
			// No built-in tools at all: any of them could read files or reach the network outside this chat's project.
			"--tools",
			"",
		];

		if (this.#mcpConfigPath) {
			args.push(
				"--mcp-config",
				this.#mcpConfigPath,
				"--strict-mcp-config",
				"--allowedTools",
				"mcp__vascular-chief__*",
			);
		}

		if (this.#hasResumed && this.#sessionId) {
			args.push("--resume", this.#sessionId);
		} else {
			if (this.#sessionId) {
				args.push("--session-id", this.#sessionId);
			}
			args.push("--system-prompt", this.#spec.systemPrompt);
		}

		// Thinking level hint for Claude Code CLI if supported via env; prompt goes last.
		args.push(promptText);
		return args;
	}

	#runOne(promptText: string, orderId: string): Promise<void> {
		const bin = this.#spec.target.bin ?? process.env.VASCULAR_CLAUDE_BIN ?? "claude";
		const args = this.#buildArgs(promptText);
		this.#streaming = true;
		this.#emit({ type: "request_started" });

		return new Promise<void>((resolve) => {
			let settled = false;
			let buffer = "";
			let stderrBuf = "";
			let streamedText = "";
			let finalResultText: string | undefined;
			let tokensUsed: number | undefined;
			let inputReadSent = false;

			const finish = (err?: string) => {
				if (settled) return;
				settled = true;
				this.#streaming = false;
				this.#child = null;
				if (!err) {
					this.#hasResumed = true;
				}
				const replyText = (finalResultText ?? streamedText).trim();
				this.#emit({
					type: "turn_closed",
					text: replyText || undefined,
					tokensUsed,
					error: err,
				});
				resolve();
			};

			const childEnv: NodeJS.ProcessEnv = {
				...process.env,
				CLAUDE_CODE_EFFORT_LEVEL: this.#thinkingLevel,
				CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", // shared by every chat in this folder
			};
			// Use the user's claude.ai subscription seat by default; only pass API keys if explicitly opted in.
			if (process.env.VASCULAR_CLAUDE_USE_API_KEY !== "1") {
				delete childEnv.ANTHROPIC_API_KEY;
				delete childEnv.ANTHROPIC_AUTH_TOKEN;
			}
			const child = spawn(bin, args, {
				stdio: ["ignore", "pipe", "pipe"],
				env: childEnv,
			});
			this.#child = child;

			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");

			child.stderr.on("data", (chunk: string) => {
				stderrBuf = (stderrBuf + chunk).slice(-4000);
			});

			child.stdout.on("data", (chunk: string) => {
				buffer += chunk;
				let nl = buffer.indexOf("\n");
				while (nl >= 0) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					nl = buffer.indexOf("\n");
					if (!line) continue;
					let frame: Record<string, unknown>;
					try {
						frame = JSON.parse(line) as Record<string, unknown>;
					} catch {
						continue;
					}

					if (typeof frame.session_id === "string" && frame.session_id.trim()) {
						this.#sessionId = frame.session_id.trim();
					}
					if (!inputReadSent && (frame.type === "system" || frame.type === "stream_event" || frame.type === "assistant")) {
						inputReadSent = true;
						this.#emit({ type: "input_read", orderId });
					}
					if (frame.type === "system" && typeof frame.model === "string") {
						this.#emit({ type: "model_served", provider: "claude-code", model: frame.model });
					}

					const delta = extractStreamDelta(frame);
					if (delta) {
						streamedText += delta;
						this.#emit({ type: "text_delta", text: delta });
					} else {
						const assistantText = extractAssistantText(frame);
						if (assistantText && !streamedText) {
							streamedText = assistantText;
							this.#emit({ type: "text_delta", text: assistantText });
						}
					}

					if (frame.type === "result") {
						if (typeof frame.result === "string") {
							finalResultText = frame.result;
						}
						const usage = frame.usage as { input_tokens?: number; output_tokens?: number } | undefined;
						if (usage) {
							tokensUsed = Number(usage.input_tokens ?? 0) + Number(usage.output_tokens ?? 0);
						}
						if (frame.is_error === true) {
							finish(typeof frame.result === "string" ? frame.result : "claude-cli returned error");
							return;
						}
					}
				}
			});

			child.on("error", (err) => {
				finish(`Failed to spawn ${bin}: ${err.message}`);
			});

			child.on("close", (code, signal) => {
				if (settled) return;
				if (code === 0) {
					if (!inputReadSent) {
						this.#emit({ type: "input_read", orderId });
					}
					finish();
				} else {
					const detail = stderrBuf.trim() || `exit code ${code ?? "null"} (signal ${signal ?? "none"})`;
					finish(`${bin} failed: ${detail}`);
				}
			});
		});
	}
}

export const claudeCliSessionFactory: SessionFactory = {
	backend: "claude-cli",
	async open(spec: SessionSpec): Promise<ModelSession> {
		return new ClaudeCliSession(spec);
	},
};
