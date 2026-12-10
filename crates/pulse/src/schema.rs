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
    last_hash TEXT;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('vascular:pulse:chain:' || TG_TABLE_SCHEMA));
    SELECT event_hash INTO last_hash
    FROM "{s}".events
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
    tokens_out BIGINT NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS seat_usage_seat_ts_idx ON "{s}".seat_usage (seat_id, recorded_at DESC);
"#
    )
}

pub async fn ensure_schema(client: &Client, schema: &SchemaName) -> Result<()> {
    client.batch_execute(&schema_ddl(schema)).await?;
    Ok(())
}
