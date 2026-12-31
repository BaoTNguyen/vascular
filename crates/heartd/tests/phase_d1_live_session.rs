use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use heartd::daemon::{HeartdConfig, HeartdDaemon};
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio_postgres::NoTls;
use vascular_policy::PROTECTED_READONLY_PATHS;

fn unique_tag(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{prefix}_{}_{}", std::process::id(), nanos % 1_000_000)
}

fn create_git_mirror(dir: &Path, name: &str, marker_file: &str, content: &str) -> PathBuf {
    let repo = dir.join(name);
    fs::create_dir_all(&repo).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-q", "-b", "main"]);
    run(&["config", "user.name", "Test"]);
    run(&["config", "user.email", "test@vascular.invalid"]);
    fs::write(repo.join(marker_file), content).unwrap();
    run(&["add", "."]);
    run(&["commit", "-q", "-m", "init"]);
    repo
}

fn base_profile() -> Value {
    json!({
        "profile_version": 1,
        "runtime": "runc",
        "image": "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "user": { "uid": 1000, "gid": 1000 },
        "mounts": [
            { "source": "worktree", "target": "/work", "mode": "rw" },
            { "source": "brief", "target": "/vascular/brief", "mode": "ro" },
            { "source": "out", "target": "/vascular/out", "mode": "rw" },
        ],
        "network": { "mode": "none", "allow": [] },
        "secrets": [],
        "env": {},
        "limits": {
            "memory_mb": 512,
            "cpus": 1.0,
            "pids": 128,
            "disk_mb": 64,
            "nofile": 1024,
            "timeout_s": 30
        },
        "readonly_paths": PROTECTED_READONLY_PATHS,
    })
}

fn make_manifest(run_id: &str, key: &str, project: &str, vendor: &str) -> Value {
    let hash = format!("sha256:{}", "a".repeat(64));
    json!({
        "manifest_version": 1,
        "run_id": run_id,
        "idempotency_key": key,
        "project": project,
        "role": "builder",
        "attempt": 1,
        "runner": { "vendor": vendor, "cli_version": "test" },
        "base_commit": "0000000000000000000000000000000000000000",
        "vascular_commit": "0000000000000000000000000000000000000000",
        "definition_hash": hash,
        "profile_hash": hash,
        "kit_lock": hash,
        "brief_hash": hash,
        "traceparent": "00-44444444444444444444444444444444-7777777777777777-01",
        "created_at": "2026-12-08T00:00:00Z",
    })
}

async fn wait_terminal(daemon: &HeartdDaemon, run_id: &str) -> vascular_pulse::RunRecord {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(rec) = daemon.pulse().get_run(run_id).await.unwrap()
            && matches!(
                rec.status.as_str(),
                "completed" | "failed" | "timeout" | "killed" | "crashed"
            )
        {
            return rec;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {run_id}"
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
}

#[tokio::test]
async fn phase_d1_kit_materialization_mirrors_session_usage_and_resume_locks() {
    let dsn = std::env::var("VASCULAR_PG_DSN")
        .unwrap_or_else(|_| "host=/var/run/postgresql dbname=vascular_test".into());
    if (dsn.contains("/var/run/postgresql") && !Path::new("/var/run/postgresql").exists())
        || !Path::new("/var/run/docker.sock").exists()
    {
        eprintln!("skipping host-postgres/docker integration test inside isolated sandbox");
        return;
    }
    let tag = unique_tag("d1");
    let schema = format!("pulse_{tag}");

    let dir = tempdir().unwrap();
    let alpha_mirror = create_git_mirror(dir.path(), "alpha", "ALPHA.txt", "alpha-project\n");
    let beta_mirror = create_git_mirror(dir.path(), "beta", "BETA.txt", "beta-project\n");

    let brief_dir = dir.path().join("brief");
    fs::create_dir_all(&brief_dir).unwrap();
    fs::write(brief_dir.join("task.md"), "# Phase D1\n").unwrap();

    let kit_dir = dir.path().join("kit");
    fs::create_dir_all(kit_dir.join(".claude/skills/vascular-core")).unwrap();
    fs::write(
        kit_dir.join(".claude/managed-settings.json"),
        "{\"allowManagedPermissionRulesOnly\":true}\n",
    )
    .unwrap();
    fs::write(
        kit_dir.join(".claude/skills/vascular-core/SKILL.md"),
        "# Builder Skill\n",
    )
    .unwrap();

    let mut project_mirrors = HashMap::new();
    project_mirrors.insert("alpha".into(), alpha_mirror);
    project_mirrors.insert("beta".into(), beta_mirror);

    let cfg = HeartdConfig {
        instance: tag.clone(),
        pg_dsn: dsn.clone(),
        pulse_schema: schema.clone(),
        home: dir.path().join("home"),
        docker_host: "unix:///var/run/docker.sock".into(),
        default_mirror_dir: None,
        project_mirrors,
        mirrors_dir: None,
        seats_dir: None,
        claude_bin: None,
        codex_bin: None,
        agy_bin: None,
        vascular_bin: None,
    };
    let daemon = HeartdDaemon::start(cfg).await.unwrap();

    // 1. Kit materialization + multi-project mirror routing + session_id + token/cost capture.
    let run_id = "d1-alpha-1";
    let key = format!("{tag}/alpha-1");
    let script = r#"
set -e
grep -q "alpha-project" /work/ALPHA.txt
test ! -f /work/BETA.txt
grep -q "allowManagedPermissionRulesOnly" /work/.claude/managed-settings.json
grep -q "Builder Skill" /work/.claude/skills/vascular-core/SKILL.md
grep -q "allowManagedPermissionRulesOnly" /run/claude-config/managed-settings.json
! sh -c 'echo x >> /work/.claude/managed-settings.json' >/dev/null 2>&1
echo "changed" >> /work/ALPHA.txt
printf '%s\n' '{"type":"system","subtype":"init","session_id":"sess-d1-42","model":"claude-sonnet-5-5","claude_code_version":"2.1.340"}'
printf '%s\n' '{"type":"result","subtype":"success","stop_reason":"end_turn","is_error":false,"num_turns":2,"total_cost_usd":0.042,"usage":{"input_tokens":1200,"output_tokens":340}}'
"#;
    let start_req = json!({
        "v": 1,
        "op": "start_run",
        "idempotency_key": key,
        "manifest": make_manifest(run_id, &key, "alpha", "claude-code"),
        "profile": base_profile(),
        "brief_dir": brief_dir.to_string_lossy(),
        "kit_dir": kit_dir.to_string_lossy(),
        "command": ["sh", "-c", script],
    });
    let start_rep: Value =
        serde_json::from_str(&daemon.handle_rpc_line(&start_req.to_string()).await).unwrap();
    assert_eq!(start_rep["op"], "ok", "start_run failed: {start_rep}");

    let rec = wait_terminal(&daemon, run_id).await;
    assert_eq!(rec.status, "completed");
    assert_eq!(rec.exit_code, Some(0));
    assert_eq!(rec.session_id.as_deref(), Some("sess-d1-42"));
    assert_eq!(rec.tokens_in, 1200);
    assert_eq!(rec.tokens_out, 340);
    assert!((rec.cost_usd - 0.042).abs() < 1e-6);

    // Ensure kit overlay files did NOT pollute the captured git diff_patch.
    let diff_hash = rec.artifact_hashes["diff_patch"]
        .as_str()
        .expect("diff_patch artifact missing");
    let diff_bytes = daemon.pulse().artifacts().get(diff_hash).unwrap();
    let diff_text = String::from_utf8(diff_bytes).unwrap();
    assert!(diff_text.contains("ALPHA.txt"));
    assert!(!diff_text.contains(".claude/managed-settings.json"));

    // 2. ResumeRun PTY mode acquires single-writer lock & returns claude --resume command.
    let pty_req = json!({
        "v": 1,
        "op": "resume_run",
        "run_id": run_id,
        "mode": "pty",
        "owner": "terminal-1",
    });
    let pty_rep: Value =
        serde_json::from_str(&daemon.handle_rpc_line(&pty_req.to_string()).await).unwrap();
    assert_eq!(pty_rep["op"], "ok", "pty resume failed: {pty_rep}");
    assert_eq!(pty_rep["session_id"], "sess-d1-42");
    assert_eq!(pty_rep["writer_owner"], "terminal-1");
    assert_eq!(
        pty_rep["resume_command"],
        json!(["claude", "--resume", "sess-d1-42"])
    );

    // 3. Competing writer is rejected with conflict while terminal-1 holds the lock.
    let clash_req = json!({
        "v": 1,
        "op": "resume_run",
        "run_id": run_id,
        "mode": "headless",
        "owner": "dashboard",
        "message": "steer attempt",
    });
    let clash_rep: Value =
        serde_json::from_str(&daemon.handle_rpc_line(&clash_req.to_string()).await).unwrap();
    assert_eq!(clash_rep["op"], "error");
    assert_eq!(clash_rep["code"], "conflict");

    // 4. Releasing the writer lock succeeds and restores writer_owner = null.
    let rel_req = json!({
        "v": 1,
        "op": "release_writer",
        "run_id": run_id,
        "owner": "terminal-1",
    });
    let rel_rep: Value =
        serde_json::from_str(&daemon.handle_rpc_line(&rel_req.to_string()).await).unwrap();
    assert_eq!(rel_rep["op"], "ok", "release_writer failed: {rel_rep}");
    assert!(rel_rep["writer_owner"].is_null());

    // 5. Headless ResumeRun on beta (command vendor) actually runs child sandbox & auto-releases lock.
    let beta_run = "d1-beta-1";
    let beta_key = format!("{tag}/beta-1");
    let start_beta = json!({
        "v": 1,
        "op": "start_run",
        "idempotency_key": beta_key,
        "manifest": make_manifest(beta_run, &beta_key, "beta", "command"),
        "profile": base_profile(),
        "brief_dir": brief_dir.to_string_lossy(),
        "command": ["sh", "-c", "grep -q beta-project /work/BETA.txt"],
    });
    let rep_beta: Value =
        serde_json::from_str(&daemon.handle_rpc_line(&start_beta.to_string()).await).unwrap();
    assert_eq!(rep_beta["op"], "ok");
    let beta_done = wait_terminal(&daemon, beta_run).await;
    assert_eq!(beta_done.status, "completed");

    let steer_req = json!({
        "v": 1,
        "op": "resume_run",
        "run_id": beta_run,
        "mode": "headless",
        "owner": "dashboard",
        "message": "grep -q beta-project /work/BETA.txt && echo steered-ok",
    });
    let steer_rep: Value =
        serde_json::from_str(&daemon.handle_rpc_line(&steer_req.to_string()).await).unwrap();
    assert_eq!(steer_rep["op"], "ok", "headless resume failed: {steer_rep}");
    let child_id = steer_rep["child_run_id"].as_str().unwrap().to_owned();
    let child_done = wait_terminal(&daemon, &child_id).await;
    assert_eq!(child_done.status, "completed");
    assert_eq!(child_done.exit_code, Some(0));

    // Parent writer lock must be automatically released after headless turn completes.
    let parent_after = daemon.pulse().get_run(beta_run).await.unwrap().unwrap();
    assert_eq!(parent_after.writer_owner, None);

    // Cleanup schema.
    let (client, conn) = tokio_postgres::connect(&dsn, NoTls).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    client
        .batch_execute(&format!(r#"DROP SCHEMA IF EXISTS "{schema}" CASCADE"#))
        .await
        .unwrap();
}
