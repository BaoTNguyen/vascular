use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_postgres::{Client, NoTls};
use vascular_contracts::envelope::Envelope;
use vascular_contracts::parse_envelope;

use crate::artifacts::{ArtifactStore, StoredArtifact, sha256_prefixed};
use crate::error::{PulseError, Result};
use crate::schema::{SchemaName, ensure_schema};
use crate::spool::Spool;

pub const PULSE_GENESIS_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

/// Monotonic microsecond timer backed by `std::time::Instant::now()`.
/// Never subtracts wall-clock timestamps, preventing NTP skew or negative span bars.
#[derive(Clone, Copy, Debug)]
pub struct MonotonicTimer {
    root: Instant,
}

impl MonotonicTimer {
    pub fn start() -> Self {
        Self {
            root: Instant::now(),
        }
    }

    pub fn offset_us(&self) -> u64 {
        self.root.elapsed().as_micros() as u64
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HashChainVerification {
    pub ok: bool,
    pub checked_rows: usize,
    pub head_id: Option<i64>,
    pub head_hash: Option<String>,
    pub first_tampered_id: Option<i64>,
    pub reason: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EmitOutcome {
    Stored,
    Spooled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunRecord {
    pub run_id: String,
    pub idempotency_key: String,
    pub project: String,
    pub role: Option<String>,
    pub seat_id: Option<String>,
    pub status: String,
    pub container_id: Option<String>,
    pub manifest_hash: String,
    pub manifest: Value,
    pub exit_code: Option<i32>,
    pub artifact_hashes: Value,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub writer_owner: Option<String>,
    #[serde(default)]
    pub writer_since: Option<DateTime<Utc>>,
    #[serde(default)]
    pub tokens_in: i64,
    #[serde(default)]
    pub tokens_out: i64,
    #[serde(default)]
    pub cost_usd: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatRecord {
    pub seat_id: String,
    pub vendor: String,
    pub status: String,
    pub utilization: Option<f64>,
    pub resets_at: Option<DateTime<Utc>>,
    pub active_runs: i32,
    pub meta: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VerdictRecord {
    pub run_id: String,
    pub project: String,
    pub check_name: String,
    pub status: String,
    pub blocking: bool,
    pub summary: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatUsageRecord {
    pub seat_id: String,
    pub run_id: String,
    pub project: String,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost_usd: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatUsageSummary {
    pub seat_id: String,
    pub runs_today: i64,
    pub tokens_in_today: i64,
    pub tokens_out_today: i64,
    pub cost_usd_today: f64,
}

pub struct PulseStore {
    client: Option<Client>,
    schema: SchemaName,
    spool: Spool,
    artifacts: ArtifactStore,
}

fn event_key_for(env: &Envelope, raw_json: &str) -> String {
    if let Some(id) = env.known.id.as_deref() {
        return format!("id:{id}");
    }
    sha256_prefixed(raw_json.as_bytes())
}

impl PulseStore {
    pub async fn connect(dsn: &str, schema: SchemaName, home: impl AsRef<Path>) -> Result<Self> {
        let (client, connection) = tokio_postgres::connect(dsn, NoTls).await?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        ensure_schema(&client, &schema).await?;
        Ok(Self {
            client: Some(client),
            schema,
            spool: Spool::new(&home),
            artifacts: ArtifactStore::new(&home),
        })
    }

    pub fn spool_only(schema: SchemaName, home: impl AsRef<Path>) -> Self {
        Self {
            client: None,
            schema,
            spool: Spool::new(&home),
            artifacts: ArtifactStore::new(&home),
        }
    }

    pub fn schema(&self) -> &SchemaName {
        &self.schema
    }

    pub fn artifacts(&self) -> &ArtifactStore {
        &self.artifacts
    }

    pub fn spool(&self) -> &Spool {
        &self.spool
    }

    fn require_client(&self) -> Result<&Client> {
        self.client.as_ref().ok_or(PulseError::Disconnected)
    }

    async fn insert_event_row(&self, client: &Client, env: &Envelope, raw: &str) -> Result<()> {
        let s = self.schema.as_str();
        let key = event_key_for(env, raw);
        let ts = env.known.ts;
        let value: Value = serde_json::from_str(raw)?;
        let parent_span_id = value
            .get("parent_span_id")
            .and_then(Value::as_str)
            .or_else(|| {
                value
                    .pointer("/payload/parent_span_id")
                    .and_then(Value::as_str)
            })
            .map(ToOwned::to_owned);
        let start_offset_us = value
            .pointer("/payload/start_offset_us")
            .and_then(Value::as_i64);
        let duration_us = value
            .pointer("/payload/duration_us")
            .and_then(Value::as_i64)
            .or_else(|| {
                value
                    .get("duration_ms")
                    .and_then(Value::as_f64)
                    .map(|ms| (ms * 1000.0).round() as i64)
            });
        let sql = format!(
            r#"
            INSERT INTO "{s}".events (
                event_key, ts, source, kind, project, run_id, trace_id,
                span_id, parent_span_id, start_offset_us, duration_us,
                manifest_hash, vascular_commit, envelope
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            ON CONFLICT (event_key) DO NOTHING
            "#
        );
        client
            .execute(
                &sql,
                &[
                    &key,
                    &ts,
                    &env.known.source.to_string(),
                    &env.known.kind.to_string(),
                    &env.known.project,
                    &env.known.run_id,
                    &env.known.trace_id,
                    &env.known.span_id,
                    &parent_span_id,
                    &start_offset_us,
                    &duration_us,
                    &value
                        .get("manifest_hash")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    &value
                        .get("vascular_commit")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    &value,
                ],
            )
            .await?;
        Ok(())
    }

    /// Walks every row in `events` ordered by `id ASC` and cryptographically verifies
    /// both `prev_hash` linkage and `sha256(prev_hash|id|event_key|envelope::text)`.
    pub async fn verify_hash_chain(&self) -> Result<HashChainVerification> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"SELECT id, event_key, envelope::text, prev_hash, event_hash, coalesce(project, '__global__')
               FROM "{s}".events ORDER BY id ASC"#
        );
        let rows = client.query(&sql, &[]).await?;
        let mut expected_prev_by_project: BTreeMap<String, String> = BTreeMap::new();
        let mut head_id: Option<i64> = None;
        let mut head_hash: Option<String> = None;

        for row in &rows {
            let id: i64 = row.get(0);
            let event_key: String = row.get(1);
            let envelope_text: String = row.get(2);
            let prev_hash: String = row.get(3);
            let event_hash: String = row.get(4);
            let chain_key: String = row.get(5);

            let expected_prev = expected_prev_by_project
                .get(&chain_key)
                .map(String::as_str)
                .unwrap_or(PULSE_GENESIS_HASH);

            if prev_hash != expected_prev {
                return Ok(HashChainVerification {
                    ok: false,
                    checked_rows: rows.len(),
                    head_id,
                    head_hash,
                    first_tampered_id: Some(id),
                    reason: Some(format!(
                        "row {id} prev_hash mismatch (broken chain link for {chain_key})"
                    )),
                });
            }
            let preimage = format!("{prev_hash}|{id}|{event_key}|{envelope_text}");
            let prefixed = sha256_prefixed(preimage.as_bytes());
            let recomputed = prefixed.strip_prefix("sha256:").unwrap_or(&prefixed);
            if recomputed != event_hash {
                return Ok(HashChainVerification {
                    ok: false,
                    checked_rows: rows.len(),
                    head_id,
                    head_hash,
                    first_tampered_id: Some(id),
                    reason: Some(format!("row {id} event_hash mismatch (content altered)")),
                });
            }
            expected_prev_by_project.insert(chain_key, event_hash.clone());
            head_id = Some(id);
            head_hash = Some(event_hash);
        }

        Ok(HashChainVerification {
            ok: true,
            checked_rows: rows.len(),
            head_id,
            head_hash,
            first_tampered_id: None,
            reason: None,
        })
    }

    pub fn spool_line(&self, line: &str) -> Result<()> {
        self.spool.append_line(line)?;
        Ok(())
    }

    /// Inserts a batch of validated JSON envelopes in a single multi-row statement
    /// followed by one batched `pg_notify('vascular_pulse_events', ...)`, falling back
    /// to the crash-safe disk spool if Postgres is unavailable.
    pub async fn emit_batch_json(&self, raw_items: &[String]) -> Result<EmitOutcome> {
        if raw_items.is_empty() {
            return Ok(EmitOutcome::Stored);
        }
        let Some(client) = &self.client else {
            for line in raw_items {
                self.spool.append_line(line)?;
            }
            return Ok(EmitOutcome::Spooled);
        };

        let mut last_summary: Option<String> = None;
        for raw in raw_items {
            let env = parse_envelope(raw)?;
            let compact = serde_json::to_string(&env)?;
            if let Err(PulseError::Postgres(_)) =
                self.insert_event_row(client, &env, &compact).await
            {
                self.spool.append_line(&compact)?;
                continue;
            }
            last_summary = Some(
                serde_json::json!({
                    "ts": env.known.ts,
                    "source": env.known.source.to_string(),
                    "kind": env.known.kind.to_string(),
                    "project": env.known.project,
                    "run_id": env.known.run_id,
                    "batch_size": raw_items.len(),
                })
                .to_string(),
            );
        }

        if let Some(summary) = last_summary {
            let _ = client
                .execute(
                    "SELECT pg_notify($1, $2)",
                    &[&"vascular_pulse_events", &summary],
                )
                .await;
        }
        Ok(EmitOutcome::Stored)
    }

    pub async fn emit_json(&self, raw_json: &str) -> Result<EmitOutcome> {
        let env = parse_envelope(raw_json)?;
        let compact = serde_json::to_string(&env)?;
        let Some(client) = &self.client else {
            self.spool.append_line(&compact)?;
            return Ok(EmitOutcome::Spooled);
        };
        match self.insert_event_row(client, &env, &compact).await {
            Ok(()) => Ok(EmitOutcome::Stored),
            Err(PulseError::Postgres(_)) => {
                self.spool.append_line(&compact)?;
                Ok(EmitOutcome::Spooled)
            }
            Err(other) => Err(other),
        }
    }

    pub async fn drain_spool(&self) -> Result<usize> {
        let client = self.require_client()?;
        let mut drained = 0usize;
        loop {
            let pending = self.spool.take_pending()?;
            if pending.is_empty() {
                break;
            }
            for (idx, line) in pending.iter().enumerate() {
                let env = parse_envelope(line)?;
                if let Err(err) = self.insert_event_row(client, &env, line).await {
                    self.spool.restore_remaining(&pending[idx..])?;
                    return Err(err);
                }
                drained += 1;
            }
            self.spool.mark_drained()?;
        }
        Ok(drained)
    }

    pub async fn query_events_by_run(&self, run_id: &str) -> Result<Vec<Envelope>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(r#"SELECT envelope FROM "{s}".events WHERE run_id = $1 ORDER BY id ASC"#);
        let rows = client.query(&sql, &[&run_id]).await?;
        rows.into_iter()
            .map(|row| {
                let val: Value = row.get(0);
                let raw = serde_json::to_string(&val)?;
                Ok(parse_envelope(&raw)?)
            })
            .collect()
    }

    pub async fn upsert_run(&self, run: &RunRecord) -> Result<()> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let finished = matches!(
            run.status.as_str(),
            "completed" | "failed" | "timeout" | "killed" | "crashed"
        );
        let finished_at: Option<DateTime<Utc>> = finished.then(Utc::now);
        let sql = format!(
            r#"
            INSERT INTO "{s}".runs (
                run_id, idempotency_key, project, role, seat_id, status, container_id,
                manifest_hash, manifest, updated_at, finished_at, exit_code, artifact_hashes,
                session_id, writer_owner, writer_since, tokens_in, tokens_out, cost_usd
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11, $12, $13, $14, $15, $16, $17, $18)
            ON CONFLICT (run_id) DO UPDATE SET
                status = EXCLUDED.status,
                seat_id = COALESCE(EXCLUDED.seat_id, "{s}".runs.seat_id),
                container_id = COALESCE(EXCLUDED.container_id, "{s}".runs.container_id),
                updated_at = NOW(),
                finished_at = COALESCE(EXCLUDED.finished_at, "{s}".runs.finished_at),
                exit_code = COALESCE(EXCLUDED.exit_code, "{s}".runs.exit_code),
                artifact_hashes = EXCLUDED.artifact_hashes,
                session_id = COALESCE(EXCLUDED.session_id, "{s}".runs.session_id),
                tokens_in = GREATEST("{s}".runs.tokens_in, EXCLUDED.tokens_in),
                tokens_out = GREATEST("{s}".runs.tokens_out, EXCLUDED.tokens_out),
                cost_usd = GREATEST("{s}".runs.cost_usd, EXCLUDED.cost_usd)
            "#
        );
        client
            .execute(
                &sql,
                &[
                    &run.run_id,
                    &run.idempotency_key,
                    &run.project,
                    &run.role,
                    &run.seat_id,
                    &run.status,
                    &run.container_id,
                    &run.manifest_hash,
                    &run.manifest,
                    &finished_at,
                    &run.exit_code,
                    &run.artifact_hashes,
                    &run.session_id,
                    &run.writer_owner,
                    &run.writer_since,
                    &run.tokens_in,
                    &run.tokens_out,
                    &run.cost_usd,
                ],
            )
            .await?;
        Ok(())
    }

    pub async fn set_run_session_id(&self, run_id: &str, session_id: &str) -> Result<()> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"UPDATE "{s}".runs SET session_id = $2, updated_at = NOW() WHERE run_id = $1"#
        );
        client.execute(&sql, &[&run_id, &session_id]).await?;
        Ok(())
    }

    pub async fn add_run_usage(
        &self,
        run_id: &str,
        tokens_in: i64,
        tokens_out: i64,
        cost_usd: f64,
    ) -> Result<()> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            UPDATE "{s}".runs
            SET tokens_in = tokens_in + $2,
                tokens_out = tokens_out + $3,
                cost_usd = cost_usd + $4,
                updated_at = NOW()
            WHERE run_id = $1
            "#
        );
        client
            .execute(&sql, &[&run_id, &tokens_in, &tokens_out, &cost_usd])
            .await?;
        Ok(())
    }

    pub async fn acquire_writer_lock(&self, run_id: &str, owner: &str) -> Result<bool> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            UPDATE "{s}".runs
            SET writer_owner = $2, writer_since = NOW(), updated_at = NOW()
            WHERE run_id = $1 AND (writer_owner IS NULL OR writer_owner = $2)
            "#
        );
        let updated = client.execute(&sql, &[&run_id, &owner]).await?;
        Ok(updated == 1)
    }

    pub async fn release_writer_lock(&self, run_id: &str, owner: &str) -> Result<bool> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            UPDATE "{s}".runs
            SET writer_owner = NULL, writer_since = NULL, updated_at = NOW()
            WHERE run_id = $1 AND writer_owner = $2
            "#
        );
        let updated = client.execute(&sql, &[&run_id, &owner]).await?;
        Ok(updated == 1)
    }

    pub async fn get_run(&self, run_id: &str) -> Result<Option<RunRecord>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            SELECT run_id, idempotency_key, project, role, seat_id, status, container_id,
                   manifest_hash, manifest, exit_code, artifact_hashes,
                   session_id, writer_owner, writer_since, tokens_in, tokens_out, cost_usd
            FROM "{s}".runs WHERE run_id = $1
            "#
        );
        let Some(row) = client.query_opt(&sql, &[&run_id]).await? else {
            return Ok(None);
        };
        Ok(Some(row_to_run(&row)))
    }

    pub async fn get_run_by_idempotency_key(&self, key: &str) -> Result<Option<RunRecord>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            SELECT run_id, idempotency_key, project, role, seat_id, status, container_id,
                   manifest_hash, manifest, exit_code, artifact_hashes,
                   session_id, writer_owner, writer_since, tokens_in, tokens_out, cost_usd
            FROM "{s}".runs WHERE idempotency_key = $1
            "#
        );
        let Some(row) = client.query_opt(&sql, &[&key]).await? else {
            return Ok(None);
        };
        Ok(Some(row_to_run(&row)))
    }

    pub async fn list_runs(&self, limit: i64) -> Result<Vec<RunRecord>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            SELECT run_id, idempotency_key, project, role, seat_id, status, container_id,
                   manifest_hash, manifest, exit_code, artifact_hashes,
                   session_id, writer_owner, writer_since, tokens_in, tokens_out, cost_usd
            FROM "{s}".runs ORDER BY started_at DESC LIMIT $1
            "#
        );
        let rows = client.query(&sql, &[&limit]).await?;
        Ok(rows.iter().map(row_to_run).collect())
    }

    pub async fn upsert_seat(&self, seat: &SeatRecord) -> Result<()> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            INSERT INTO "{s}".seats (
                seat_id, vendor, status, utilization, resets_at, active_runs, updated_at, meta
            )
            VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)
            ON CONFLICT (seat_id) DO UPDATE SET
                vendor = EXCLUDED.vendor,
                status = EXCLUDED.status,
                utilization = EXCLUDED.utilization,
                resets_at = EXCLUDED.resets_at,
                active_runs = EXCLUDED.active_runs,
                updated_at = NOW(),
                meta = EXCLUDED.meta
            "#
        );
        client
            .execute(
                &sql,
                &[
                    &seat.seat_id,
                    &seat.vendor,
                    &seat.status,
                    &seat.utilization,
                    &seat.resets_at,
                    &seat.active_runs,
                    &seat.meta,
                ],
            )
            .await?;
        Ok(())
    }

    pub async fn list_seats(&self) -> Result<Vec<SeatRecord>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            SELECT seat_id, vendor, status, utilization, resets_at, active_runs, meta
            FROM "{s}".seats ORDER BY seat_id ASC
            "#
        );
        let rows = client.query(&sql, &[]).await?;
        Ok(rows
            .into_iter()
            .map(|row| SeatRecord {
                seat_id: row.get(0),
                vendor: row.get(1),
                status: row.get(2),
                utilization: row.get(3),
                resets_at: row.get(4),
                active_runs: row.get(5),
                meta: row.get(6),
            })
            .collect())
    }

    pub async fn put_artifact(&self, media_type: &str, bytes: &[u8]) -> Result<StoredArtifact> {
        let stored = self.artifacts.put(bytes)?;
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            INSERT INTO "{s}".artifacts (hash, media_type, size_bytes, rel_path)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (hash) DO NOTHING
            "#
        );
        let size_i64 = i64::try_from(stored.size_bytes).unwrap_or(i64::MAX);
        client
            .execute(
                &sql,
                &[&stored.hash, &media_type, &size_i64, &stored.rel_path],
            )
            .await?;
        Ok(stored)
    }

    pub async fn record_verdict(&self, verdict: &VerdictRecord) -> Result<()> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            INSERT INTO "{s}".verdicts (run_id, project, check_name, status, blocking, summary)
            VALUES ($1, $2, $3, $4, $5, $6)
            "#
        );
        client
            .execute(
                &sql,
                &[
                    &verdict.run_id,
                    &verdict.project,
                    &verdict.check_name,
                    &verdict.status,
                    &verdict.blocking,
                    &verdict.summary,
                ],
            )
            .await?;
        Ok(())
    }

    pub async fn list_verdicts(&self, run_id: &str) -> Result<Vec<VerdictRecord>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            SELECT run_id, project, check_name, status, blocking, summary
            FROM "{s}".verdicts WHERE run_id = $1 ORDER BY id ASC
            "#
        );
        let rows = client.query(&sql, &[&run_id]).await?;
        Ok(rows
            .into_iter()
            .map(|row| VerdictRecord {
                run_id: row.get(0),
                project: row.get(1),
                check_name: row.get(2),
                status: row.get(3),
                blocking: row.get(4),
                summary: row.get(5),
            })
            .collect())
    }

    pub async fn record_seat_usage(&self, usage: &SeatUsageRecord) -> Result<()> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let sql = format!(
            r#"
            INSERT INTO "{s}".seat_usage (seat_id, run_id, project, tokens_in, tokens_out, cost_usd)
            VALUES ($1, $2, $3, $4, $5, $6)
            "#
        );
        client
            .execute(
                &sql,
                &[
                    &usage.seat_id,
                    &usage.run_id,
                    &usage.project,
                    &usage.tokens_in,
                    &usage.tokens_out,
                    &usage.cost_usd,
                ],
            )
            .await?;
        Ok(())
    }

    pub async fn notify(&self, channel: &str, payload: &str) -> Result<()> {
        let client = self.require_client()?;
        client
            .execute("SELECT pg_notify($1, $2)", &[&channel, &payload])
            .await?;
        Ok(())
    }

    pub async fn seat_usage_today(&self, seat_id: Option<&str>) -> Result<Vec<SeatUsageSummary>> {
        let client = self.require_client()?;
        let s = self.schema.as_str();
        let rows = if let Some(sid) = seat_id {
            let sql = format!(
                r#"
                SELECT seat_id, COUNT(*)::bigint, COALESCE(SUM(tokens_in), 0)::bigint,
                       COALESCE(SUM(tokens_out), 0)::bigint, COALESCE(SUM(cost_usd), 0)::double precision
                FROM "{s}".seat_usage
                WHERE seat_id = $1 AND recorded_at >= (date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                GROUP BY seat_id ORDER BY seat_id ASC
                "#
            );
            client.query(&sql, &[&sid]).await?
        } else {
            let sql = format!(
                r#"
                SELECT seat_id, COUNT(*)::bigint, COALESCE(SUM(tokens_in), 0)::bigint,
                       COALESCE(SUM(tokens_out), 0)::bigint, COALESCE(SUM(cost_usd), 0)::double precision
                FROM "{s}".seat_usage
                WHERE recorded_at >= (date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                GROUP BY seat_id ORDER BY seat_id ASC
                "#
            );
            client.query(&sql, &[]).await?
        };
        Ok(rows
            .into_iter()
            .map(|row| SeatUsageSummary {
                seat_id: row.get(0),
                runs_today: row.get(1),
                tokens_in_today: row.get(2),
                tokens_out_today: row.get(3),
                cost_usd_today: row.get(4),
            })
            .collect())
    }
}

fn row_to_run(row: &tokio_postgres::Row) -> RunRecord {
    RunRecord {
        run_id: row.get(0),
        idempotency_key: row.get(1),
        project: row.get(2),
        role: row.get(3),
        seat_id: row.get(4),
        status: row.get(5),
        container_id: row.get(6),
        manifest_hash: row.get(7),
        manifest: row.get(8),
        exit_code: row.get(9),
        artifact_hashes: row.get(10),
        session_id: row.get(11),
        writer_owner: row.get(12),
        writer_since: row.get(13),
        tokens_in: row.get(14),
        tokens_out: row.get(15),
        cost_usd: row.get(16),
    }
}
