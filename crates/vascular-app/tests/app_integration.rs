use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;
use vascular_app::client::{PlexusClient, parse_sse_block};
use vascular_app::models::{FleetSnapshot, GoalRow, PlanCard, RunRow};
use vascular_app::state::{DashboardState, FleetFilter, Lens};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn unique_tag(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{prefix}_{}_{}", std::process::id(), nanos % 1_000_000)
}

#[test]
fn pointer_freeze_buffers_live_sse_snapshots_until_unhover() {
    let mut state = DashboardState::new("http://127.0.0.1:8787", "vascular");
    assert_eq!(state.lens, Lens::Constellation);

    let mut snap1 = FleetSnapshot::default();
    snap1.goals.push(GoalRow {
        goal_id: "goal-1".into(),
        project: "vascular".into(),
        spec: "Initial goal".into(),
        status: "awaiting_approval".into(),
        plan_card: PlanCard {
            plan_id: "plan-1".into(),
            decisions: vec![],
        },
        milestones: vec![],
        approved_by: None,
    });
    state.apply_snapshot(snap1);
    assert_eq!(state.snapshot.goals.len(), 1);

    // Hover a fleet card -> pointer_frozen = true; new SSE update must NOT mutate visible list.
    state.set_pointer_frozen(true);
    let mut snap2 = state.snapshot.clone();
    snap2.runs.push(RunRow {
        run_id: "run-new".into(),
        idempotency_key: "k/new".into(),
        project: "vascular".into(),
        role: Some("builder-high".into()),
        seat_id: Some("agy-neon".into()),
        status: "failed".into(),
        exit_code: Some(1),
        artifact_hashes: serde_json::json!({}),
        session_id: Some("conv-1".into()),
        writer_owner: Some("rex".into()),
        tokens_in: 500.0,
        tokens_out: 100.0,
        cost_usd: 0.0,
    });
    state.apply_snapshot(snap2);
    assert_eq!(
        state.snapshot.runs.len(),
        0,
        "frozen view must not shift while pointer hovers"
    );
    assert!(state.pending_snapshot.is_some());

    // Leave hover -> buffered snapshot flushes atomically.
    state.set_pointer_frozen(false);
    assert_eq!(state.snapshot.runs.len(), 1);
    assert!(state.pending_snapshot.is_none());

    // NeedsMe filter keeps awaiting_approval goals and failed/rex-locked runs.
    state.filter = FleetFilter::NeedsMe;
    assert_eq!(state.filtered_goals().len(), 1);
    assert_eq!(state.filtered_runs().len(), 1);

    // SSE frame parser handles multi-line blocks and ignores keepalive comments.
    assert!(parse_sse_block(": keepalive").is_none());
    let f = parse_sse_block("event: vascular_pulse_events\ndata: {\"kind\":\"goal.created\"}")
        .expect("expected SSE frame");
    assert_eq!(f.event, "vascular_pulse_events");
    assert!(f.data.contains("goal.created"));
}

#[tokio::test]
async fn vascular_app_client_talks_end_to_end_to_live_plexus_daemon_and_sse() {
    let tag = unique_tag("app_e2e");
    let pulse_schema = format!("pulse_{tag}");
    let ledger_schema = format!("ledger_{tag}");
    let home = std::env::temp_dir().join(format!("vascular-app-e2e-{tag}"));
    std::fs::create_dir_all(&home).unwrap();

    // Launch real TypeScript plexus/src/daemon.ts on an ephemeral port (PLEXUS_PORT=0).
    let mut child = tokio::process::Command::new("node")
        .args([
            "--experimental-strip-types",
            "--no-warnings",
            "plexus/src/daemon.ts",
        ])
        .current_dir(repo_root())
        .env("VASCULAR_HOME", &home)
        .env("VASCULAR_PULSE_SCHEMA", &pulse_schema)
        .env("VASCULAR_LEDGER_SCHEMA", &ledger_schema)
        .env("PLEXUS_HOST", "127.0.0.1")
        .env("PLEXUS_PORT", "0")
        .env("VASCULAR_LOCAL_LLM_URL", "http://127.0.0.1:1/disabled")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn plexus daemon");

    let stdout = child.stdout.take().expect("daemon stdout");
    let mut lines = BufReader::new(stdout).lines();
    let ready_line = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
        .await
        .expect("timed out waiting for plexus daemon ready line")
        .expect("read daemon stdout")
        .expect("daemon exited before printing ready JSON");
    let ready: serde_json::Value = serde_json::from_str(&ready_line).expect("ready JSON");
    let url = ready["url"].as_str().expect("daemon url").to_owned();

    let client = PlexusClient::new(&url);

    // 1. Open live SSE stream from Rust client to TS plexus daemon.
    let (tx, mut rx) = mpsc::channel(16);
    let sse_client = client.clone();
    let sse_task = tokio::spawn(async move { sse_client.stream_sse(tx).await });

    let connected = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("SSE connected timeout")
        .expect("SSE connected frame");
    assert_eq!(connected.event, "connected");

    // 2. Talk to Chief of Staff -> creates a goal with System-1 tiering and pushes SSE event!
    let chief_rep = client
        .send_chief_message("vascular", "plan Enforce sandbox security isolation")
        .await
        .expect("send_chief_message");
    assert_eq!(chief_rep["actionResults"][0]["tool"], "create_goal");
    let goal_id = chief_rep["actionResults"][0]["goal_id"]
        .as_str()
        .expect("goal_id")
        .to_owned();

    // Verify live SSE notification arrived in Rust client.
    let mut saw_goal_event = false;
    for _ in 0..5 {
        if let Ok(Some(frame)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await
            && frame.data.contains("goal.created")
        {
            saw_goal_event = true;
            break;
        }
    }
    assert!(
        saw_goal_event,
        "Rust SSE client should receive goal.created"
    );

    // 3. Fetch full dashboard snapshot & approve the goal.
    let snap = client.fetch_snapshot("vascular").await.expect("snapshot");
    assert_eq!(snap.goals.len(), 1);
    assert_eq!(snap.goals[0].goal_id, goal_id);
    assert_eq!(snap.goals[0].milestones[0].tier.as_deref(), Some("high"));
    assert_eq!(snap.chief_messages.len(), 2);

    let approved = client
        .approve_goal(&goal_id, "operator")
        .await
        .expect("approve_goal");
    assert_eq!(approved.status, "approved");

    // Cleanup daemon, SSE task, schemas, and temp dir.
    sse_task.abort();
    let _ = child.kill().await;
    let _ = child.wait().await;
    let _ = Command::new("psql")
        .args([
            "-h",
            "/var/run/postgresql",
            "-d",
            &std::env::var("PGDATABASE").unwrap_or_else(|_| "vascular_test".into()),
            "-c",
            &format!(
                r#"DROP SCHEMA IF EXISTS "{pulse_schema}" CASCADE; DROP SCHEMA IF EXISTS "{ledger_schema}" CASCADE;"#
            ),
        ])
        .output();
    let _ = std::fs::remove_dir_all(&home);
}
