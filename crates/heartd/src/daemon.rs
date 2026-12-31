use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex, Semaphore};
use vascular_contracts::heartd_rpc::{
    HeartdRpc, ReleaseWriter, ResolvePolicy, ResumeRun, ResumeRunMode, StartRun,
};
use vascular_contracts::{parse_heartd_rpc, parse_run_manifest, parse_sandbox_profile};
use vascular_policy::{
    GrantSet, HostPort, LimitsSpec, PROTECTED_READONLY_PATHS, ResolveRequest, RoleCeiling,
    RuntimeKind, SecretDelivery, assert_hard_floor, resolve_dry_run,
};
use vascular_pulse::{PulseStore, RunRecord, SeatUsageRecord, sha256_prefixed};

use crate::adapters::{
    agy_resume_command, claude_resume_command, codex_headless_resume_command, codex_resume_command,
};
use crate::docker::DockerRunner;
use crate::error::Result;
use crate::sandbox::{SandboxLaunch, run_sandbox};

static RESUME_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub struct HeartdConfig {
    pub instance: String,
    pub pg_dsn: String,
    pub pulse_schema: String,
    pub home: PathBuf,
    pub docker_host: String,
    pub default_mirror_dir: Option<PathBuf>,
    pub project_mirrors: HashMap<String, PathBuf>,
    pub mirrors_dir: Option<PathBuf>,
    pub seats_dir: Option<PathBuf>,
    pub claude_bin: Option<PathBuf>,
    pub codex_bin: Option<PathBuf>,
    pub agy_bin: Option<PathBuf>,
    pub vascular_bin: Option<PathBuf>,
}

pub struct HeartdDaemon {
    cfg: HeartdConfig,
    docker: DockerRunner,
    pulse: Arc<PulseStore>,
    container_slots: Arc<Semaphore>,
    active_by_key: Arc<Mutex<HashMap<String, String>>>,
    containers_by_run: Arc<Mutex<HashMap<String, String>>>,
}

async fn notify_run_done(pulse: &PulseStore, payload: &Value) {
    let text = payload.to_string();
    let _ = pulse.notify("heartd_run_done", &text).await;
}

impl HeartdDaemon {
    pub async fn start(cfg: HeartdConfig) -> Result<Arc<Self>> {
        let schema = vascular_pulse::SchemaName::parse(&cfg.pulse_schema)?;
        let pulse = Arc::new(PulseStore::connect(&cfg.pg_dsn, schema, &cfg.home).await?);
        let docker = DockerRunner::new(&cfg.docker_host);
        let max_containers = std::env::var("VASCULAR_MAX_CONTAINERS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n >= 1)
            .unwrap_or(16);
        let daemon = Arc::new(Self {
            cfg,
            docker,
            pulse,
            container_slots: Arc::new(Semaphore::new(max_containers)),
            active_by_key: Arc::new(Mutex::new(HashMap::new())),
            containers_by_run: Arc::new(Mutex::new(HashMap::new())),
        });
        daemon.reconcile_on_startup().await?;
        Ok(daemon)
    }

    pub fn pulse(&self) -> &Arc<PulseStore> {
        &self.pulse
    }

    pub fn resolve_mirror_dir(&self, project: &str) -> Option<PathBuf> {
        if let Some(p) = self.cfg.project_mirrors.get(project) {
            return Some(p.clone());
        }
        if let Some(base) = &self.cfg.mirrors_dir
            && !project.is_empty()
            && project
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            let direct = base.join(project);
            if direct.is_dir() {
                return Some(direct);
            }
            let bare = base.join(format!("{project}.git"));
            if bare.is_dir() {
                return Some(bare);
            }
        }
        self.cfg.default_mirror_dir.clone()
    }

    pub async fn reconcile_on_startup(self: &Arc<Self>) -> Result<usize> {
        let labeled = self
            .docker
            .list_labeled_containers(&self.cfg.instance)
            .await?;
        let mut reattached = 0usize;
        for ctr in labeled {
            if ctr.run_id.is_empty() || ctr.idempotency_key.is_empty() {
                continue;
            }
            if ctr.running {
                self.active_by_key
                    .lock()
                    .await
                    .insert(ctr.idempotency_key.clone(), ctr.run_id.clone());
                self.containers_by_run
                    .lock()
                    .await
                    .insert(ctr.run_id.clone(), ctr.container_id.clone());
                let this = Arc::clone(self);
                tokio::spawn(async move {
                    let exit_code = this.docker.wait_container(&ctr.container_id).await.ok();
                    let status = if exit_code == Some(0) {
                        "completed"
                    } else {
                        "failed"
                    };
                    if let Ok(Some(mut rec)) = this.pulse.get_run(&ctr.run_id).await {
                        rec.status = status.to_owned();
                        rec.exit_code = exit_code;
                        let _ = this.pulse.upsert_run(&rec).await;
                    }
                    this.docker.kill_and_remove(&ctr.container_id).await;
                    this.active_by_key.lock().await.remove(&ctr.idempotency_key);
                    this.containers_by_run.lock().await.remove(&ctr.run_id);
                    notify_run_done(
                        &this.pulse,
                        &json!({
                            "run_id": ctr.run_id,
                            "idempotency_key": ctr.idempotency_key,
                            "status": status,
                            "exit_code": exit_code,
                            "reattached": true
                        }),
                    )
                    .await;
                });
                reattached += 1;
            } else {
                let status = if ctr.exit_code == Some(0) {
                    "completed"
                } else {
                    "failed"
                };
                if let Ok(Some(mut rec)) = self.pulse.get_run(&ctr.run_id).await {
                    rec.status = status.to_owned();
                    rec.exit_code = ctr.exit_code;
                    let _ = self.pulse.upsert_run(&rec).await;
                }
                self.docker.kill_and_remove(&ctr.container_id).await;
                notify_run_done(
                    &self.pulse,
                    &json!({
                        "run_id": ctr.run_id,
                        "idempotency_key": ctr.idempotency_key,
                        "status": status,
                        "exit_code": ctr.exit_code,
                        "reattached": true
                    }),
                )
                .await;
                reattached += 1;
            }
        }
        Ok(reattached)
    }

    pub async fn handle_rpc_line(self: &Arc<Self>, line: &str) -> String {
        let req = match parse_heartd_rpc(line) {
            Ok(r) => r,
            Err(err) => return rpc_error("invalid_request", &err.to_string(), false),
        };
        match req {
            HeartdRpc::StartRun(start) => self.handle_start_run(start).await,
            HeartdRpc::GetStatus(q) => match self
                .pulse
                .get_run_by_idempotency_key(&q.idempotency_key)
                .await
            {
                Ok(Some(rec)) => json!({
                    "v": 1,
                    "op": "ok",
                    "run_id": rec.run_id,
                    "status": rec.status,
                    "exit_code": rec.exit_code,
                    "artifact_hashes": rec.artifact_hashes,
                    "session_id": rec.session_id,
                    "writer_owner": rec.writer_owner,
                })
                .to_string(),
                Ok(None) => rpc_error("not_found", "unknown idempotency_key", false),
                Err(e) => rpc_error("internal", &e.to_string(), true),
            },
            HeartdRpc::CancelRun(c) => {
                let run_id = c.run_id.as_str().to_owned();
                let ctr_opt = self.containers_by_run.lock().await.remove(&run_id);
                if let Some(ctr) = ctr_opt {
                    self.docker.kill_and_remove(&ctr).await;
                } else {
                    let ctr_name = format!(
                        "vsc-{}-{}-ctr",
                        self.cfg.instance.replace('_', "-"),
                        run_id.replace('_', "-")
                    );
                    self.docker.kill_and_remove(&ctr_name).await;
                }
                if let Ok(Some(mut rec)) = self.pulse.get_run(&run_id).await {
                    rec.status = "killed".into();
                    let _ = self.pulse.upsert_run(&rec).await;
                    notify_run_done(
                        &self.pulse,
                        &json!({
                            "run_id": rec.run_id,
                            "idempotency_key": rec.idempotency_key,
                            "status": "killed"
                        }),
                    )
                    .await;
                }
                json!({ "v": 1, "op": "ok", "run_id": run_id, "status": "killed" }).to_string()
            }
            HeartdRpc::ResolvePolicy(rp) => handle_resolve_policy(rp),
            HeartdRpc::ResumeRun(r) => self.handle_resume_run(r).await,
            HeartdRpc::ReleaseWriter(rw) => self.handle_release_writer(rw).await,
            HeartdRpc::Ok(_) | HeartdRpc::Error(_) => {
                rpc_error("invalid_request", "reply op sent as request", false)
            }
        }
    }

    async fn handle_start_run(self: &Arc<Self>, req: StartRun) -> String {
        let key = req.idempotency_key.as_str().to_owned();

        // Check existing run in memory or Postgres under lock for strict idempotency.
        let mut active = self.active_by_key.lock().await;
        if let Some(existing_run_id) = active.get(&key) {
            return json!({
                "v": 1,
                "op": "ok",
                "run_id": existing_run_id,
                "status": "running",
            })
            .to_string();
        }
        if let Ok(Some(existing)) = self.pulse.get_run_by_idempotency_key(&key).await {
            return json!({
                "v": 1,
                "op": "ok",
                "run_id": existing.run_id,
                "status": existing.status,
                "exit_code": existing.exit_code,
                "artifact_hashes": existing.artifact_hashes,
            })
            .to_string();
        }

        let manifest_raw = match serde_json::to_string(&req.manifest) {
            Ok(s) => s,
            Err(e) => return rpc_error("invalid_request", &e.to_string(), false),
        };
        let manifest = match parse_run_manifest(&manifest_raw) {
            Ok(m) => m,
            Err(e) => return rpc_error("invalid_request", &e.to_string(), false),
        };
        let profile_raw = match serde_json::to_string(&req.profile) {
            Ok(s) => s,
            Err(e) => return rpc_error("invalid_request", &e.to_string(), false),
        };
        let profile = match parse_sandbox_profile(&profile_raw) {
            Ok(p) => p,
            Err(e) => return rpc_error("policy_denied", &e.to_string(), false),
        };
        if let Err(e) = assert_hard_floor(&profile) {
            return rpc_error("policy_denied", &e.to_string(), false);
        }

        let run_id = manifest.run_id.as_str().to_owned();
        let manifest_hash = sha256_prefixed(manifest_raw.as_bytes());
        active.insert(key.clone(), run_id.clone());

        let init_rec = RunRecord {
            run_id: run_id.clone(),
            idempotency_key: key.clone(),
            project: manifest.project.as_str().to_owned(),
            role: manifest.role.as_ref().map(|r| r.as_str().to_owned()),
            seat_id: req.seat_id.as_ref().map(|s| s.as_str().to_owned()),
            status: "queued".into(),
            container_id: None,
            manifest_hash: manifest_hash.clone(),
            manifest: Value::Object(req.manifest),
            exit_code: None,
            artifact_hashes: json!({}),
            session_id: None,
            writer_owner: None,
            writer_since: None,
            tokens_in: 0,
            tokens_out: 0,
            cost_usd: 0.0,
        };
        if let Err(e) = self.pulse.upsert_run(&init_rec).await {
            active.remove(&key);
            return rpc_error("internal", &e.to_string(), true);
        }
        drop(active);

        let seat_cred_file = req.seat_id.as_ref().and_then(|sid| {
            let base = self.cfg.seats_dir.as_ref()?.join(sid.as_str());
            [".credentials.json", "auth.json"]
                .into_iter()
                .map(|name| base.join(name))
                .find(|p| p.exists())
        });
        let mirror_dir = self.resolve_mirror_dir(manifest.project.as_str());
        let launch = SandboxLaunch {
            instance: self.cfg.instance.clone(),
            manifest,
            manifest_hash,
            profile,
            brief_dir: PathBuf::from(req.brief_dir.as_str()),
            kit_dir: req.kit_dir.as_ref().map(|d| PathBuf::from(d.as_str())),
            mirror_dir,
            seat_cred_file,
            claude_bin: self.cfg.claude_bin.clone(),
            codex_bin: self.cfg.codex_bin.clone(),
            agy_bin: self.cfg.agy_bin.clone(),
            vascular_bin: self.cfg.vascular_bin.clone(),
            command: req.command,
            scratch_root: self.cfg.home.join("scratch"),
            release_writer_on_finish: None,
        };

        let this = Arc::clone(self);
        let run_id_bg = run_id.clone();
        let key_bg = key.clone();
        tokio::spawn(async move {
            let _permit = this.container_slots.acquire().await;
            let outcome = run_sandbox(&this.docker, &this.pulse, launch).await;
            this.active_by_key.lock().await.remove(&key_bg);
            this.containers_by_run.lock().await.remove(&run_id_bg);
            let payload = match outcome {
                Ok(ok) => json!({
                    "run_id": run_id_bg,
                    "idempotency_key": key_bg,
                    "status": ok.status,
                    "exit_code": ok.exit_code,
                    "artifact_hashes": ok.artifact_hashes,
                    "session_id": ok.session_id,
                    "tokens_in": ok.tokens_in,
                    "tokens_out": ok.tokens_out,
                    "cost_usd": ok.cost_usd,
                }),
                Err(err) => {
                    if let Ok(Some(mut rec)) = this.pulse.get_run(&run_id_bg).await {
                        rec.status = "crashed".into();
                        let _ = this.pulse.upsert_run(&rec).await;
                    }
                    json!({
                        "run_id": run_id_bg,
                        "idempotency_key": key_bg,
                        "status": "crashed",
                        "error": err.to_string(),
                    })
                }
            };
            notify_run_done(&this.pulse, &payload).await;
        });

        json!({
            "v": 1,
            "op": "ok",
            "run_id": run_id,
            "status": "running",
        })
        .to_string()
    }

    async fn handle_release_writer(self: &Arc<Self>, req: ReleaseWriter) -> String {
        let run_id = req.run_id.as_str();
        let owner = req.owner.as_str();
        match self.pulse.release_writer_lock(run_id, owner).await {
            Ok(true) => {
                let ev = json!({
                    "ts": chrono::Utc::now().to_rfc3339(),
                    "source": "heartd",
                    "kind": "session.handoff_released",
                    "run_id": run_id,
                    "payload": { "owner": owner },
                });
                let _ = self.pulse.emit_json(&ev.to_string()).await;
                json!({
                    "v": 1,
                    "op": "ok",
                    "run_id": run_id,
                    "writer_owner": Value::Null,
                })
                .to_string()
            }
            Ok(false) => rpc_error(
                "conflict",
                &format!("writer lock for `{run_id}` is not held by `{owner}`"),
                false,
            ),
            Err(e) => rpc_error("internal", &e.to_string(), true),
        }
    }

    async fn handle_resume_run(self: &Arc<Self>, req: ResumeRun) -> String {
        let parent_id = req.run_id.as_str().to_owned();
        let rec = match self.pulse.get_run(&parent_id).await {
            Ok(Some(r)) => r,
            Ok(None) => return rpc_error("not_found", "unknown run_id", false),
            Err(e) => return rpc_error("internal", &e.to_string(), true),
        };
        let vendor = rec
            .manifest
            .pointer("/runner/vendor")
            .and_then(Value::as_str)
            .unwrap_or("command")
            .to_owned();
        let session_id = match rec.session_id.clone() {
            Some(sid) if !sid.is_empty() => sid,
            _ if vendor == "command" => rec.run_id.clone(),
            _ => {
                return rpc_error("conflict", "run has no captured session_id yet", false);
            }
        };
        let owner = req
            .owner
            .as_ref()
            .map(|o| o.as_str().to_owned())
            .unwrap_or_else(|| match req.mode {
                ResumeRunMode::Headless => "dashboard".into(),
                ResumeRunMode::Pty => "terminal".into(),
            });

        match self.pulse.acquire_writer_lock(&parent_id, &owner).await {
            Ok(true) => {}
            Ok(false) => {
                let holder = rec.writer_owner.as_deref().unwrap_or("another writer");
                return rpc_error(
                    "conflict",
                    &format!("run `{parent_id}` is currently locked by `{holder}`"),
                    false,
                );
            }
            Err(e) => return rpc_error("internal", &e.to_string(), true),
        }

        let is_headless = matches!(req.mode, ResumeRunMode::Headless);
        let model = rec
            .manifest
            .pointer("/runner/model")
            .and_then(Value::as_str);
        let resume_cmd = build_resume_command(
            &vendor,
            &session_id,
            model,
            is_headless,
            req.message.as_deref(),
        );

        if !is_headless {
            let ev = json!({
                "ts": chrono::Utc::now().to_rfc3339(),
                "source": "heartd",
                "kind": "session.handoff",
                "project": rec.project,
                "run_id": parent_id,
                "payload": { "owner": owner, "mode": "pty", "session_id": session_id },
            });
            let _ = self.pulse.emit_json(&ev.to_string()).await;
            return json!({
                "v": 1,
                "op": "ok",
                "run_id": parent_id,
                "status": rec.status,
                "session_id": session_id,
                "writer_owner": owner,
                "resume_command": resume_cmd,
            })
            .to_string();
        }

        let seq = RESUME_SEQ.fetch_add(1, Ordering::Relaxed);
        let child_run_id = make_child_run_id(&parent_id, seq);
        let child_key = format!("resume/{parent_id}/{seq}");
        let (child_manifest, child_manifest_val, child_manifest_hash, child_profile) =
            match build_resume_launch_specs(&rec, &child_run_id, &child_key, &vendor) {
                Ok(specs) => specs,
                Err(msg) => {
                    let _ = self.pulse.release_writer_lock(&parent_id, &owner).await;
                    return rpc_error("invalid_request", &msg, false);
                }
            };
        if let Err(e) = assert_hard_floor(&child_profile) {
            let _ = self.pulse.release_writer_lock(&parent_id, &owner).await;
            return rpc_error("policy_denied", &e.to_string(), false);
        }

        let brief_dir = self.cfg.home.join("briefs").join(&child_run_id);
        let _ = fs::create_dir_all(&brief_dir);
        let _ = fs::write(
            brief_dir.join("steer.md"),
            req.message.as_deref().unwrap_or(""),
        );

        let seat_cred_file = rec.seat_id.as_deref().and_then(|sid| {
            self.cfg
                .seats_dir
                .as_ref()
                .map(|d| d.join(sid).join(".credentials.json"))
                .filter(|p| p.exists())
        });
        let init_rec = RunRecord {
            run_id: child_run_id.clone(),
            idempotency_key: child_key.clone(),
            project: rec.project.clone(),
            role: rec.role.clone(),
            seat_id: rec.seat_id.clone(),
            status: "queued".into(),
            container_id: None,
            manifest_hash: child_manifest_hash.clone(),
            manifest: child_manifest_val,
            exit_code: None,
            artifact_hashes: json!({}),
            session_id: Some(session_id.clone()),
            writer_owner: Some(owner.clone()),
            writer_since: Some(chrono::Utc::now()),
            tokens_in: 0,
            tokens_out: 0,
            cost_usd: 0.0,
        };
        if let Err(e) = self.pulse.upsert_run(&init_rec).await {
            let _ = self.pulse.release_writer_lock(&parent_id, &owner).await;
            return rpc_error("internal", &e.to_string(), true);
        }

        let mirror_dir = self.resolve_mirror_dir(&rec.project);
        let launch = SandboxLaunch {
            instance: self.cfg.instance.clone(),
            manifest: child_manifest,
            manifest_hash: child_manifest_hash,
            profile: child_profile,
            brief_dir,
            kit_dir: None,
            mirror_dir,
            seat_cred_file,
            claude_bin: self.cfg.claude_bin.clone(),
            codex_bin: self.cfg.codex_bin.clone(),
            agy_bin: self.cfg.agy_bin.clone(),
            vascular_bin: self.cfg.vascular_bin.clone(),
            command: resume_cmd.clone(),
            scratch_root: self.cfg.home.join("scratch"),
            release_writer_on_finish: Some((parent_id.clone(), owner.clone())),
        };

        let this = Arc::clone(self);
        let parent_bg = parent_id.clone();
        let owner_bg = owner.clone();
        let child_bg = child_run_id.clone();
        let key_bg = child_key;
        let seat_bg = rec.seat_id.clone();
        let project_bg = rec.project.clone();
        tokio::spawn(async move {
            let _permit = this.container_slots.acquire().await;
            let outcome = run_sandbox(&this.docker, &this.pulse, launch).await;
            let _ = this.pulse.release_writer_lock(&parent_bg, &owner_bg).await;
            let payload = match outcome {
                Ok(ok) => {
                    if let Some(seat_id) = seat_bg
                        && (ok.tokens_in > 0 || ok.tokens_out > 0 || ok.cost_usd > 0.0)
                    {
                        let _ = this
                            .pulse
                            .record_seat_usage(&SeatUsageRecord {
                                seat_id,
                                run_id: child_bg.clone(),
                                project: project_bg,
                                tokens_in: ok.tokens_in,
                                tokens_out: ok.tokens_out,
                                cost_usd: ok.cost_usd,
                            })
                            .await;
                    }
                    json!({
                        "run_id": child_bg,
                        "parent_run_id": parent_bg,
                        "idempotency_key": key_bg,
                        "status": ok.status,
                        "exit_code": ok.exit_code,
                        "artifact_hashes": ok.artifact_hashes,
                        "session_id": ok.session_id,
                        "tokens_in": ok.tokens_in,
                        "tokens_out": ok.tokens_out,
                        "cost_usd": ok.cost_usd,
                    })
                }
                Err(err) => {
                    if let Ok(Some(mut r)) = this.pulse.get_run(&child_bg).await {
                        r.status = "crashed".into();
                        let _ = this.pulse.upsert_run(&r).await;
                    }
                    json!({
                        "run_id": child_bg,
                        "parent_run_id": parent_bg,
                        "idempotency_key": key_bg,
                        "status": "crashed",
                        "error": err.to_string(),
                    })
                }
            };
            notify_run_done(&this.pulse, &payload).await;
        });

        json!({
            "v": 1,
            "op": "ok",
            "run_id": parent_id,
            "child_run_id": child_run_id,
            "session_id": session_id,
            "writer_owner": owner,
            "resume_command": resume_cmd,
            "status": "running",
        })
        .to_string()
    }

    pub async fn bind_socket(socket_path: &Path) -> Result<UnixListener> {
        if let Some(parent) = socket_path.parent() {
            fs::create_dir_all(parent)?;
        }
        if socket_path.exists() {
            let _ = fs::remove_file(socket_path);
        }
        let listener = UnixListener::bind(socket_path)?;
        fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600))?;
        Ok(listener)
    }

    pub async fn serve_connection(self: Arc<Self>, stream: UnixStream) {
        let (read_half, mut write_half) = stream.into_split();
        let mut lines = BufReader::new(read_half).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            let reply = self.handle_rpc_line(&line).await;
            if write_half.write_all(reply.as_bytes()).await.is_err()
                || write_half.write_all(b"\n").await.is_err()
            {
                break;
            }
        }
    }
}

fn build_resume_command(
    vendor: &str,
    session_id: &str,
    model: Option<&str>,
    headless: bool,
    message: Option<&str>,
) -> Vec<String> {
    match vendor {
        "claude-code" => claude_resume_command(session_id, headless, message),
        "codex" if headless => codex_headless_resume_command(session_id, message),
        "codex" => codex_resume_command(session_id, message),
        "agy" => agy_resume_command(session_id, model, headless, message),
        _ if headless => vec![
            "sh".into(),
            "-c".into(),
            message.unwrap_or("true").to_owned(),
        ],
        _ => vec!["sh".into()],
    }
}

fn make_child_run_id(parent_id: &str, seq: u64) -> String {
    let suffix = format!("-r{seq}");
    let max_prefix = 64usize.saturating_sub(suffix.len());
    let mut prefix: String = parent_id
        .chars()
        .take(max_prefix)
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    if prefix.is_empty() || !prefix.as_bytes()[0].is_ascii_alphanumeric() {
        prefix.insert(0, 'r');
        prefix.truncate(max_prefix);
    }
    format!("{prefix}{suffix}")
}

fn build_resume_launch_specs(
    rec: &RunRecord,
    child_run_id: &str,
    child_key: &str,
    vendor: &str,
) -> std::result::Result<
    (
        vascular_contracts::run_manifest::RunManifest,
        Value,
        String,
        vascular_contracts::sandbox_profile::SandboxProfile,
    ),
    String,
> {
    let (net_mode, allow, secrets) = match vendor {
        "claude-code" => (
            "proxy",
            json!([{ "host": "api.anthropic.com", "port": 443 }]),
            json!([{ "name": "claude-seat", "via": "file" }]),
        ),
        "codex" => (
            "proxy",
            json!([
                { "host": "api.openai.com", "port": 443 },
                { "host": "chatgpt.com", "port": 443 }
            ]),
            json!([{ "name": "codex-seat", "via": "file" }]),
        ),
        "agy" => (
            "proxy",
            json!([{ "host": "generativelanguage.googleapis.com", "port": 443 }]),
            json!([{ "name": "agy-seat", "via": "file" }]),
        ),
        _ => ("none", json!([]), json!([])),
    };
    let image = rec
        .manifest
        .pointer("/labels/image")
        .and_then(Value::as_str)
        .unwrap_or(
            "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
    let profile_val = json!({
        "profile_version": 1,
        "runtime": "runc",
        "image": image,
        "user": { "uid": 1000, "gid": 1000 },
        "mounts": [
            { "source": "worktree", "target": "/work", "mode": "rw" },
            { "source": "brief", "target": "/vascular/brief", "mode": "ro" },
            { "source": "out", "target": "/vascular/out", "mode": "rw" },
        ],
        "network": { "mode": net_mode, "allow": allow },
        "secrets": secrets,
        "env": {},
        "limits": {
            "memory_mb": 1024,
            "cpus": 1.0,
            "pids": 256,
            "disk_mb": 128,
            "nofile": 1024,
            "timeout_s": 120
        },
        "readonly_paths": PROTECTED_READONLY_PATHS,
    });
    let profile_raw = serde_json::to_string(&profile_val).map_err(|e| e.to_string())?;
    let profile = parse_sandbox_profile(&profile_raw).map_err(|e| e.to_string())?;

    let mut manifest_val = rec.manifest.clone();
    let Some(obj) = manifest_val.as_object_mut() else {
        return Err("parent manifest is not a JSON object".into());
    };
    obj.insert("run_id".into(), Value::String(child_run_id.to_owned()));
    obj.insert(
        "idempotency_key".into(),
        Value::String(child_key.to_owned()),
    );
    obj.insert(
        "created_at".into(),
        Value::String(chrono::Utc::now().to_rfc3339()),
    );
    let manifest_raw = serde_json::to_string(&manifest_val).map_err(|e| e.to_string())?;
    let manifest = parse_run_manifest(&manifest_raw).map_err(|e| e.to_string())?;
    let manifest_hash = sha256_prefixed(manifest_raw.as_bytes());
    Ok((manifest, manifest_val, manifest_hash, profile))
}

fn rpc_error(code: &str, message: &str, retryable: bool) -> String {
    json!({
        "v": 1,
        "op": "error",
        "code": code,
        "message": message,
        "retryable": retryable,
    })
    .to_string()
}

fn grant_set_from_rpc(g: &vascular_contracts::heartd_rpc::GrantSet) -> GrantSet {
    GrantSet {
        network_allow: g
            .network_allow
            .iter()
            .map(|n| HostPort {
                host: n.host.as_str().to_owned(),
                port: u16::try_from(n.port.get()).unwrap_or(0),
            })
            .collect(),
        secrets: g.secrets.iter().map(|s| s.as_str().to_owned()).collect(),
        writable_paths: g
            .writable_paths
            .iter()
            .map(|p| p.as_str().to_owned())
            .collect(),
    }
}

fn handle_resolve_policy(rp: ResolvePolicy) -> String {
    let allow_net = rp.role.as_str() == "builder" || rp.role.as_str() == "planner";
    let mut allowed_secrets = BTreeMap::new();
    if allow_net {
        allowed_secrets.insert("claude-seat".to_owned(), SecretDelivery::File);
        allowed_secrets.insert("codex-seat".to_owned(), SecretDelivery::File);
        allowed_secrets.insert("agy-seat".to_owned(), SecretDelivery::File);
    }
    let ceiling = RoleCeiling {
        allow_network: allow_net,
        allowed_network: if allow_net {
            vec![
                HostPort {
                    host: "api.anthropic.com".into(),
                    port: 443,
                },
                HostPort {
                    host: "api.openai.com".into(),
                    port: 443,
                },
                HostPort {
                    host: "chatgpt.com".into(),
                    port: 443,
                },
                HostPort {
                    host: "generativelanguage.googleapis.com".into(),
                    port: 443,
                },
            ]
        } else {
            vec![]
        },
        allowed_secrets,
        allowed_writable_paths: vec!["/work".into(), "/vascular/out".into()],
        max_limits: LimitsSpec::default(),
        runtime: RuntimeKind::Runc,
    };
    let req = ResolveRequest {
        image:
            "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                .into(),
        uid: 1000,
        gid: 1000,
        env_grants: grant_set_from_rpc(&rp.env_grants),
        kit_grants: grant_set_from_rpc(&rp.kit_grants),
        ceiling,
        requested_limits: LimitsSpec::default(),
        env_vars: BTreeMap::new(),
    };
    match resolve_dry_run(&req) {
        Ok(dry) => {
            if !dry.denied_by_floor.is_empty() {
                return rpc_error(
                    "policy_denied",
                    &format!("hard floor denied: {:?}", dry.denied_by_floor),
                    false,
                );
            }
            if !dry.ceiling_overflow.is_empty() {
                return rpc_error(
                    "policy_denied",
                    &format!("ceiling overflow: {:?}", dry.ceiling_overflow),
                    false,
                );
            }
            json!({
                "v": 1,
                "op": "ok",
                "profile": serde_json::to_value(&dry.profile).unwrap_or(Value::Null),
            })
            .to_string()
        }
        Err(e) => rpc_error("policy_denied", &e.to_string(), false),
    }
}
