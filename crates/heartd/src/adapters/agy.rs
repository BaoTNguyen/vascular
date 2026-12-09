use serde_json::{Map, Value, json};
use vascular_contracts::parse_runner_event;

use crate::adapters::MapOutcome;

pub struct AgyAdapter {
    seq: u64,
}

impl Default for AgyAdapter {
    fn default() -> Self {
        Self::new()
    }
}

pub fn agy_resume_command(
    session_id: &str,
    model: Option<&str>,
    headless: bool,
    message: Option<&str>,
) -> Vec<String> {
    let mut cmd = vec!["agy".into()];
    if headless {
        cmd.extend(["-p".into(), "--output-format".into(), "stream-json".into()]);
    }
    if let Some(m) = model {
        cmd.extend(["--model".into(), m.to_owned()]);
    }
    cmd.extend(["--resume".into(), session_id.to_owned()]);
    if let Some(msg) = message {
        cmd.push(msg.to_owned());
    }
    cmd
}

impl AgyAdapter {
    pub fn new() -> Self {
        Self { seq: 0 }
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

        // Support native ACP `sessionUpdate` frames emitted by `agy acp` as well as `agy -p --output-format stream-json`.
        if val.get("sessionUpdate").and_then(Value::as_str).is_some() {
            return self.wrap_events(vec![make_update_obj(val)]);
        }

        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        let payloads = match ev_type {
            "system" | "init" => self.map_init(&val),
            "assistant" => self.map_assistant(&val),
            "user" => self.map_user(&val),
            "result" => self.map_result(&val),
            _ => {
                return Ok(MapOutcome::Unknown {
                    kind: ev_type.to_owned(),
                    raw: trimmed.to_owned(),
                });
            }
        }?;

        let Some(raw_events) = payloads else {
            return Ok(MapOutcome::Ignored);
        };
        self.wrap_events(raw_events)
    }

    fn wrap_events(&mut self, raw_events: Vec<Map<String, Value>>) -> Result<MapOutcome, String> {
        let mut out = Vec::with_capacity(raw_events.len());
        for mut obj in raw_events {
            let seq = self.next_seq();
            obj.insert("v".into(), json!(1));
            obj.insert("seq".into(), json!(seq));
            let serialized =
                serde_json::to_string(&Value::Object(obj)).map_err(|e| e.to_string())?;
            let parsed = parse_runner_event(&serialized).map_err(|e| e.to_string())?;
            out.push(parsed);
        }
        Ok(MapOutcome::Events(out))
    }

    fn map_init(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let sid = v
            .get("conversation_id")
            .or_else(|| v.get("session_id"))
            .and_then(Value::as_str)
            .ok_or_else(|| "agy init missing conversation_id/session_id".to_owned())?;
        let mut m = Map::new();
        m.insert("kind".into(), json!("started"));
        m.insert("vendor".into(), json!("agy"));
        m.insert("session_id".into(), json!(sid));
        if let Some(model) = v.get("model") {
            m.insert("model".into(), model.clone());
        }
        if let Some(ver) = v.get("cli_version").or_else(|| v.get("version")) {
            m.insert("cli_version".into(), ver.clone());
        }
        Ok(Some(vec![m]))
    }

    fn map_assistant(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let msg = v.get("message").unwrap_or(v);
        let msg_id = msg.get("id").cloned().unwrap_or(json!("agy-msg"));
        let Some(blocks) = msg.get("content").and_then(Value::as_array) else {
            if let Some(text) = msg.get("text").and_then(Value::as_str) {
                return Ok(Some(vec![make_update_obj(json!({
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": msg_id,
                    "content": { "type": "text", "text": text }
                }))]));
            }
            return Ok(None);
        };
        let mut out = Vec::with_capacity(blocks.len());
        for b in blocks {
            let btype = b.get("type").and_then(Value::as_str).unwrap_or("");
            let update = match btype {
                "text" => json!({
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": msg_id,
                    "content": { "type": "text", "text": b.get("text").cloned().unwrap_or(json!("")) }
                }),
                "thinking" | "thought" => json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "messageId": msg_id,
                    "content": { "type": "text", "text": b.get("thinking").or_else(|| b.get("text")).cloned().unwrap_or(json!("")) }
                }),
                "tool_use" => json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": b.get("id").cloned().unwrap_or(json!("tool")),
                    "title": b.get("name").cloned().unwrap_or(json!("tool")),
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": b.get("input").cloned().unwrap_or(json!({}))
                }),
                _ => continue,
            };
            out.push(make_update_obj(update));
        }
        Ok((!out.is_empty()).then_some(out))
    }

    fn map_user(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array) else {
            return Ok(None);
        };
        let mut out = Vec::new();
        for b in blocks {
            if b.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            let is_err = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            out.push(make_update_obj(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": b.get("tool_use_id").cloned().unwrap_or(json!("tool")),
                "status": if is_err { "failed" } else { "completed" },
                "rawOutput": b.get("content").cloned().unwrap_or(Value::Null),
            })));
        }
        Ok((!out.is_empty()).then_some(out))
    }

    fn map_result(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let is_err = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
        let stop_reason = match v.get("stop_reason").and_then(Value::as_str) {
            Some("max_tokens") => "max_tokens",
            Some("max_turn_requests") => "max_turn_requests",
            Some("refusal") => "refusal",
            Some("cancelled") => "cancelled",
            _ => "end_turn",
        };
        let mut m = Map::new();
        m.insert("kind".into(), json!("result"));
        m.insert("stop_reason".into(), json!(stop_reason));
        m.insert("is_error".into(), json!(is_err));
        if let Some(cost) = v.get("total_cost_usd").or_else(|| v.get("cost_usd")) {
            m.insert("cost_usd".into(), cost.clone());
        }
        if let Some(u) = v.get("usage").and_then(Value::as_object) {
            m.insert(
                "usage".into(),
                json!({
                    "input_tokens": u.get("input_tokens").or_else(|| u.get("prompt_tokens")).and_then(Value::as_u64).unwrap_or(0),
                    "output_tokens": u.get("output_tokens").or_else(|| u.get("completion_tokens")).and_then(Value::as_u64).unwrap_or(0),
                }),
            );
        }
        Ok(Some(vec![m]))
    }
}

fn make_update_obj(update: Value) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("kind".into(), json!("update"));
    m.insert("update".into(), update);
    m
}
