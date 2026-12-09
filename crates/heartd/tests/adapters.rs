use std::fs;
use std::path::Path;

use heartd::adapters::{
    AgyAdapter, ClaudeAdapter, CodexAdapter, CommandAdapter, LocalAdapter, MapOutcome,
    agy_resume_command, codex_resume_command,
};
use serde_json::Value;

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

fn json_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => na.as_f64() == nb.as_f64(),
        (Value::Array(aa), Value::Array(ab)) => {
            aa.len() == ab.len() && aa.iter().zip(ab).all(|(x, y)| json_equal(x, y))
        }
        (Value::Object(oa), Value::Object(ob)) => {
            oa.len() == ob.len()
                && oa
                    .iter()
                    .all(|(k, va)| ob.get(k).is_some_and(|vb| json_equal(va, vb)))
        }
        _ => a == b,
    }
}

#[test]
fn claude_adapter_replays_spike_c_fixtures_exactly() {
    let raw_in =
        fs::read_to_string(repo_root().join("spikes/runner-events/fixtures/claude-stream.ndjson"))
            .unwrap();
    let expected_raw = fs::read_to_string(
        repo_root().join("spikes/runner-events/fixtures/expected/claude-code.ndjson"),
    )
    .unwrap();

    let mut adapter = ClaudeAdapter::new();
    let mut got: Vec<Value> = Vec::new();
    for line in raw_in.lines() {
        match adapter.map_line(line).expect("valid spike c event") {
            MapOutcome::Events(evs) => {
                for ev in evs {
                    got.push(serde_json::to_value(ev).unwrap());
                }
            }
            MapOutcome::Ignored => {}
            MapOutcome::Unknown { kind, .. } => panic!("unexpected unknown event: {kind}"),
        }
    }

    let expected: Vec<Value> = expected_raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();

    assert_eq!(got.len(), expected.len());
    for (idx, (g, e)) in got.iter().zip(&expected).enumerate() {
        assert!(
            json_equal(g, e),
            "mismatch at event {idx}:\n  got:      {g}\n  expected: {e}"
        );
    }
}

#[test]
fn claude_adapter_reports_unknown_events_and_error_edges() {
    let mut adapter = ClaudeAdapter::new();
    let out = adapter
        .map_line(r#"{"type":"brand_new_vendor_event","subtype":"alpha"}"#)
        .unwrap();
    assert!(
        matches!(out, MapOutcome::Unknown { kind, .. } if kind == "brand_new_vendor_event/alpha")
    );

    let max_turns = adapter
        .map_line(r#"{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":20}"#)
        .unwrap();
    let MapOutcome::Events(evs) = max_turns else {
        panic!("expected result event");
    };
    let val = serde_json::to_value(&evs[0]).unwrap();
    assert_eq!(val["stop_reason"], "max_turn_requests");
    assert_eq!(val["is_error"], true);
}

#[test]
fn command_adapter_emits_valid_acp_events() {
    let mut cmd = CommandAdapter::new("chk-1");
    let started = serde_json::to_value(cmd.started().unwrap()).unwrap();
    assert_eq!(started["kind"], "started");
    assert_eq!(started["vendor"], "command");
    let chunk = serde_json::to_value(cmd.output_chunk("all tests passed\n").unwrap()).unwrap();
    assert_eq!(chunk["kind"], "update");
    assert_eq!(chunk["update"]["sessionUpdate"], "agent_message_chunk");
    let exited = serde_json::to_value(cmd.exited("completed", Some(0), None).unwrap()).unwrap();
    assert_eq!(exited["kind"], "exited");
    assert_eq!(exited["code"], 0);
}

#[test]
fn stage3_5_codex_adapter_replays_spike_c_fixtures_and_builds_resume_cmd() {
    let raw_in =
        fs::read_to_string(repo_root().join("spikes/runner-events/fixtures/codex-exec.ndjson"))
            .unwrap();
    let expected_raw =
        fs::read_to_string(repo_root().join("spikes/runner-events/fixtures/expected/codex.ndjson"))
            .unwrap();

    let mut adapter = CodexAdapter::new();
    let mut got: Vec<Value> = Vec::new();
    for line in raw_in.lines() {
        match adapter.map_line(line).expect("valid spike c codex event") {
            MapOutcome::Events(evs) => {
                for ev in evs {
                    got.push(serde_json::to_value(ev).unwrap());
                }
            }
            MapOutcome::Ignored => {}
            MapOutcome::Unknown { kind, .. } => panic!("unexpected unknown codex event: {kind}"),
        }
    }

    let expected: Vec<Value> = expected_raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();

    assert_eq!(got.len(), expected.len());
    for (idx, (g, e)) in got.iter().zip(&expected).enumerate() {
        assert!(
            json_equal(g, e),
            "codex mismatch at event {idx}:\n  got:      {g}\n  expected: {e}"
        );
    }

    assert_eq!(
        codex_resume_command("01a228f5", Some("continue")),
        vec!["codex", "resume", "01a228f5", "continue"]
    );
}

#[test]
fn agy_and_local_adapters_map_events_and_build_resume_cmd() {
    let mut agy = AgyAdapter::new();
    let MapOutcome::Events(init) = agy
        .map_line(r#"{"type":"init","conversation_id":"conv-neon-1","model":"gemini-4-neon-high","cli_version":"1.5.25"}"#)
        .unwrap()
    else {
        panic!("expected agy started event");
    };
    let init_v = serde_json::to_value(&init[0]).unwrap();
    assert_eq!(init_v["kind"], "started");
    assert_eq!(init_v["vendor"], "agy");
    assert_eq!(init_v["session_id"], "conv-neon-1");

    let MapOutcome::Events(res) = agy
        .map_line(r#"{"type":"result","stop_reason":"end_turn","is_error":false,"usage":{"input_tokens":800,"output_tokens":200}}"#)
        .unwrap()
    else {
        panic!("expected agy result event");
    };
    let res_v = serde_json::to_value(&res[0]).unwrap();
    assert_eq!(res_v["usage"]["input_tokens"], 800);
    assert_eq!(
        agy_resume_command(
            "conv-neon-1",
            Some("gemini-4-neon-high"),
            true,
            Some("steer")
        ),
        vec![
            "agy",
            "-p",
            "--output-format",
            "stream-json",
            "--model",
            "gemini-4-neon-high",
            "--resume",
            "conv-neon-1",
            "steer"
        ]
    );

    let mut local = LocalAdapter::new("loc-1");
    let MapOutcome::Events(ls) = local
        .map_line(r#"{"type":"started","model":"qwen3.6-35b-a3b"}"#)
        .unwrap()
    else {
        panic!("expected local started event");
    };
    assert_eq!(serde_json::to_value(&ls[0]).unwrap()["vendor"], "local");
    let MapOutcome::Events(lr) = local
        .map_line(r#"{"type":"result","usage":{"prompt_tokens":450,"completion_tokens":120}}"#)
        .unwrap()
    else {
        panic!("expected local result event");
    };
    let lr_v = serde_json::to_value(&lr[0]).unwrap();
    assert_eq!(lr_v["cost_usd"], 0.0);
    assert_eq!(lr_v["usage"]["input_tokens"], 450);
}
