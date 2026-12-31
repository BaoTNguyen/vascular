use std::collections::HashMap;
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::sync::Mutex;
use std::sync::atomic::{Ordering, compiler_fence};

use tokio::process::Command;

/// In-memory secret wrapper that redacts itself in `Debug` output and wipes its
/// underlying bytes from RAM on `Drop` (preventing accidental logging or post-drop leakage).
#[derive(Clone, PartialEq, Eq)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        let len = self.0.len();
        if len > 0 {
            self.0.replace_range(.., &"\0".repeat(len));
            self.0.clear();
            compiler_fence(Ordering::SeqCst);
        }
    }
}

/// Generates 256 bits (64 lowercase hex chars) of OS cryptographic randomness from `/dev/urandom`.
pub fn random_hex_256() -> String {
    let mut buf = [0u8; 32];
    let mut f = File::open("/dev/urandom").expect("open /dev/urandom for CSPRNG");
    f.read_exact(&mut buf)
        .expect("read 32 random bytes from /dev/urandom");
    let mut out = String::with_capacity(64);
    for b in buf {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SecretRef {
    /// Local OS keyring (`keyring://<namespace>/<name>`, e.g. `keyring://vascular/anthropic`).
    Keyring { namespace: String, name: String },
    /// OpenBao / HashiCorp Vault KV v2 (`vault://<mount>/<path>#<key>`).
    Vault { mount_path: String, key: String },
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum SecretError {
    #[error("invalid secret_ref: {0}")]
    InvalidRef(String),
    #[error(
        "vault secret_ref requires a caller-scoped delegation token (heartd holds no master token)"
    )]
    DelegationRequired,
    #[error("secret not found for ref: {0}")]
    NotFound(String),
    #[error("secret provider failed: {0}")]
    ProviderFailed(String),
}

fn is_safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/'))
}

impl SecretRef {
    /// Parses an optional `secret_ref`. Empty/None means "use default subscription seat".
    pub fn parse_optional(raw: Option<&str>) -> Result<Option<Self>, SecretError> {
        let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        Self::parse(s).map(Some)
    }

    pub fn parse(raw: &str) -> Result<Self, SecretError> {
        let trimmed = raw.trim();
        if let Some(rest) = trimmed.strip_prefix("keyring://") {
            let mut parts = rest.splitn(2, '/');
            let ns = parts.next().unwrap_or("");
            let name = parts.next().unwrap_or("");
            if !is_safe_segment(ns)
                || !is_safe_segment(name)
                || ns.contains('/')
                || name.contains('/')
            {
                return Err(SecretError::InvalidRef(
                    "keyring:// must be keyring://<namespace>/<name>".to_owned(),
                ));
            }
            return Ok(Self::Keyring {
                namespace: ns.to_owned(),
                name: name.to_owned(),
            });
        }
        if let Some(rest) = trimmed.strip_prefix("vault://") {
            let mut parts = rest.splitn(2, '#');
            let mount_path = parts.next().unwrap_or("");
            let key = parts.next().unwrap_or("");
            if !is_safe_segment(mount_path)
                || !is_safe_segment(key)
                || key.contains('/')
                || !mount_path.contains('/')
            {
                return Err(SecretError::InvalidRef(
                    "vault:// must be vault://<mount>/<path>#<key>".to_owned(),
                ));
            }
            return Ok(Self::Vault {
                mount_path: mount_path.to_owned(),
                key: key.to_owned(),
            });
        }
        Err(SecretError::InvalidRef(format!(
            "unsupported scheme in \"{trimmed}\"; expected keyring:// or vault://"
        )))
    }

    pub fn as_uri(&self) -> String {
        match self {
            Self::Keyring { namespace, name } => format!("keyring://{namespace}/{name}"),
            Self::Vault { mount_path, key } => format!("vault://{mount_path}#{key}"),
        }
    }
}

/// Resolves a `SecretRef` just-in-time from an external secret store.
pub struct SecretResolver {
    vault_addr: Option<String>,
}

impl SecretResolver {
    pub fn new(vault_addr: Option<String>) -> Self {
        Self { vault_addr }
    }

    pub async fn resolve(
        &self,
        secret_ref: &SecretRef,
        delegation_token: Option<&str>,
    ) -> Result<SecretString, SecretError> {
        match secret_ref {
            SecretRef::Keyring { namespace, name } => resolve_keyring(namespace, name).await,
            SecretRef::Vault { mount_path, key } => {
                let token = delegation_token
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .ok_or(SecretError::DelegationRequired)?;
                let addr = self
                    .vault_addr
                    .as_deref()
                    .filter(|a| !a.trim().is_empty())
                    .ok_or_else(|| {
                        SecretError::ProviderFailed(
                            "VAULT_ADDR / OpenBao address is not configured".to_owned(),
                        )
                    })?;
                resolve_vault(addr, mount_path, key, token).await
            }
        }
    }
}

async fn resolve_keyring(namespace: &str, name: &str) -> Result<SecretString, SecretError> {
    #[cfg(target_os = "macos")]
    let output = Command::new("security")
        .args(["find-generic-password", "-s", namespace, "-a", name, "-w"])
        .output()
        .await
        .map_err(|e| {
            SecretError::ProviderFailed(format!("failed to invoke macOS security: {e}"))
        })?;

    #[cfg(not(target_os = "macos"))]
    let output = Command::new("secret-tool")
        .args(["lookup", "service", namespace, "account", name])
        .output()
        .await
        .map_err(|e| {
            SecretError::ProviderFailed(format!(
                "failed to invoke secret-tool (install libsecret-tools): {e}"
            ))
        })?;

    if !output.status.success() {
        return Err(SecretError::NotFound(format!(
            "keyring://{namespace}/{name}"
        )));
    }
    let val = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if val.is_empty() {
        return Err(SecretError::NotFound(format!(
            "keyring://{namespace}/{name}"
        )));
    }
    Ok(SecretString::new(val))
}

async fn resolve_vault(
    vault_addr: &str,
    mount_path: &str,
    key: &str,
    delegation_token: &str,
) -> Result<SecretString, SecretError> {
    let base = vault_addr.trim_end_matches('/');
    let url = format!("{base}/v1/{mount_path}");
    // Pass the caller's delegation token via stdin config (`-K -`) so it never appears in `ps aux`.
    let mut child = Command::new("curl")
        .args(["-sSf", "--max-time", "10", "-K", "-", &url])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| {
            SecretError::ProviderFailed(format!("failed to invoke curl for vault: {e}"))
        })?;

    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let header_line = format!("header = \"X-Vault-Token: {delegation_token}\"\n");
        let _ = stdin.write_all(header_line.as_bytes()).await;
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| SecretError::ProviderFailed(format!("vault request failed: {e}")))?;
    if !output.status.success() {
        return Err(SecretError::ProviderFailed(format!(
            "vault HTTP lookup failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| SecretError::ProviderFailed(format!("invalid vault JSON: {e}")))?;
    // Support both KV v2 (`data.data[key]`) and KV v1 (`data[key]`).
    let secret = parsed
        .pointer(&format!("/data/data/{key}"))
        .or_else(|| parsed.pointer(&format!("/data/{key}")))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| SecretError::NotFound(format!("vault://{mount_path}#{key}")))?;
    Ok(SecretString::new(secret.to_owned()))
}

/// Dynamic per-run output scrubber: registers exact leased secret values (plus URL-encoded
/// variants) in memory so any accidental echo into stdout, diffs, or Pulse is scrubbed before storage.
#[derive(Default)]
pub struct SecretScrubber {
    by_run: Mutex<HashMap<String, Vec<SecretString>>>,
}

impl SecretScrubber {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, run_id: &str, secret: &SecretString) {
        let raw = secret.expose();
        if raw.len() < 6 {
            return;
        }
        let mut variants = vec![SecretString::new(raw.to_owned())];
        let url_encoded = percent_encode(raw);
        if url_encoded != raw {
            variants.push(SecretString::new(url_encoded));
        }
        let mut guard = self.by_run.lock().expect("scrubber lock");
        guard.entry(run_id.to_owned()).or_default().extend(variants);
    }

    pub fn scrub(&self, run_id: &str, text: &str) -> (String, usize) {
        let guard = self.by_run.lock().expect("scrubber lock");
        let Some(secrets) = guard.get(run_id) else {
            return (text.to_owned(), 0);
        };
        let mut out = text.to_owned();
        let mut hits = 0usize;
        for s in secrets {
            let needle = s.expose();
            if !needle.is_empty() && out.contains(needle) {
                hits += out.matches(needle).count();
                out = out.replace(needle, "[REDACTED:leased-secret]");
            }
        }
        (out, hits)
    }

    pub fn clear_run(&self, run_id: &str) {
        let mut guard = self.by_run.lock().expect("scrubber lock");
        // Removing drops each `SecretString`, zeroizing its bytes in RAM.
        guard.remove(run_id);
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
