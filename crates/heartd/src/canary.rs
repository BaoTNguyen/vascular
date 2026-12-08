use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::json;
use vascular_pulse::{PulseStore, sha256_prefixed};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanaryHit {
    pub run_id: String,
    pub project: String,
    pub token_id: String,
    pub surface: String,
}

#[derive(Clone, Debug)]
struct CanaryEntry {
    run_id: String,
    project: String,
    token_id: String,
}

/// Issues per-run canary tokens and detects any exfiltration or touch on outbound channels.
pub struct CanaryRegistry {
    by_token: Mutex<HashMap<String, CanaryEntry>>,
    counter: Mutex<u64>,
}

impl Default for CanaryRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl CanaryRegistry {
    pub fn new() -> Self {
        Self {
            by_token: Mutex::new(HashMap::new()),
            counter: Mutex::new(0),
        }
    }

    pub fn mint(&self, run_id: &str, project: &str) -> String {
        let seq = {
            let mut c = self.counter.lock().expect("canary counter lock");
            *c += 1;
            *c
        };
        let digest = sha256_prefixed(format!("vascular-canary:{run_id}:{seq}").as_bytes());
        let hex = digest.strip_prefix("sha256:").unwrap_or(&digest);
        let token = format!("vsc_canary_{}", &hex[..32]);
        let token_id = format!("cnr-{seq}");
        self.by_token.lock().expect("canary map lock").insert(
            token.clone(),
            CanaryEntry {
                run_id: run_id.to_owned(),
                project: project.to_owned(),
                token_id,
            },
        );
        token
    }

    pub fn inspect_egress(&self, payload: &str, surface: &str) -> Option<CanaryHit> {
        let guard = self.by_token.lock().expect("canary map lock");
        for (tok, entry) in guard.iter() {
            if payload.contains(tok) {
                return Some(CanaryHit {
                    run_id: entry.run_id.clone(),
                    project: entry.project.clone(),
                    token_id: entry.token_id.clone(),
                    surface: surface.to_owned(),
                });
            }
        }
        None
    }

    /// Checks egress payload; if a canary token is detected, immediately kills the run
    /// via `on_kill` and records `security.canary_tripped` in Postgres `pulse.events`.
    pub async fn enforce_egress<F>(
        &self,
        payload: &str,
        surface: &str,
        pulse: &PulseStore,
        on_kill: F,
    ) -> Option<CanaryHit>
    where
        F: FnOnce(&str),
    {
        let hit = self.inspect_egress(payload, surface)?;
        on_kill(&hit.run_id);
        let ev = json!({
            "ts": chrono::Utc::now().to_rfc3339(),
            "source": "heartd-canary",
            "kind": "security.canary_tripped",
            "project": hit.project,
            "run_id": hit.run_id,
            "payload": {
                "token_id": hit.token_id,
                "surface": hit.surface,
                "action": "killed_run",
            }
        });
        let _ = pulse.emit_json(&ev.to_string()).await;
        Some(hit)
    }
}
