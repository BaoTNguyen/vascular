use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use vascular_pulse::sha256_prefixed;

#[derive(Clone, Debug)]
struct IssuedToken {
    run_id: String,
    allowed_host: String,
    secret_name: String,
    expires_at: Instant,
    revoked: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum BrokerAuthError {
    UnknownToken,
    Revoked,
    Expired,
    HostMismatch { expected: String, actual: String },
    MissingUpstreamSecret(String),
}

/// Host-side credential broker for untrusted third-party repos:
/// issues short-lived per-run tokens bound to `(run_id, allowed_host)` so real secret
/// values never enter the sandbox filesystem or environment.
pub struct CredentialBroker {
    upstream_secrets: HashMap<String, String>,
    tokens: Mutex<HashMap<String, IssuedToken>>,
    nonce: Mutex<u64>,
}

impl CredentialBroker {
    pub fn new(upstream_secrets: HashMap<String, String>) -> Self {
        Self {
            upstream_secrets,
            tokens: Mutex::new(HashMap::new()),
            nonce: Mutex::new(0),
        }
    }

    pub fn issue_run_token(
        &self,
        run_id: &str,
        allowed_host: &str,
        secret_name: &str,
        ttl: Duration,
        now: Instant,
    ) -> Result<String, BrokerAuthError> {
        if !self.upstream_secrets.contains_key(secret_name) {
            return Err(BrokerAuthError::MissingUpstreamSecret(
                secret_name.to_owned(),
            ));
        }
        let seq = {
            let mut n = self.nonce.lock().expect("broker nonce lock");
            *n += 1;
            *n
        };
        let digest = sha256_prefixed(format!("{run_id}:{allowed_host}:{seq}").as_bytes());
        let hex = digest.strip_prefix("sha256:").unwrap_or(&digest);
        let token = format!("vsc_tok_{}", &hex[..32]);

        self.tokens.lock().expect("broker token lock").insert(
            token.clone(),
            IssuedToken {
                run_id: run_id.to_owned(),
                allowed_host: allowed_host.to_ascii_lowercase(),
                secret_name: secret_name.to_owned(),
                expires_at: now + ttl,
                revoked: false,
            },
        );
        Ok(token)
    }

    pub fn authorize_request(
        &self,
        token: &str,
        target_host: &str,
        now: Instant,
    ) -> Result<String, BrokerAuthError> {
        let guard = self.tokens.lock().expect("broker token lock");
        let Some(entry) = guard.get(token) else {
            return Err(BrokerAuthError::UnknownToken);
        };
        if entry.revoked {
            return Err(BrokerAuthError::Revoked);
        }
        if now >= entry.expires_at {
            return Err(BrokerAuthError::Expired);
        }
        let norm_host = target_host.to_ascii_lowercase();
        if entry.allowed_host != norm_host {
            return Err(BrokerAuthError::HostMismatch {
                expected: entry.allowed_host.clone(),
                actual: norm_host,
            });
        }
        self.upstream_secrets
            .get(&entry.secret_name)
            .cloned()
            .ok_or_else(|| BrokerAuthError::MissingUpstreamSecret(entry.secret_name.clone()))
    }

    pub fn revoke_run(&self, run_id: &str) -> usize {
        let mut guard = self.tokens.lock().expect("broker token lock");
        let mut count = 0;
        for entry in guard.values_mut() {
            if entry.run_id == run_id && !entry.revoked {
                entry.revoked = true;
                count += 1;
            }
        }
        count
    }
}
