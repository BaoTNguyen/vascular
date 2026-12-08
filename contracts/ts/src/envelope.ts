// Generated from contracts/schemas/envelope.schema.json by scripts/gen.ts. Do not edit.

/**
 * The envelope every pulse event line carries: one JSON object per line, UTF-8, newline-terminated. Converted from pulse-rust contract/envelope.json (schema_version 1). Additive only. An optional field that is null counts as absent. Unknown top-level fields are kept, never rejected.
 */
export interface Envelope {
	/**
	 * RFC 3339 with an explicit offset and at most 9 fraction digits, as pulse's is_timestamp; format date-time also rejects impossible dates (stricter than pulse). Emitters write UTC as +00:00.
	 */
	ts: string;
	source: string;
	kind: string;
	id?: string | null;
	schema_version?: number | null;
	project?: string | null;
	trace_id?: string | null;
	span_id?: string | null;
	parent_span_id?: string | null;
	context_id?: string | null;
	emitter_seq?: number | null;
	seq?: number | null;
	goal_id?: string | null;
	feature_id?: string | null;
	task_id?: string | null;
	durable_task_id?: string | null;
	parent_task_id?: string | null;
	episode_id?: string | null;
	run_id?: string | null;
	session_id?: string | null;
	fork_of?: string | null;
	attempt?: number | null;
	turn_id?: string | null;
	role?: string | null;
	experiment_id?: string | null;
	arm?: string | null;
	duration_ms?: number | null;
	payload?: {
		[k: string]: unknown | undefined;
	} | null;
	/**
	 * Where the content came from: a person at the keyboard, an agent of this stack, or outside text. Absent means unknown.
	 */
	origin?: "operator" | "agent" | "external" | null;
	severity?: "trace" | "debug" | "info" | "warn" | "error" | "fatal" | null;
	manifest_hash?: string | null;
	vascular_commit?: string | null;
	[k: string]: unknown | undefined;
}
