use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tempfile::tempdir;
use tokio_postgres::NoTls;
use vascular_pulse::{
    ArtifactStore, EmitOutcome, PulseStore, RunRecord, SchemaName, SeatRecord, VerdictRecord,
};

fn test_dsn() -> String {
    std::env::var("VASCULAR_TEST_PG_DSN")
        .unwrap_or_else(|_| "host=/var/run/postgresql dbname=vascular_test".to_owned())
}

fn unique_schema(prefix: &str) -> SchemaName {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    SchemaName::parse(format!(
        "{prefix}_{}_{}",
        std::process::id(),
        nanos % 1_000_000_000
    ))
    .unwrap()
}

async fn drop_schema(dsn: &str, schema: &SchemaName) {
    if let Ok((client, conn)) = tokio_postgres::connect(dsn, NoTls).await {
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let _ = client
            .batch_execute(&format!(
                r#"DROP SCHEMA IF EXISTS "{}" CASCADE"#,
                schema.as_str()
            ))
            .await;
    }
}

#[test]
fn schema_name_rejects_injection_and_uppercase() {
    assert!(SchemaName::parse("pulse").is_ok());
    assert!(SchemaName::parse("pulse_inst_1").is_ok());
    assert!(SchemaName::parse("Pulse").is_err());
    assert!(SchemaName::parse("1pulse").is_err());
    assert!(SchemaName::parse("pulse; drop table x").is_err());
    assert!(SchemaName::parse("").is_err());
}

#[test]
fn artifact_store_roundtrips_and_detects_corruption() {
    let dir = tempdir().unwrap();
    let store = ArtifactStore::new(dir.path());
    let stored = store.put(b"hello vascular").unwrap();
    assert_eq!(stored.size_bytes, 14);
    assert!(stored.hash.starts_with("sha256:"));
    assert_eq!(store.get(&stored.hash).unwrap(), b"hello vascular");

    let hex = stored.hash.strip_prefix("sha256:").unwrap();
    let path = dir
        .path()
        .join("artifacts/sha256")
        .join(&hex[..2])
        .join(hex);
    std::fs::write(&path, b"corrupted").unwrap();
    assert!(store.get(&stored.hash).is_err());
}

#[tokio::test]
async fn pulse_postgres_emit_query_and_zero_loss_spool_drain() {
    let dsn = test_dsn();
    let schema = unique_schema("pulse_it");
    let home = tempdir().unwrap();

    // 1. Live Postgres write & synchronous query by run_id + seats + runs + artifacts + verdicts.
    let store = PulseStore::connect(&dsn, schema.clone(), home.path())
        .await
        .expect("connect to local Postgres");

    let run_id = "run-1";
    let ev1 = json!({
        "ts": "2026-12-07T23:00:00+00:00",
        "source": "heartd",
        "kind": "run.started",
        "id": "11111111-1111-4111-8111-111111111111",
        "project": "toy",
        "run_id": run_id,
        "manifest_hash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "payload": { "step": 1 }
    });
    assert_eq!(
        store.emit_json(&ev1.to_string()).await.unwrap(),
        EmitOutcome::Stored
    );

    store
        .upsert_run(&RunRecord {
            run_id: run_id.into(),
            idempotency_key: "goal-1/m-1/1".into(),
            project: "toy".into(),
            role: Some("builder".into()),
            seat_id: Some("claude-1".into()),
            status: "running".into(),
            container_id: Some("ctr-abc".into()),
            manifest_hash:
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            manifest: json!({ "run_id": run_id }),
            exit_code: None,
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

    store
        .upsert_seat(&SeatRecord {
            seat_id: "claude-1".into(),
            vendor: "claude-code".into(),
            status: "allowed".into(),
            utilization: Some(0.18),
            resets_at: None,
            active_runs: 1,
            meta: json!({ "tier": "max" }),
        })
        .await
        .unwrap();

    let art = store
        .put_artifact("text/plain", b"diff --git a/x b/x\n")
        .await
        .unwrap();
    assert_eq!(
        store.artifacts().get(&art.hash).unwrap(),
        b"diff --git a/x b/x\n"
    );

    store
        .record_verdict(&VerdictRecord {
            run_id: run_id.into(),
            project: "toy".into(),
            check_name: "ci-fast".into(),
            status: "pass".into(),
            blocking: true,
            summary: json!({ "tests": 12 }),
        })
        .await
        .unwrap();

    assert_eq!(store.query_events_by_run(run_id).await.unwrap().len(), 1);
    assert_eq!(
        store.get_run(run_id).await.unwrap().unwrap().status,
        "running"
    );
    assert_eq!(
        store
            .get_run_by_idempotency_key("goal-1/m-1/1")
            .await
            .unwrap()
            .unwrap()
            .run_id,
        run_id
    );
    assert_eq!(store.list_seats().await.unwrap().len(), 1);
    assert_eq!(store.list_verdicts(run_id).await.unwrap().len(), 1);

    // 2. Simulate Postgres outage: emit 3 events to local NDJSON fallback spool.
    let offline = PulseStore::spool_only(schema.clone(), home.path());
    for i in 2..=4 {
        let ev = json!({
            "ts": format!("2026-12-07T23:00:0{i}+00:00"),
            "source": "heartd",
            "kind": "run.step",
            "id": format!("11111111-1111-4111-8111-11111111111{i}"),
            "project": "toy",
            "run_id": run_id,
            "payload": { "step": i }
        });
        assert_eq!(
            offline.emit_json(&ev.to_string()).await.unwrap(),
            EmitOutcome::Spooled
        );
    }
    assert!(offline.spool().active_path().exists());

    // 3. Reconnect and drain spool: all 3 spooled events land in Postgres with zero loss,
    // and re-draining is a no-op with zero duplicates.
    let reconnected = PulseStore::connect(&dsn, schema.clone(), home.path())
        .await
        .unwrap();
    assert_eq!(reconnected.drain_spool().await.unwrap(), 3);
    assert_eq!(reconnected.drain_spool().await.unwrap(), 0);
    assert!(!reconnected.spool().active_path().exists());
    assert!(!reconnected.spool().draining_path().exists());

    let all_events = reconnected.query_events_by_run(run_id).await.unwrap();
    assert_eq!(all_events.len(), 4);

    drop_schema(&dsn, &schema).await;
}
