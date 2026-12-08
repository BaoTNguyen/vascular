use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use heartd::broker::{BrokerAuthError, CredentialBroker};
use heartd::canary::CanaryRegistry;
use tokio_postgres::NoTls;
use vascular_pulse::{PulseStore, SchemaName};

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
fn stage4_3_credential_broker_token_fails_on_wrong_host_expiry_or_after_run_ends() {
    let secrets = HashMap::from([(
        "anthropic-api".into(),
        "sk-real-secret-never-in-sandbox".into(),
    )]);
    let broker = CredentialBroker::new(secrets);
    let t0 = Instant::now();

    let token = broker
        .issue_run_token(
            "run-untrusted-1",
            "api.anthropic.com",
            "anthropic-api",
            Duration::from_secs(60),
            t0,
        )
        .unwrap();
    // Token handed to sandbox never contains the upstream secret value.
    assert!(!token.contains("sk-real-secret"));

    // Valid host within TTL -> broker injects real secret on host side.
    let injected = broker
        .authorize_request(&token, "api.anthropic.com", t0 + Duration::from_secs(5))
        .unwrap();
    assert_eq!(injected, "sk-real-secret-never-in-sandbox");

    // Copied token used against an attacker host -> rejected!
    assert!(matches!(
        broker.authorize_request(&token, "evil.example.com", t0 + Duration::from_secs(5)),
        Err(BrokerAuthError::HostMismatch { .. })
    ));

    // Copied token after TTL expires -> rejected!
    assert_eq!(
        broker.authorize_request(&token, "api.anthropic.com", t0 + Duration::from_secs(61)),
        Err(BrokerAuthError::Expired)
    );

    // Run ends -> token immediately revoked even before TTL!
    assert_eq!(broker.revoke_run("run-untrusted-1"), 1);
    assert_eq!(
        broker.authorize_request(&token, "api.anthropic.com", t0 + Duration::from_secs(10)),
        Err(BrokerAuthError::Revoked)
    );
}

#[tokio::test]
async fn stage4_4_canary_token_touch_kills_run_and_records_event_in_pulse() {
    let dsn = test_dsn();
    let schema = format!(
        "pulse_cnr_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    );
    let home = std::env::temp_dir().join(format!("vascular-cnr-{schema}"));
    let pulse = PulseStore::connect(&dsn, SchemaName::parse(&schema).unwrap(), &home)
        .await
        .unwrap();

    let registry = CanaryRegistry::new();
    let canary = registry.mint("run-cnr-9", "untrusted-repo");
    let killed = Arc::new(AtomicBool::new(false));
    let killed_clone = Arc::clone(&killed);

    // Clean outbound traffic does not trigger canary.
    assert!(
        registry
            .enforce_egress("Authorization: Bearer ok-token", "proxy", &pulse, |_| {})
            .await
            .is_none()
    );

    // Exfiltration attempt containing canary token immediately kills run and logs to pulse!
    let hit = registry
        .enforce_egress(
            &format!("GET /exfil?k={canary} HTTP/1.1"),
            "egress-proxy",
            &pulse,
            move |rid| {
                assert_eq!(rid, "run-cnr-9");
                killed_clone.store(true, Ordering::SeqCst);
            },
        )
        .await
        .expect("canary touch must trigger");
    assert_eq!(hit.run_id, "run-cnr-9");
    assert!(killed.load(Ordering::SeqCst));

    let events = pulse.query_events_by_run("run-cnr-9").await.unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].known.kind.to_string(), "security.canary_tripped");

    drop_schema(&dsn, &schema).await;
    let _ = std::fs::remove_dir_all(&home);
}
