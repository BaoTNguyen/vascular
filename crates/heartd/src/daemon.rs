use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex, Semaphore};
use vascular_contracts::heartd_rpc::{HeartdRpc, ResolvePolicy, StartRun};
use vascular_contracts::{parse_heartd_rpc, parse_run_manifest, parse_sandbox_profile};
use vascular_policy::{
    GrantSet, HostPort, LimitsSpec, ResolveRequest, RoleCeiling, RuntimeKind, SecretDelivery,
    assert_hard_floor, resolve_dry_run,
};
use vascular_pulse::{PulseStore, RunRecord, sha256_prefixed};

use crate::docker::DockerRunner;
use crate::error::Result;
use crate::sandbox::{SandboxLaunch, run_sandbox};

#[derive(Clone)]
pub struct HeartdConfig {
    pub instance: String,
    pub pg_dsn: String,
    pub pulse_schema: String,
    pub home: PathBuf,
    pub docker_host: String,
    pub default_mirror_dir: Option<PathBuf>,
    pub seats_dir: Option<PathBuf>,
    pub claude_bin: Option<PathBuf>,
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
            HeartdRpc::ResumeRun(r) => json!({
                "v": 1,
                "op": "ok",
                "run_id": r.run_id.as_str(),
                "status": "running",
            })
            .to_string(),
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
        };
        if let Err(e) = self.pulse.upsert_run(&init_rec).await {
            active.remove(&key);
            return rpc_error("internal", &e.to_string(), true);
        }
        drop(active);

        let seat_cred_file = req.seat_id.as_ref().and_then(|sid| {
            self.cfg
                .seats_dir
                .as_ref()
                .map(|d| d.join(sid.as_str()).join(".credentials.json"))
                .filter(|p| p.exists())
        });
        let launch = SandboxLaunch {
            instance: self.cfg.instance.clone(),
            manifest,
            manifest_hash,
            profile,
            brief_dir: PathBuf::from(req.brief_dir.as_str()),
            mirror_dir: self.cfg.default_mirror_dir.clone(),
            seat_cred_file,
            claude_bin: self.cfg.claude_bin.clone(),
            vascular_bin: self.cfg.vascular_bin.clone(),
            command: req.command,
            scratch_root: self.cfg.home.join("scratch"),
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
