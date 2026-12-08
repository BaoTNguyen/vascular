use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use vascular_contracts::sandbox_profile::{
    AbsPath, SandboxProfile, SandboxProfileLimits, SandboxProfileMountsItem,
    SandboxProfileMountsItemMode, SandboxProfileMountsItemSource, SandboxProfileNetwork,
    SandboxProfileNetworkAllowItem, SandboxProfileNetworkAllowItemHost, SandboxProfileNetworkMode,
    SandboxProfileRuntime, SandboxProfileSecretsItem, SandboxProfileSecretsItemName,
    SandboxProfileSecretsItemVia, SandboxProfileUser,
};
use vascular_contracts::{ContractError, parse_sandbox_profile, validate_sandbox_profile};

pub const PROTECTED_READONLY_PATHS: &[&str] = &[
    "/work/.git/config",
    "/work/.git/hooks",
    "/work/.claude",
    "/work/.mcp.json",
    "/work/.vscode",
    "/work/.devcontainer",
    "/work/AGENTS.md",
    "/work/CLAUDE.md",
    "/work/.codex",
    "/work/.agents",
];

pub const FORBIDDEN_PATH_PREFIXES: &[&str] = &[
    "/home",
    "/root",
    "/etc",
    "/proc",
    "/sys",
    "/dev",
    "/var/run/docker.sock",
];

pub const FORBIDDEN_SECRET_SUBSTRINGS: &[&str] = &["push", "ssh", "docker", "root", "kube"];

pub const HARD_MIN_MEMORY_MB: u64 = 64;
pub const HARD_MAX_MEMORY_MB: u64 = 32_768;
pub const HARD_MIN_CPUS: f64 = 0.25;
pub const HARD_MAX_CPUS: f64 = 16.0;
pub const HARD_MIN_PIDS: u64 = 16;
pub const HARD_MAX_PIDS: u64 = 4096;
pub const HARD_MIN_DISK_MB: u64 = 64;
pub const HARD_MAX_DISK_MB: u64 = 16_384;
pub const HARD_MIN_NOFILE: u64 = 64;
pub const HARD_MAX_NOFILE: u64 = 65_536;
pub const HARD_MIN_TIMEOUT_S: u64 = 1;
pub const HARD_MAX_TIMEOUT_S: u64 = 7200;

#[derive(Debug, Error)]
pub enum PolicyError {
    #[error("denied by hard floor: {reasons:?}")]
    HardFloorDenied { reasons: Vec<String> },

    #[error("requested grants exceed role ceiling: {reasons:?}")]
    CeilingOverflow { reasons: Vec<String> },

    #[error("invalid profile input: {0}")]
    InvalidInput(String),

    #[error("contract validation failed: {0}")]
    Contract(#[from] ContractError),
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
pub struct HostPort {
    pub host: String,
    pub port: u16,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct GrantSet {
    pub network_allow: Vec<HostPort>,
    pub secrets: Vec<String>,
    pub writable_paths: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LimitsSpec {
    pub memory_mb: u64,
    pub cpus: f64,
    pub pids: u64,
    pub disk_mb: u64,
    pub nofile: u64,
    pub timeout_s: u64,
}

impl Default for LimitsSpec {
    fn default() -> Self {
        Self {
            memory_mb: 2048,
            cpus: 2.0,
            pids: 512,
            disk_mb: 1024,
            nofile: 1024,
            timeout_s: 900,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RoleCeiling {
    pub allow_network: bool,
    pub allowed_network: Vec<HostPort>,
    pub allowed_secrets: BTreeMap<String, SecretDelivery>,
    pub allowed_writable_paths: Vec<String>,
    pub max_limits: LimitsSpec,
    pub runtime: RuntimeKind,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SecretDelivery {
    Proxy,
    File,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeKind {
    Runc,
    Runsc,
}

#[derive(Clone, Debug)]
pub struct ResolveRequest {
    pub image: String,
    pub uid: u64,
    pub gid: u64,
    pub env_grants: GrantSet,
    pub kit_grants: GrantSet,
    pub ceiling: RoleCeiling,
    pub requested_limits: LimitsSpec,
    pub env_vars: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct DryRunResolution {
    pub profile: SandboxProfile,
    pub granted: GrantSet,
    pub denied_by_floor: Vec<String>,
    pub ceiling_overflow: Vec<String>,
}

pub fn is_valid_normalized_abs_path(path: &str) -> bool {
    if !path.starts_with('/') || path == "/" || path.contains('\0') {
        return false;
    }
    path[1..]
        .split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn path_overlaps(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let a_prefix = format!("{a}/");
    let b_prefix = format!("{b}/");
    b.starts_with(&a_prefix) || a.starts_with(&b_prefix)
}

fn is_same_or_child(path: &str, base: &str) -> bool {
    path == base
        || path
            .strip_prefix(base)
            .is_some_and(|rest| rest.starts_with('/'))
}

pub fn is_forbidden_writable_path(path: &str) -> bool {
    if !is_valid_normalized_abs_path(path) {
        return true;
    }
    if FORBIDDEN_PATH_PREFIXES
        .iter()
        .any(|p| path_overlaps(path, p))
    {
        return true;
    }
    PROTECTED_READONLY_PATHS
        .iter()
        .any(|p| is_same_or_child(path, p))
}

pub fn is_forbidden_secret_name(name: &str) -> bool {
    if name.is_empty() {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    FORBIDDEN_SECRET_SUBSTRINGS
        .iter()
        .any(|sub| lower.contains(sub))
}

pub fn is_valid_public_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") || lower.ends_with(".internal") {
        return false;
    }
    let labels: Vec<&str> = lower.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    // Reject all numeric IPv4 literals (loopback, link-local, RFC1918, raw IPs).
    let all_numeric = labels
        .iter()
        .all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit()));
    if all_numeric {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    })
}

fn clamp_limits(req: &LimitsSpec, max: &LimitsSpec) -> SandboxProfileLimits {
    let clamp_u64 = |val: u64, ceil: u64, lo: u64, hi: u64| -> u64 {
        let upper = ceil.clamp(lo, hi);
        val.clamp(lo, upper)
    };
    let to_i64 = |v: u64| i64::try_from(v).expect("clamped limit fits i64");
    let safe_req_cpus = if req.cpus.is_finite() {
        req.cpus
    } else {
        HARD_MIN_CPUS
    };
    let safe_max_cpus = if max.cpus.is_finite() {
        max.cpus
    } else {
        HARD_MIN_CPUS
    };
    let upper_cpus = safe_max_cpus.clamp(HARD_MIN_CPUS, HARD_MAX_CPUS);
    let cpus = safe_req_cpus.clamp(HARD_MIN_CPUS, upper_cpus);

    SandboxProfileLimits {
        memory_mb: to_i64(clamp_u64(
            req.memory_mb,
            max.memory_mb,
            HARD_MIN_MEMORY_MB,
            HARD_MAX_MEMORY_MB,
        )),
        cpus,
        pids: to_i64(clamp_u64(req.pids, max.pids, HARD_MIN_PIDS, HARD_MAX_PIDS)),
        disk_mb: to_i64(clamp_u64(
            req.disk_mb,
            max.disk_mb,
            HARD_MIN_DISK_MB,
            HARD_MAX_DISK_MB,
        )),
        nofile: Some(to_i64(clamp_u64(
            req.nofile,
            max.nofile,
            HARD_MIN_NOFILE,
            HARD_MAX_NOFILE,
        ))),
        timeout_s: std::num::NonZeroU64::new(clamp_u64(
            req.timeout_s,
            max.timeout_s,
            HARD_MIN_TIMEOUT_S,
            HARD_MAX_TIMEOUT_S,
        ))
        .expect("HARD_MIN_TIMEOUT_S >= 1"),
    }
}

fn resolve_network(
    requested: &BTreeSet<HostPort>,
    ceiling: &RoleCeiling,
    denied: &mut Vec<String>,
    overflow: &mut Vec<String>,
) -> (SandboxProfileNetwork, Vec<HostPort>) {
    let allowed_set: BTreeSet<HostPort> = ceiling
        .allowed_network
        .iter()
        .map(|hp| HostPort {
            host: hp.host.to_ascii_lowercase(),
            port: hp.port,
        })
        .collect();

    let mut granted = Vec::new();
    let mut items = Vec::new();

    for hp in requested {
        let norm = HostPort {
            host: hp.host.to_ascii_lowercase(),
            port: hp.port,
        };
        if norm.port == 0 || !is_valid_public_host(&norm.host) {
            denied.push(format!("network:{}:{}", norm.host, norm.port));
            continue;
        }
        if !ceiling.allow_network || !allowed_set.contains(&norm) {
            overflow.push(format!("network:{}:{}", norm.host, norm.port));
            continue;
        }
        let Ok(host) = norm.host.parse::<SandboxProfileNetworkAllowItemHost>() else {
            denied.push(format!("network:{}:{}", norm.host, norm.port));
            continue;
        };
        let Some(port) = std::num::NonZeroU64::new(u64::from(norm.port)) else {
            denied.push(format!("network:{}:{}", norm.host, norm.port));
            continue;
        };
        items.push(SandboxProfileNetworkAllowItem { host, port });
        granted.push(norm);
    }

    let mode = if ceiling.allow_network && !items.is_empty() {
        SandboxProfileNetworkMode::Proxy
    } else {
        items.clear();
        SandboxProfileNetworkMode::None
    };

    (SandboxProfileNetwork { mode, allow: items }, granted)
}

fn resolve_secrets(
    requested: &BTreeSet<String>,
    ceiling: &RoleCeiling,
    denied: &mut Vec<String>,
    overflow: &mut Vec<String>,
) -> (Vec<SandboxProfileSecretsItem>, Vec<String>) {
    let mut items = Vec::new();
    let mut granted = Vec::new();

    for name in requested {
        if is_forbidden_secret_name(name) {
            denied.push(format!("secret:{name}"));
            continue;
        }
        let Some(delivery) = ceiling.allowed_secrets.get(name) else {
            overflow.push(format!("secret:{name}"));
            continue;
        };
        let Ok(typed_name) = name.parse::<SandboxProfileSecretsItemName>() else {
            denied.push(format!("secret:{name}"));
            continue;
        };
        let via = match delivery {
            SecretDelivery::Proxy => SandboxProfileSecretsItemVia::Proxy,
            SecretDelivery::File => SandboxProfileSecretsItemVia::File,
        };
        items.push(SandboxProfileSecretsItem {
            name: typed_name,
            via,
        });
        granted.push(name.clone());
    }

    (items, granted)
}

fn resolve_writable_paths(
    requested: &BTreeSet<String>,
    ceiling: &RoleCeiling,
    denied: &mut Vec<String>,
    overflow: &mut Vec<String>,
) -> Vec<String> {
    let ceiling_paths: BTreeSet<&str> = ceiling
        .allowed_writable_paths
        .iter()
        .map(String::as_str)
        .collect();
    let mut granted = Vec::new();
    for path in requested {
        if is_forbidden_writable_path(path) {
            denied.push(format!("write:{path}"));
            continue;
        }
        if !ceiling_paths.contains(path.as_str()) {
            overflow.push(format!("write:{path}"));
            continue;
        }
        granted.push(path.clone());
    }
    granted
}

pub fn resolve_dry_run(req: &ResolveRequest) -> Result<DryRunResolution, PolicyError> {
    let mut denied_by_floor = Vec::new();
    let mut ceiling_overflow = Vec::new();

    if req.uid == 0 || req.gid == 0 {
        denied_by_floor.push(format!("user:{}:{}", req.uid, req.gid));
    }
    let uid = std::num::NonZeroU64::new(req.uid.max(1)).expect("max(1) >= 1");
    let gid = std::num::NonZeroU64::new(req.gid.max(1)).expect("max(1) >= 1");

    let union_net: BTreeSet<HostPort> = req
        .env_grants
        .network_allow
        .iter()
        .chain(&req.kit_grants.network_allow)
        .cloned()
        .collect();
    let union_secrets: BTreeSet<String> = req
        .env_grants
        .secrets
        .iter()
        .chain(&req.kit_grants.secrets)
        .cloned()
        .collect();
    let union_paths: BTreeSet<String> = req
        .env_grants
        .writable_paths
        .iter()
        .chain(&req.kit_grants.writable_paths)
        .cloned()
        .collect();

    let (network, granted_net) = resolve_network(
        &union_net,
        &req.ceiling,
        &mut denied_by_floor,
        &mut ceiling_overflow,
    );
    let (secrets, granted_secrets) = resolve_secrets(
        &union_secrets,
        &req.ceiling,
        &mut denied_by_floor,
        &mut ceiling_overflow,
    );
    let granted_paths = resolve_writable_paths(
        &union_paths,
        &req.ceiling,
        &mut denied_by_floor,
        &mut ceiling_overflow,
    );

    let image = req
        .image
        .parse()
        .map_err(|e| PolicyError::InvalidInput(format!("image: {e}")))?;

    let mut mounts = vec![
        SandboxProfileMountsItem {
            source: SandboxProfileMountsItemSource::Worktree,
            target: "/work".parse().expect("valid abs_path"),
            mode: SandboxProfileMountsItemMode::Rw,
        },
        SandboxProfileMountsItem {
            source: SandboxProfileMountsItemSource::Brief,
            target: "/vascular/brief".parse().expect("valid abs_path"),
            mode: SandboxProfileMountsItemMode::Ro,
        },
        SandboxProfileMountsItem {
            source: SandboxProfileMountsItemSource::Out,
            target: "/vascular/out".parse().expect("valid abs_path"),
            mode: SandboxProfileMountsItemMode::Rw,
        },
    ];
    for p in &granted_paths {
        if p != "/work" && p != "/vascular/out" {
            let target: AbsPath = p
                .parse()
                .map_err(|e| PolicyError::InvalidInput(format!("path {p}: {e}")))?;
            mounts.push(SandboxProfileMountsItem {
                source: SandboxProfileMountsItemSource::Cache,
                target,
                mode: SandboxProfileMountsItemMode::Rw,
            });
        }
    }

    let readonly_paths: Vec<AbsPath> = PROTECTED_READONLY_PATHS
        .iter()
        .map(|p| p.parse().expect("hard floor path is valid AbsPath"))
        .collect();

    let env: serde_json::Map<String, serde_json::Value> = req
        .env_vars
        .iter()
        .filter(|(k, _)| {
            !k.is_empty()
                && k.bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                && !k.as_bytes()[0].is_ascii_digit()
        })
        .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
        .collect();
    let env_typed: HashMap<_, _> = serde_json::from_value(serde_json::Value::Object(env))
        .map_err(|e| PolicyError::InvalidInput(format!("env: {e}")))?;

    let runtime = match req.ceiling.runtime {
        RuntimeKind::Runc => SandboxProfileRuntime::Runc,
        RuntimeKind::Runsc => SandboxProfileRuntime::Runsc,
    };

    let profile = SandboxProfile {
        profile_version: serde_json::from_value(serde_json::json!(1)).expect("profile_version 1"),
        runtime,
        image,
        user: SandboxProfileUser { uid, gid },
        mounts,
        network,
        secrets,
        env: env_typed,
        limits: clamp_limits(&req.requested_limits, &req.ceiling.max_limits),
        readonly_paths,
    };

    validate_sandbox_profile(&profile)?;
    let raw = serde_json::to_string(&profile)
        .map_err(|e| PolicyError::InvalidInput(format!("serialize: {e}")))?;
    let verified = parse_sandbox_profile(&raw)?;
    assert_hard_floor(&verified)?;

    Ok(DryRunResolution {
        profile: verified,
        granted: GrantSet {
            network_allow: granted_net,
            secrets: granted_secrets,
            writable_paths: granted_paths,
        },
        denied_by_floor,
        ceiling_overflow,
    })
}

pub fn resolve(req: &ResolveRequest) -> Result<SandboxProfile, PolicyError> {
    let dry = resolve_dry_run(req)?;
    if !dry.denied_by_floor.is_empty() {
        return Err(PolicyError::HardFloorDenied {
            reasons: dry.denied_by_floor,
        });
    }
    if !dry.ceiling_overflow.is_empty() {
        return Err(PolicyError::CeilingOverflow {
            reasons: dry.ceiling_overflow,
        });
    }
    Ok(dry.profile)
}

pub fn assert_hard_floor(profile: &SandboxProfile) -> Result<(), PolicyError> {
    validate_sandbox_profile(profile)?;
    let ro: BTreeSet<&str> = profile.readonly_paths.iter().map(|p| p.as_str()).collect();
    for required in PROTECTED_READONLY_PATHS {
        if !ro.contains(*required) {
            return Err(PolicyError::HardFloorDenied {
                reasons: vec![format!("missing protected readonly path: {required}")],
            });
        }
    }
    for mount in &profile.mounts {
        if matches!(mount.source, SandboxProfileMountsItemSource::Brief)
            && matches!(mount.mode, SandboxProfileMountsItemMode::Rw)
        {
            return Err(PolicyError::HardFloorDenied {
                reasons: vec!["brief mount writable".into()],
            });
        }
        if matches!(mount.mode, SandboxProfileMountsItemMode::Rw)
            && is_forbidden_writable_path(mount.target.as_str())
        {
            return Err(PolicyError::HardFloorDenied {
                reasons: vec![format!(
                    "forbidden writable mount: {}",
                    mount.target.as_str()
                )],
            });
        }
    }
    for allow in &profile.network.allow {
        if !is_valid_public_host(allow.host.as_str()) {
            return Err(PolicyError::HardFloorDenied {
                reasons: vec![format!(
                    "forbidden network allow: {}:{}",
                    allow.host.as_str(),
                    allow.port.get()
                )],
            });
        }
    }
    for secret in &profile.secrets {
        if is_forbidden_secret_name(secret.name.as_str()) {
            return Err(PolicyError::HardFloorDenied {
                reasons: vec![format!("forbidden secret: {}", secret.name.as_str())],
            });
        }
    }
    Ok(())
}

#[cfg(kani)]
mod kani_proofs {
    use super::*;

    #[kani::proof]
    fn prove_clamp_limits_always_within_hard_bounds() {
        let req = LimitsSpec {
            memory_mb: kani::any(),
            cpus: kani::any(),
            pids: kani::any(),
            disk_mb: kani::any(),
            nofile: kani::any(),
            timeout_s: kani::any(),
        };
        let max = LimitsSpec {
            memory_mb: kani::any(),
            cpus: kani::any(),
            pids: kani::any(),
            disk_mb: kani::any(),
            nofile: kani::any(),
            timeout_s: kani::any(),
        };
        let clamped = clamp_limits(&req, &max);
        assert!(clamped.memory_mb >= HARD_MIN_MEMORY_MB as i64);
        assert!(clamped.memory_mb <= HARD_MAX_MEMORY_MB as i64);
        assert!(clamped.cpus >= HARD_MIN_CPUS && clamped.cpus <= HARD_MAX_CPUS);
        assert!(clamped.pids >= HARD_MIN_PIDS as i64 && clamped.pids <= HARD_MAX_PIDS as i64);
        assert!(
            clamped.disk_mb >= HARD_MIN_DISK_MB as i64
                && clamped.disk_mb <= HARD_MAX_DISK_MB as i64
        );
        assert!(
            clamped.timeout_s.get() >= HARD_MIN_TIMEOUT_S
                && clamped.timeout_s.get() <= HARD_MAX_TIMEOUT_S
        );
    }

    #[kani::proof]
    fn prove_protected_paths_always_forbidden_writable() {
        for ro in PROTECTED_READONLY_PATHS {
            assert!(is_forbidden_writable_path(ro));
        }
        for prefix in FORBIDDEN_PATH_PREFIXES {
            assert!(is_forbidden_writable_path(prefix));
        }
    }
}
