use serde_json::{Map, Value, json};
use vascular_contracts::parse_runner_event;

use crate::adapters::MapOutcome;

pub struct CodexAdapter {
    seq: u64,
}

impl Default for CodexAdapter {
    fn default() -> Self {
        Self::new()
    }
}

pub fn codex_resume_command(session_id: &str, message: Option<&str>) -> Vec<String> {
    let mut cmd = vec!["codex".into(), "resume".into(), session_id.to_owned()];
    if let Some(msg) = message {
        cmd.push(msg.to_owned());
    }
    cmd
}

pub fn codex_headless_resume_command(session_id: &str, message: Option<&str>) -> Vec<String> {
    let mut cmd = vec![
        "codex".into(),
        "exec".into(),
        "resume".into(),
        session_id.to_owned(),
        "--json".into(),
    ];
    if let Some(msg) = message {
        cmd.push(msg.to_owned());
    }
    cmd
}

impl CodexAdapter {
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
        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = match ev_type {
            "thread.started" => self.map_thread_started(&val),
            "turn.started" => Ok(None),
            "item.started" => self.map_item_started(&val),
            "item.completed" => self.map_item_completed(&val),
            "turn.completed" => self.map_turn_completed(&val),
            "turn.failed" | "error" => self.map_error(&val),
            _ => {
                return Ok(MapOutcome::Unknown {
                    kind: ev_type.to_owned(),
                    raw: trimmed.to_owned(),
                });
            }
        }?;

        let Some(mut obj) = payload else {
            return Ok(MapOutcome::Ignored);
        };
        let seq = self.next_seq();
        obj.insert("v".into(), json!(1));
        obj.insert("seq".into(), json!(seq));
        let serialized = serde_json::to_string(&Value::Object(obj)).map_err(|e| e.to_string())?;
        let parsed = parse_runner_event(&serialized).map_err(|e| e.to_string())?;
        Ok(MapOutcome::Events(vec![parsed]))
    }

    fn map_thread_started(&self, v: &Value) -> Result<Option<Map<String, Value>>, String> {
        let sid = v
            .get("thread_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "thread.started missing thread_id".to_owned())?;
        let mut m = Map::new();
        m.insert("kind".into(), json!("started"));
        m.insert("vendor".into(), json!("codex"));
        m.insert("session_id".into(), json!(sid));
        Ok(Some(m))
    }

    fn map_item_started(&self, v: &Value) -> Result<Option<Map<String, Value>>, String> {
        let Some(item) = v.get("item") else {
            return Ok(None);
        };
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        let id = item.get("id").and_then(Value::as_str).unwrap_or("item");
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("in_progress");

        let update = match item_type {
            "command_execution" => {
                let command = item.get("command").and_then(Value::as_str).unwrap_or("");
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": id,
                    "title": command,
                    "kind": "execute",
                    "status": status,
                    "rawInput": { "command": command }
                })
            }
            "file_change" => {
                let changes = item
                    .get("changes")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let paths: Vec<String> = changes
                    .iter()
                    .filter_map(|c| c.get("path").and_then(Value::as_str).map(ToOwned::to_owned))
                    .collect();
                let title = paths.join(", ");
                let locations: Vec<Value> = paths.iter().map(|p| json!({ "path": p })).collect();
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": id,
                    "title": title,
                    "kind": "edit",
                    "status": status,
                    "locations": locations,
                    "rawInput": { "changes": changes }
                })
            }
            _ => return Ok(None),
        };
        let mut m = Map::new();
        m.insert("kind".into(), json!("update"));
        m.insert("update".into(), update);
        Ok(Some(m))
    }

    fn map_item_completed(&self, v: &Value) -> Result<Option<Map<String, Value>>, String> {
        let Some(item) = v.get("item") else {
            return Ok(None);
        };
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        let id = item.get("id").and_then(Value::as_str).unwrap_or("item");
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("completed");

        let update = match item_type {
            "agent_message" => {
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": id,
                    "content": { "type": "text", "text": text }
                })
            }
            "command_execution" => {
                let output = item
                    .get("aggregated_output")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let exit_code = item.get("exit_code").cloned().unwrap_or(Value::Null);
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": id,
                    "status": status,
                    "rawOutput": { "output": output, "exit_code": exit_code }
                })
            }
            "file_change" => {
                let locations: Vec<Value> = item
                    .get("changes")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c.get("path").and_then(Value::as_str))
                    .map(|p| json!({ "path": p }))
                    .collect();
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": id,
                    "status": status,
                    "locations": locations
                })
            }
            _ => return Ok(None),
        };
        let mut m = Map::new();
        m.insert("kind".into(), json!("update"));
        m.insert("update".into(), update);
        Ok(Some(m))
    }

    fn map_turn_completed(&self, v: &Value) -> Result<Option<Map<String, Value>>, String> {
        let u = v.get("usage");
        let usage = json!({
            "input_tokens": u.and_then(|x| x.get("input_tokens")).and_then(Value::as_u64).unwrap_or(0),
            "output_tokens": u.and_then(|x| x.get("output_tokens")).and_then(Value::as_u64).unwrap_or(0),
            "cache_read_tokens": u.and_then(|x| x.get("cached_input_tokens")).and_then(Value::as_u64).unwrap_or(0),
            "cache_write_tokens": u.and_then(|x| x.get("cache_write_input_tokens")).and_then(Value::as_u64).unwrap_or(0),
        });
        let mut m = Map::new();
        m.insert("kind".into(), json!("result"));
        m.insert("stop_reason".into(), json!("end_turn"));
        m.insert("is_error".into(), json!(false));
        m.insert("usage".into(), usage);
        Ok(Some(m))
    }

    fn map_error(&self, v: &Value) -> Result<Option<Map<String, Value>>, String> {
        let msg = v
            .get("message")
            .or_else(|| v.get("error").and_then(|e| e.get("message")))
            .and_then(Value::as_str)
            .unwrap_or("codex error");
        let mut m = Map::new();
        m.insert("kind".into(), json!("result"));
        m.insert("stop_reason".into(), json!("error"));
        m.insert("is_error".into(), json!(true));
        m.insert("error_message".into(), json!(msg));
        Ok(Some(m))
    }
}
