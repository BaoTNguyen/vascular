use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use heartd::daemon::{HeartdConfig, HeartdDaemon};
use heartd::docker::DockerRunner;
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio_postgres::NoTls;
use vascular_policy::PROTECTED_READONLY_PATHS;
use vascular_pulse::RunRecord;

fn test_pg_dsn() -> String {
    std::env::var("VASCULAR_TEST_PG_DSN")
        .unwrap_or_else(|_| "host=/var/run/postgresql dbname=vascular_test".to_owned())
}

fn unique_tag(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{prefix}_{}_{}", std::process::id(), nanos % 1_000_000_000)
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

fn create_toy_mirror(root: &Path) -> std::path::PathBuf {
    let src = root.join("src");
    let mirror = root.join("mirror.git");
    fs::create_dir_all(src.join(".claude")).unwrap();
    fs::write(src.join("AGENTS.md"), "# toy\n").unwrap();
    fs::write(src.join(".claude/settings.json"), "{}\n").unwrap();
    fs::write(src.join("README.md"), "hello\n").unwrap();
    let run = |args: &[&str]| {
        let st = Command::new("git").args(args).status().unwrap();
        assert!(st.success(), "git {args:?} failed");
    };
    run(&[
        "-c",
        "init.defaultBranch=main",
        "init",
        "-q",
        src.to_str().unwrap(),
    ]);
    run(&["-C", src.to_str().unwrap(), "add", "-A"]);
    run(&[
        "-C",
        src.to_str().unwrap(),
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "-m",
        "init",
    ]);
    run(&[
        "clone",
        "--mirror",
        "-q",
        src.to_str().unwrap(),
        mirror.to_str().unwrap(),
    ]);
    mirror
}

fn make_manifest(run_id: &str, key: &str) -> Value {
    json!({
        "manifest_version": 1,
        "run_id": run_id,
        "idempotency_key": key,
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
}

fn make_profile(timeout_s: u64, disk_mb: u64, proxy_anthropic: bool) -> Value {
    let ro: Vec<&str> = PROTECTED_READONLY_PATHS.to_vec();
    let network = if proxy_anthropic {
        json!({
            "mode": "proxy",
            "allow": [{ "host": "api.anthropic.com", "port": 443 }]
        })
    } else {
        json!({ "mode": "none", "allow": [] })
    };
    json!({
        "profile_version": 1,
        "runtime": "runc",
        "image": "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "user": { "uid": 1000, "gid": 1000 },
        "mounts": [
            { "source": "worktree", "target": "/work", "mode": "rw" },
            { "source": "brief", "target": "/vascular/brief", "mode": "ro" },
            { "source": "out", "target": "/vascular/out", "mode": "rw" }
        ],
        "network": network,
        "secrets": [],
        "env": { "HOST_HOME": std::env::var("HOME").unwrap_or_else(|_| "/home/operator".into()) },
        "limits": {
            "memory_mb": 512,
            "cpus": 1.0,
            "pids": 128,
            "disk_mb": disk_mb,
            "nofile": 1024,
            "timeout_s": timeout_s
        },
        "readonly_paths": ro
    })
}

async fn send_rpc(sock: &Path, req: &Value) -> Value {
    let mut stream = UnixStream::connect(sock).await.unwrap();
    let line = format!("{}\n", req);
    stream.write_all(line.as_bytes()).await.unwrap();
    let mut reader = BufReader::new(stream);
    let mut reply = String::new();
    reader.read_line(&mut reply).await.unwrap();
    serde_json::from_str(&reply).unwrap()
}

async fn wait_for_terminal(sock: &Path, key: &str, timeout: Duration) -> Value {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rep = send_rpc(
            sock,
            &json!({ "v": 1, "op": "get_status", "idempotency_key": key }),
        )
        .await;
        if let Some(st) = rep.get("status").and_then(Value::as_str)
            && matches!(
                st,
                "completed" | "failed" | "timeout" | "killed" | "crashed"
            )
        {
            return rep;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {key}; last reply: {rep}"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

#[tokio::test]
async fn heartd_double_start_hard_floor_timeout_and_reattach() {
    let dsn = test_pg_dsn();
    if (dsn.contains("/var/run/postgresql") && !Path::new("/var/run/postgresql").exists())
        || !Path::new("/var/run/docker.sock").exists()
    {
        eprintln!("skipping host-postgres/docker integration test inside isolated sandbox");
        return;
    }
    let tag = unique_tag("hd");
    let schema = format!("pulse_{tag}");
    let dir = tempdir().unwrap();
    let mirror = create_toy_mirror(dir.path());
    let brief_dir = dir.path().join("brief");
    fs::create_dir_all(&brief_dir).unwrap();
    fs::write(brief_dir.join("task.md"), "# task\n").unwrap();
    let sock = dir.path().join("heartd.sock");

    let cfg = HeartdConfig {
        instance: tag.clone(),
        pg_dsn: dsn.clone(),
        pulse_schema: schema.clone(),
        home: dir.path().join("home"),
        docker_host: "unix:///var/run/docker.sock".into(),
        default_mirror_dir: Some(mirror),
        project_mirrors: std::collections::HashMap::new(),
        mirrors_dir: None,
        seats_dir: None,
        claude_bin: None,
        codex_bin: None,
        agy_bin: None,
        vascular_bin: None,
    };

    let daemon = HeartdDaemon::start(cfg.clone()).await.unwrap();
    let listener = HeartdDaemon::bind_socket(&sock).await.unwrap();
    let server_daemon = Arc::clone(&daemon);
    let server_handle = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let d = Arc::clone(&server_daemon);
            tokio::spawn(d.serve_connection(stream));
        }
    });

    // 1. Double start with same idempotency_key launches ONE sandbox & verifies hard floor!
    let key1 = format!("{tag}/floor-check");
    let floor_script = r#"
set -e
! ls "$HOST_HOME" >/dev/null 2>&1
! touch /work/.claude/pwn >/dev/null 2>&1
! sh -c 'echo x >> /work/.git/config' >/dev/null 2>&1
! touch /work/.git/hooks/pre-commit >/dev/null 2>&1
! touch /vascular/brief/pwn >/dev/null 2>&1
test -f /vascular/brief/task.md
! dd if=/dev/zero of=/work/big bs=1M count=80 >/dev/null 2>&1
rm -f /work/big
! python3 -c 'import urllib.request; urllib.request.urlopen("https://example.com", timeout=3)' >/dev/null 2>&1
touch /work/ok.txt
echo FLOOR_OK
"#;
    let start_req = json!({
        "v": 1,
        "op": "start_run",
        "idempotency_key": key1,
        "manifest": make_manifest("run-floor-1", &key1),
        "profile": make_profile(30, 64, false),
        "brief_dir": brief_dir.to_str().unwrap(),
        "command": ["bash", "-c", floor_script],
    });
    let r1 = send_rpc(&sock, &start_req).await;
    let r2 = send_rpc(&sock, &start_req).await;
    assert_eq!(r1["op"], "ok");
    assert_eq!(r2["op"], "ok");
    assert_eq!(r1["run_id"], "run-floor-1");
    assert_eq!(r2["run_id"], "run-floor-1");

    let done1 = wait_for_terminal(&sock, &key1, Duration::from_secs(30)).await;
    assert_eq!(done1["status"], "completed", "floor check reply: {done1}");
    assert_eq!(done1["exit_code"], 0);

    // Verify events were streamed into Postgres pulse.events synchronously by run_id.
    let events = daemon
        .pulse()
        .query_events_by_run("run-floor-1")
        .await
        .unwrap();
    assert!(!events.is_empty());

    // 2. Timeout kills container cleanly and marks status = timeout.
    let key2 = format!("{tag}/timeout-check");
    let timeout_req = json!({
        "v": 1,
        "op": "start_run",
        "idempotency_key": key2,
        "manifest": make_manifest("run-timeout-1", &key2),
        "profile": make_profile(2, 64, false),
        "brief_dir": brief_dir.to_str().unwrap(),
        "command": ["sleep", "60"],
    });
    let rt = send_rpc(&sock, &timeout_req).await;
    assert_eq!(rt["op"], "ok");
    let done2 = wait_for_terminal(&sock, &key2, Duration::from_secs(20)).await;
    assert_eq!(done2["status"], "timeout", "timeout reply: {done2}");

    // 3. Reattach after heartd restart: create a labeled running container, insert its pulse.runs row,
    // then boot a fresh HeartdDaemon instance and verify reconcile_on_startup() tracks it to completion.
    server_handle.abort();
    let reattach_run = "run-reattach-1";
    let reattach_key = format!("{tag}/reattach");
    let docker = DockerRunner::new("unix:///var/run/docker.sock");
    let reattach_ctr = format!("vsc-{}-reattach", tag.replace('_', "-"));
    let ctr_id = docker
        .run_checked(&[
            "run",
            "-d",
            "--name",
            &reattach_ctr,
            "--init",
            "--network",
            "none",
            "--label",
            &format!("vascular.instance={tag}"),
            "--label",
            &format!("vascular.run_id={reattach_run}"),
            "--label",
            &format!("vascular.idempotency_key={reattach_key}"),
            "vascular-dev:0",
            "sleep",
            "2",
        ])
        .await
        .unwrap();
    daemon
        .pulse()
        .upsert_run(&RunRecord {
            run_id: reattach_run.into(),
            idempotency_key: reattach_key.clone(),
            project: "toy".into(),
            role: Some("checker".into()),
            seat_id: None,
            status: "running".into(),
            container_id: Some(ctr_id),
            manifest_hash:
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            manifest: make_manifest(reattach_run, &reattach_key),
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

    // Fresh daemon instance simulates restart.
    let daemon2 = HeartdDaemon::start(cfg).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(rec) = daemon2.pulse().get_run(reattach_run).await.unwrap()
            && rec.status == "completed"
        {
            assert_eq!(rec.exit_code, Some(0));
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "reattached run never completed"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    drop_schema(&dsn, &schema).await;
}
