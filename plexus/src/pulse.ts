import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { parseEnvelope, type Envelope } from "@vascular/contracts";
import { PulseSocketClient } from "./pulse-socket.ts";
import { canSeeSql, type ProjectView } from "./project-view.ts";

export type EmitOutcome = "stored" | "spooled";

export interface PulseSeatRow {
	seat_id: string;
	vendor: string;
	status: string;
	utilization: number | null;
	resets_at: string | null;
	active_runs: number;
	meta: Record<string, unknown>;
}

export interface PulseRunRow {
	run_id: string;
	idempotency_key: string;
	project: string;
	role: string | null;
	seat_id: string | null;
	status: string;
	container_id: string | null;
	manifest_hash: string;
	manifest: Record<string, unknown>;
	exit_code: number | null;
	artifact_hashes: Record<string, string>;
	session_id: string | null;
	writer_owner: string | null;
	writer_since: string | null;
	tokens_in: number;
	tokens_cached?: number;
	tokens_out: number;
	cost_usd: number;
}

export interface TaskSnapshotRow {
	snapshot_id: string;
	run_id: string;
	goal_id: string | null;
	project: string;
	repo_path: string;
	base_commit_sha: string;
	goal_spec: string;
	milestones_dag: unknown[];
	sandbox_image_digest: string | null;
	kit_lock_hash: string | null;
	arteries_as_of_ts: string;
	outcome: string;
	risk_label: string | null;
	human_steer_note: string | null;
	golden: boolean;
	created_at: string;
}

export interface FileLeaseRow {
	lease_id: number;
	project: string;
	run_id: string;
	owner: string;
	mode: "editor" | "rex";
	files: string[];
	acquired_at: string;
	released_at: string | null;
}

export interface RegisteredProjectRow {
	project_id: string;
	name: string;
	repo_path: string;
	default_branch: string;
	registered_at: string;
	last_indexed_at: string | null;
	symbol_count: number;
}

export type MergeQueueStatus =
	| "queued"
	| "reconciling"
	| "verifying_gate0"
	| "waiting_approval"
	| "landed"
	| "evicted"
	| "paused";

export interface MergeQueueRow {
	entry_id: string;
	project: string;
	goal_id: string;
	run_id: string;
	branch: string;
	candidate_sha: string;
	base_branch: string;
	lane: string;
	status: MergeQueueStatus;
	speculative_base_sha: string | null;
	reconciled_sha: string | null;
	attempt: number;
	reason: string | null;
	created_at: string;
	updated_at: string;
}

export interface MergeQueueStateRow {
	project: string;
	paused: boolean;
	reason: string | null;
	updated_at: string;
}

export interface CheckCacheRow {
	cache_key: string;
	project: string;
	check_name: string;
	passed: boolean;
	command_hash: string;
	inputs_hash: string;
	toolchain_hash: string;
	commit_sha: string;
	log_summary: string | null;
	created_at: string;
	expires_at: string;
}

export interface TestFlakeRow {
	project: string;
	test_name: string;
	flake_count: number;
	quarantined: boolean;
	last_seen_commit: string | null;
	last_reason: string | null;
	updated_at: string;
}

export interface KnowledgeSearchHit {
	chunk_id: string;
	project: string;
	source_kind: string;
	path: string;
	symbol: string | null;
	content: string;
	score: number;
	created_at: string;
}

export interface EvalExperimentRow {
	experiment_id: string;
	name: string;
	eval_type: string;
	arm_a_label: string;
	arm_b_label: string;
	config_a: Record<string, unknown>;
	config_b: Record<string, unknown>;
	metrics: Record<string, unknown>;
	verdict: string;
	status: string;
	created_at: string;
}

export interface PulseVerdictRow {
	run_id: string;
	project: string;
	check_name: string;
	status: string;
	blocking: boolean;
	summary: Record<string, unknown>;
}

export interface PulseFlushStats {
	lastFlushUs: number;
	p95FlushUs: number;
	batchesFlushed: number;
	eventsFlushed: number;
	bufferedCount: number;
	droppedCount: number;
}

export interface ProjectChainHead {
	max_id: number;
	event_hash: string;
}

export interface HashChainVerifyOptions {
	afterId?: number;
	projectHeads?: Record<string, string>;
	project?: string;
}

export interface HashChainVerifyResult {
	ok: boolean;
	checkedRows: number;
	headId: number | null;
	headHash: string | null;
	projectHeads: Record<string, ProjectChainHead>;
	firstTamperedId: number | null;
	reason: string | null;
}

export interface ArchivedPartitionRow {
	partition_name: string;
	min_id: number;
	max_id: number;
	start_ts: string;
	end_ts: string;
	row_count: number;
	project_heads: Record<string, ProjectChainHead>;
	iceberg_snapshot_id: string | null;
	archive_uri: string;
	archived_at: string;
	detached_at: string | null;
}

export interface EventsPartitionInfo {
	partition_name: string;
	bound_expr: string;
	row_count: number;
}

export const PULSE_GENESIS_HASH = "0".repeat(64);

export const TERMINAL_RUN_STATES = new Set(["completed", "failed", "timeout", "killed", "crashed"]);

const TERMINAL_EVENT_KINDS = new Set([
	"land.completed",
	"land.rejected",
	"goal.completed",
	"goal.failed",
	"goal.paused_needs_you",
	"run.completed",
	"run.failed",
]);

export function assertSchemaName(schema: string): string {
	if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) {
		throw new Error(`invalid pulse schema name: ${schema}`);
	}
	return schema;
}

export function pulseSchemaDdl(schema: string, opts?: { partitionedEvents?: boolean }): string {
	const s = assertSchemaName(schema);
	const eventsTableDdl = opts?.partitionedEvents
		? `CREATE TABLE IF NOT EXISTS "${s}".events (
	id BIGSERIAL,
	event_key TEXT NOT NULL,
	ts TIMESTAMPTZ NOT NULL,
	ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	source TEXT NOT NULL,
	kind TEXT NOT NULL,
	project TEXT,
	run_id TEXT,
	trace_id TEXT,
	span_id TEXT,
	parent_span_id TEXT,
	start_offset_us BIGINT,
	duration_us BIGINT,
	manifest_hash TEXT,
	vascular_commit TEXT,
	prev_hash TEXT NOT NULL DEFAULT '',
	event_hash TEXT NOT NULL DEFAULT '',
	envelope JSONB NOT NULL,
	PRIMARY KEY (id, ingested_at),
	UNIQUE (event_key, ingested_at)
) PARTITION BY RANGE (ingested_at);
CREATE TABLE IF NOT EXISTS "${s}".events_default PARTITION OF "${s}".events DEFAULT;
CREATE TABLE IF NOT EXISTS "${s}".event_keys (
	event_key TEXT PRIMARY KEY,
	ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`
		: `CREATE TABLE IF NOT EXISTS "${s}".events (
	id BIGSERIAL PRIMARY KEY,
	event_key TEXT NOT NULL UNIQUE,
	ts TIMESTAMPTZ NOT NULL,
	ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	source TEXT NOT NULL,
	kind TEXT NOT NULL,
	project TEXT,
	run_id TEXT,
	trace_id TEXT,
	span_id TEXT,
	parent_span_id TEXT,
	start_offset_us BIGINT,
	duration_us BIGINT,
	manifest_hash TEXT,
	vascular_commit TEXT,
	prev_hash TEXT NOT NULL DEFAULT '',
	event_hash TEXT NOT NULL DEFAULT '',
	envelope JSONB NOT NULL
);`;
	const alterEventsDdl = opts?.partitionedEvents
		? ""
		: `ALTER TABLE "${s}".events ADD COLUMN IF NOT EXISTS ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE "${s}".events ADD COLUMN IF NOT EXISTS parent_span_id TEXT;
ALTER TABLE "${s}".events ADD COLUMN IF NOT EXISTS start_offset_us BIGINT;
ALTER TABLE "${s}".events ADD COLUMN IF NOT EXISTS duration_us BIGINT;
ALTER TABLE "${s}".events ADD COLUMN IF NOT EXISTS prev_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE "${s}".events ADD COLUMN IF NOT EXISTS event_hash TEXT NOT NULL DEFAULT '';`;
	return `
CREATE SCHEMA IF NOT EXISTS "${s}";
${eventsTableDdl}
${alterEventsDdl}
CREATE INDEX IF NOT EXISTS events_run_id_idx ON "${s}".events (run_id, id);
CREATE INDEX IF NOT EXISTS events_trace_span_idx ON "${s}".events (trace_id, span_id);
CREATE INDEX IF NOT EXISTS events_project_kind_ts_idx ON "${s}".events (project, kind, ts DESC);
CREATE INDEX IF NOT EXISTS events_project_chain_idx ON "${s}".events (coalesce(project, '__global__'), id DESC);

CREATE TABLE IF NOT EXISTS "${s}".archived_partitions (
	partition_name TEXT PRIMARY KEY,
	min_id BIGINT NOT NULL,
	max_id BIGINT NOT NULL,
	start_ts TIMESTAMPTZ NOT NULL,
	end_ts TIMESTAMPTZ NOT NULL,
	row_count BIGINT NOT NULL,
	project_heads JSONB NOT NULL DEFAULT '{}'::jsonb,
	iceberg_snapshot_id TEXT,
	archive_uri TEXT NOT NULL,
	archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	detached_at TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION "${s}".pulse_reject_mutation() RETURNS trigger AS $$
BEGIN
	RAISE EXCEPTION 'pulse.events is immutable (append-only)';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_no_mutate ON "${s}".events;
CREATE TRIGGER events_no_mutate
	BEFORE UPDATE OR DELETE OR TRUNCATE ON "${s}".events
	FOR EACH STATEMENT EXECUTE FUNCTION "${s}".pulse_reject_mutation();

CREATE OR REPLACE FUNCTION "${s}".pulse_chain_event_hash() RETURNS trigger AS $$
DECLARE
	chain_key TEXT;
	last_hash TEXT;
BEGIN
	chain_key := coalesce(NEW.project, '__global__');
	PERFORM pg_advisory_xact_lock(hashtext('vascular:pulse:chain:' || TG_TABLE_SCHEMA || ':' || chain_key));
	SELECT event_hash INTO last_hash
	FROM "${s}".events
	WHERE coalesce(project, '__global__') = chain_key
	ORDER BY id DESC
	LIMIT 1;
	IF last_hash IS NULL OR last_hash = '' THEN
		last_hash := '${PULSE_GENESIS_HASH}';
	END IF;
	NEW.prev_hash := last_hash;
	NEW.event_hash := encode(
		sha256(convert_to(NEW.prev_hash || '|' || NEW.id::text || '|' || NEW.event_key || '|' || NEW.envelope::text, 'UTF8')),
		'hex'
	);
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_hash_chain ON "${s}".events;
CREATE TRIGGER events_hash_chain
	BEFORE INSERT ON "${s}".events
	FOR EACH ROW EXECUTE FUNCTION "${s}".pulse_chain_event_hash();
CREATE TABLE IF NOT EXISTS "${s}".runs (
	run_id TEXT PRIMARY KEY,
	idempotency_key TEXT NOT NULL UNIQUE,
	project TEXT NOT NULL,
	role TEXT,
	seat_id TEXT,
	status TEXT NOT NULL,
	container_id TEXT,
	manifest_hash TEXT NOT NULL,
	manifest JSONB NOT NULL,
	started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	finished_at TIMESTAMPTZ,
	exit_code INTEGER,
	artifact_hashes JSONB NOT NULL DEFAULT '{}'::jsonb,
	session_id TEXT,
	writer_owner TEXT,
	writer_since TIMESTAMPTZ,
	tokens_in BIGINT NOT NULL DEFAULT 0,
	tokens_out BIGINT NOT NULL DEFAULT 0,
	cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0
);
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS writer_owner TEXT;
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS writer_since TIMESTAMPTZ;
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS tokens_in BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS tokens_cached BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS tokens_out BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "${s}".runs ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS runs_status_idx ON "${s}".runs (status, updated_at DESC);
CREATE TABLE IF NOT EXISTS "${s}".seats (
	seat_id TEXT PRIMARY KEY,
	vendor TEXT NOT NULL,
	status TEXT NOT NULL,
	utilization DOUBLE PRECISION,
	resets_at TIMESTAMPTZ,
	active_runs INTEGER NOT NULL DEFAULT 0,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	meta JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS "${s}".artifacts (
	hash TEXT PRIMARY KEY,
	media_type TEXT NOT NULL,
	size_bytes BIGINT NOT NULL,
	rel_path TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS "${s}".verdicts (
	id BIGSERIAL PRIMARY KEY,
	run_id TEXT NOT NULL,
	project TEXT NOT NULL,
	check_name TEXT NOT NULL,
	status TEXT NOT NULL,
	blocking BOOLEAN NOT NULL,
	summary JSONB NOT NULL DEFAULT '{}'::jsonb,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS verdicts_run_id_idx ON "${s}".verdicts (run_id, id);
CREATE TABLE IF NOT EXISTS "${s}".seat_usage (
	id BIGSERIAL PRIMARY KEY,
	seat_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	project TEXT NOT NULL,
	tokens_in BIGINT NOT NULL DEFAULT 0,
	tokens_cached BIGINT NOT NULL DEFAULT 0,
	tokens_out BIGINT NOT NULL DEFAULT 0,
	cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
	recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE "${s}".seat_usage ADD COLUMN IF NOT EXISTS tokens_cached BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS seat_usage_seat_ts_idx ON "${s}".seat_usage (seat_id, recorded_at DESC);
CREATE TABLE IF NOT EXISTS "${s}".task_snapshots (
	snapshot_id TEXT PRIMARY KEY,
	run_id TEXT NOT NULL,
	goal_id TEXT,
	project TEXT NOT NULL,
	repo_path TEXT NOT NULL,
	base_commit_sha TEXT NOT NULL,
	goal_spec TEXT NOT NULL,
	milestones_dag JSONB NOT NULL DEFAULT '[]'::jsonb,
	sandbox_image_digest TEXT,
	kit_lock_hash TEXT,
	arteries_as_of_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	outcome TEXT NOT NULL DEFAULT 'running',
	risk_label TEXT,
	human_steer_note TEXT,
	golden BOOLEAN NOT NULL DEFAULT FALSE,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS task_snapshots_project_idx ON "${s}".task_snapshots (project, created_at DESC);
CREATE TABLE IF NOT EXISTS "${s}".file_leases (
	lease_id BIGSERIAL PRIMARY KEY,
	project TEXT NOT NULL,
	run_id TEXT NOT NULL,
	owner TEXT NOT NULL,
	mode TEXT NOT NULL,
	files JSONB NOT NULL DEFAULT '[]'::jsonb,
	acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	released_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS file_leases_active_idx ON "${s}".file_leases (project, released_at);
CREATE TABLE IF NOT EXISTS "${s}".projects (
	project_id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	repo_path TEXT NOT NULL,
	default_branch TEXT NOT NULL DEFAULT 'main',
	registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	last_indexed_at TIMESTAMPTZ,
	symbol_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS "${s}".knowledge_chunks (
	chunk_id TEXT PRIMARY KEY,
	project TEXT NOT NULL,
	source_kind TEXT NOT NULL,
	path TEXT NOT NULL,
	symbol TEXT,
	content TEXT NOT NULL,
	tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(path, '') || ' ' || coalesce(symbol, '') || ' ' || content)) STORED,
	embedding DOUBLE PRECISION[],
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS knowledge_chunks_tsv_idx ON "${s}".knowledge_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS knowledge_chunks_proj_ts_idx ON "${s}".knowledge_chunks (project, created_at DESC);
CREATE TABLE IF NOT EXISTS "${s}".eval_experiments (
	experiment_id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	eval_type TEXT NOT NULL,
	arm_a_label TEXT NOT NULL,
	arm_b_label TEXT NOT NULL,
	config_a JSONB NOT NULL DEFAULT '{}'::jsonb,
	config_b JSONB NOT NULL DEFAULT '{}'::jsonb,
	metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
	verdict TEXT NOT NULL DEFAULT 'running',
	status TEXT NOT NULL DEFAULT 'running',
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS "${s}".merge_queue (
	entry_id TEXT PRIMARY KEY,
	project TEXT NOT NULL,
	goal_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	branch TEXT NOT NULL,
	candidate_sha TEXT NOT NULL,
	base_branch TEXT NOT NULL DEFAULT 'main',
	lane TEXT NOT NULL DEFAULT 'default',
	status TEXT NOT NULL DEFAULT 'queued',
	speculative_base_sha TEXT,
	reconciled_sha TEXT,
	attempt INTEGER NOT NULL DEFAULT 1,
	reason TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	UNIQUE (project, run_id, candidate_sha)
);
CREATE INDEX IF NOT EXISTS merge_queue_project_status_idx ON "${s}".merge_queue (project, status, created_at ASC);
CREATE INDEX IF NOT EXISTS merge_queue_lane_status_idx ON "${s}".merge_queue (project, lane, status, created_at ASC);
CREATE TABLE IF NOT EXISTS "${s}".merge_queue_state (
	project TEXT PRIMARY KEY,
	paused BOOLEAN NOT NULL DEFAULT FALSE,
	reason TEXT,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS "${s}".check_cache (
	cache_key TEXT PRIMARY KEY,
	project TEXT NOT NULL,
	check_name TEXT NOT NULL,
	passed BOOLEAN NOT NULL,
	command_hash TEXT NOT NULL,
	inputs_hash TEXT NOT NULL,
	toolchain_hash TEXT NOT NULL,
	commit_sha TEXT NOT NULL,
	log_summary TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days')
);
CREATE INDEX IF NOT EXISTS check_cache_proj_check_idx ON "${s}".check_cache (project, check_name, commit_sha);
CREATE TABLE IF NOT EXISTS "${s}".test_flakes (
	project TEXT NOT NULL,
	test_name TEXT NOT NULL,
	flake_count INTEGER NOT NULL DEFAULT 1,
	quarantined BOOLEAN NOT NULL DEFAULT TRUE,
	last_seen_commit TEXT,
	last_reason TEXT,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (project, test_name)
);
`;
}

/**
 * Layer 2 Immutability: Generates least-privilege SQL grants for a dedicated runtime role
 * (e.g. `vascular_writer`) that can only INSERT/SELECT on `events` and cannot mutate rows,
 * truncate the table, or drop the immutability triggers.
 */
export function pulseLeastPrivilegeRoleDdl(schema: string, role = "vascular_writer"): string {
	const s = assertSchemaName(schema);
	const r = assertSchemaName(role);
	return `
GRANT USAGE ON SCHEMA "${s}" TO "${r}";
REVOKE ALL ON TABLE "${s}".events FROM "${r}";
GRANT SELECT, INSERT ON TABLE "${s}".events TO "${r}";
GRANT USAGE, SELECT ON SEQUENCE "${s}".events_id_seq TO "${r}";
`;
}

function eventKeyFor(env: Envelope, compact: string): string {
	if (typeof env.id === "string" && env.id.length > 0) return `id:${env.id}`;
	return `sha256:${createHash("sha256").update(compact).digest("hex")}`;
}

interface BufferedEventItem {
	env: Envelope;
	compact: string;
	key: string;
	parentSpanId: string | null;
	startOffsetUs: number | null;
	durationUs: number | null;
}

function extractSpanTiming(env: Envelope): {
	parentSpanId: string | null;
	startOffsetUs: number | null;
	durationUs: number | null;
} {
	const payload = (env.payload ?? {}) as Record<string, unknown>;
	const parentSpanId =
		typeof env.parent_span_id === "string"
			? env.parent_span_id
			: typeof payload.parent_span_id === "string"
				? payload.parent_span_id
				: null;
	const startOffsetUs =
		typeof payload.start_offset_us === "number" && Number.isFinite(payload.start_offset_us)
			? Math.max(0, Math.round(payload.start_offset_us))
			: null;
	const durationUs =
		typeof payload.duration_us === "number" && Number.isFinite(payload.duration_us)
			? Math.max(0, Math.round(payload.duration_us))
			: typeof env.duration_ms === "number" && Number.isFinite(env.duration_ms)
				? Math.max(0, Math.round(env.duration_ms * 1000))
				: null;
	return { parentSpanId, startOffsetUs, durationUs };
}

export class PulseClient {
	readonly #pool: pg.Pool | null;
	readonly #schema: string;
	readonly #home: string;
	readonly #spoolDir: string;
	readonly #socketClient: PulseSocketClient | null;
	readonly #flushIntervalMs: number;
	readonly #batchSize: number;
	readonly #maxBufferSize: number;
	readonly #partitionedEvents: boolean;
	readonly #ringBuffer: BufferedEventItem[] = [];
	#flushTimer: NodeJS.Timeout | null = null;
	#flushing: Promise<number> | null = null;
	#lastFlushUs = 0;
	readonly #flushSamplesUs: number[] = [];
	#batchesFlushed = 0;
	#eventsFlushed = 0;
	#droppedCount = 0;
	#lastRustStats: PulseFlushStats | null = null;

	constructor(options: {
		pool?: pg.Pool | null;
		schema?: string;
		home: string;
		pulseSocketPath?: string;
		flushIntervalMs?: number;
		batchSize?: number;
		maxBufferSize?: number;
		partitionedEvents?: boolean;
	}) {
		this.#pool = options.pool ?? null;
		this.#schema = assertSchemaName(options.schema ?? "pulse");
		this.#home = options.home;
		this.#spoolDir = join(options.home, "spool");
		this.#socketClient = options.pulseSocketPath ? new PulseSocketClient(options.pulseSocketPath) : null;
		this.#flushIntervalMs = options.flushIntervalMs ?? 15;
		this.#batchSize = options.batchSize ?? 64;
		this.#maxBufferSize = options.maxBufferSize ?? 4096;
		this.#partitionedEvents = options.partitionedEvents ?? false;
	}

	get pool(): pg.Pool | null {
		return this.#pool;
	}

	get isPartitionedEvents(): boolean {
		return this.#partitionedEvents;
	}

	get usesRustSocket(): boolean {
		return this.#socketClient !== null;
	}

	get schema(): string {
		return this.#schema;
	}

	get home(): string {
		return this.#home;
	}

	get activeSpoolPath(): string {
		return join(this.#spoolDir, "pulse.ndjson");
	}

	get drainingSpoolPath(): string {
		return join(this.#spoolDir, "pulse.draining.ndjson");
	}

	getFlushStats(): PulseFlushStats {
		if (this.#lastRustStats) return this.#lastRustStats;
		const sorted = [...this.#flushSamplesUs].sort((a, b) => a - b);
		const p95Idx = sorted.length > 0 ? Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95)) : 0;
		return {
			lastFlushUs: this.#lastFlushUs,
			p95FlushUs: sorted[p95Idx] ?? 0,
			batchesFlushed: this.#batchesFlushed,
			eventsFlushed: this.#eventsFlushed,
			bufferedCount: this.#ringBuffer.length,
			droppedCount: this.#droppedCount,
		};
	}

	async fetchFlushStats(): Promise<PulseFlushStats> {
		if (this.#socketClient) {
			const stats = await this.#socketClient.stats();
			this.#lastRustStats = stats;
			return stats;
		}
		return this.getFlushStats();
	}

	async ensureSchema(): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable (spool-only mode)");
		await this.#pool.query(pulseSchemaDdl(this.#schema, { partitionedEvents: this.#partitionedEvents }));
	}

	/**
	 * Creates a time-range partition of `events` on `ingested_at` (for `partitionedEvents: true` schemas)
	 * and attaches the immutability trigger so direct DELETE/UPDATE/TRUNCATE on the child is also blocked.
	 */
	async ensureEventsPartition(opts: { name: string; startTs: string; endTs: string }): Promise<string> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const s = this.#schema;
		const partName = assertSchemaName(opts.name);
		await this.#pool.query(
			`CREATE TABLE IF NOT EXISTS "${s}"."${partName}"
			 PARTITION OF "${s}".events
			 FOR VALUES FROM ('${opts.startTs.replace(/'/g, "''")}') TO ('${opts.endTs.replace(/'/g, "''")}')`,
		);
		await this.#pool.query(
			`DROP TRIGGER IF EXISTS events_no_mutate ON "${s}"."${partName}";
			 CREATE TRIGGER events_no_mutate
			 BEFORE UPDATE OR DELETE OR TRUNCATE ON "${s}"."${partName}"
			 FOR EACH STATEMENT EXECUTE FUNCTION "${s}".pulse_reject_mutation();`,
		);
		return partName;
	}

	async listEventsPartitions(): Promise<EventsPartitionInfo[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const s = this.#schema;
		const res = await this.#pool.query<{
			partition_name: string;
			bound_expr: string;
		}>(
			`SELECT c.relname AS partition_name,
			        pg_get_expr(c.relpartbound, c.oid) AS bound_expr
			 FROM pg_inherits i
			 JOIN pg_class p ON p.oid = i.inhparent
			 JOIN pg_class c ON c.oid = i.inhrelid
			 JOIN pg_namespace n ON n.oid = p.relnamespace
			 WHERE n.nspname = $1 AND p.relname = 'events'
			 ORDER BY c.relname ASC`,
			[s],
		);
		const out: EventsPartitionInfo[] = [];
		for (const row of res.rows) {
			const part = assertSchemaName(row.partition_name);
			const cnt = await this.#pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM "${s}"."${part}"`);
			out.push({
				partition_name: part,
				bound_expr: row.bound_expr,
				row_count: Number(cnt.rows[0]?.n ?? 0),
			});
		}
		return out;
	}

	/**
	 * Safely detaches a cold partition from `events` after enforcing a grace window
	 * (default 48h) unless `force: true`, and records `detached_at` in `archived_partitions`.
	 */
	async detachEventsPartition(
		partitionName: string,
		opts?: { graceWindowHours?: number; force?: boolean; dropAfterDetach?: boolean },
	): Promise<{ detached: boolean; dropped: boolean }> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const s = this.#schema;
		const part = assertSchemaName(partitionName);
		const graceHours = opts?.graceWindowHours ?? 48;

		if (!opts?.force) {
			const arch = await this.#pool.query<{ end_ts: string }>(
				`SELECT end_ts::text FROM "${s}".archived_partitions WHERE partition_name = $1`,
				[part],
			);
			const endTs = arch.rows[0]?.end_ts;
			if (!endTs) {
				throw new Error(`refusing to detach unarchived partition ${part} without force=true`);
			}
			const ageMs = Date.now() - Date.parse(endTs);
			if (ageMs < graceHours * 3600_000) {
				throw new Error(
					`partition ${part} is still within ${graceHours}h grace window (age=${Math.round(ageMs / 3600_000)}h)`,
				);
			}
		}

		await this.#pool.query(`ALTER TABLE "${s}".events DETACH PARTITION "${s}"."${part}"`);
		await this.#pool.query(
			`UPDATE "${s}".archived_partitions SET detached_at = NOW() WHERE partition_name = $1`,
			[part],
		);
		let dropped = false;
		if (opts?.dropAfterDetach) {
			await this.#pool.query(`DROP TABLE IF EXISTS "${s}"."${part}"`);
			dropped = true;
		}
		return { detached: true, dropped };
	}

	async listArchivedPartitions(): Promise<ArchivedPartitionRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const s = this.#schema;
		const res = await this.#pool.query<{
			partition_name: string;
			min_id: string;
			max_id: string;
			start_ts: string;
			end_ts: string;
			row_count: string;
			project_heads: Record<string, ProjectChainHead>;
			iceberg_snapshot_id: string | null;
			archive_uri: string;
			archived_at: string;
			detached_at: string | null;
		}>(
			`SELECT partition_name, min_id::text, max_id::text, start_ts::text, end_ts::text,
			        row_count::text, project_heads, iceberg_snapshot_id, archive_uri,
			        archived_at::text, detached_at::text
			 FROM "${s}".archived_partitions
			 ORDER BY min_id ASC`,
		);
		return res.rows.map((r) => ({
			...r,
			min_id: Number(r.min_id),
			max_id: Number(r.max_id),
			row_count: Number(r.row_count),
		}));
	}

	async #insertEvent(pool: pg.Pool, env: Envelope, compact: string): Promise<void> {
		const item = this.#toBufferedItem(env, compact);
		await this.#insertEventBatch(pool, [item]);
	}

	#toBufferedItem(env: Envelope, compact: string): BufferedEventItem {
		const timing = extractSpanTiming(env);
		return {
			env,
			compact,
			key: eventKeyFor(env, compact),
			parentSpanId: timing.parentSpanId,
			startOffsetUs: timing.startOffsetUs,
			durationUs: timing.durationUs,
		};
	}

	async #insertEventBatch(pool: pg.Pool, batch: BufferedEventItem[]): Promise<void> {
		if (batch.length === 0) return;
		const s = this.#schema;
		const cols = 14;
		const placeholders: string[] = [];
		const params: unknown[] = [];
		for (let i = 0; i < batch.length; i++) {
			const it = batch[i]!;
			const base = i * cols;
			placeholders.push(
				`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}::jsonb)`,
			);
			params.push(
				it.key,
				it.env.ts,
				it.env.source,
				it.env.kind,
				it.env.project ?? null,
				it.env.run_id ?? null,
				it.env.trace_id ?? null,
				it.env.span_id ?? null,
				it.parentSpanId,
				it.startOffsetUs,
				it.durationUs,
				it.env.manifest_hash ?? null,
				it.env.vascular_commit ?? null,
				it.compact,
			);
		}
		if (this.#partitionedEvents) {
			const deduped: BufferedEventItem[] = [];
			const seen = new Set<string>();
			for (const it of batch) {
				if (!seen.has(it.key)) {
					seen.add(it.key);
					deduped.push(it);
				}
			}
			const client = await pool.connect();
			try {
				await client.query("BEGIN");
				const claimRes = await client.query<{ event_key: string }>(
					`INSERT INTO "${s}".event_keys (event_key)
					 SELECT unnest($1::text[])
					 ON CONFLICT (event_key) DO NOTHING
					 RETURNING event_key`,
					[deduped.map((it) => it.key)],
				);
				const claimed = new Set(claimRes.rows.map((r) => r.event_key));
				const fresh = deduped.filter((it) => claimed.has(it.key));
				if (fresh.length > 0) {
					const freshPlaceholders: string[] = [];
					const freshParams: unknown[] = [];
					for (let i = 0; i < fresh.length; i++) {
						const it = fresh[i]!;
						const base = i * cols;
						freshPlaceholders.push(
							`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}::jsonb)`,
						);
						freshParams.push(
							it.key,
							it.env.ts,
							it.env.source,
							it.env.kind,
							it.env.project ?? null,
							it.env.run_id ?? null,
							it.env.trace_id ?? null,
							it.env.span_id ?? null,
							it.parentSpanId,
							it.startOffsetUs,
							it.durationUs,
							it.env.manifest_hash ?? null,
							it.env.vascular_commit ?? null,
							it.compact,
						);
					}
					await client.query(
						`INSERT INTO "${s}".events (
							event_key, ts, source, kind, project, run_id, trace_id,
							span_id, parent_span_id, start_offset_us, duration_us,
							manifest_hash, vascular_commit, envelope
						) VALUES ${freshPlaceholders.join(", ")}
						ON CONFLICT DO NOTHING`,
						freshParams,
					);
				}
				await client.query("COMMIT");
			} catch (err) {
				await client.query("ROLLBACK").catch(() => {});
				throw err;
			} finally {
				client.release();
			}
			return;
		}
		await pool.query(
			`INSERT INTO "${s}".events (
				event_key, ts, source, kind, project, run_id, trace_id,
				span_id, parent_span_id, start_offset_us, duration_us,
				manifest_hash, vascular_commit, envelope
			) VALUES ${placeholders.join(", ")}
			ON CONFLICT DO NOTHING`,
			params,
		);
	}

	#appendSpool(compact: string): void {
		mkdirSync(this.#spoolDir, { recursive: true });
		appendFileSync(this.activeSpoolPath, `${compact}\n`, "utf8");
	}

	/**
	 * Zero-blocking hot-path emitter (<1 µs): enqueues into an in-memory ring buffer
	 * flushed by a micro-batcher every 15ms (or 64 events) via multi-row INSERT + one batched pg_notify.
	 * Terminal transitions trigger an immediate flush.
	 */
	emitBuffered(input: Envelope | string): void {
		const raw = typeof input === "string" ? input : JSON.stringify(input);
		const env = parseEnvelope(raw);
		if (this.#socketClient) {
			this.#socketClient.emitFireAndForget(env);
			return;
		}
		const compact = JSON.stringify(env);
		if (!this.#pool) {
			this.#appendSpool(compact);
			return;
		}
		if (this.#ringBuffer.length >= this.#maxBufferSize) {
			const evicted = this.#ringBuffer.shift();
			if (evicted) {
				this.#appendSpool(evicted.compact);
				this.#droppedCount++;
			}
		}
		this.#ringBuffer.push(this.#toBufferedItem(env, compact));

		if (this.#ringBuffer.length >= this.#batchSize || TERMINAL_EVENT_KINDS.has(env.kind)) {
			void this.flush();
			return;
		}
		if (!this.#flushTimer) {
			this.#flushTimer = setTimeout(() => {
				this.#flushTimer = null;
				void this.flush();
			}, this.#flushIntervalMs);
			this.#flushTimer.unref();
		}
	}

	/**
	 * Flushes all currently buffered events via multi-row INSERT + single batched pg_notify
	 * and self-instruments monotonic `pulse.flush_us` latency.
	 */
	async flush(): Promise<number> {
		if (this.#socketClient) {
			const res = await this.#socketClient.flush();
			this.#lastRustStats = res.stats;
			return res.flushed;
		}
		if (this.#flushTimer) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		if (this.#flushing) {
			await this.#flushing;
			if (this.#ringBuffer.length === 0) return 0;
		}
		if (this.#ringBuffer.length === 0 || !this.#pool) return 0;

		const runFlush = async (): Promise<number> => {
			let totalFlushed = 0;
			while (this.#ringBuffer.length > 0 && this.#pool) {
				const batch = this.#ringBuffer.splice(0, this.#batchSize);
				const startNs = process.hrtime.bigint();
				try {
					await this.#insertEventBatch(this.#pool, batch);
					const last = batch[batch.length - 1]!.env;
					const summary = JSON.stringify({
						ts: last.ts,
						source: last.source,
						kind: last.kind,
						project: last.project ?? null,
						run_id: last.run_id ?? null,
						batch_size: batch.length,
					});
					await this.#pool
						.query("SELECT pg_notify($1, $2)", ["vascular_pulse_events", summary])
						.catch(() => {});
					const flushUs = Math.max(1, Number((process.hrtime.bigint() - startNs) / 1000n));
					this.#lastFlushUs = flushUs;
					this.#flushSamplesUs.push(flushUs);
					if (this.#flushSamplesUs.length > 200) this.#flushSamplesUs.shift();
					this.#batchesFlushed++;
					this.#eventsFlushed += batch.length;
					totalFlushed += batch.length;
				} catch {
					for (const it of batch) this.#appendSpool(it.compact);
				}
			}
			return totalFlushed;
		};

		this.#flushing = runFlush();
		try {
			return await this.#flushing;
		} finally {
			this.#flushing = null;
		}
	}

	async emit(input: Envelope | string): Promise<EmitOutcome> {
		const raw = typeof input === "string" ? input : JSON.stringify(input);
		const env = parseEnvelope(raw);
		const compact = JSON.stringify(env);
		if (this.#socketClient) {
			try {
				return await this.#socketClient.emitSync(env);
			} catch {
				this.#appendSpool(compact);
				return "spooled";
			}
		}
		if (!this.#pool) {
			this.#appendSpool(compact);
			return "spooled";
		}
		try {
			await this.#insertEvent(this.#pool, env, compact);
			const summary = JSON.stringify({
				ts: env.ts,
				source: env.source,
				kind: env.kind,
				project: env.project ?? null,
				run_id: env.run_id ?? null,
			});
			await this.#pool
				.query("SELECT pg_notify($1, $2)", ["vascular_pulse_events", summary])
				.catch(() => {});
			return "stored";
		} catch {
			this.#appendSpool(compact);
			return "spooled";
		}
	}

	async drainSpool(): Promise<number> {
		if (!this.#pool) throw new Error("postgres unavailable (spool-only mode)");
		let drained = 0;
		for (;;) {
			if (!existsSync(this.drainingSpoolPath) && existsSync(this.activeSpoolPath)) {
				renameSync(this.activeSpoolPath, this.drainingSpoolPath);
			}
			if (!existsSync(this.drainingSpoolPath)) break;
			const lines = readFileSync(this.drainingSpoolPath, "utf8")
				.split("\n")
				.map((l) => l.trim())
				.filter(Boolean);
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i]!;
				const env = parseEnvelope(line);
				try {
					await this.#insertEvent(this.#pool, env, line);
					drained++;
				} catch (err) {
					const rest = lines.slice(i);
					writeFileSync(this.drainingSpoolPath, `${rest.join("\n")}\n`, "utf8");
					throw err;
				}
			}
			rmSync(this.drainingSpoolPath, { force: true });
		}
		return drained;
	}

	async queryEventsByRun(runId: string): Promise<Envelope[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<{ envelope: unknown }>(
			`SELECT envelope FROM "${this.#schema}".events WHERE run_id = $1 ORDER BY id ASC`,
			[runId],
		);
		return res.rows.map((r) => parseEnvelope(JSON.stringify(r.envelope)));
	}

	async upsertSeat(seat: PulseSeatRow): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const s = this.#schema;
		await this.#pool.query(
			`INSERT INTO "${s}".seats (seat_id, vendor, status, utilization, resets_at, active_runs, updated_at, meta)
			 VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7::jsonb)
			 ON CONFLICT (seat_id) DO UPDATE SET
				vendor = EXCLUDED.vendor,
				status = EXCLUDED.status,
				utilization = EXCLUDED.utilization,
				resets_at = EXCLUDED.resets_at,
				active_runs = EXCLUDED.active_runs,
				updated_at = NOW(),
				meta = EXCLUDED.meta`,
			[
				seat.seat_id,
				seat.vendor,
				seat.status,
				seat.utilization,
				seat.resets_at,
				seat.active_runs,
				JSON.stringify(seat.meta),
			],
		);
	}

	async listSeats(): Promise<PulseSeatRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<PulseSeatRow>(
			`SELECT seat_id, vendor, status, utilization, resets_at::text, active_runs, meta
			 FROM "${this.#schema}".seats ORDER BY seat_id ASC`,
		);
		return res.rows;
	}

	async recordVerdict(v: PulseVerdictRow): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".verdicts (run_id, project, check_name, status, blocking, summary)
			 VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
			[v.run_id, v.project, v.check_name, v.status, v.blocking, JSON.stringify(v.summary)],
		);
	}

	async getRun(runId: string): Promise<PulseRunRow | null> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<PulseRunRow>(
			`SELECT run_id, idempotency_key, project, role, seat_id, status, container_id,
			        manifest_hash, manifest, exit_code, artifact_hashes,
			        session_id, writer_owner, writer_since::text,
			        tokens_in::double precision AS tokens_in,
			        tokens_out::double precision AS tokens_out,
			        cost_usd
			 FROM "${this.#schema}".runs WHERE run_id = $1`,
			[runId],
		);
		return res.rows[0] ?? null;
	}

	async getRunByKey(idempotencyKey: string): Promise<PulseRunRow | null> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<PulseRunRow>(
			`SELECT run_id, idempotency_key, project, role, seat_id, status, container_id,
			        manifest_hash, manifest, exit_code, artifact_hashes,
			        session_id, writer_owner, writer_since::text,
			        tokens_in::double precision AS tokens_in,
			        tokens_out::double precision AS tokens_out,
			        cost_usd
			 FROM "${this.#schema}".runs WHERE idempotency_key = $1`,
			[idempotencyKey],
		);
		return res.rows[0] ?? null;
	}

	async listRuns(limit = 50, view?: ProjectView): Promise<PulseRunRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const values: unknown[] = [limit];
		const where = view ? `WHERE ${canSeeSql(view, values)}` : "";
		const res = await this.#pool.query<PulseRunRow>(
			`SELECT run_id, idempotency_key, project, role, seat_id, status, container_id,
			        manifest_hash, manifest, exit_code, artifact_hashes,
			        session_id, writer_owner, writer_since::text,
			        tokens_in::double precision AS tokens_in,
			        tokens_out::double precision AS tokens_out,
			        cost_usd
			 FROM "${this.#schema}".runs ${where} ORDER BY started_at DESC LIMIT $1`,
			values,
		);
		return res.rows;
	}

	async acquireWriterLock(runId: string, owner: string): Promise<boolean> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".runs
			 SET writer_owner = $2, writer_since = NOW(), updated_at = NOW()
			 WHERE run_id = $1 AND (writer_owner IS NULL OR writer_owner = $2)`,
			[runId, owner],
		);
		return (res.rowCount ?? 0) === 1;
	}

	async releaseWriterLock(runId: string, owner: string): Promise<boolean> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".runs
			 SET writer_owner = NULL, writer_since = NULL, updated_at = NOW()
			 WHERE run_id = $1 AND writer_owner = $2`,
			[runId, owner],
		);
		return (res.rowCount ?? 0) === 1;
	}

	async listVerdicts(runId: string): Promise<PulseVerdictRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<PulseVerdictRow>(
			`SELECT run_id, project, check_name, status, blocking, summary
			 FROM "${this.#schema}".verdicts WHERE run_id = $1 ORDER BY id ASC`,
			[runId],
		);
		return res.rows;
	}

	async acquireSeatSlot(seatId: string, maxConcurrency: number, utilizationCeiling = 0.9): Promise<boolean> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".seats
			 SET active_runs = active_runs + 1, updated_at = NOW()
			 WHERE seat_id = $1
			   AND status = 'ready'
			   AND COALESCE(utilization, 0) < $2
			   AND active_runs < $3
			 RETURNING seat_id`,
			[seatId, utilizationCeiling, maxConcurrency],
		);
		return (res.rowCount ?? 0) === 1;
	}

	async releaseSeatSlot(seatId: string): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.#pool.query(
			`UPDATE "${this.#schema}".seats
			 SET active_runs = GREATEST(0, active_runs - 1), updated_at = NOW()
			 WHERE seat_id = $1`,
			[seatId],
		);
	}

	async recordSeatUsage(usage: {
		seat_id: string;
		run_id: string;
		project: string;
		tokens_in: number;
		tokens_out: number;
		cost_usd: number;
	}): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".seat_usage (seat_id, run_id, project, tokens_in, tokens_out, cost_usd)
			 VALUES ($1, $2, $3, $4, $5, $6)`,
			[usage.seat_id, usage.run_id, usage.project, usage.tokens_in, usage.tokens_out, usage.cost_usd],
		);
	}

	async seatUsageToday(seatId?: string): Promise<
		{ seat_id: string; runs_today: number; tokens_in_today: number; tokens_out_today: number; cost_usd_today: number }[]
	> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const where = seatId ? `seat_id = $1 AND ` : "";
		const params = seatId ? [seatId] : [];
		const res = await this.#pool.query<{
			seat_id: string;
			runs_today: string;
			tokens_in_today: string;
			tokens_out_today: string;
			cost_usd_today: number;
		}>(
			`SELECT seat_id, COUNT(*)::text AS runs_today,
			        COALESCE(SUM(tokens_in), 0)::text AS tokens_in_today,
			        COALESCE(SUM(tokens_out), 0)::text AS tokens_out_today,
			        COALESCE(SUM(cost_usd), 0)::double precision AS cost_usd_today
			 FROM "${this.#schema}".seat_usage
			 WHERE ${where}recorded_at >= (date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
			 GROUP BY seat_id ORDER BY seat_id ASC`,
			params,
		);
		return res.rows.map((r) => ({
			seat_id: r.seat_id,
			runs_today: Number(r.runs_today),
			tokens_in_today: Number(r.tokens_in_today),
			tokens_out_today: Number(r.tokens_out_today),
			cost_usd_today: Number(r.cost_usd_today),
		}));
	}

	readArtifactBytes(hash: string): Buffer {
		const m = /^sha256:([0-9a-f]{64})$/.exec(hash);
		if (!m) throw new Error(`invalid artifact hash: ${hash}`);
		const hex = m[1]!;
		const p = join(this.#home, "artifacts", "sha256", hex.slice(0, 2), hex);
		const bytes = readFileSync(p);
		const actual = createHash("sha256").update(bytes).digest("hex");
		if (actual !== hex) {
			throw new Error(`artifact integrity mismatch for ${hash}`);
		}
		return bytes;
	}

	async #subscribeChannels(
		channels: readonly string[],
		onNotification: (channel: string, payload: Record<string, unknown>) => void,
	): Promise<() => Promise<void>> {
		if (!this.#pool) {
			return async () => {};
		}
		const pool = this.#pool;
		const channelSet = new Set(channels);
		let closed = false;
		let client: pg.PoolClient | null = null;
		let reconnectTimer: NodeJS.Timeout | null = null;
		let backoffMs = 1_000;

		const notificationHandler = (msg: pg.Notification) => {
			if (!channelSet.has(msg.channel) || !msg.payload) return;
			try {
				const parsed = JSON.parse(msg.payload) as Record<string, unknown>;
				onNotification(msg.channel, parsed);
			} catch {
				// Ignore malformed notifications.
			}
		};

		const detachClient = (dropConnection: boolean) => {
			const c = client;
			client = null;
			if (!c) return;
			c.off("notification", notificationHandler);
			c.off("error", onDisconnect);
			c.off("end", onDisconnect);
			if (dropConnection) {
				try {
					c.release(true);
				} catch {
					// Already released.
				}
			} else {
				void Promise.all(channels.map((ch) => c.query(`UNLISTEN ${ch}`).catch(() => {}))).finally(
					() => {
						try {
							c.release();
						} catch {
							// Already released.
						}
					},
				);
			}
		};

		const scheduleReconnect = () => {
			if (closed || reconnectTimer) return;
			const delay = backoffMs;
			backoffMs = Math.min(backoffMs * 2, 10_000);
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				if (!closed) {
					void connect().catch(() => scheduleReconnect());
				}
			}, delay);
			reconnectTimer.unref();
		};

		const onDisconnect = () => {
			detachClient(true);
			scheduleReconnect();
		};

		const connect = async (): Promise<void> => {
			if (closed) return;
			const c = await pool.connect();
			if (closed) {
				c.release();
				return;
			}
			client = c;
			c.on("notification", notificationHandler);
			c.on("error", onDisconnect);
			c.on("end", onDisconnect);
			try {
				for (const ch of channels) {
					await c.query(`LISTEN ${ch}`);
				}
				backoffMs = 1_000;
			} catch (err) {
				detachClient(true);
				throw err;
			}
		};

		await connect();

		return async () => {
			closed = true;
			if (reconnectTimer) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			detachClient(false);
		};
	}

	async subscribeRunDone(
		onDone: (payload: Record<string, unknown>) => void,
	): Promise<() => Promise<void>> {
		return this.#subscribeChannels(["heartd_run_done"], (_ch, payload) => onDone(payload));
	}

	async subscribeEvents(
		onEvent: (channel: string, payload: Record<string, unknown>) => void,
	): Promise<() => Promise<void>> {
		return this.#subscribeChannels(["heartd_run_done", "vascular_pulse_events"], onEvent);
	}

	async emitModelTrace(input: {
		kind: "model.request" | "model.thinking" | "tool.call" | "tool.result" | "model.usage";
		project: string;
		runId: string;
		seatId?: string;
		model?: string;
		attempt?: number;
		payload: Record<string, unknown>;
	}): Promise<EmitOutcome> {
		return this.emit({
			ts: new Date().toISOString(),
			source: "plexus",
			kind: input.kind,
			project: input.project,
			run_id: input.runId,
			payload: {
				...(input.seatId ? { seat_id: input.seatId } : {}),
				...(input.model ? { model: input.model } : {}),
				...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
				...input.payload,
			},
		});
	}

	async recordTaskSnapshot(input: {
		snapshotId: string;
		runId: string;
		goalId?: string | null;
		project: string;
		repoPath: string;
		baseCommitSha: string;
		goalSpec: string;
		milestonesDag?: unknown[];
		sandboxImageDigest?: string | null;
		kitLockHash?: string | null;
		arteriesAsOfTs?: string;
		outcome?: string;
	}): Promise<TaskSnapshotRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<TaskSnapshotRow>(
			`INSERT INTO "${this.#schema}".task_snapshots (
				snapshot_id, run_id, goal_id, project, repo_path, base_commit_sha, goal_spec,
				milestones_dag, sandbox_image_digest, kit_lock_hash, arteries_as_of_ts, outcome
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, COALESCE($11::timestamptz, NOW()), $12)
			ON CONFLICT (snapshot_id) DO UPDATE SET
				outcome = EXCLUDED.outcome,
				milestones_dag = EXCLUDED.milestones_dag
			RETURNING snapshot_id, run_id, goal_id, project, repo_path, base_commit_sha, goal_spec,
				milestones_dag, sandbox_image_digest, kit_lock_hash, arteries_as_of_ts::text,
				outcome, risk_label, human_steer_note, golden, created_at::text`,
			[
				input.snapshotId,
				input.runId,
				input.goalId ?? null,
				input.project,
				input.repoPath,
				input.baseCommitSha,
				input.goalSpec,
				JSON.stringify(input.milestonesDag ?? []),
				input.sandboxImageDigest ?? null,
				input.kitLockHash ?? null,
				input.arteriesAsOfTs ?? null,
				input.outcome ?? "running",
			],
		);
		return res.rows[0]!;
	}

	async updateTaskSnapshotOutcome(
		runId: string,
		patch: { outcome?: string; riskLabel?: string; humanSteerNote?: string },
	): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.#pool.query(
			`UPDATE "${this.#schema}".task_snapshots
			 SET outcome = COALESCE($2, outcome),
				 risk_label = COALESCE($3, risk_label),
				 human_steer_note = COALESCE($4, human_steer_note)
			 WHERE run_id = $1`,
			[runId, patch.outcome ?? null, patch.riskLabel ?? null, patch.humanSteerNote ?? null],
		);
	}

	async setTaskSnapshotGolden(snapshotId: string, golden: boolean): Promise<boolean> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".task_snapshots SET golden = $2 WHERE snapshot_id = $1`,
			[snapshotId, golden],
		);
		return (res.rowCount ?? 0) > 0;
	}

	async listTaskSnapshots(opts?: { project?: string; goldenOnly?: boolean; limit?: number }): Promise<TaskSnapshotRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const where: string[] = [];
		const params: unknown[] = [];
		if (opts?.project && opts.project !== "all") {
			params.push(opts.project);
			where.push(`project = $${params.length}`);
		}
		if (opts?.goldenOnly) where.push("golden = TRUE");
		params.push(opts?.limit ?? 100);
		const sqlWhere = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
		const res = await this.#pool.query<TaskSnapshotRow>(
			`SELECT snapshot_id, run_id, goal_id, project, repo_path, base_commit_sha, goal_spec,
				milestones_dag, sandbox_image_digest, kit_lock_hash, arteries_as_of_ts::text,
				outcome, risk_label, human_steer_note, golden, created_at::text
			 FROM "${this.#schema}".task_snapshots ${sqlWhere}
			 ORDER BY created_at DESC LIMIT $${params.length}`,
			params,
		);
		return res.rows;
	}

	async acquireFileLease(input: {
		project: string;
		runId: string;
		owner: string;
		mode: "editor" | "rex";
		files: string[];
	}): Promise<FileLeaseRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.releaseFileLease(input.runId, input.owner);
		const uniqueFiles = [...new Set(input.files.map((f) => f.trim()).filter(Boolean))];
		const res = await this.#pool.query<FileLeaseRow>(
			`INSERT INTO "${this.#schema}".file_leases (project, run_id, owner, mode, files)
			 VALUES ($1, $2, $3, $4, $5::jsonb)
			 RETURNING lease_id, project, run_id, owner, mode, files, acquired_at::text, released_at::text`,
			[input.project, input.runId, input.owner, input.mode, JSON.stringify(uniqueFiles)],
		);
		return res.rows[0]!;
	}

	async releaseFileLease(runId: string, owner?: string): Promise<number> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = owner
			? await this.#pool.query(
					`UPDATE "${this.#schema}".file_leases SET released_at = NOW()
					 WHERE run_id = $1 AND owner = $2 AND released_at IS NULL`,
					[runId, owner],
				)
			: await this.#pool.query(
					`UPDATE "${this.#schema}".file_leases SET released_at = NOW()
					 WHERE run_id = $1 AND released_at IS NULL`,
					[runId],
				);
		return res.rowCount ?? 0;
	}

	async listActiveFileLeases(project?: string): Promise<FileLeaseRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res =
			project && project !== "all"
				? await this.#pool.query<FileLeaseRow>(
						`SELECT lease_id, project, run_id, owner, mode, files, acquired_at::text, released_at::text
						 FROM "${this.#schema}".file_leases WHERE project = $1 AND released_at IS NULL
						 ORDER BY acquired_at ASC`,
						[project],
					)
				: await this.#pool.query<FileLeaseRow>(
						`SELECT lease_id, project, run_id, owner, mode, files, acquired_at::text, released_at::text
						 FROM "${this.#schema}".file_leases WHERE released_at IS NULL
						 ORDER BY acquired_at ASC`,
					);
		return res.rows;
	}

	async checkFileLeaseConflict(
		project: string,
		excludeRunId: string,
		files: string[],
	): Promise<{ conflict: boolean; heldFiles: string[]; holder?: FileLeaseRow }> {
		if (files.length === 0) return { conflict: false, heldFiles: [] };
		const active = await this.listActiveFileLeases(project);
		const targetSet = new Set(files.map((f) => f.trim()));
		for (const lease of active) {
			if (lease.run_id === excludeRunId) continue;
			const leaseFiles = Array.isArray(lease.files) ? lease.files : [];
			const overlap = leaseFiles.filter((f) => targetSet.has(f));
			if (overlap.length > 0) {
				return { conflict: true, heldFiles: overlap, holder: lease };
			}
		}
		return { conflict: false, heldFiles: [] };
	}

	async registerProject(input: {
		name: string;
		repoPath: string;
		defaultBranch?: string;
		symbolCount?: number;
	}): Promise<RegisteredProjectRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const projectId = createHash("sha256").update(input.name).digest("hex").slice(0, 16);
		const res = await this.#pool.query<RegisteredProjectRow>(
			`INSERT INTO "${this.#schema}".projects (project_id, name, repo_path, default_branch, last_indexed_at, symbol_count)
			 VALUES ($1, $2, $3, $4, NOW(), $5)
			 ON CONFLICT (name) DO UPDATE SET
				repo_path = EXCLUDED.repo_path,
				default_branch = EXCLUDED.default_branch,
				last_indexed_at = NOW(),
				symbol_count = EXCLUDED.symbol_count
			 RETURNING project_id, name, repo_path, default_branch, registered_at::text, last_indexed_at::text, symbol_count`,
			[projectId, input.name, input.repoPath, input.defaultBranch ?? "main", input.symbolCount ?? 0],
		);
		return res.rows[0]!;
	}

	async listProjects(): Promise<RegisteredProjectRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<RegisteredProjectRow>(
			`SELECT project_id, name, repo_path, default_branch, registered_at::text, last_indexed_at::text, symbol_count
			 FROM "${this.#schema}".projects ORDER BY name ASC`,
		);
		return res.rows;
	}

	async deleteProject(name: string): Promise<boolean> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.#pool.query(`DELETE FROM "${this.#schema}".knowledge_chunks WHERE project = $1`, [name]);
		await this.#pool.query(`DELETE FROM "${this.#schema}".merge_queue WHERE project = $1`, [name]);
		await this.#pool.query(`DELETE FROM "${this.#schema}".merge_queue_state WHERE project = $1`, [name]);
		await this.#pool.query(`DELETE FROM "${this.#schema}".check_cache WHERE project = $1`, [name]);
		await this.#pool.query(`DELETE FROM "${this.#schema}".test_flakes WHERE project = $1`, [name]);
		const res = await this.#pool.query(
			`DELETE FROM "${this.#schema}".projects WHERE name = $1 RETURNING name`,
			[name],
		);
		return (res.rowCount ?? 0) > 0;
	}

	async enqueueMergeEntry(input: {
		entryId: string;
		project: string;
		goalId: string;
		runId: string;
		branch: string;
		candidateSha: string;
		baseBranch?: string;
		lane?: string;
	}): Promise<MergeQueueRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<MergeQueueRow>(
			`INSERT INTO "${this.#schema}".merge_queue
				(entry_id, project, goal_id, run_id, branch, candidate_sha, base_branch, lane, status)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued')
			 ON CONFLICT (project, run_id, candidate_sha) DO UPDATE SET
				updated_at = NOW()
			 RETURNING entry_id, project, goal_id, run_id, branch, candidate_sha, base_branch, lane,
			           status, speculative_base_sha, reconciled_sha, attempt, reason,
			           created_at::text, updated_at::text`,
			[
				input.entryId,
				input.project,
				input.goalId,
				input.runId,
				input.branch,
				input.candidateSha,
				input.baseBranch ?? "main",
				input.lane ?? "default",
			],
		);
		return res.rows[0]!;
	}

	async listMergeQueue(
		project?: string,
		opts?: { statuses?: MergeQueueStatus[]; limit?: number },
	): Promise<MergeQueueRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const values: unknown[] = [];
		const conds: string[] = [];
		if (project && project !== "all") {
			conds.push(`project = $${values.push(project)}`);
		}
		if (opts?.statuses && opts.statuses.length > 0) {
			conds.push(`status = ANY($${values.push(opts.statuses)}::text[])`);
		}
		const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(200, Math.max(1, opts?.limit ?? 100));
		const res = await this.#pool.query<MergeQueueRow>(
			`SELECT entry_id, project, goal_id, run_id, branch, candidate_sha, base_branch, lane,
			        status, speculative_base_sha, reconciled_sha, attempt, reason,
			        created_at::text, updated_at::text
			 FROM "${this.#schema}".merge_queue
			 ${where}
			 ORDER BY created_at ASC
			 LIMIT $${values.push(limit)}`,
			values,
		);
		return res.rows;
	}

	async getMergeQueueEntry(entryId: string): Promise<MergeQueueRow | null> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<MergeQueueRow>(
			`SELECT entry_id, project, goal_id, run_id, branch, candidate_sha, base_branch, lane,
			        status, speculative_base_sha, reconciled_sha, attempt, reason,
			        created_at::text, updated_at::text
			 FROM "${this.#schema}".merge_queue
			 WHERE entry_id = $1`,
			[entryId],
		);
		return res.rows[0] ?? null;
	}

	async updateMergeQueueEntry(
		entryId: string,
		patch: {
			lane?: string;
			status?: MergeQueueStatus;
			speculativeBaseSha?: string | null;
			reconciledSha?: string | null;
			attempt?: number;
			reason?: string | null;
		},
	): Promise<MergeQueueRow | null> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const sets: string[] = ["updated_at = NOW()"];
		const values: unknown[] = [];
		if (patch.lane !== undefined) sets.push(`lane = $${values.push(patch.lane)}`);
		if (patch.status !== undefined) sets.push(`status = $${values.push(patch.status)}`);
		if (patch.speculativeBaseSha !== undefined) {
			sets.push(`speculative_base_sha = $${values.push(patch.speculativeBaseSha)}`);
		}
		if (patch.reconciledSha !== undefined) {
			sets.push(`reconciled_sha = $${values.push(patch.reconciledSha)}`);
		}
		if (patch.attempt !== undefined) sets.push(`attempt = $${values.push(patch.attempt)}`);
		if (patch.reason !== undefined) sets.push(`reason = $${values.push(patch.reason)}`);
		const idIdx = values.push(entryId);
		const res = await this.#pool.query<MergeQueueRow>(
			`UPDATE "${this.#schema}".merge_queue
			 SET ${sets.join(", ")}
			 WHERE entry_id = $${idIdx}
			 RETURNING entry_id, project, goal_id, run_id, branch, candidate_sha, base_branch, lane,
			           status, speculative_base_sha, reconciled_sha, attempt, reason,
			           created_at::text, updated_at::text`,
			values,
		);
		return res.rows[0] ?? null;
	}

	async setMergeQueuePaused(project: string, paused: boolean, reason?: string | null): Promise<MergeQueueStateRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<MergeQueueStateRow>(
			`INSERT INTO "${this.#schema}".merge_queue_state (project, paused, reason, updated_at)
			 VALUES ($1, $2, $3, NOW())
			 ON CONFLICT (project) DO UPDATE SET
				paused = EXCLUDED.paused,
				reason = EXCLUDED.reason,
				updated_at = NOW()
			 RETURNING project, paused, reason, updated_at::text`,
			[project, paused, reason ?? null],
		);
		return res.rows[0]!;
	}

	async getMergeQueueState(project: string): Promise<MergeQueueStateRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<MergeQueueStateRow>(
			`SELECT project, paused, reason, updated_at::text
			 FROM "${this.#schema}".merge_queue_state
			 WHERE project = $1`,
			[project],
		);
		return (
			res.rows[0] ?? {
				project,
				paused: false,
				reason: null,
				updated_at: new Date().toISOString(),
			}
		);
	}

	async listPausedMergeQueues(): Promise<MergeQueueStateRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<MergeQueueStateRow>(
			`SELECT project, paused, reason, updated_at::text
			 FROM "${this.#schema}".merge_queue_state
			 WHERE paused = TRUE
			 ORDER BY project ASC`,
		);
		return res.rows;
	}

	async recoverStaleMergeQueueEntries(project?: string): Promise<number> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const values: unknown[] = [];
		const projClause = project && project !== "all" ? `AND project = $${values.push(project)}` : "";
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".merge_queue
			 SET status = 'queued',
			     speculative_base_sha = NULL,
			     updated_at = NOW(),
			     reason = COALESCE(reason, 'Recovered after control-plane restart')
			 WHERE status IN ('reconciling', 'verifying_gate0') ${projClause}`,
			values,
		);
		return res.rowCount ?? 0;
	}

	async getCheckCache(cacheKey: string): Promise<CheckCacheRow | null> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<CheckCacheRow>(
			`SELECT cache_key, project, check_name, passed, command_hash, inputs_hash, toolchain_hash,
			        commit_sha, log_summary, created_at::text, expires_at::text
			 FROM "${this.#schema}".check_cache
			 WHERE cache_key = $1 AND expires_at > NOW()`,
			[cacheKey],
		);
		return res.rows[0] ?? null;
	}

	async putCheckCache(input: {
		cacheKey: string;
		project: string;
		checkName: string;
		passed: boolean;
		commandHash: string;
		inputsHash: string;
		toolchainHash: string;
		commitSha: string;
		logSummary?: string | null;
		ttlHours?: number;
	}): Promise<void> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const ttlHours = Math.max(1, Math.min(24 * 30, input.ttlHours ?? 24 * 7));
		await this.#pool.query(
			`INSERT INTO "${this.#schema}".check_cache
				(cache_key, project, check_name, passed, command_hash, inputs_hash, toolchain_hash, commit_sha, log_summary, created_at, expires_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW() + ($10::text || ' hours')::interval)
			 ON CONFLICT (cache_key) DO UPDATE SET
				passed = EXCLUDED.passed,
				commit_sha = EXCLUDED.commit_sha,
				log_summary = EXCLUDED.log_summary,
				created_at = NOW(),
				expires_at = EXCLUDED.expires_at`,
			[
				input.cacheKey,
				input.project,
				input.checkName,
				input.passed,
				input.commandHash,
				input.inputsHash,
				input.toolchainHash,
				input.commitSha,
				input.logSummary ?? null,
				String(ttlHours),
			],
		);
	}

	async invalidateCheckCache(project: string, checkName?: string): Promise<number> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = checkName
			? await this.#pool.query(
					`DELETE FROM "${this.#schema}".check_cache WHERE project = $1 AND check_name = $2`,
					[project, checkName],
				)
			: await this.#pool.query(
					`DELETE FROM "${this.#schema}".check_cache WHERE project = $1`,
					[project],
				);
		return res.rowCount ?? 0;
	}

	async findCachedPassForCommit(project: string, commitSha: string): Promise<CheckCacheRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<CheckCacheRow>(
			`SELECT cache_key, project, check_name, passed, command_hash, inputs_hash, toolchain_hash,
			        commit_sha, log_summary, created_at::text, expires_at::text
			 FROM "${this.#schema}".check_cache
			 WHERE project = $1 AND commit_sha = $2 AND passed = TRUE`,
			[project, commitSha],
		);
		return res.rows;
	}

	async recordTestFlake(input: {
		project: string;
		testName: string;
		commitSha?: string | null;
		reason?: string | null;
		quarantine?: boolean;
	}): Promise<TestFlakeRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<TestFlakeRow>(
			`INSERT INTO "${this.#schema}".test_flakes
				(project, test_name, flake_count, quarantined, last_seen_commit, last_reason, updated_at)
			 VALUES ($1, $2, 1, $3, $4, $5, NOW())
			 ON CONFLICT (project, test_name) DO UPDATE SET
				flake_count = "${this.#schema}".test_flakes.flake_count + 1,
				quarantined = EXCLUDED.quarantined,
				last_seen_commit = COALESCE(EXCLUDED.last_seen_commit, "${this.#schema}".test_flakes.last_seen_commit),
				last_reason = COALESCE(EXCLUDED.last_reason, "${this.#schema}".test_flakes.last_reason),
				updated_at = NOW()
			 RETURNING project, test_name, flake_count, quarantined, last_seen_commit, last_reason, updated_at::text`,
			[
				input.project,
				input.testName,
				input.quarantine ?? true,
				input.commitSha ?? null,
				input.reason ?? null,
			],
		);
		return res.rows[0]!;
	}

	async listQuarantinedTests(project: string): Promise<TestFlakeRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<TestFlakeRow>(
			`SELECT project, test_name, flake_count, quarantined, last_seen_commit, last_reason, updated_at::text
			 FROM "${this.#schema}".test_flakes
			 WHERE project = $1 AND quarantined = TRUE
			 ORDER BY flake_count DESC, test_name ASC`,
			[project],
		);
		return res.rows;
	}

	async unquarantineTest(project: string, testName: string): Promise<boolean> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query(
			`UPDATE "${this.#schema}".test_flakes
			 SET quarantined = FALSE, updated_at = NOW()
			 WHERE project = $1 AND test_name = $2`,
			[project, testName],
		);
		return (res.rowCount ?? 0) > 0;
	}

	async countRecentEventsByKind(project: string, kind: string, windowMs: number): Promise<number> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const seconds = Math.max(1, Math.floor(windowMs / 1000));
		const res = await this.#pool.query<{ cnt: string }>(
			`SELECT COUNT(*)::text AS cnt
			 FROM "${this.#schema}".events
			 WHERE project = $1 AND kind = $2 AND ts >= NOW() - ($3::text || ' seconds')::interval`,
			[project, kind, String(seconds)],
		);
		return Number(res.rows[0]?.cnt ?? "0");
	}

	async upsertKnowledgeChunks(
		chunks: {
			chunkId: string;
			project: string;
			sourceKind: "code" | "doc" | "arteries" | "ledger";
			path: string;
			symbol?: string | null;
			content: string;
			embedding?: number[] | null;
		}[],
	): Promise<number> {
		if (!this.#pool) throw new Error("postgres unavailable");
		for (const c of chunks) {
			await this.#pool.query(
				`INSERT INTO "${this.#schema}".knowledge_chunks (chunk_id, project, source_kind, path, symbol, content, embedding)
				 VALUES ($1, $2, $3, $4, $5, $6, $7)
				 ON CONFLICT (chunk_id) DO UPDATE SET
					content = EXCLUDED.content,
					symbol = EXCLUDED.symbol,
					embedding = EXCLUDED.embedding`,
				[c.chunkId, c.project, c.sourceKind, c.path, c.symbol ?? null, c.content, c.embedding ?? null],
			);
		}
		return chunks.length;
	}

	/**
	 * Cerebras narrow-waist hybrid search: fuses Postgres FTS (`ts_rank_cd`) + cosine vector
	 * similarity via Reciprocal Rank Fusion (`RRF k=60`), with optional `asOfTs` cutoff for
	 * leak-free historical eval replay.
	 */
	async searchKnowledgeHybrid(opts: {
		query: string;
		project?: string;
		queryEmbedding?: number[];
		asOfTs?: string;
		limit?: number;
	}): Promise<KnowledgeSearchHit[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const limit = opts.limit ?? 10;
		const where: string[] = [];
		const params: unknown[] = [opts.query];
		if (opts.project && opts.project !== "all") {
			params.push(opts.project);
			where.push(`project = $${params.length}`);
		}
		if (opts.asOfTs) {
			params.push(opts.asOfTs);
			where.push(`created_at <= $${params.length}::timestamptz`);
		}
		const sqlWhere = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
		const res = await this.#pool.query<{
			chunk_id: string;
			project: string;
			source_kind: string;
			path: string;
			symbol: string | null;
			content: string;
			embedding: number[] | null;
			fts_rank: number;
			created_at: string;
		}>(
			`SELECT chunk_id, project, source_kind, path, symbol, content, embedding,
				ts_rank_cd(tsv, plainto_tsquery('english', $1)) AS fts_rank,
				created_at::text
			 FROM "${this.#schema}".knowledge_chunks
			 ${sqlWhere}
			 ORDER BY fts_rank DESC, created_at DESC
			 LIMIT 200`,
			params,
		);

		const rrfK = 60;
		const ftsOrdered = [...res.rows].sort((a, b) => Number(b.fts_rank) - Number(a.fts_rank));
		const ftsRankMap = new Map<string, number>();
		ftsOrdered.forEach((row, idx) => {
			if (Number(row.fts_rank) > 0) ftsRankMap.set(row.chunk_id, idx + 1);
		});

		const vecRankMap = new Map<string, number>();
		if (opts.queryEmbedding && opts.queryEmbedding.length > 0) {
			const qVec = opts.queryEmbedding;
			const scored = res.rows
				.filter((r) => Array.isArray(r.embedding) && r.embedding.length === qVec.length)
				.map((r) => ({ id: r.chunk_id, sim: cosineSimilarity(qVec, r.embedding!) }))
				.sort((a, b) => b.sim - a.sim);
			scored.forEach((s, idx) => {
				if (s.sim > 0) vecRankMap.set(s.id, idx + 1);
			});
		}

		const hits: KnowledgeSearchHit[] = [];
		for (const row of res.rows) {
			const rf = ftsRankMap.get(row.chunk_id);
			const rv = vecRankMap.get(row.chunk_id);
			if (rf === undefined && rv === undefined) continue;
			const score = (rf ? 1 / (rrfK + rf) : 0) + (rv ? 1 / (rrfK + rv) : 0);
			hits.push({
				chunk_id: row.chunk_id,
				project: row.project,
				source_kind: row.source_kind,
				path: row.path,
				symbol: row.symbol,
				content: row.content,
				score,
				created_at: row.created_at,
			});
		}
		hits.sort((a, b) => b.score - a.score);
		return hits.slice(0, limit);
	}

	async recordEvalExperiment(input: {
		experimentId: string;
		name: string;
		evalType: string;
		armALabel: string;
		armBLabel: string;
		configA?: Record<string, unknown>;
		configB?: Record<string, unknown>;
		metrics?: Record<string, unknown>;
		verdict?: string;
		status?: string;
	}): Promise<EvalExperimentRow> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<EvalExperimentRow>(
			`INSERT INTO "${this.#schema}".eval_experiments (
				experiment_id, name, eval_type, arm_a_label, arm_b_label, config_a, config_b, metrics, verdict, status
			) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10)
			ON CONFLICT (experiment_id) DO UPDATE SET
				metrics = EXCLUDED.metrics,
				verdict = EXCLUDED.verdict,
				status = EXCLUDED.status
			RETURNING experiment_id, name, eval_type, arm_a_label, arm_b_label, config_a, config_b, metrics, verdict, status, created_at::text`,
			[
				input.experimentId,
				input.name,
				input.evalType,
				input.armALabel,
				input.armBLabel,
				JSON.stringify(input.configA ?? {}),
				JSON.stringify(input.configB ?? {}),
				JSON.stringify(input.metrics ?? {}),
				input.verdict ?? "running",
				input.status ?? "running",
			],
		);
		return res.rows[0]!;
	}

	async listEvalExperiments(limit = 50): Promise<EvalExperimentRow[]> {
		if (!this.#pool) throw new Error("postgres unavailable");
		const res = await this.#pool.query<EvalExperimentRow>(
			`SELECT experiment_id, name, eval_type, arm_a_label, arm_b_label, config_a, config_b, metrics, verdict, status, created_at::text
			 FROM "${this.#schema}".eval_experiments ORDER BY created_at DESC LIMIT $1`,
			[limit],
		);
		return res.rows;
	}

	async queryTraceSpansByRun(runId: string): Promise<
		{
			id: number;
			ts: string;
			kind: string;
			trace_id: string | null;
			span_id: string | null;
			parent_span_id: string | null;
			start_offset_us: number;
			duration_us: number;
			envelope: Record<string, unknown>;
		}[]
	> {
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.flush();
		const res = await this.#pool.query<{
			id: string;
			ts: string;
			kind: string;
			trace_id: string | null;
			span_id: string | null;
			parent_span_id: string | null;
			start_offset_us: string | null;
			duration_us: string | null;
			envelope: Record<string, unknown>;
		}>(
			`SELECT id::text, ts::text, kind, trace_id, span_id, parent_span_id,
				start_offset_us::text, duration_us::text, envelope
			 FROM "${this.#schema}".events
			 WHERE run_id = $1
			 ORDER BY id ASC`,
			[runId],
		);
		let syntheticOffset = 0;
		return res.rows.map((r) => {
			const payload = (r.envelope.payload ?? {}) as Record<string, unknown>;
			const durUs =
				r.duration_us !== null
					? Number(r.duration_us)
					: typeof payload.duration_us === "number"
						? Math.round(payload.duration_us)
						: typeof r.envelope.duration_ms === "number"
							? Math.round(Number(r.envelope.duration_ms) * 1000)
							: 1000;
			const startUs =
				r.start_offset_us !== null
					? Number(r.start_offset_us)
					: typeof payload.start_offset_us === "number"
						? Math.round(payload.start_offset_us)
						: syntheticOffset;
			syntheticOffset = Math.max(syntheticOffset, startUs + durUs);
			return {
				id: Number(r.id),
				ts: r.ts,
				kind: r.kind,
				trace_id: r.trace_id,
				span_id: r.span_id,
				parent_span_id: r.parent_span_id,
				start_offset_us: startUs,
				duration_us: Math.max(1, durUs),
				envelope: r.envelope,
			};
		});
	}

	/**
	 * Layer 3 Tamper-Evident Verification: walks rows in `events` ordered by `id ASC`
	 * (optionally incrementally from `afterId` + `projectHeads` seed) and verifies per-project
	 * `prev_hash` linkage and `sha256(prev_hash|id|event_key|envelope::text)`.
	 */
	async verifyHashChain(opts?: HashChainVerifyOptions): Promise<HashChainVerifyResult> {
		if (this.#socketClient && !opts?.afterId && !opts?.projectHeads && !opts?.project) {
			const res = await this.#socketClient.verify();
			return { ...res, projectHeads: res.projectHeads ?? {} };
		}
		if (!this.#pool) throw new Error("postgres unavailable");
		await this.flush();

		const whereClauses: string[] = [];
		const params: unknown[] = [];
		if (typeof opts?.afterId === "number" && opts.afterId > 0) {
			params.push(opts.afterId);
			whereClauses.push(`id > $${params.length}`);
		}
		if (opts?.project) {
			params.push(opts.project);
			whereClauses.push(`coalesce(project, '__global__') = $${params.length}`);
		}
		const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

		const res = await this.#pool.query<{
			id: string;
			event_key: string;
			envelope_text: string;
			prev_hash: string;
			event_hash: string;
			chain_key: string;
		}>(
			`SELECT id::text, event_key, envelope::text AS envelope_text,
			        prev_hash, event_hash, coalesce(project, '__global__') AS chain_key
			 FROM "${this.#schema}".events
			 ${whereSql}
			 ORDER BY id ASC`,
			params,
		);

		const expectedPrevByProject = new Map<string, string>();
		const projectHeads: Record<string, ProjectChainHead> = {};
		if (opts?.projectHeads) {
			for (const [proj, hash] of Object.entries(opts.projectHeads)) {
				expectedPrevByProject.set(proj, hash);
			}
		}

		let headId: number | null = opts?.afterId ?? null;
		let headHash: string | null = null;

		for (const row of res.rows) {
			const idNum = Number(row.id);
			const expectedPrev = expectedPrevByProject.get(row.chain_key) ?? PULSE_GENESIS_HASH;
			if (row.prev_hash !== expectedPrev) {
				return {
					ok: false,
					checkedRows: res.rows.length,
					headId,
					headHash,
					projectHeads,
					firstTamperedId: idNum,
					reason: `row ${idNum} prev_hash mismatch (broken chain link for ${row.chain_key})`,
				};
			}
			const recomputed = createHash("sha256")
				.update(`${row.prev_hash}|${row.id}|${row.event_key}|${row.envelope_text}`, "utf8")
				.digest("hex");
			if (recomputed !== row.event_hash) {
				return {
					ok: false,
					checkedRows: res.rows.length,
					headId,
					headHash,
					projectHeads,
					firstTamperedId: idNum,
					reason: `row ${idNum} event_hash mismatch (content altered)`,
				};
			}
			expectedPrevByProject.set(row.chain_key, row.event_hash);
			projectHeads[row.chain_key] = { max_id: idNum, event_hash: row.event_hash };
			headId = idNum;
			headHash = row.event_hash;
		}

		return {
			ok: true,
			checkedRows: res.rows.length,
			headId,
			headHash,
			projectHeads,
			firstTamperedId: null,
			reason: null,
		};
	}

	async close(): Promise<void> {
		await this.flush().catch(() => {});
		if (this.#socketClient) await this.#socketClient.close().catch(() => {});
		if (this.#pool) await this.#pool.end();
	}
}

export interface PruneDurableResult {
	prunedWorkflows: number;
	prunedTables: Record<string, number>;
}

/**
 * Prunes finished `pi_durable` workflow journals older than `olderThanDays` (default 14)
 * from a `pi_durable` schema so finished runs don't bloat Postgres at multi-project scale.
 * Active, running, or parked workflows are never touched.
 */
export async function pruneCompletedDurableWorkflows(
	pool: pg.Pool,
	piDurableSchema: string,
	opts?: { olderThanDays?: number; dryRun?: boolean },
): Promise<PruneDurableResult> {
	const s = assertSchemaName(piDurableSchema);
	const days = Math.max(0, opts?.olderThanDays ?? 14);
	const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();

	const tablesRes = await pool.query<{ table_name: string }>(
		`SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
		[s],
	);
	const tableSet = new Set(tablesRes.rows.map((r) => r.table_name));
	const wfTable = tableSet.has("workflows")
		? "workflows"
		: tableSet.has("pi_durable_workflows")
			? "pi_durable_workflows"
			: null;
	if (!wfTable) {
		return { prunedWorkflows: 0, prunedTables: {} };
	}

	const colsRes = await pool.query<{ column_name: string }>(
		`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
		[s, wfTable],
	);
	const cols = new Set(colsRes.rows.map((r) => r.column_name));
	const idCol = cols.has("id") ? "id" : cols.has("workflow_id") ? "workflow_id" : null;
	const statusCol = cols.has("status") ? "status" : null;
	const tsCol = cols.has("updated_at")
		? "updated_at"
		: cols.has("completed_at")
			? "completed_at"
			: cols.has("created_at")
				? "created_at"
				: null;
	if (!idCol || !statusCol || !tsCol) {
		return { prunedWorkflows: 0, prunedTables: {} };
	}

	const candidates = await pool.query<{ id: string }>(
		`SELECT "${idCol}"::text AS id
		 FROM "${s}"."${wfTable}"
		 WHERE "${statusCol}" IN ('completed', 'failed', 'cancelled')
		   AND "${tsCol}" < $1::timestamptz`,
		[cutoffIso],
	);
	const ids = candidates.rows.map((r) => r.id);
	if (ids.length === 0 || opts?.dryRun) {
		return { prunedWorkflows: ids.length, prunedTables: {} };
	}

	const prunedTables: Record<string, number> = {};
	const childTables = [...tableSet].filter((t) => t !== wfTable);
	for (const child of childTables) {
		const childColsRes = await pool.query<{ column_name: string }>(
			`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
			[s, child],
		);
		const childCols = new Set(childColsRes.rows.map((r) => r.column_name));
		if (childCols.has("workflow_id")) {
			const del = await pool.query(
				`DELETE FROM "${s}"."${child}" WHERE workflow_id::text = ANY($1::text[])`,
				[ids],
			);
			prunedTables[child] = del.rowCount ?? 0;
		}
	}
	const delWf = await pool.query(
		`DELETE FROM "${s}"."${wfTable}" WHERE "${idCol}"::text = ANY($1::text[])`,
		[ids],
	);
	prunedTables[wfTable] = delWf.rowCount ?? 0;
	return { prunedWorkflows: delWf.rowCount ?? 0, prunedTables };
}

function cosineSimilarity(a: number[], b: number[]): number {
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i]! * b[i]!;
		normA += a[i]! * a[i]!;
		normB += b[i]! * b[i]!;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
