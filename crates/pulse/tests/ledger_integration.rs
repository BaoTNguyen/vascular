use tokio_postgres::NoTls;
use vascular_pulse::{LedgerStore, SchemaName};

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
async fn stage3_4_proposed_ledger_entry_is_invisible_until_accepted() {
    let dsn = test_dsn();
    let schema = format!(
        "ledger_rs_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    );
    let ledger = LedgerStore::connect(&dsn, SchemaName::parse(&schema).unwrap())
        .await
        .unwrap();

    let id = ledger
        .propose(
            "vascular",
            "storage",
            "Use Postgres for durable and pulse",
            "Single operational store with LISTEN/NOTIFY.",
            Some("run-1"),
        )
        .await
        .unwrap();

    // Must be invisible while proposed!
    assert!(ledger.list_accepted("vascular").await.unwrap().is_empty());
    let md_before = ledger.render_decisions_md("vascular").await.unwrap();
    assert!(!md_before.contains("Use Postgres"));

    // Accept -> now visible and rendered in decisions.md!
    ledger.accept(id).await.unwrap();
    let accepted = ledger.list_accepted("vascular").await.unwrap();
    assert_eq!(accepted.len(), 1);
    assert_eq!(accepted[0].id, id);
    let md_after = ledger.render_decisions_md("vascular").await.unwrap();
    assert!(md_after.contains("Use Postgres for durable and pulse"));
    assert!(md_after.contains("[storage]"));

    drop_schema(&dsn, &schema).await;
}
