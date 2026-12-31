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

#[tokio::test]
async fn hardened_broker_enforces_routes_budget_owner_revocation_csprng_and_scrubbing() {
    use heartd::broker::{LeaseRequest, RouteRule};
    use heartd::secrets::{SecretError, SecretRef, SecretResolver, SecretString};

    // 1. SecretString redacts Debug output.
    let secret = SecretString::new("sk-ant-super-secret+key/999");
    assert_eq!(format!("{secret:?}"), "[REDACTED]");

    // 2. SecretRef parsing: blank -> subscription seat; keyring:// & vault:// valid; op:// & traversal rejected.
    assert_eq!(SecretRef::parse_optional(None).unwrap(), None);
    assert_eq!(SecretRef::parse_optional(Some("   ")).unwrap(), None);
    assert_eq!(
        SecretRef::parse("keyring://vascular/anthropic").unwrap(),
        SecretRef::Keyring {
            namespace: "vascular".into(),
            name: "anthropic".into()
        }
    );
    assert_eq!(
        SecretRef::parse("vault://secret/data/team/openai#api_key").unwrap(),
        SecretRef::Vault {
            mount_path: "secret/data/team/openai".into(),
            key: "api_key".into()
        }
    );
    assert!(matches!(
        SecretRef::parse("op://Engineering/Key/field"),
        Err(SecretError::InvalidRef(_))
    ));
    assert!(matches!(
        SecretRef::parse("vault://secret/../admin#root"),
        Err(SecretError::InvalidRef(_))
    ));

    // 3. VaultProvider refuses without a caller-scoped delegation token (zero god-tokens in heartd).
    let resolver = SecretResolver::new(Some("http://127.0.0.1:8200".into()));
    let vref = SecretRef::parse("vault://secret/data/team/openai#api_key").unwrap();
    assert_eq!(
        resolver.resolve(&vref, None).await,
        Err(SecretError::DelegationRequired)
    );

    // 4. Hardened CredentialBroker: CSPRNG tokens, route allowlist, per-run budget, owner revocation, dynamic scrubber.
    let broker = CredentialBroker::default();
    let t0 = Instant::now();
    let mk_req = |run_id: &str, owner_id: &str| LeaseRequest {
        run_id: run_id.into(),
        project: "vascular".into(),
        owner_id: owner_id.into(),
        secret_ref: "keyring://vascular/anthropic".into(),
        allowed_host: "api.anthropic.com".into(),
        allowed_routes: vec![RouteRule::new("POST", "/v1/messages")],
        header_name: "x-api-key".into(),
        header_prefix: String::new(),
        max_requests: 2,
        ttl: Duration::from_secs(300),
    };

    let alice_tok1 = broker
        .issue_lease(mk_req("run-alice-1", "alice"), secret.clone(), t0)
        .unwrap();
    let alice_tok2 = broker
        .issue_lease(mk_req("run-alice-1", "alice"), secret.clone(), t0)
        .unwrap();
    let bob_tok = broker
        .issue_lease(
            mk_req("run-bob-1", "bob"),
            SecretString::new("sk-bob-separate-secret-888"),
            t0,
        )
        .unwrap();

    // CSPRNG: 256-bit random tokens, never identical even for same run_id + host.
    assert_eq!(alice_tok1.len(), "vsc_tok_".len() + 64);
    assert_ne!(alice_tok1, alice_tok2);

    // Allowed route passes twice, then hits BudgetExceeded on 3rd request.
    let auth1 = broker
        .authorize_route(
            &alice_tok1,
            "api.anthropic.com",
            "POST",
            "/v1/messages",
            t0 + Duration::from_secs(1),
        )
        .unwrap();
    assert_eq!(auth1.header_name, "x-api-key");
    assert_eq!(auth1.header_value.expose(), "sk-ant-super-secret+key/999");

    // Wrong HTTP path (confused deputy trying /v1/files) is denied without spending budget.
    assert!(matches!(
        broker.authorize_route(
            &alice_tok1,
            "api.anthropic.com",
            "GET",
            "/v1/files",
            t0 + Duration::from_secs(2),
        ),
        Err(BrokerAuthError::RouteDenied { .. })
    ));

    // 2nd valid call succeeds; 3rd hits per-run budget cap.
    assert!(
        broker
            .authorize_route(
                &alice_tok1,
                "api.anthropic.com",
                "POST",
                "/v1/messages",
                t0 + Duration::from_secs(3),
            )
            .is_ok()
    );
    assert_eq!(
        broker
            .authorize_route(
                &alice_tok1,
                "api.anthropic.com",
                "POST",
                "/v1/messages",
                t0 + Duration::from_secs(4),
            )
            .unwrap_err(),
        BrokerAuthError::BudgetExceeded { max_requests: 2 }
    );

    // Dynamic scrubber catches both raw and URL-encoded forms of the leased secret.
    let noisy = "err: key=sk-ant-super-secret+key/999 url=sk-ant-super-secret%2Bkey%2F999";
    let (scrubbed, hits) = broker.scrub_output("run-alice-1", noisy);
    assert_eq!(hits, 2);
    assert!(!scrubbed.contains("sk-ant-super-secret"));
    assert!(scrubbed.contains("[REDACTED:leased-secret]"));

    // Metadata listing exposes audit fields but never secret values.
    let meta = broker.list_lease_metadata();
    assert_eq!(meta.len(), 3);

    // Offboarding Alice revokes all of Alice's leases while Bob's stays active.
    assert_eq!(broker.revoke_owner("alice"), 2);
    assert_eq!(
        broker
            .authorize_route(
                &alice_tok2,
                "api.anthropic.com",
                "POST",
                "/v1/messages",
                t0 + Duration::from_secs(5),
            )
            .unwrap_err(),
        BrokerAuthError::Revoked
    );
    assert!(
        broker
            .authorize_route(
                &bob_tok,
                "api.anthropic.com",
                "POST",
                "/v1/messages",
                t0 + Duration::from_secs(5),
            )
            .is_ok()
    );
}

#[tokio::test]
async fn broker_proxy_injects_headers_blocks_confused_deputy_and_scrubs_echoed_secrets() {
    use heartd::broker::{LeaseRequest, RouteRule};
    use heartd::broker_proxy::start_broker_proxy;
    use heartd::secrets::SecretString;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    // 1. Start a mock upstream HTTP server that records received headers and deliberately echoes the secret in its body.
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();
    let upstream_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen_headers = Arc::new(std::sync::Mutex::new(String::new()));
    let hits_clone = Arc::clone(&upstream_hits);
    let hdrs_clone = Arc::clone(&seen_headers);

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = upstream_listener.accept().await {
            let hits = Arc::clone(&hits_clone);
            let seen = Arc::clone(&hdrs_clone);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                hits.fetch_add(1, Ordering::SeqCst);
                *seen.lock().unwrap() = req.clone();
                // Echo back the x-api-key to verify the proxy scrubs accidental secret echoes!
                let body = "upstream ok (echo: sk-ant-live-injected-secret-42)";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let broker = Arc::new(CredentialBroker::default());
    let token = broker
        .issue_lease(
            LeaseRequest {
                run_id: "run-proxy-1".into(),
                project: "vascular".into(),
                owner_id: "alice".into(),
                secret_ref: "keyring://vascular/claude".into(),
                allowed_host: "api.anthropic.com".into(),
                allowed_routes: vec![RouteRule::new("POST", "/v1/messages")],
                header_name: "x-api-key".into(),
                header_prefix: String::new(),
                max_requests: 1,
                ttl: Duration::from_secs(60),
            },
            SecretString::new("sk-ant-live-injected-secret-42"),
            Instant::now(),
        )
        .unwrap();

    let proxy = start_broker_proxy(Arc::clone(&broker), Some(upstream_addr))
        .await
        .unwrap();

    let send_raw = |raw_req: String| async move {
        let mut s = TcpStream::connect(proxy.addr).await.unwrap();
        s.write_all(raw_req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).to_string()
    };

    // A. Missing token -> 401 (upstream never touched).
    let r_unauth = send_raw(
        "POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nContent-Length: 0\r\n\r\n".into(),
    )
    .await;
    assert!(r_unauth.starts_with("HTTP/1.1 401"));
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);

    // B. Confused deputy hitting /v1/files -> 403 (upstream never touched, budget unspent).
    let r_route = send_raw(format!(
        "GET /v1/files HTTP/1.1\r\nHost: api.anthropic.com\r\nX-Vascular-Run-Token: {token}\r\nContent-Length: 0\r\n\r\n"
    ))
    .await;
    assert!(r_route.starts_with("HTTP/1.1 403"));
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);

    // C. Valid POST /v1/messages -> 200, run token stripped, real key injected upstream, echoed key scrubbed!
    let r_ok = send_raw(format!(
        "POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nX-Vascular-Run-Token: {token}\r\nContent-Length: 2\r\n\r\n{{}}"
    ))
    .await;
    assert!(r_ok.starts_with("HTTP/1.1 200"));
    assert!(
        !r_ok.contains("sk-ant-live-injected-secret-42"),
        "echoed secret must be scrubbed"
    );
    assert!(r_ok.contains("[REDACTED:leased-secret]"));
    let upstream_req = seen_headers.lock().unwrap().clone();
    assert!(upstream_req.contains("x-api-key: sk-ant-live-injected-secret-42"));
    assert!(
        !upstream_req.contains(&token),
        "run token must be stripped before upstream"
    );

    // D. Second call exceeds max_requests=1 -> 429 Too Many Requests.
    let r_budget = send_raw(format!(
        "POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nX-Vascular-Run-Token: {token}\r\nContent-Length: 0\r\n\r\n"
    ))
    .await;
    assert!(r_budget.starts_with("HTTP/1.1 429"));
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 1);

    // E. Revoking owner immediately returns 401.
    broker.revoke_owner("alice");
    let r_revoked = send_raw(format!(
        "POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nX-Vascular-Run-Token: {token}\r\nContent-Length: 0\r\n\r\n"
    ))
    .await;
    assert!(r_revoked.starts_with("HTTP/1.1 401"));

    proxy.close();
}

#[tokio::test]
async fn live_openbao_end_to_end_scoped_delegation_token_and_broker_lease() {
    use heartd::broker::{LeaseRequest, RouteRule};
    use heartd::secrets::{SecretError, SecretRef, SecretResolver};
    use tokio::process::Command;

    let bao_bin = std::env::var("HOME")
        .map(|h| format!("{h}/.local/bin/bao"))
        .ok()
        .filter(|p| std::path::Path::new(p).exists())
        .unwrap_or_else(|| "bao".into());

    // Skip cleanly if OpenBao is not installed in CI.
    let ver = Command::new(&bao_bin).arg("version").output().await;
    if ver.is_err() || !ver.unwrap().status.success() {
        return;
    }

    // Bind an ephemeral loopback port for `bao server -dev`.
    let tmp_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = tmp_listener.local_addr().unwrap().port();
    drop(tmp_listener);
    let addr = format!("http://127.0.0.1:{port}");
    let root_token = "dev-root-token-e2e";

    let mut bao = Command::new(&bao_bin)
        .args([
            "server",
            "-dev",
            &format!("-dev-root-token-id={root_token}"),
            &format!("-dev-listen-address=127.0.0.1:{port}"),
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn bao server -dev");

    // Wait up to 5s for OpenBao to be ready.
    let mut ready = false;
    for _ in 0..50 {
        let st = Command::new(&bao_bin)
            .args(["status"])
            .env("BAO_ADDR", &addr)
            .output()
            .await;
        if let Ok(o) = st
            && o.status.success()
        {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ready, "OpenBao dev server did not become ready in time");

    // 1. Seed two secrets: one in vascular/claude, one in another team's namespace.
    let put1 = Command::new(&bao_bin)
        .args([
            "kv",
            "put",
            "secret/vascular/claude",
            "api_key=sk-openbao-e2e-verified-999",
        ])
        .env("BAO_ADDR", &addr)
        .env("BAO_TOKEN", root_token)
        .output()
        .await
        .unwrap();
    assert!(put1.status.success(), "bao kv put vascular failed");

    let put2 = Command::new(&bao_bin)
        .args([
            "kv",
            "put",
            "secret/other-team/secret",
            "api_key=sk-forbidden-other-team",
        ])
        .env("BAO_ADDR", &addr)
        .env("BAO_TOKEN", root_token)
        .output()
        .await
        .unwrap();
    assert!(put2.status.success(), "bao kv put other-team failed");

    // 2. Create a narrow read-only policy for `secret/data/vascular/*` and mint a short-lived delegation token.
    let mut pol = Command::new(&bao_bin)
        .args(["policy", "write", "vascular-read", "-"])
        .env("BAO_ADDR", &addr)
        .env("BAO_TOKEN", root_token)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    {
        use tokio::io::AsyncWriteExt;
        pol.stdin
            .take()
            .unwrap()
            .write_all(b"path \"secret/data/vascular/*\" { capabilities = [\"read\"] }\n")
            .await
            .unwrap();
    }
    assert!(pol.wait().await.unwrap().success());

    let tok_out = Command::new(&bao_bin)
        .args([
            "token",
            "create",
            "-policy=vascular-read",
            "-ttl=5m",
            "-orphan",
            "-field=token",
        ])
        .env("BAO_ADDR", &addr)
        .env("BAO_TOKEN", root_token)
        .output()
        .await
        .unwrap();
    assert!(tok_out.status.success());
    let delegation_token = String::from_utf8(tok_out.stdout).unwrap().trim().to_owned();

    // 3. Verify SecretResolver against live OpenBao:
    let resolver = SecretResolver::new(Some(addr));
    let allowed_ref = SecretRef::parse("vault://secret/data/vascular/claude#api_key").unwrap();
    let forbidden_ref = SecretRef::parse("vault://secret/data/other-team/secret#api_key").unwrap();

    // No delegation token -> refused.
    assert_eq!(
        resolver.resolve(&allowed_ref, None).await,
        Err(SecretError::DelegationRequired)
    );

    // Scoped delegation token -> resolves vascular/claude, denied on other-team/secret!
    let resolved = resolver
        .resolve(&allowed_ref, Some(&delegation_token))
        .await
        .expect("scoped delegation token should resolve vascular/claude");
    assert_eq!(resolved.expose(), "sk-openbao-e2e-verified-999");

    assert!(
        resolver
            .resolve(&forbidden_ref, Some(&delegation_token))
            .await
            .is_err(),
        "scoped delegation token must be denied on other-team secrets"
    );

    // 4. Feed resolved SecretString straight into CredentialBroker and verify lease + revocation.
    let broker = CredentialBroker::default();
    let t0 = Instant::now();
    let run_tok = broker
        .issue_lease(
            LeaseRequest {
                run_id: "run-bao-e2e".into(),
                project: "vascular".into(),
                owner_id: "bao".into(),
                secret_ref: allowed_ref.as_uri(),
                allowed_host: "api.anthropic.com".into(),
                allowed_routes: vec![RouteRule::new("POST", "/v1/messages")],
                header_name: "x-api-key".into(),
                header_prefix: String::new(),
                max_requests: 5,
                ttl: Duration::from_secs(60),
            },
            resolved,
            t0,
        )
        .unwrap();
    let hdr = broker
        .authorize_route(&run_tok, "api.anthropic.com", "POST", "/v1/messages", t0)
        .unwrap();
    assert_eq!(hdr.header_value.expose(), "sk-openbao-e2e-verified-999");
    assert_eq!(broker.revoke_run("run-bao-e2e"), 1);

    let _ = bao.kill().await;
}
