// Generated from contracts/schemas/runner-event.schema.json by scripts/gen.ts. Do not edit.

/**
 * One event of a run's stream, as a vendor adapter emits it. `update` carries one ACP v1 SessionUpdate (validated against contracts/vendor/acp-v1.schema.json); the other kinds are vascular's own. See docs/adr/2026-11-29-runner-events-acp-v1.md.
 */
export type RunnerEvent = Started | Update | Result | Seat | Exited;
export type V = 1;
export type Seq = number;
export type Vendor = "claude-code" | "codex" | "agy" | "local" | "pi" | "command";

export interface Started {
	v: V;
	seq: Seq;
	kind: "started";
	vendor: Vendor;
	session_id: string;
	model?: string;
	cli_version?: string;
}
export interface Update {
	v: V;
	seq: Seq;
	kind: "update";
	update: {
		sessionUpdate: string;
		[k: string]: unknown | undefined;
	};
}
export interface Result {
	v: V;
	seq: Seq;
	kind: "result";
	stop_reason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
	is_error: boolean;
	error?: string;
	turns?: number;
	cost_usd?: number;
	usage?: {
		input_tokens: number;
		output_tokens: number;
		cache_read_tokens?: number;
		cache_write_tokens?: number;
	};
}
export interface Seat {
	v: V;
	seq: Seq;
	kind: "seat";
	vendor: Vendor;
	status: string;
	windows: {
		window: string;
		utilization: number;
		/**
		 * Unix epoch seconds when the rate-limit window resets.
		 */
		resets_at: number;
	}[];
}
/**
 * Emitted by heartd, not by the vendor stream.
 */
export interface Exited {
	v: V;
	seq: Seq;
	kind: "exited";
	reason: "completed" | "timeout" | "killed" | "crashed";
	code?: number | null;
	signal?: string | null;
}
