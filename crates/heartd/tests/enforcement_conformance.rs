use std::path::PathBuf;

use heartd::sandbox::{SandboxLaunch, SandboxNames, build_phase2_run_args};
use serde_json::json;
use vascular_contracts::{parse_run_manifest, parse_sandbox_profile};
use vascular_policy::PROTECTED_READONLY_PATHS;

fn sample_launch(proxy_net: bool, runsc: bool) -> SandboxLaunch {
    let manifest_raw = json!({
        "manifest_version": 1,
        "run_id": "run-conf-1",
        "idempotency_key": "conf/run-conf-1/1",
        "project": "toy",
        "attempt": 1,
        "runner": { "vendor": "command", "cli_version": "builtin" },
        "base_commit": "0000000000000000000000000000000000000000",
        "vascular_commit": "0000000000000000000000000000000000000000",
        "definition_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "profile_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "kit_lock": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "brief_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "traceparent": "00-44444444444444444444444444444444-7777777777777777-01",
        "created_at": "2026-12-07T23:00:00Z"
    })
    .to_string();
    let profile_raw = json!({
        "profile_version": 1,
        "runtime": if runsc { "runsc" } else { "runc" },
        "image": "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "user": { "uid": 1000, "gid": 1000 },
        "mounts": [
            { "source": "worktree", "target": "/work", "mode": "rw" },
            { "source": "brief", "target": "/vascular/brief", "mode": "ro" },
            { "source": "out", "target": "/vascular/out", "mode": "rw" }
        ],
        "network": if proxy_net {
            json!({ "mode": "proxy", "allow": [{ "host": "api.anthropic.com", "port": 443 }] })
        } else {
            json!({ "mode": "none", "allow": [] })
        },
        "secrets": [],
        "env": { "RUST_LOG": "info" },
        "limits": {
            "memory_mb": 1024,
            "cpus": 2.0,
            "pids": 256,
            "disk_mb": 128,
            "nofile": 512,
            "timeout_s": 60
        },
        "readonly_paths": PROTECTED_READONLY_PATHS,
    })
    .to_string();

    SandboxLaunch {
        instance: "inst".into(),
        manifest: parse_run_manifest(&manifest_raw).unwrap(),
        manifest_hash: format!("sha256:{}", "a".repeat(64)),
        profile: parse_sandbox_profile(&profile_raw).unwrap(),
        brief_dir: PathBuf::from("/tmp/brief-dir"),
        kit_dir: None,
        mirror_dir: None,
        seat_cred_file: None,
        claude_bin: Some(PathBuf::from("/opt/bin/claude")),
        codex_bin: None,
        agy_bin: None,
        vascular_bin: Some(PathBuf::from("/opt/bin/vascular")),
        command: vec!["true".into()],
        scratch_root: PathBuf::from("/tmp/scratch"),
        release_writer_on_finish: None,
    }
}

fn has_flag_pair(args: &[String], flag: &str, val: &str) -> bool {
    args.windows(2).any(|w| w[0] == flag && w[1] == val)
}

#[test]
fn phase2_docker_args_enforce_every_hard_floor_security_flag_network_off() {
    let launch = sample_launch(false, false);
    let names = SandboxNames::new(
        "inst",
        "run-conf-1",
        PathBuf::from("/tmp/scratch").as_path(),
    );
    let overlays = vec![(PathBuf::from("/tmp/ro-0"), "/work/.git/config".into())];
    let args = build_phase2_run_args(&names, &launch, None, &overlays, &launch.command);

    assert!(args.contains(&"--init".to_owned()));
    assert!(args.contains(&"--runtime=runc".to_owned()));
    assert!(args.contains(&"--read-only".to_owned()));
    assert!(has_flag_pair(&args, "--cap-drop", "ALL"));
    assert!(has_flag_pair(
        &args,
        "--security-opt",
        "no-new-privileges:true"
    ));
    assert!(has_flag_pair(&args, "--pids-limit", "256"));
    assert!(has_flag_pair(&args, "--memory", "1024m"));
    assert!(has_flag_pair(&args, "--cpus", "2"));
    assert!(has_flag_pair(&args, "--ulimit", "nofile=512:512"));
    assert!(has_flag_pair(&args, "--user", "1000:1000"));
    assert!(has_flag_pair(
        &args,
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=512m"
    ));
    assert!(has_flag_pair(&args, "--network", "none"));
    assert!(!args.iter().any(|a| a.starts_with("HTTPS_PROXY=")));
    assert!(has_flag_pair(
        &args,
        "-v",
        "/tmp/brief-dir:/vascular/brief:ro"
    ));
    assert!(has_flag_pair(&args, "-v", "/tmp/ro-0:/work/.git/config:ro"));
    assert!(has_flag_pair(
        &args,
        "-v",
        "/opt/bin/claude:/usr/local/bin/claude:ro"
    ));
    assert!(has_flag_pair(
        &args,
        "-v",
        "/opt/bin/vascular:/usr/local/bin/vascular:ro"
    ));
    assert!(has_flag_pair(&args, "-e", "HOME=/tmp"));
    assert!(has_flag_pair(
        &args,
        "-e",
        "CLAUDE_CONFIG_DIR=/run/claude-config"
    ));
    // heartd must stay language-agnostic (no hardcoded Rust/Node toolchain env or host node_modules mounts).
    assert!(!args.iter().any(|a| a.starts_with("RUSTUP_HOME=")));
    assert!(!args.iter().any(|a| a.starts_with("CARGO_HOME=")));
    assert!(!args.iter().any(|a| a.contains(":/work/node_modules")));
    assert!(has_flag_pair(&args, "-e", "RUST_LOG=info"));
    assert!(has_flag_pair(&args, "-w", "/work"));
}

#[test]
fn phase2_docker_args_proxy_mode_and_runsc_runtime_wire_proxy_env_strictly() {
    let launch = sample_launch(true, true);
    let names = SandboxNames::new(
        "inst",
        "run-conf-1",
        PathBuf::from("/tmp/scratch").as_path(),
    );
    let args = build_phase2_run_args(&names, &launch, Some("vsc-inst-net"), &[], &launch.command);

    assert!(args.contains(&"--runtime=runsc".to_owned()));
    assert!(has_flag_pair(&args, "--network", "vsc-inst-net"));
    assert!(has_flag_pair(
        &args,
        "-e",
        "HTTPS_PROXY=http://vsbx-proxy:3128"
    ));
    assert!(has_flag_pair(
        &args,
        "-e",
        "HTTP_PROXY=http://vsbx-proxy:3128"
    ));
    assert!(has_flag_pair(&args, "-e", "NO_PROXY="));
}
