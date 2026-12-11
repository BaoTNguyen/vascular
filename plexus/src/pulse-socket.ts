import { createConnection, type Socket } from "node:net";
import type { Envelope } from "@vascular/contracts";
import type { HashChainVerifyResult, PulseFlushStats } from "./pulse.ts";

interface PendingReply {
	resolve: (val: Record<string, unknown>) => void;
	reject: (err: Error) => void;
}

/**
 * Thin persistent NDJSON Unix-socket writer for Rust's `pulse.sock`.
 * Routes 100% of `pulse.events` ingestion, micro-batching, flush barriers,
 * and cryptographic hash-chain verification through Rust (`crates/pulse`),
 * so Node/TypeScript never needs direct DB write privileges on `pulse.events`.
 */
export class PulseSocketClient {
	readonly socketPath: string;
	#sock: Socket | null = null;
	#connecting: Promise<Socket> | null = null;
	#readBuf = "";
	readonly #waiters: PendingReply[] = [];
	readonly #queuedFireAndForget: string[] = [];
	#closed = false;

	constructor(socketPath: string) {
		this.socketPath = socketPath;
	}

	async #ensureSocket(): Promise<Socket> {
		if (this.#closed) throw new Error("PulseSocketClient is closed");
		if (this.#sock && !this.#sock.destroyed && this.#sock.writable) {
			return this.#sock;
		}
		if (this.#connecting) return this.#connecting;

		this.#connecting = new Promise<Socket>((resolve, reject) => {
			const sock = createConnection(this.socketPath);
			let settled = false;

			sock.once("connect", () => {
				settled = true;
				this.#sock = sock;
				this.#connecting = null;
				while (this.#queuedFireAndForget.length > 0 && sock.writable) {
					const line = this.#queuedFireAndForget.shift()!;
					sock.write(line);
				}
				resolve(sock);
			});

			sock.on("data", (chunk) => {
				this.#readBuf += chunk.toString("utf8");
				for (;;) {
					const nl = this.#readBuf.indexOf("\n");
					if (nl < 0) break;
					const line = this.#readBuf.slice(0, nl).trim();
					this.#readBuf = this.#readBuf.slice(nl + 1);
					if (!line) continue;
					const waiter = this.#waiters.shift();
					if (!waiter) continue;
					try {
						waiter.resolve(JSON.parse(line) as Record<string, unknown>);
					} catch (err) {
						waiter.reject(err instanceof Error ? err : new Error(String(err)));
					}
				}
			});

			const failAll = (err: Error) => {
				this.#sock = null;
				this.#connecting = null;
				this.#readBuf = "";
				while (this.#waiters.length > 0) {
					this.#waiters.shift()!.reject(err);
				}
				if (!settled) {
					settled = true;
					reject(err);
				}
			};

			sock.on("error", (err) => failAll(err));
			sock.on("close", () => failAll(new Error("pulse.sock closed")));
		});

		return this.#connecting;
	}

	/** Fire-and-forget enqueue over persistent Unix socket (<40 µs, zero DB wait). */
	emitFireAndForget(env: Envelope): void {
		const line = `${JSON.stringify({ op: "emit", envelope: env })}\n`;
		if (this.#sock && !this.#sock.destroyed && this.#sock.writable) {
			this.#sock.write(line);
			return;
		}
		this.#queuedFireAndForget.push(line);
		void this.#ensureSocket().catch(() => {});
	}

	async #rpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sock = await this.#ensureSocket();
		return new Promise((resolve, reject) => {
			this.#waiters.push({ resolve, reject });
			sock.write(`${JSON.stringify(payload)}\n`);
		});
	}

	async emitSync(env: Envelope): Promise<"stored" | "spooled"> {
		const res = await this.#rpc({ op: "emit_sync", envelope: env });
		if (res.ok !== true) throw new Error(String(res.error ?? "pulse.sock emit_sync failed"));
		return res.outcome === "spooled" ? "spooled" : "stored";
	}

	async flush(): Promise<{ flushed: number; stats: PulseFlushStats }> {
		const res = await this.#rpc({ op: "flush" });
		if (res.ok !== true) throw new Error(String(res.error ?? "pulse.sock flush failed"));
		return {
			flushed: Number(res.flushed ?? 0),
			stats: (res.stats ?? {
				lastFlushUs: 0,
				p95FlushUs: 0,
				batchesFlushed: 0,
				eventsFlushed: 0,
				bufferedCount: 0,
				droppedCount: 0,
			}) as PulseFlushStats,
		};
	}

	async stats(): Promise<PulseFlushStats> {
		const res = await this.#rpc({ op: "stats" });
		if (res.ok !== true) throw new Error(String(res.error ?? "pulse.sock stats failed"));
		return res.stats as PulseFlushStats;
	}

	async verify(): Promise<HashChainVerifyResult> {
		const res = await this.#rpc({ op: "verify" });
		return {
			ok: Boolean(res.ok),
			checkedRows: Number(res.checkedRows ?? 0),
			headId: typeof res.headId === "number" ? res.headId : null,
			headHash: typeof res.headHash === "string" ? res.headHash : null,
			projectHeads: (res.projectHeads as HashChainVerifyResult["projectHeads"]) ?? {},
			firstTamperedId: typeof res.firstTamperedId === "number" ? res.firstTamperedId : null,
			reason: typeof res.reason === "string" ? res.reason : null,
		};
	}

	async close(): Promise<void> {
		this.#closed = true;
		if (this.#sock) {
			this.#sock.end();
			this.#sock.destroy();
			this.#sock = null;
		}
	}
}
