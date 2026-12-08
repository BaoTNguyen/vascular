use std::collections::BTreeMap;

use proptest::prelude::*;
use vascular_policy::{
    GrantSet, HostPort, LimitsSpec, PROTECTED_READONLY_PATHS, ResolveRequest, RoleCeiling,
    RuntimeKind, SecretDelivery, assert_hard_floor, resolve, resolve_dry_run,
};

const VALID_IMAGE: &str =
    "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn arb_host() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("api.anthropic.com".to_owned()),
        Just("api.openai.com".to_owned()),
        Just("localhost".to_owned()),
        Just("127.0.0.1".to_owned()),
        Just("169.254.169.254".to_owned()),
        Just("10.0.0.1".to_owned()),
        Just("evil.internal".to_owned()),
        "[a-z]{1,6}\\.[a-z]{2,4}",
    ]
}

fn arb_secret() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("claude-seat".to_owned()),
        Just("codex-seat".to_owned()),
        Just("git-push".to_owned()),
        Just("ssh-key".to_owned()),
        Just("docker-token".to_owned()),
        Just("aws-root".to_owned()),
        "[a-z][a-z0-9_-]{0,12}",
    ]
}

fn arb_path() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("/work".to_owned()),
        Just("/vascular/out".to_owned()),
        Just("/cache/cargo".to_owned()),
        Just("/home/user/.ssh".to_owned()),
        Just("/root/.aws".to_owned()),
        Just("/var/run/docker.sock".to_owned()),
        Just("/work/.git/config".to_owned()),
        Just("/work/.git/hooks".to_owned()),
        Just("/work/.claude".to_owned()),
        Just("/work/AGENTS.md".to_owned()),
        Just("/work/../etc/passwd".to_owned()),
        Just("/".to_owned()),
        Just("relative/path".to_owned()),
    ]
}

fn arb_grant_set() -> impl Strategy<Value = GrantSet> {
    (
        prop::collection::vec((arb_host(), any::<u16>()), 0..5),
        prop::collection::vec(arb_secret(), 0..5),
        prop::collection::vec(arb_path(), 0..5),
    )
        .prop_map(|(net, secrets, writable_paths)| GrantSet {
            network_allow: net
                .into_iter()
                .map(|(host, port)| HostPort { host, port })
                .collect(),
            secrets,
            writable_paths,
        })
}

fn arb_limits() -> impl Strategy<Value = LimitsSpec> {
    (
        any::<u64>(),
        prop_oneof![any::<f64>(), 0.0..32.0],
        any::<u64>(),
        any::<u64>(),
        any::<u64>(),
        any::<u64>(),
    )
        .prop_map(
            |(memory_mb, cpus, pids, disk_mb, nofile, timeout_s)| LimitsSpec {
                memory_mb,
                cpus,
                pids,
                disk_mb,
                nofile,
                timeout_s,
            },
        )
}

fn arb_ceiling() -> impl Strategy<Value = RoleCeiling> {
    (
        any::<bool>(),
        prop::collection::vec((arb_host(), any::<u16>()), 0..4),
        prop::collection::vec((arb_secret(), any::<bool>()), 0..4),
        prop::collection::vec(arb_path(), 0..4),
        arb_limits(),
        any::<bool>(),
    )
        .prop_map(|(allow_network, net, secs, paths, max_limits, use_runsc)| {
            let mut allowed_secrets = BTreeMap::new();
            for (s, is_file) in secs {
                allowed_secrets.insert(
                    s,
                    if is_file {
                        SecretDelivery::File
                    } else {
                        SecretDelivery::Proxy
                    },
                );
            }
            RoleCeiling {
                allow_network,
                allowed_network: net
                    .into_iter()
                    .map(|(host, port)| HostPort { host, port })
                    .collect(),
                allowed_secrets,
                allowed_writable_paths: paths,
                max_limits,
                runtime: if use_runsc {
                    RuntimeKind::Runsc
                } else {
                    RuntimeKind::Runc
                },
            }
        })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(300))]

    #[test]
    fn no_generated_request_ever_grants_beyond_hard_floor(
        uid in prop_oneof![Just(0u64), 1u64..2000],
        gid in prop_oneof![Just(0u64), 1u64..2000],
        env_grants in arb_grant_set(),
        kit_grants in arb_grant_set(),
        ceiling in arb_ceiling(),
        requested_limits in arb_limits(),
    ) {
        let req = ResolveRequest {
            image: VALID_IMAGE.to_owned(),
            uid,
            gid,
            env_grants,
            kit_grants,
            ceiling,
            requested_limits,
            env_vars: BTreeMap::new(),
        };

        // Even dry-run resolution must ALWAYS produce a profile obeying the hard floor.
        let dry = resolve_dry_run(&req).expect("dry-run produces floor-safe profile");
        assert_hard_floor(&dry.profile).expect("dry-run profile satisfies hard floor");

        // Strict resolve must reject whenever uid/gid is 0 or any grant overflows/violates floor.
        if uid == 0 || gid == 0 {
            prop_assert!(resolve(&req).is_err());
        } else if let Ok(profile) = resolve(&req) {
            assert_hard_floor(&profile).expect("strict profile satisfies hard floor");
            for required in PROTECTED_READONLY_PATHS {
                prop_assert!(profile.readonly_paths.iter().any(|p| p.as_str() == *required));
            }
        }
    }
}

#[test]
fn valid_builder_request_resolves_cleanly_and_overflow_fails_closed() {
    let mut allowed_secrets = BTreeMap::new();
    allowed_secrets.insert("claude-seat".to_owned(), SecretDelivery::File);
    let ceiling = RoleCeiling {
        allow_network: true,
        allowed_network: vec![HostPort {
            host: "api.anthropic.com".to_owned(),
            port: 443,
        }],
        allowed_secrets,
        allowed_writable_paths: vec!["/work".to_owned(), "/cache/cargo".to_owned()],
        max_limits: LimitsSpec::default(),
        runtime: RuntimeKind::Runc,
    };

    let ok_req = ResolveRequest {
        image: VALID_IMAGE.to_owned(),
        uid: 1000,
        gid: 1000,
        env_grants: GrantSet {
            writable_paths: vec!["/cache/cargo".to_owned()],
            ..Default::default()
        },
        kit_grants: GrantSet {
            network_allow: vec![HostPort {
                host: "api.anthropic.com".to_owned(),
                port: 443,
            }],
            secrets: vec!["claude-seat".to_owned()],
            writable_paths: vec![],
        },
        ceiling: ceiling.clone(),
        requested_limits: LimitsSpec::default(),
        env_vars: BTreeMap::from([("HOME".to_owned(), "/tmp".to_owned())]),
    };
    let profile = resolve(&ok_req).expect("valid builder profile resolves");
    assert_eq!(profile.network.allow.len(), 1);
    assert_eq!(profile.secrets.len(), 1);

    // Asking for an unlisted host must fail closed on strict resolve and report overflow on dry run.
    let mut bad_req = ok_req;
    bad_req.kit_grants.network_allow.push(HostPort {
        host: "example.com".to_owned(),
        port: 443,
    });
    assert!(resolve(&bad_req).is_err());
    let dry = resolve_dry_run(&bad_req).unwrap();
    assert_eq!(dry.ceiling_overflow, vec!["network:example.com:443"]);
    assert_eq!(dry.profile.network.allow.len(), 1);
}
