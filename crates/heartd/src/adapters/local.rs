use serde_json::{Map, Value, json};
use vascular_contracts::parse_runner_event;

use crate::adapters::MapOutcome;

/// Adapter for local OpenAI-compatible inference workers (e.g. `llama-swap` on `127.0.0.1:8001/v1`)
/// emitting NDJSON turn summaries (`started`, `chunk`, `result`) with `$0` marginal cost.
pub struct LocalAdapter {
    seq: u64,
    run_id: String,
}

impl LocalAdapter {
    pub fn new(run_id: impl Into<String>) -> Self {
        Self {
            seq: 0,
            run_id: run_id.into(),
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    pub fn map_line(&mut self, line: &str) -> Result<MapOutcome, String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return Ok(MapOutcome::Ignored);
        }
        let val: Value = serde_json::from_str(trimmed).map_err(|e| format!("invalid json: {e}"))?;
        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        let mut m = Map::new();
        match ev_type {
            "started" => {
                let sid = val
                    .get("session_id")
                    .and_then(Value::as_str)
                    .unwrap_or(&self.run_id);
                m.insert("kind".into(), json!("started"));
                m.insert("vendor".into(), json!("local"));
                m.insert("session_id".into(), json!(sid));
                if let Some(model) = val.get("model") {
                    m.insert("model".into(), model.clone());
                }
            }
            "chunk" | "assistant" => {
                let text = val.get("text").and_then(Value::as_str).unwrap_or("");
                m.insert("kind".into(), json!("update"));
                m.insert(
                    "update".into(),
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": val.get("id").cloned().unwrap_or(json!("local-msg")),
                        "content": { "type": "text", "text": text }
                    }),
                );
            }
            "result" => {
                let u = val.get("usage");
                let input_tokens = u
                    .and_then(|x| x.get("prompt_tokens").or_else(|| x.get("input_tokens")))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let output_tokens = u
                    .and_then(|x| {
                        x.get("completion_tokens")
                            .or_else(|| x.get("output_tokens"))
                    })
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                m.insert("kind".into(), json!("result"));
                m.insert("stop_reason".into(), json!("end_turn"));
                m.insert(
                    "is_error".into(),
                    json!(
                        val.get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                    ),
                );
                m.insert("cost_usd".into(), json!(0.0));
                m.insert(
                    "usage".into(),
                    json!({
                        "input_tokens": input_tokens,
                        "output_tokens": output_tokens
                    }),
                );
            }
            _ => {
                return Ok(MapOutcome::Unknown {
                    kind: ev_type.to_owned(),
                    raw: trimmed.to_owned(),
                });
            }
        }
        let seq = self.next_seq();
        m.insert("v".into(), json!(1));
        m.insert("seq".into(), json!(seq));
        let serialized = serde_json::to_string(&Value::Object(m)).map_err(|e| e.to_string())?;
        let parsed = parse_runner_event(&serialized).map_err(|e| e.to_string())?;
        Ok(MapOutcome::Events(vec![parsed]))
    }
}
