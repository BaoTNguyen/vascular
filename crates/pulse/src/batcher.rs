use std::collections::VecDeque;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};
use vascular_contracts::parse_envelope;

use crate::error::{PulseError, Result};
use crate::store::{HashChainVerification, PulseStore};

const TERMINAL_KINDS: &[&str] = &[
    "land.completed",
    "land.rejected",
    "goal.completed",
    "goal.failed",
    "goal.paused_needs_you",
    "run.completed",
    "run.failed",
];

#[derive(Clone, Copy, Debug)]
pub struct PulseBatchConfig {
    pub flush_interval: Duration,
    pub batch_size: usize,
    pub max_buffer: usize,
}

impl Default for PulseBatchConfig {
    fn default() -> Self {
        Self {
            flush_interval: Duration::from_millis(15),
            batch_size: 64,
            max_buffer: 4096,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PulseFlushStats {
    #[serde(rename = "lastFlushUs")]
    pub last_flush_us: u64,
    #[serde(rename = "p95FlushUs")]
    pub p95_flush_us: u64,
    #[serde(rename = "batchesFlushed")]
    pub batches_flushed: u64,
    #[serde(rename = "eventsFlushed")]
    pub events_flushed: u64,
    #[serde(rename = "bufferedCount")]
    pub buffered_count: usize,
    #[serde(rename = "droppedCount")]
    pub dropped_count: u64,
}

struct StatsInner {
    last_flush_us: u64,
    samples_us: VecDeque<u64>,
    batches_flushed: u64,
    events_flushed: u64,
    buffered_count: usize,
    dropped_count: u64,
}

impl StatsInner {
    fn snapshot(&self) -> PulseFlushStats {
        let mut sorted: Vec<u64> = self.samples_us.iter().copied().collect();
        sorted.sort_unstable();
        let p95_idx = if sorted.is_empty() {
            0
        } else {
            ((sorted.len() as f64 * 0.95) as usize).min(sorted.len() - 1)
        };
        PulseFlushStats {
            last_flush_us: self.last_flush_us,
            p95_flush_us: sorted.get(p95_idx).copied().unwrap_or(0),
            batches_flushed: self.batches_flushed,
            events_flushed: self.events_flushed,
            buffered_count: self.buffered_count,
            dropped_count: self.dropped_count,
        }
    }
}

enum WriterCmd {
    Emit {
        compact_json: String,
        terminal: bool,
    },
    Flush {
        reply: oneshot::Sender<Result<u64>>,
    },
}

/// Rust-owned bounded ring-buffer micro-batcher for `pulse.events`.
/// Hot-path `enqueue()` validates and pushes onto a bounded channel (< 1 µs)
/// while a dedicated background task flushes multi-row batches + one batched `pg_notify`
/// every 15ms (or 64 events, or immediately on terminal transitions / `flush()` barriers).
#[derive(Clone)]
pub struct PulseBatchWriter {
    tx: mpsc::Sender<WriterCmd>,
    store: Arc<PulseStore>,
    stats: Arc<Mutex<StatsInner>>,
}

impl PulseBatchWriter {
    pub fn spawn(store: Arc<PulseStore>, cfg: PulseBatchConfig) -> Self {
        let (tx, rx) = mpsc::channel(cfg.max_buffer.max(64));
        let stats = Arc::new(Mutex::new(StatsInner {
            last_flush_us: 0,
            samples_us: VecDeque::with_capacity(200),
            batches_flushed: 0,
            events_flushed: 0,
            buffered_count: 0,
            dropped_count: 0,
        }));
        let store_bg = Arc::clone(&store);
        let stats_bg = Arc::clone(&stats);
        tokio::spawn(batch_worker_loop(rx, store_bg, stats_bg, cfg));
        Self { tx, store, stats }
    }

    pub fn enqueue_json(&self, raw_json: &str) -> Result<()> {
        let env = parse_envelope(raw_json)?;
        let compact = serde_json::to_string(&env)?;
        let terminal = TERMINAL_KINDS.contains(&env.known.kind.as_str());
        match self.tx.try_send(WriterCmd::Emit {
            compact_json: compact.clone(),
            terminal,
        }) {
            Ok(()) => {
                if let Ok(mut st) = self.stats.lock() {
                    st.buffered_count += 1;
                }
                Ok(())
            }
            Err(_) => {
                // Bounded ring-buffer backpressure: spool to disk so zero events are ever lost.
                self.store.spool_line(&compact)?;
                if let Ok(mut st) = self.stats.lock() {
                    st.dropped_count += 1;
                }
                Ok(())
            }
        }
    }

    pub async fn emit_sync(&self, raw_json: &str) -> Result<()> {
        self.enqueue_json(raw_json)?;
        let _ = self.flush().await?;
        Ok(())
    }

    pub async fn flush(&self) -> Result<u64> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(WriterCmd::Flush { reply: reply_tx })
            .await
            .map_err(|_| PulseError::Disconnected)?;
        reply_rx.await.map_err(|_| PulseError::Disconnected)?
    }

    pub fn stats(&self) -> PulseFlushStats {
        self.stats
            .lock()
            .map(|st| st.snapshot())
            .unwrap_or_default()
    }

    pub async fn verify_hash_chain(&self) -> Result<HashChainVerification> {
        let _ = self.flush().await?;
        self.store.verify_hash_chain().await
    }

    pub fn store(&self) -> &Arc<PulseStore> {
        &self.store
    }
}

async fn batch_worker_loop(
    mut rx: mpsc::Receiver<WriterCmd>,
    store: Arc<PulseStore>,
    stats: Arc<Mutex<StatsInner>>,
    cfg: PulseBatchConfig,
) {
    let mut pending: Vec<String> = Vec::with_capacity(cfg.batch_size);
    let mut tick = tokio::time::interval(cfg.flush_interval);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            maybe_cmd = rx.recv() => {
                match maybe_cmd {
                    Some(WriterCmd::Emit { compact_json, terminal }) => {
                        pending.push(compact_json);
                        if pending.len() >= cfg.batch_size || terminal {
                            let _ = flush_pending(&store, &stats, &mut pending).await;
                        }
                    }
                    Some(WriterCmd::Flush { reply }) => {
                        let res = flush_pending(&store, &stats, &mut pending).await;
                        let _ = reply.send(res);
                    }
                    None => {
                        let _ = flush_pending(&store, &stats, &mut pending).await;
                        break;
                    }
                }
            }
            _ = tick.tick() => {
                if !pending.is_empty() {
                    let _ = flush_pending(&store, &stats, &mut pending).await;
                }
            }
        }
    }
}

async fn flush_pending(
    store: &PulseStore,
    stats: &Mutex<StatsInner>,
    pending: &mut Vec<String>,
) -> Result<u64> {
    if pending.is_empty() {
        return Ok(0);
    }
    let batch: Vec<String> = std::mem::take(pending);
    let count = batch.len() as u64;
    let start = Instant::now();
    let res = store.emit_batch_json(&batch).await;
    let elapsed_us = (start.elapsed().as_micros() as u64).max(1);

    if let Ok(mut st) = stats.lock() {
        st.buffered_count = st.buffered_count.saturating_sub(batch.len());
        st.last_flush_us = elapsed_us;
        if st.samples_us.len() >= 200 {
            st.samples_us.pop_front();
        }
        st.samples_us.push_back(elapsed_us);
        st.batches_flushed += 1;
        st.events_flushed += count;
    }

    res.map(|_| count)
}

/// Binds the `pulse.sock` Unix domain socket with strict `0600` owner-only permissions.
pub async fn bind_pulse_socket(socket_path: &Path) -> Result<UnixListener> {
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }
    let listener = UnixListener::bind(socket_path)?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

#[derive(Deserialize)]
struct SocketRequest {
    op: String,
    #[serde(default)]
    envelope: Option<Value>,
}

/// Serves a persistent multiplexed NDJSON connection over `pulse.sock`.
/// - `emit`: fire-and-forget enqueue (< 50 µs, no response line unless error)
/// - `emit_sync`: enqueue + FIFO flush barrier -> JSON reply line
/// - `flush`: FIFO flush barrier -> JSON reply line
/// - `stats`: flush latency telemetry -> JSON reply line
/// - `verify`: cryptographic SHA-256 hash chain verification -> JSON reply line
pub async fn serve_pulse_connection(stream: UnixStream, writer: PulseBatchWriter) {
    let (read_half, mut write_half) = stream.into_split();
    let mut lines = BufReader::new(read_half).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: SocketRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let _ = write_json_line(
                    &mut write_half,
                    &json!({ "ok": false, "error": format!("invalid json: {err}") }),
                )
                .await;
                continue;
            }
        };

        match req.op.as_str() {
            "emit" => {
                if let Some(env_val) = req.envelope
                    && let Ok(raw) = serde_json::to_string(&env_val)
                {
                    let _ = writer.enqueue_json(&raw);
                }
            }
            "emit_sync" => {
                let reply = match req.envelope.and_then(|v| serde_json::to_string(&v).ok()) {
                    Some(raw) => match writer.emit_sync(&raw).await {
                        Ok(()) => json!({ "ok": true, "outcome": "stored" }),
                        Err(err) => json!({ "ok": false, "error": err.to_string() }),
                    },
                    None => json!({ "ok": false, "error": "missing envelope" }),
                };
                if write_json_line(&mut write_half, &reply).await.is_err() {
                    break;
                }
            }
            "flush" => {
                let reply = match writer.flush().await {
                    Ok(flushed) => {
                        json!({ "ok": true, "flushed": flushed, "stats": writer.stats() })
                    }
                    Err(err) => json!({ "ok": false, "error": err.to_string() }),
                };
                if write_json_line(&mut write_half, &reply).await.is_err() {
                    break;
                }
            }
            "stats" => {
                let reply = json!({ "ok": true, "stats": writer.stats() });
                if write_json_line(&mut write_half, &reply).await.is_err() {
                    break;
                }
            }
            "verify" => {
                let reply = match writer.verify_hash_chain().await {
                    Ok(v) => json!({
                        "ok": v.ok,
                        "checkedRows": v.checked_rows,
                        "headId": v.head_id,
                        "headHash": v.head_hash,
                        "firstTamperedId": v.first_tampered_id,
                        "reason": v.reason,
                    }),
                    Err(err) => json!({ "ok": false, "error": err.to_string() }),
                };
                if write_json_line(&mut write_half, &reply).await.is_err() {
                    break;
                }
            }
            other => {
                let _ = write_json_line(
                    &mut write_half,
                    &json!({ "ok": false, "error": format!("unknown op: {other}") }),
                )
                .await;
            }
        }
    }
}

async fn write_json_line(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    val: &Value,
) -> std::io::Result<()> {
    let mut raw = serde_json::to_string(val).unwrap_or_else(|_| String::from("{\"ok\":false}"));
    raw.push('\n');
    writer.write_all(raw.as_bytes()).await?;
    writer.flush().await
}
