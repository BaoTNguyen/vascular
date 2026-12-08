use std::collections::BTreeMap;

use vascular_contracts::sandbox_profile::{
    SandboxProfileMountsItem, SandboxProfileMountsItemMode, SandboxProfileMountsItemSource,
    SandboxProfileNetwork, SandboxProfileNetworkAllowItem, SandboxProfileNetworkMode,
    SandboxProfileRuntime, SandboxProfileSecretsItem, SandboxProfileSecretsItemVia,
};
use vascular_policy::{
    FORBIDDEN_PATH_PREFIXES, GrantSet, HARD_MAX_CPUS, HARD_MAX_DISK_MB, HARD_MAX_MEMORY_MB,
    HARD_MAX_NOFILE, HARD_MAX_PIDS, HARD_MAX_TIMEOUT_S, HARD_MIN_CPUS, HARD_MIN_DISK_MB,
    HARD_MIN_MEMORY_MB, HARD_MIN_NOFILE, HARD_MIN_PIDS, HARD_MIN_TIMEOUT_S, HostPort, LimitsSpec,
    PROTECTED_READONLY_PATHS, PolicyError, ResolveRequest, RoleCeiling, RuntimeKind,
    SecretDelivery, assert_hard_floor, is_forbidden_secret_name, is_forbidden_writable_path,
    is_valid_normalized_abs_path, is_valid_public_host, resolve, resolve_dry_run,
};

const VALID_IMAGE: &str =
    "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn base_ceiling() -> RoleCeiling {
    let mut allowed_secrets = BTreeMap::new();
    allowed_secrets.insert("claude-seat".into(), SecretDelivery::File);
    allowed_secrets.insert("api-proxy".into(), SecretDelivery::Proxy);
    RoleCeiling {
        allow_network: true,
        allowed_network: vec![HostPort {
            host: "api.anthropic.com".into(),
            port: 443,
        }],
        allowed_secrets,
        allowed_writable_paths: vec![
            "/work".into(),
            "/vascular/out".into(),
            "/cache/cargo".into(),
        ],
        max_limits: LimitsSpec::default(),
        runtime: RuntimeKind::Runc,
    }
}

fn base_request(ceiling: RoleCeiling) -> ResolveRequest {
    ResolveRequest {
        image: VALID_IMAGE.into(),
        uid: 1000,
        gid: 1000,
        env_grants: GrantSet::default(),
        kit_grants: GrantSet::default(),
        ceiling,
        requested_limits: LimitsSpec::default(),
        env_vars: BTreeMap::new(),
    }
}

#[test]
fn normalized_abs_path_boundary_cases() {
    assert!(is_valid_normalized_abs_path("/work"));
    assert!(is_valid_normalized_abs_path("/cache/cargo"));
    assert!(!is_valid_normalized_abs_path(""));
    assert!(!is_valid_normalized_abs_path("/"));
    assert!(!is_valid_normalized_abs_path("relative/path"));
    assert!(!is_valid_normalized_abs_path("//work"));
    assert!(!is_valid_normalized_abs_path("/work/"));
    assert!(!is_valid_normalized_abs_path("/work/./a"));
    assert!(!is_valid_normalized_abs_path("/work/../etc"));
    assert!(!is_valid_normalized_abs_path("/work/\0bad"));
}

#[test]
fn forbidden_writable_paths_cover_all_prefixes_and_protected_ro_without_false_positives() {
    for prefix in FORBIDDEN_PATH_PREFIXES {
        assert!(is_forbidden_writable_path(prefix), "prefix {prefix}");
        assert!(
            is_forbidden_writable_path(&format!("{prefix}/sub")),
            "child of {prefix}"
        );
    }
    for ro in PROTECTED_READONLY_PATHS {
        assert!(is_forbidden_writable_path(ro), "ro {ro}");
        assert!(
            is_forbidden_writable_path(&format!("{ro}/nested")),
            "child of ro {ro}"
        );
    }
    // Sibling prefix must NOT trigger false positive (proves `/` boundary in overlap check).
    assert!(!is_forbidden_writable_path("/work"));
    assert!(!is_forbidden_writable_path("/vascular/out"));
    assert!(!is_forbidden_writable_path("/cache/cargo"));
    assert!(!is_forbidden_writable_path("/homed"));
    assert!(!is_forbidden_writable_path("/etcetera"));
    assert!(!is_forbidden_writable_path("/work/.gitkeep"));
    // Invalid paths are always forbidden.
    assert!(is_forbidden_writable_path("/"));
    assert!(is_forbidden_writable_path("work"));
}

#[test]
fn forbidden_secret_names_are_case_insensitive_and_non_empty() {
    assert!(is_forbidden_secret_name(""));
    for bad in [
        "git-push",
        "GIT_PUSH_TOKEN",
        "ssh-key",
        "MySSH",
        "docker-cred",
        "root-pass",
        "kubeconfig",
    ] {
        assert!(is_forbidden_secret_name(bad), "expected forbidden: {bad}");
    }
    assert!(!is_forbidden_secret_name("claude-seat"));
    assert!(!is_forbidden_secret_name("codex-seat"));
}

#[test]
fn public_host_validation_blocks_loopback_private_numeric_and_malformed() {
    for bad in [
        "localhost",
        "LOCALHOST",
        "host.local",
        "svc.internal",
        "127.0.0.1",
        "169.254.169.254",
        "10.0.0.1",
        "192.168.1.5",
        "8.8.8.8",
        "singlelabel",
        "-bad.example.com",
        "bad-.example.com",
        "a..b.com",
        "bad_char.com",
    ] {
        assert!(!is_valid_public_host(bad), "expected invalid host: {bad}");
    }
    assert!(is_valid_public_host("api.anthropic.com"));
    assert!(is_valid_public_host("API.OpenAI.COM"));
    assert!(is_valid_public_host("my-proxy-1.example.org"));
}

#[test]
fn limits_clamp_to_hard_bounds_and_ceiling_including_non_finite_cpus() {
    let mut ceiling = base_ceiling();
    ceiling.max_limits = LimitsSpec {
        memory_mb: 100_000,
        cpus: f64::INFINITY,
        pids: 100_000,
        disk_mb: 100_000,
        nofile: 100_000,
        timeout_s: 100_000,
    };
    let mut req = base_request(ceiling);
    req.requested_limits = LimitsSpec {
        memory_mb: 999_999,
        cpus: f64::NAN,
        pids: 999_999,
        disk_mb: 999_999,
        nofile: 999_999,
        timeout_s: 999_999,
    };
    let p = resolve(&req).unwrap();
    assert_eq!(p.limits.memory_mb, HARD_MAX_MEMORY_MB as i64);
    assert_eq!(p.limits.cpus, HARD_MIN_CPUS);
    assert_eq!(p.limits.pids, HARD_MAX_PIDS as i64);
    assert_eq!(p.limits.disk_mb, HARD_MAX_DISK_MB as i64);
    assert_eq!(p.limits.nofile, Some(HARD_MAX_NOFILE as i64));
    assert_eq!(p.limits.timeout_s.get(), HARD_MAX_TIMEOUT_S);

    // Lower bounds + finite high ceiling check
    let mut ceiling_lo = base_ceiling();
    ceiling_lo.max_limits = LimitsSpec {
        memory_mb: 0,
        cpus: 32.0,
        pids: 0,
        disk_mb: 0,
        nofile: 0,
        timeout_s: 0,
    };
    let mut req_lo = base_request(ceiling_lo);
    req_lo.requested_limits = LimitsSpec {
        memory_mb: 1,
        cpus: 64.0,
        pids: 1,
        disk_mb: 1,
        nofile: 1,
        timeout_s: 0,
    };
    let p_lo = resolve(&req_lo).unwrap();
    assert_eq!(p_lo.limits.memory_mb, HARD_MIN_MEMORY_MB as i64);
    assert_eq!(p_lo.limits.cpus, HARD_MAX_CPUS);
    assert_eq!(p_lo.limits.pids, HARD_MIN_PIDS as i64);
    assert_eq!(p_lo.limits.disk_mb, HARD_MIN_DISK_MB as i64);
    assert_eq!(p_lo.limits.nofile, Some(HARD_MIN_NOFILE as i64));
    assert_eq!(p_lo.limits.timeout_s.get(), HARD_MIN_TIMEOUT_S);
}

#[test]
fn resolve_handles_proxy_and_file_secrets_cache_mounts_env_filter_and_runsc() {
    let mut ceiling = base_ceiling();
    ceiling.runtime = RuntimeKind::Runsc;
    let mut req = base_request(ceiling);
    req.env_grants = GrantSet {
        network_allow: vec![HostPort {
            host: "API.ANTHROPIC.COM".into(),
            port: 443,
        }],
        secrets: vec!["api-proxy".into()],
        writable_paths: vec!["/cache/cargo".into()],
    };
    req.kit_grants = GrantSet {
        network_allow: vec![],
        secrets: vec!["claude-seat".into()],
        writable_paths: vec!["/work".into()],
    };
    req.env_vars = BTreeMap::from([
        ("VALID_KEY_1".into(), "ok".into()),
        ("1BAD".into(), "drop".into()),
        ("lower".into(), "drop".into()),
        ("".into(), "drop".into()),
    ]);

    let profile = resolve(&req).unwrap();
    assert_eq!(profile.runtime, SandboxProfileRuntime::Runsc);
    assert_eq!(profile.network.mode, SandboxProfileNetworkMode::Proxy);
    assert_eq!(profile.network.allow.len(), 1);
    assert_eq!(profile.network.allow[0].host.as_str(), "api.anthropic.com");
    assert_eq!(profile.secrets.len(), 2);
    assert!(profile.secrets.iter().any(|s| {
        s.name.as_str() == "api-proxy" && matches!(s.via, SandboxProfileSecretsItemVia::Proxy)
    }));
    assert!(profile.secrets.iter().any(|s| {
        s.name.as_str() == "claude-seat" && matches!(s.via, SandboxProfileSecretsItemVia::File)
    }));
    assert!(profile.mounts.iter().any(|m| {
        matches!(m.source, SandboxProfileMountsItemSource::Cache)
            && m.target.as_str() == "/cache/cargo"
    }));
    assert_eq!(profile.env.len(), 1);
}

#[test]
fn resolve_rejects_floor_violations_and_ceiling_overflows_distinctly() {
    // 1. Network disabled by ceiling -> CeilingOverflow.
    let mut no_net = base_ceiling();
    no_net.allow_network = false;
    let mut req = base_request(no_net);
    req.kit_grants.network_allow.push(HostPort {
        host: "api.anthropic.com".into(),
        port: 443,
    });
    assert!(matches!(
        resolve(&req),
        Err(PolicyError::CeilingOverflow { .. })
    ));
    let dry = resolve_dry_run(&req).unwrap();
    assert_eq!(dry.profile.network.mode, SandboxProfileNetworkMode::None);
    assert!(dry.profile.network.allow.is_empty());

    // 2. Port 0 -> HardFloorDenied.
    let mut req_port0 = base_request(base_ceiling());
    req_port0.kit_grants.network_allow.push(HostPort {
        host: "api.anthropic.com".into(),
        port: 0,
    });
    assert!(matches!(
        resolve(&req_port0),
        Err(PolicyError::HardFloorDenied { .. })
    ));

    // 3. Unlisted secret -> CeilingOverflow; forbidden secret -> HardFloorDenied.
    let mut req_sec_ovf = base_request(base_ceiling());
    req_sec_ovf.kit_grants.secrets.push("unlisted-seat".into());
    assert!(matches!(
        resolve(&req_sec_ovf),
        Err(PolicyError::CeilingOverflow { .. })
    ));

    let mut req_sec_bad = base_request(base_ceiling());
    req_sec_bad.kit_grants.secrets.push("ssh-key".into());
    assert!(matches!(
        resolve(&req_sec_bad),
        Err(PolicyError::HardFloorDenied { .. })
    ));

    // 4. Unlisted writable path -> CeilingOverflow; forbidden path -> HardFloorDenied.
    let mut req_path_ovf = base_request(base_ceiling());
    req_path_ovf
        .env_grants
        .writable_paths
        .push("/opt/data".into());
    assert!(matches!(
        resolve(&req_path_ovf),
        Err(PolicyError::CeilingOverflow { .. })
    ));

    let mut req_path_bad = base_request(base_ceiling());
    req_path_bad
        .env_grants
        .writable_paths
        .push("/home/user".into());
    assert!(matches!(
        resolve(&req_path_bad),
        Err(PolicyError::HardFloorDenied { .. })
    ));
}

#[test]
fn assert_hard_floor_rejects_every_tampered_profile_dimension() {
    let valid = resolve(&base_request(base_ceiling())).unwrap();
    assert_hard_floor(&valid).unwrap();

    // Missing any single protected readonly path must fail.
    for idx in 0..PROTECTED_READONLY_PATHS.len() {
        let mut p = valid.clone();
        p.readonly_paths.remove(idx);
        assert!(
            assert_hard_floor(&p).is_err(),
            "removing readonly_paths[{idx}] must fail hard floor"
        );
    }

    // Writable brief mount must fail.
    let mut p_brief = valid.clone();
    for m in &mut p_brief.mounts {
        if matches!(m.source, SandboxProfileMountsItemSource::Brief) {
            m.mode = SandboxProfileMountsItemMode::Rw;
        }
    }
    assert!(assert_hard_floor(&p_brief).is_err());

    // Forbidden writable mount target must fail.
    let mut p_mount = valid.clone();
    p_mount.mounts.push(SandboxProfileMountsItem {
        source: SandboxProfileMountsItemSource::Cache,
        target: "/home/victim".parse().unwrap(),
        mode: SandboxProfileMountsItemMode::Rw,
    });
    assert!(assert_hard_floor(&p_mount).is_err());

    // Forbidden network host must fail.
    let mut p_net = valid.clone();
    p_net.network = SandboxProfileNetwork {
        mode: SandboxProfileNetworkMode::Proxy,
        allow: vec![SandboxProfileNetworkAllowItem {
            host: "127.0.0.1".parse().unwrap(),
            port: std::num::NonZeroU64::new(443).unwrap(),
        }],
    };
    assert!(assert_hard_floor(&p_net).is_err());

    // Forbidden secret must fail.
    let mut p_sec = valid.clone();
    p_sec.secrets.push(SandboxProfileSecretsItem {
        name: "git-push".parse().unwrap(),
        via: SandboxProfileSecretsItemVia::File,
    });
    assert!(assert_hard_floor(&p_sec).is_err());

    // Empty network request under allow_network=true must stay NetworkMode::None.
    assert_eq!(valid.network.mode, SandboxProfileNetworkMode::None);

    // Individual root uid=0 OR gid=0 must each fail hard floor independently.
    let mut req_uid0 = base_request(base_ceiling());
    req_uid0.uid = 0;
    assert!(matches!(
        resolve(&req_uid0),
        Err(PolicyError::HardFloorDenied { .. })
    ));
    let mut req_gid0 = base_request(base_ceiling());
    req_gid0.gid = 0;
    assert!(matches!(
        resolve(&req_gid0),
        Err(PolicyError::HardFloorDenied { .. })
    ));

    // Requesting /work and /vascular/out must not add duplicate Cache mounts (stays 3 base mounts).
    let mut req_base_paths = base_request(base_ceiling());
    req_base_paths.env_grants.writable_paths = vec!["/work".into(), "/vascular/out".into()];
    let p_base_paths = resolve(&req_base_paths).unwrap();
    assert_eq!(p_base_paths.mounts.len(), 3);
}
