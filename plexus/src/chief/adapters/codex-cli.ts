import { spawn, type ChildProcess } from "node:child_process";
import type {
	ModelSession,
	SessionEvent,
	SessionFactory,
	SessionResume,
	SessionSpec,
	ThinkingLevel,
} from "../session.ts";

/**
 * Left alone, `codex exec` can read any file on this machine and use the operator's connected accounts.
 * The Chief works through its own tools, so everything else is switched off.
 */
const CHIEF_LOCKDOWN = [
	"--ignore-user-config",
	...[
		"shell_tool", "unified_exec", "view_image", "apps", "plugins", "hooks",
		"multi_agent", "browser_use", "computer_use", "image_generation",
	].flatMap((feature) => ["--disable", feature]),
	"--web-search",
	"disabled",
	"--skip-git-repo-check",
];
const TOKEN_ENV = "VASCULAR_CHIEF_MCP_TOKEN";

class CodexCliSession implements ModelSession {
	readonly backend = "codex-cli" as const;
	readonly #spec: SessionSpec;
	readonly #listeners = new Set<(ev: SessionEvent) => void>();
	#threadId: string | undefined;
	#child: ChildProcess | null = null;
	#streaming = false;
	#queuedSteers: Array<{ text: string; orderId: string }> = [];
	#disposed = false;

	constructor(spec: SessionSpec) {
		this.#spec = spec;
		if (spec.resume?.backend === "codex-cli" && spec.resume.threadId) {
			this.#threadId = spec.resume.threadId;
		}
	}

	resume(): SessionResume | undefined {
		return this.#threadId ? { backend: "codex-cli", threadId: this.#threadId } : undefined;
	}

	isStreaming(): boolean {
		return this.#streaming;
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	setThinkingLevel(_level: ThinkingLevel): void {
		// Codex CLI selects effort via model/profile config.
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
		const timer = setTimeout(() => {
			if (!child.killed) child.kill("SIGKILL");
		}, 5_000);
		timer.unref?.();
		this.#emit({ type: "turn_closed", error: reason });
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#child && !this.#child.killed) this.#child.kill("SIGTERM");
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

	async prompt(text: string, orderId: string): Promise<void> {
		if (this.#disposed) throw new Error("CodexCliSession disposed");
		await this.#runOne(text, orderId);
		while (this.#queuedSteers.length > 0 && !this.#disposed) {
			const next = this.#queuedSteers.shift()!;
			await this.#runOne(next.text, next.orderId);
		}
	}

	#toolArgs(): string[] {
		const { mcpEndpoint } = this.#spec;
		if (!mcpEndpoint) return CHIEF_LOCKDOWN;
		const server = "mcp_servers.vascular_chief";
		return [
			...CHIEF_LOCKDOWN,
			"-c", `${server}.url=${JSON.stringify(mcpEndpoint)}`,
			"-c", `${server}.bearer_token_env_var="${TOKEN_ENV}"`,
			"-c", `${server}.default_tools_approval_mode="approve"`,
		];
	}

	#runOne(promptText: string, orderId: string): Promise<void> {
		const bin = this.#spec.target.bin ?? process.env.VASCULAR_CODEX_BIN ?? "codex";
		const fullPrompt = this.#threadId
			? promptText
			: `${this.#spec.systemPrompt}\n\n---\n\n${promptText}`;
		const args = this.#threadId
			? ["exec", "resume", ...this.#toolArgs(), "--json", this.#threadId, fullPrompt]
			: ["exec", ...this.#toolArgs(), "--json", "--model", this.#spec.target.model, fullPrompt];

		this.#streaming = true;
		this.#emit({ type: "request_started" });

		return new Promise<void>((resolve) => {
			let settled = false;
			let buffer = "";
			let stderrBuf = "";
			let lastText = "";
			let inputReadSent = false;

			const finish = (err?: string) => {
				if (settled) return;
				settled = true;
				this.#streaming = false;
				this.#child = null;
				this.#emit({ type: "turn_closed", text: lastText.trim() || undefined, error: err });
				resolve();
			};

			const childEnv: NodeJS.ProcessEnv = {
				...process.env,
				...(this.#spec.mcpToken ? { [TOKEN_ENV]: this.#spec.mcpToken } : {}),
			};
			// Use the user's Codex/ChatGPT subscription seat by default; only pass OPENAI_API_KEY if opted in.
			if (process.env.VASCULAR_CODEX_USE_API_KEY !== "1") {
				delete childEnv.OPENAI_API_KEY;
			}
			const child = spawn(bin, args, {
				stdio: ["ignore", "pipe", "pipe"],
				env: childEnv,
			});
			this.#child = child;
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (c: string) => {
				stderrBuf = (stderrBuf + c).slice(-4000);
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
					if (typeof frame.thread_id === "string" && frame.thread_id.trim()) {
						this.#threadId = frame.thread_id.trim();
					}
					if (!inputReadSent) {
						inputReadSent = true;
						this.#emit({ type: "input_read", orderId });
						this.#emit({ type: "model_served", provider: "codex", model: this.#spec.target.model });
					}
					const item = frame.item as { type?: string; text?: string } | undefined;
					if (item?.type === "agent_message" && typeof item.text === "string") {
						lastText = item.text;
						this.#emit({ type: "text_delta", text: item.text });
					} else if (typeof frame.text === "string" && frame.type === "message") {
						lastText = frame.text;
						this.#emit({ type: "text_delta", text: frame.text });
					}
				}
			});

			child.on("error", (err) => finish(`Failed to spawn ${bin}: ${err.message}`));
			child.on("close", (code, signal) => {
				if (settled) return;
				if (code === 0) {
					if (!inputReadSent) this.#emit({ type: "input_read", orderId });
					finish();
				} else {
					finish(`${bin} failed: ${stderrBuf.trim() || `exit ${code ?? "null"} (${signal ?? "none"})`}`);
				}
			});
		});
	}
}

export const codexCliSessionFactory: SessionFactory = {
	backend: "codex-cli",
	async open(spec: SessionSpec): Promise<ModelSession> {
		return new CodexCliSession(spec);
	},
};
