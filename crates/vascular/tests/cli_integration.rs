use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

use serde_json::{Value, json};
use tokio_postgres::NoTls;
use vascular::cli::{RuntimeEnv, execute, parse_args};
use vascular_pulse::{PulseStore, RunRecord, SchemaName};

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

#[tokio::test]
async fn cli_status_seat_login_and_pulse_emit_work_synchronously_against_postgres() {
    let suffix = format!(
        "{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    );
    let schema = format!("pulse_cli_{suffix}");
    let home = std::env::temp_dir().join(format!("vascular-cli-test-{suffix}"));
    fs::create_dir_all(&home).unwrap();
    let dsn = test_dsn();

    let env = RuntimeEnv {
        pg_dsn: dsn.clone(),
        pulse_schema: schema.clone(),
        plexus_schema: format!("plexus_cli_{suffix}"),
        home: home.clone(),
        heartd_socket: home.join("heartd.sock"),
        plexus_worker_cli: PathBuf::from("plexus/src/worker-cli.ts"),
    };

    // 1. Register a seat with an ephemeral credential file (0600, never printed).
    let fake_cred = home.join("source-cred.json");
    fs::write(&fake_cred, r#"{"token":"ephemeral-test-only"}"#).unwrap();
    let login_cmd = parse_args(&[
        "seat".into(),
        "login".into(),
        "claude-primary".into(),
        "--vendor".into(),
        "claude-code".into(),
        "--cred-file".into(),
        fake_cred.to_string_lossy().into_owned(),
    ])
    .unwrap();
    let login_out = execute(login_cmd, &env).await.unwrap();
    assert!(!login_out.contains("ephemeral-test-only"));
    let installed_cred = home.join("seats/claude-primary/.credentials.json");
    assert!(installed_cred.exists());
    assert_eq!(
        fs::metadata(&installed_cred).unwrap().permissions().mode() & 0o777,
        0o600
    );

    // 2. Query seat status synchronously from Postgres.
    let seat_out = execute(
        parse_args(&["seat".into(), "status".into(), "--json".into()]).unwrap(),
        &env,
    )
    .await
    .unwrap();
    let seats: Value = serde_json::from_str(&seat_out).unwrap();
    assert_eq!(seats[0]["seat_id"], "claude-primary");
    assert_eq!(seats[0]["status"], "ready");

    // 3. Emit an envelope event via `vascular pulse emit`.
    let event_json = json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "source": "cli",
        "kind": "operator.note",
        "project": "toy",
        "run_id": "run-cli-1",
        "payload": { "msg": "hello" }
    })
    .to_string();
    let emit_out = execute(
        parse_args(&["pulse".into(), "emit".into(), event_json]).unwrap(),
        &env,
    )
    .await
    .unwrap();
    let emit_val: Value = serde_json::from_str(&emit_out).unwrap();
    assert_eq!(emit_val["outcome"], "stored");

    // 4. Seed a run row and verify `vascular status --run run-cli-1 --json` reads live state synchronously.
    let store = PulseStore::connect(&dsn, SchemaName::parse(&schema).unwrap(), &home)
        .await
        .unwrap();
    store
        .upsert_run(&RunRecord {
            run_id: "run-cli-1".into(),
            idempotency_key: "builder/run-cli-1/1".into(),
            project: "toy".into(),
            role: Some("builder".into()),
            seat_id: Some("claude-primary".into()),
            status: "completed".into(),
            container_id: None,
            manifest_hash: format!("sha256:{}", "a".repeat(64)),
            manifest: json!({}),
            exit_code: Some(0),
            artifact_hashes: json!({}),
            session_id: None,
            writer_owner: None,
            writer_since: None,
            tokens_in: 0,
            tokens_out: 0,
            cost_usd: 0.0,
        })
        .await
        .unwrap();

    let status_out = execute(
        parse_args(&[
            "status".into(),
            "--run".into(),
            "run-cli-1".into(),
            "--json".into(),
        ])
        .unwrap(),
        &env,
    )
    .await
    .unwrap();
    let status_val: Value = serde_json::from_str(&status_out).unwrap();
    assert_eq!(status_val["run"]["status"], "completed");
    assert_eq!(status_val["event_count"], 1);
    assert_eq!(status_val["event_kinds"][0], "operator.note");

    // 5. Verify `vascular config check` against repo factory.toml & vascular.toml.
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let cfg_out = execute(
        parse_args(&[
            "config".into(),
            "check".into(),
            "--factory".into(),
            root.join("factory.toml").to_string_lossy().into_owned(),
            "--project".into(),
            root.join("vascular.toml").to_string_lossy().into_owned(),
        ])
        .unwrap(),
        &env,
    )
    .await
    .unwrap();
    let cfg_val: Value = serde_json::from_str(&cfg_out).unwrap();
    assert_eq!(cfg_val["ok"], true);
    assert_eq!(cfg_val["project"], "vascular");

    // 6. Verify `vascular quality --functions --json --emit-pulse` emits `quality.snapshot` to Postgres.
    let qual_out = execute(
        parse_args(&[
            "quality".into(),
            "--root".into(),
            root.to_string_lossy().into_owned(),
            "--functions".into(),
            "--json".into(),
            "--emit-pulse".into(),
            "--project".into(),
            "vascular".into(),
            root.join("crates/policy/src")
                .to_string_lossy()
                .into_owned(),
        ])
        .unwrap(),
        &env,
    )
    .await
    .unwrap();
    let qual_val: Value = serde_json::from_str(&qual_out).unwrap();
    assert!(qual_val["summary"]["functions"].as_u64().unwrap() > 0);
    assert!(qual_val["summary"]["worst_npath_str"].is_string());

    // 7. Phase D4: Verify OSC 7501 formatting and `vascular attach --rex` CLI flag parsing.
    let osc = vascular::cli::format_osc7501("working", Some("run-1;clean"));
    assert_eq!(osc, "\x1b]7501;state=working;message=run-1 clean\x07");
    let parsed_rex = parse_args(&[
        "attach".into(),
        "run-cli-1".into(),
        "--rex".into(),
        "--cwd".into(),
        "/tmp".into(),
    ])
    .unwrap();
    assert!(matches!(
        parsed_rex,
        vascular::cli::Cmd::Attach {
            rex: true,
            release: false,
            ..
        }
    ));

    drop_schema(&dsn, &schema).await;
    let _ = fs::remove_dir_all(&home);
}
