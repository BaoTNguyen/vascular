use std::fmt;

use tokio_postgres::Client;

use crate::error::{PulseError, Result};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SchemaName(String);

impl SchemaName {
    pub fn parse(raw: impl Into<String>) -> Result<Self> {
        let s = raw.into();
        let bytes = s.as_bytes();
        let valid_len = !bytes.is_empty() && bytes.len() <= 63;
        let valid_first = bytes.first().is_some_and(u8::is_ascii_lowercase);
        let valid_rest = bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_');
        if !(valid_len && valid_first && valid_rest) {
            return Err(PulseError::InvalidSchemaName(s));
        }
        Ok(Self(s))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for SchemaName {
    fn default() -> Self {
        Self("pulse".to_owned())
    }
}

impl fmt::Display for SchemaName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

pub fn schema_ddl(schema: &SchemaName) -> String {
    let s = schema.as_str();
    format!(
        r#"
CREATE SCHEMA IF NOT EXISTS "{s}";

CREATE TABLE IF NOT EXISTS "{s}".events (
    id BIGSERIAL PRIMARY KEY,
    event_key TEXT NOT NULL UNIQUE,
    ts TIMESTAMPTZ NOT NULL,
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
);

ALTER TABLE "{s}".events ADD COLUMN IF NOT EXISTS parent_span_id TEXT;
ALTER TABLE "{s}".events ADD COLUMN IF NOT EXISTS start_offset_us BIGINT;
ALTER TABLE "{s}".events ADD COLUMN IF NOT EXISTS duration_us BIGINT;
ALTER TABLE "{s}".events ADD COLUMN IF NOT EXISTS prev_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE "{s}".events ADD COLUMN IF NOT EXISTS event_hash TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS events_run_id_idx ON "{s}".events (run_id, id);
CREATE INDEX IF NOT EXISTS events_trace_span_idx ON "{s}".events (trace_id, span_id);
CREATE INDEX IF NOT EXISTS events_project_kind_ts_idx ON "{s}".events (project, kind, ts DESC);
CREATE INDEX IF NOT EXISTS events_project_chain_idx ON "{s}".events (coalesce(project, '__global__'), id DESC);

CREATE TABLE IF NOT EXISTS "{s}".archived_partitions (
    partition_name TEXT PRIMARY KEY,
    min_id BIGINT NOT NULL,
    max_id BIGINT NOT NULL,
    start_ts TIMESTAMPTZ NOT NULL,
    end_ts TIMESTAMPTZ NOT NULL,
    row_count BIGINT NOT NULL,
    project_heads JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    iceberg_snapshot_id TEXT,
    archive_uri TEXT NOT NULL,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    detached_at TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION "{s}".pulse_reject_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'pulse.events is immutable (append-only)';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_no_mutate ON "{s}".events;
CREATE TRIGGER events_no_mutate
    BEFORE UPDATE OR DELETE OR TRUNCATE ON "{s}".events
    FOR EACH STATEMENT EXECUTE FUNCTION "{s}".pulse_reject_mutation();

CREATE OR REPLACE FUNCTION "{s}".pulse_chain_event_hash() RETURNS trigger AS $$
DECLARE
    chain_key TEXT;
    last_hash TEXT;
BEGIN
    chain_key := coalesce(NEW.project, '__global__');
    PERFORM pg_advisory_xact_lock(hashtext('vascular:pulse:chain:' || TG_TABLE_SCHEMA || ':' || chain_key));
    SELECT event_hash INTO last_hash
    FROM "{s}".events
    WHERE coalesce(project, '__global__') = chain_key
    ORDER BY id DESC
    LIMIT 1;
    IF last_hash IS NULL OR last_hash = '' THEN
        last_hash := '0000000000000000000000000000000000000000000000000000000000000000';
    END IF;
    NEW.prev_hash := last_hash;
    NEW.event_hash := encode(
        sha256(convert_to(NEW.prev_hash || '|' || NEW.id::text || '|' || NEW.event_key || '|' || NEW.envelope::text, 'UTF8')),
        'hex'
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_hash_chain ON "{s}".events;
CREATE TRIGGER events_hash_chain
    BEFORE INSERT ON "{s}".events
    FOR EACH ROW EXECUTE FUNCTION "{s}".pulse_chain_event_hash();

CREATE TABLE IF NOT EXISTS "{s}".runs (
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
    artifact_hashes JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    session_id TEXT,
    writer_owner TEXT,
    writer_since TIMESTAMPTZ,
    tokens_in BIGINT NOT NULL DEFAULT 0,
    tokens_out BIGINT NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0
);

ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS writer_owner TEXT;
ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS writer_since TIMESTAMPTZ;
ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS tokens_in BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS tokens_out BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS runs_status_idx ON "{s}".runs (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS "{s}".seats (
    seat_id TEXT PRIMARY KEY,
    vendor TEXT NOT NULL,
    status TEXT NOT NULL,
    utilization DOUBLE PRECISION,
    resets_at TIMESTAMPTZ,
    active_runs INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    meta JSONB NOT NULL DEFAULT '{{}}'::jsonb
);

CREATE TABLE IF NOT EXISTS "{s}".artifacts (
    hash TEXT PRIMARY KEY,
    media_type TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    rel_path TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "{s}".verdicts (
    id BIGSERIAL PRIMARY KEY,
    run_id TEXT NOT NULL,
    project TEXT NOT NULL,
    check_name TEXT NOT NULL,
    status TEXT NOT NULL,
    blocking BOOLEAN NOT NULL,
    summary JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS verdicts_run_id_idx ON "{s}".verdicts (run_id, id);

CREATE TABLE IF NOT EXISTS "{s}".seat_usage (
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

ALTER TABLE "{s}".runs ADD COLUMN IF NOT EXISTS tokens_cached BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "{s}".seat_usage ADD COLUMN IF NOT EXISTS tokens_cached BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS seat_usage_seat_ts_idx ON "{s}".seat_usage (seat_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS "{s}".task_snapshots (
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
CREATE INDEX IF NOT EXISTS task_snapshots_project_idx ON "{s}".task_snapshots (project, created_at DESC);

CREATE TABLE IF NOT EXISTS "{s}".file_leases (
    lease_id BIGSERIAL PRIMARY KEY,
    project TEXT NOT NULL,
    run_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    mode TEXT NOT NULL,
    files JSONB NOT NULL DEFAULT '[]'::jsonb,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    released_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS file_leases_active_idx ON "{s}".file_leases (project, released_at);

CREATE TABLE IF NOT EXISTS "{s}".projects (
    project_id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    repo_path TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_indexed_at TIMESTAMPTZ,
    symbol_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS "{s}".knowledge_chunks (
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
CREATE INDEX IF NOT EXISTS knowledge_chunks_tsv_idx ON "{s}".knowledge_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS knowledge_chunks_proj_ts_idx ON "{s}".knowledge_chunks (project, created_at DESC);

CREATE TABLE IF NOT EXISTS "{s}".eval_experiments (
    experiment_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    eval_type TEXT NOT NULL,
    arm_a_label TEXT NOT NULL,
    arm_b_label TEXT NOT NULL,
    config_a JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    config_b JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    metrics JSONB NOT NULL DEFAULT '{{}}'::jsonb,
    verdict TEXT NOT NULL DEFAULT 'running',
    status TEXT NOT NULL DEFAULT 'running',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
"#
    )
}

/// Generates strict least-privilege SQL grants for a dedicated runtime role
/// (e.g. `vascular_writer`) that has only SELECT/INSERT on `events` and cannot
/// mutate rows, truncate the table, or drop immutability triggers.
pub fn least_privilege_role_ddl(schema: &SchemaName, role: &SchemaName) -> String {
    let s = schema.as_str();
    let r = role.as_str();
    format!(
        r#"
GRANT USAGE ON SCHEMA "{s}" TO "{r}";
REVOKE ALL ON TABLE "{s}".events FROM "{r}";
GRANT SELECT, INSERT ON TABLE "{s}".events TO "{r}";
GRANT USAGE, SELECT ON SEQUENCE "{s}".events_id_seq TO "{r}";
"#
    )
}

pub async fn ensure_schema(client: &Client, schema: &SchemaName) -> Result<()> {
    client.batch_execute(&schema_ddl(schema)).await?;
    Ok(())
}
