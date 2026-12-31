use std::path::Path;

use vascular_config::{
    load_factory_toml, load_project_toml, parse_factory_toml, parse_project_toml,
};

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

#[test]
fn repo_factory_toml_is_valid() {
    let cfg = load_factory_toml(repo_root().join("factory.toml")).expect("factory.toml valid");
    assert_eq!(cfg.version, 1);
    assert!(cfg.roles.contains_key("builder"));
    assert!(cfg.roles.contains_key("checker"));
    assert!(cfg.seats.contains_key("claude-primary"));
}

#[test]
fn log_access_settings_are_checked() {
    let raw = std::fs::read_to_string(repo_root().join("factory.toml")).unwrap();
    let private = format!("{raw}\n[projects.client]\nprivate = true\n");
    parse_factory_toml(&private).expect("private project accepted");
    let review = |v: &str| format!("{raw}\n[projects.shop]\nalways_review = {v}\n");
    parse_factory_toml(&review("[\"src/billing/\"]")).expect("review paths accepted");
    assert!(parse_factory_toml(&review("[\"/etc\"]")).is_err());
    let merge = |v: &str| format!("{raw}\n[projects.shop]\nauto_merge = {v}\n");
    parse_factory_toml(&merge("true")).expect("auto_merge accepted");
    assert!(parse_factory_toml(&merge("\"true\"")).is_err());
    assert!(parse_factory_toml(&review("\"src/\"")).is_err());
    assert!(parse_factory_toml(&private.replace("private = true", "private = \"yes\"")).is_err());
    assert!(
        parse_factory_toml(&raw.replace("log_reach = \"none\"", "log_reach = \"all\"")).is_err()
    );
}

#[test]
fn repo_vascular_toml_is_valid() {
    let cfg = load_project_toml(repo_root().join("vascular.toml")).expect("vascular.toml valid");
    assert_eq!(cfg.version, 1);
    assert_eq!(cfg.project, "vascular");
    assert!(cfg.structure.banned_crates.iter().any(|c| c == "anyhow"));
}

#[test]
fn unknown_seat_in_fallback_chain_fails_validation() {
    let bad = r#"
version = 1
[runtime]
sandbox_runtime = "runc"
docker_socket = "unix:///var/run/docker.sock"
pulse_schema = "pulse"
[seats.s1]
vendor = "claude-code"
cli_version = "2.1.339"
max_concurrency = 1
[roles.builder]
fallback_chain = ["missing-seat"]
allow_network = false
[roles.builder.max_limits]
memory_mb = 512
cpus = 1.0
pids = 64
disk_mb = 256
nofile = 256
timeout_s = 60
[checks]
"#;
    assert!(parse_factory_toml(bad).is_err());
}

#[test]
fn unknown_key_in_project_toml_fails_validation() {
    let bad = r#"
version = 1
project = "demo"
unknown_field = true
[env]
test = ["cargo", "test"]
"#;
    assert!(parse_project_toml(bad).is_err());
}
