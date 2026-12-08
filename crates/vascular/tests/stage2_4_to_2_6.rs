use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};
use tokio_postgres::NoTls;
use vascular::cli::{RuntimeEnv, execute, parse_args};
use vascular::pins::{
    check_actions_sha_pins, check_devcontainer_pins, check_factory_cli_pins,
    check_package_json_pins, check_repo_pins,
};
use vascular_config::load_factory_toml;
use vascular_pulse::{PulseStore, SchemaName, SeatUsageRecord};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn test_dsn() -> String {
    std::env::var("VASCULAR_PG_DSN")
        .unwrap_or_else(|_| "host=/var/run/postgresql dbname=vascular_test".into())
}

async fn drop_schema(dsn: &str, schema: &str) {
    if let Ok((client, conn)) = tokio_postgres::connect(dsn, NoTls).await {
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let _ = client
            .batch_execute(&format!(r#"DROP SCHEMA IF EXISTS "{schema}" CASCADE"#))
            .await;
    }
}

#[test]
fn stage2_4_repo_pins_pass_and_unpinned_cli_fails() {
    let root = repo_root();
    let mut cfg = load_factory_toml(root.join("factory.toml")).unwrap();
    let ok = check_repo_pins(&root, &cfg).unwrap();
    assert!(ok.is_empty(), "expected clean pins, got {ok:?}");

    // Seed unpinned CLI version -> must fail!
    cfg.seats.get_mut("claude-primary").unwrap().cli_version = "latest".into();
    let bad = check_factory_cli_pins(&cfg);
    assert_eq!(bad.len(), 1);
    assert_eq!(bad[0].item, "seats.claude-primary.cli_version");

    // Seed floating Dockerfile & package.json -> must fail!
    let bad_docker = check_devcontainer_pins("FROM node:latest\n");
    assert!(bad_docker.len() >= 2);
    let bad_pkg = check_package_json_pins(
        "plexus/package.json",
        r#"{"dependencies":{"@earendil-works/pi-durable":"^1.6.0","pg":"8.13.3"}}"#,
    )
    .unwrap();
    assert_eq!(bad_pkg.len(), 1);

    // Stage 4.6: GitHub Actions SHA pin check rejects floating `@v4`, accepts full 40-hex SHA.
    let bad_wf = check_actions_sha_pins(
        ".github/workflows/ci.yml",
        "steps:\n  - uses: actions/checkout@v4\n",
    );
    assert_eq!(bad_wf.len(), 1);
    let ok_wf = check_actions_sha_pins(
        ".github/workflows/ci.yml",
        "steps:\n  - uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11 # v4\n",
    );
    assert!(ok_wf.is_empty());
}

#[tokio::test]
async fn stage2_5_planted_vulnerable_pin_becomes_proposal_not_mutation() {
    let suffix = format!(
        "{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    );
    let schema = format!("pulse_scan_{suffix}");
    let dir = std::env::temp_dir().join(format!("vascular-scan-{suffix}"));
    let home = dir.join("home");
    let repo = dir.join("repo");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&repo).unwrap();

    let lock_before = "[[package]]\nname = \"vuln-crate\"\nversion = \"1.2.3\"\n";
    let lock_path = repo.join("Cargo.lock");
    fs::write(&lock_path, lock_before).unwrap();

    let adv_path = dir.join("advisories.json");
    fs::write(
        &adv_path,
        serde_json::to_string_pretty(&json!([{
            "id": "VASC-TEST-0001",
            "ecosystem": "cargo",
            "package": "vuln-crate",
            "vulnerable_version": "1.2.3",
            "fixed_version": "1.2.4",
            "severity": "high",
            "summary": "seeded test vulnerability"
        }]))
        .unwrap(),
    )
    .unwrap();

    let dsn = test_dsn();
    let env = RuntimeEnv {
        pg_dsn: dsn.clone(),
        pulse_schema: schema.clone(),
        plexus_schema: format!("plexus_scan_{suffix}"),
        home: home.clone(),
        heartd_socket: home.join("heartd.sock"),
        plexus_worker_cli: PathBuf::from("plexus/src/worker-cli.ts"),
    };

    let out = execute(
        parse_args(&[
            "scan".into(),
            "--root".into(),
            repo.to_string_lossy().into_owned(),
            "--advisories".into(),
            adv_path.to_string_lossy().into_owned(),
            "--emit-pulse".into(),
            "--project".into(),
            "toy".into(),
        ])
        .unwrap(),
        &env,
    )
    .await
    .unwrap();
    let val: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(val["mutated_files"], 0);
    assert_eq!(val["proposals"].as_array().unwrap().len(), 1);
    assert_eq!(val["proposals"][0]["action"], "propose_upgrade");
    assert_eq!(val["proposals"][0]["fixed_version"], "1.2.4");

    // Crucial: Cargo.lock on disk is byte-for-byte untouched!
    assert_eq!(fs::read_to_string(&lock_path).unwrap(), lock_before);

    drop_schema(&dsn, &schema).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn stage2_6_pulse_answers_seat_usage_today_synchronously() {
    let suffix = format!(
        "{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    );
    let schema = format!("pulse_usage_{suffix}");
    let home = std::env::temp_dir().join(format!("vascular-usage-{suffix}"));
    fs::create_dir_all(&home).unwrap();
    let dsn = test_dsn();

    let store = PulseStore::connect(&dsn, SchemaName::parse(&schema).unwrap(), &home)
        .await
        .unwrap();
    store
        .record_seat_usage(&SeatUsageRecord {
            seat_id: "claude-primary".into(),
            run_id: "run-u1".into(),
            project: "toy".into(),
            tokens_in: 1200,
            tokens_out: 450,
            cost_usd: 0.12,
        })
        .await
        .unwrap();
    store
        .record_seat_usage(&SeatUsageRecord {
            seat_id: "claude-primary".into(),
            run_id: "run-u2".into(),
            project: "toy".into(),
            tokens_in: 800,
            tokens_out: 350,
            cost_usd: 0.08,
        })
        .await
        .unwrap();

    let env = RuntimeEnv {
        pg_dsn: dsn.clone(),
        pulse_schema: schema.clone(),
        plexus_schema: format!("plexus_usage_{suffix}"),
        home: home.clone(),
        heartd_socket: home.join("heartd.sock"),
        plexus_worker_cli: PathBuf::from("plexus/src/worker-cli.ts"),
    };
    let out = execute(
        parse_args(&[
            "seat".into(),
            "usage".into(),
            "--seat".into(),
            "claude-primary".into(),
            "--json".into(),
        ])
        .unwrap(),
        &env,
    )
    .await
    .unwrap();
    let rows: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(rows[0]["seat_id"], "claude-primary");
    assert_eq!(rows[0]["runs_today"], 2);
    assert_eq!(rows[0]["tokens_in_today"], 2000);
    assert_eq!(rows[0]["tokens_out_today"], 800);

    drop_schema(&dsn, &schema).await;
    let _ = fs::remove_dir_all(&home);
}
