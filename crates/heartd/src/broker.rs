use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::secrets::{SecretScrubber, SecretString, random_hex_256};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteRule {
    pub method: String,
    pub path_prefix: String,
}

impl RouteRule {
    pub fn new(method: impl Into<String>, path_prefix: impl Into<String>) -> Self {
        Self {
            method: method.into().to_ascii_uppercase(),
            path_prefix: path_prefix.into(),
        }
    }

    pub fn matches(&self, method: &str, path: &str) -> bool {
        self.method.eq_ignore_ascii_case(method) && path.starts_with(&self.path_prefix)
    }
}

#[derive(Clone, Debug)]
pub struct LeaseRequest {
    pub run_id: String,
    pub project: String,
    pub owner_id: String,
    pub secret_ref: String,
    pub allowed_host: String,
    pub allowed_routes: Vec<RouteRule>,
    pub header_name: String,
    pub header_prefix: String,
    pub max_requests: u32,
    pub ttl: Duration,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeaseMetadata {
    pub run_id: String,
    pub project: String,
    pub owner_id: String,
    pub secret_ref: String,
    pub allowed_host: String,
    pub used_requests: u32,
    pub max_requests: u32,
    pub revoked: bool,
}

#[derive(Clone, Debug)]
pub struct AuthorizedHeader {
    pub header_name: String,
    pub header_value: SecretString,
}

#[derive(Clone, Debug)]
struct IssuedToken {
    run_id: String,
    project: String,
    owner_id: String,
    secret_name: String,
    allowed_host: String,
    allowed_routes: Vec<RouteRule>,
    header_name: String,
    header_prefix: String,
    max_requests: u32,
    used_requests: u32,
    expires_at: Instant,
    revoked: bool,
    secret_value: Option<SecretString>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum BrokerAuthError {
    UnknownToken,
    Revoked,
    Expired,
    HostMismatch { expected: String, actual: String },
    RouteDenied { method: String, path: String },
    BudgetExceeded { max_requests: u32 },
    MissingUpstreamSecret(String),
}

/// Host-side credential broker:
/// issues CSPRNG 256-bit per-run tokens bound to `(run_id, owner_id, allowed_host, allowed_routes, max_requests)`
/// so real secret values never enter the sandbox filesystem or environment and are zeroized on revocation.
pub struct CredentialBroker {
    upstream_secrets: HashMap<String, SecretString>,
    tokens: Mutex<HashMap<String, IssuedToken>>,
    scrubber: SecretScrubber,
}

impl Default for CredentialBroker {
    fn default() -> Self {
        Self::new(HashMap::new())
    }
}

impl CredentialBroker {
    pub fn new(upstream_secrets: HashMap<String, String>) -> Self {
        let wrapped = upstream_secrets
            .into_iter()
            .map(|(k, v)| (k, SecretString::new(v)))
            .collect();
        Self {
            upstream_secrets: wrapped,
            tokens: Mutex::new(HashMap::new()),
            scrubber: SecretScrubber::new(),
        }
    }

    /// Issues a hardened, CSPRNG 256-bit per-run lease backed by a JIT-resolved `SecretString`
    /// (never stored in a static map; wiped from RAM on `revoke_run` or `revoke_owner`).
    pub fn issue_lease(
        &self,
        req: LeaseRequest,
        secret_value: SecretString,
        now: Instant,
    ) -> Result<String, BrokerAuthError> {
        if secret_value.is_empty() {
            return Err(BrokerAuthError::MissingUpstreamSecret(req.secret_ref));
        }
        let token = format!("vsc_tok_{}", random_hex_256());
        self.scrubber.register(&req.run_id, &secret_value);
        self.tokens.lock().expect("broker token lock").insert(
            token.clone(),
            IssuedToken {
                run_id: req.run_id,
                project: req.project,
                owner_id: req.owner_id,
                secret_name: req.secret_ref,
                allowed_host: req.allowed_host.to_ascii_lowercase(),
                allowed_routes: req.allowed_routes,
                header_name: req.header_name,
                header_prefix: req.header_prefix,
                max_requests: req.max_requests,
                used_requests: 0,
                expires_at: now + req.ttl,
                revoked: false,
                secret_value: Some(secret_value),
            },
        );
        Ok(token)
    }

    /// Legacy convenience wrapper kept for backwards compatibility with static test maps.
    pub fn issue_run_token(
        &self,
        run_id: &str,
        allowed_host: &str,
        secret_name: &str,
        ttl: Duration,
        now: Instant,
    ) -> Result<String, BrokerAuthError> {
        let Some(secret) = self.upstream_secrets.get(secret_name) else {
            return Err(BrokerAuthError::MissingUpstreamSecret(
                secret_name.to_owned(),
            ));
        };
        let token = format!("vsc_tok_{}", random_hex_256());
        self.scrubber.register(run_id, secret);
        self.tokens.lock().expect("broker token lock").insert(
            token.clone(),
            IssuedToken {
                run_id: run_id.to_owned(),
                project: "default".to_owned(),
                owner_id: "host".to_owned(),
                secret_name: secret_name.to_owned(),
                allowed_host: allowed_host.to_ascii_lowercase(),
                allowed_routes: Vec::new(),
                header_name: "authorization".to_owned(),
                header_prefix: "Bearer ".to_owned(),
                max_requests: u32::MAX,
                used_requests: 0,
                expires_at: now + ttl,
                revoked: false,
                secret_value: Some(secret.clone()),
            },
        );
        Ok(token)
    }

    /// Authorizes an outbound proxy call against host, HTTP method/path allowlist, TTL, and request budget.
    pub fn authorize_route(
        &self,
        token: &str,
        target_host: &str,
        method: &str,
        path: &str,
        now: Instant,
    ) -> Result<AuthorizedHeader, BrokerAuthError> {
        let mut guard = self.tokens.lock().expect("broker token lock");
        let Some(entry) = guard.get_mut(token) else {
            return Err(BrokerAuthError::UnknownToken);
        };
        if entry.revoked {
            return Err(BrokerAuthError::Revoked);
        }
        if now >= entry.expires_at {
            entry.secret_value = None;
            return Err(BrokerAuthError::Expired);
        }
        let norm_host = target_host.to_ascii_lowercase();
        if entry.allowed_host != norm_host {
            return Err(BrokerAuthError::HostMismatch {
                expected: entry.allowed_host.clone(),
                actual: norm_host,
            });
        }
        if !entry.allowed_routes.is_empty()
            && !entry.allowed_routes.iter().any(|r| r.matches(method, path))
        {
            return Err(BrokerAuthError::RouteDenied {
                method: method.to_ascii_uppercase(),
                path: path.to_owned(),
            });
        }
        if entry.used_requests >= entry.max_requests {
            return Err(BrokerAuthError::BudgetExceeded {
                max_requests: entry.max_requests,
            });
        }
        entry.used_requests += 1;

        let secret = entry
            .secret_value
            .as_ref()
            .ok_or_else(|| BrokerAuthError::MissingUpstreamSecret(entry.secret_name.clone()))?;
        let header_value = SecretString::new(format!("{}{}", entry.header_prefix, secret.expose()));
        Ok(AuthorizedHeader {
            header_name: entry.header_name.clone(),
            header_value,
        })
    }

    /// Backwards-compatible host-only authorization helper.
    pub fn authorize_request(
        &self,
        token: &str,
        target_host: &str,
        now: Instant,
    ) -> Result<String, BrokerAuthError> {
        let mut guard = self.tokens.lock().expect("broker token lock");
        let Some(entry) = guard.get_mut(token) else {
            return Err(BrokerAuthError::UnknownToken);
        };
        if entry.revoked {
            return Err(BrokerAuthError::Revoked);
        }
        if now >= entry.expires_at {
            entry.secret_value = None;
            return Err(BrokerAuthError::Expired);
        }
        let norm_host = target_host.to_ascii_lowercase();
        if entry.allowed_host != norm_host {
            return Err(BrokerAuthError::HostMismatch {
                expected: entry.allowed_host.clone(),
                actual: norm_host,
            });
        }
        if entry.used_requests >= entry.max_requests {
            return Err(BrokerAuthError::BudgetExceeded {
                max_requests: entry.max_requests,
            });
        }
        entry.used_requests += 1;
        entry
            .secret_value
            .as_ref()
            .map(|s| s.expose().to_owned())
            .ok_or_else(|| BrokerAuthError::MissingUpstreamSecret(entry.secret_name.clone()))
    }

    /// Revokes and zeroizes all leases for a run, and clears its dynamic output scrubber.
    pub fn revoke_run(&self, run_id: &str) -> usize {
        let mut guard = self.tokens.lock().expect("broker token lock");
        let mut count = 0;
        for entry in guard.values_mut() {
            if entry.run_id == run_id && !entry.revoked {
                entry.revoked = true;
                entry.secret_value = None;
                count += 1;
            }
        }
        self.scrubber.clear_run(run_id);
        count
    }

    /// Offboarding revocation: immediately revokes and zeroizes every lease owned by `owner_id`.
    pub fn revoke_owner(&self, owner_id: &str) -> usize {
        let mut guard = self.tokens.lock().expect("broker token lock");
        let mut count = 0;
        let mut affected_runs = Vec::new();
        for entry in guard.values_mut() {
            if entry.owner_id == owner_id && !entry.revoked {
                entry.revoked = true;
                entry.secret_value = None;
                affected_runs.push(entry.run_id.clone());
                count += 1;
            }
        }
        drop(guard);
        for r in affected_runs {
            self.scrubber.clear_run(&r);
        }
        count
    }

    /// Scrubs any leased secret values for `run_id` from output text before logging/storage.
    pub fn scrub_output(&self, run_id: &str, text: &str) -> (String, usize) {
        self.scrubber.scrub(run_id, text)
    }

    /// Returns metadata-only lease records for audit inspection (never includes secret values).
    pub fn list_lease_metadata(&self) -> Vec<LeaseMetadata> {
        let guard = self.tokens.lock().expect("broker token lock");
        guard
            .values()
            .map(|e| LeaseMetadata {
                run_id: e.run_id.clone(),
                project: e.project.clone(),
                owner_id: e.owner_id.clone(),
                secret_ref: e.secret_name.clone(),
                allowed_host: e.allowed_host.clone(),
                used_requests: e.used_requests,
                max_requests: e.max_requests,
                revoked: e.revoked,
            })
            .collect()
    }
}
