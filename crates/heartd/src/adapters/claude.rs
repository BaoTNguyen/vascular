use serde_json::{Map, Value, json};
use vascular_contracts::parse_runner_event;
use vascular_contracts::runner_event::RunnerEvent;

#[derive(Debug)]
pub enum MapOutcome {
    Events(Vec<RunnerEvent>),
    Ignored,
    Unknown { kind: String, raw: String },
}

pub fn claude_resume_command(
    session_id: &str,
    headless: bool,
    message: Option<&str>,
) -> Vec<String> {
    if headless {
        let mut cmd = vec![
            "claude".into(),
            "-p".into(),
            "--resume".into(),
            session_id.to_owned(),
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
        ];
        if let Some(msg) = message {
            cmd.push(msg.to_owned());
        }
        return cmd;
    }
    let mut cmd = vec!["claude".into(), "--resume".into(), session_id.to_owned()];
    if let Some(msg) = message {
        cmd.push(msg.to_owned());
    }
    cmd
}

fn claude_tool_kind(name: &str) -> &'static str {
    match name {
        "Read" => "read",
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => "edit",
        "Bash" => "execute",
        "Grep" | "Glob" => "search",
        "WebFetch" | "WebSearch" => "fetch",
        _ => "other",
    }
}

pub struct ClaudeAdapter {
    seq: u64,
}

impl Default for ClaudeAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaudeAdapter {
    pub fn new() -> Self {
        Self { seq: 0 }
    }

    pub fn next_seq(&mut self) -> u64 {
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
        let payloads = match ev_type {
            "system" => self.map_system(&val),
            "assistant" => self.map_assistant(&val),
            "user" => self.map_user(&val),
            "rate_limit_event" => self.map_rate_limit(&val),
            "result" => self.map_result(&val),
            _ => {
                let sub = val.get("subtype").and_then(Value::as_str).unwrap_or("");
                return Ok(MapOutcome::Unknown {
                    kind: format!("{ev_type}/{sub}"),
                    raw: trimmed.to_owned(),
                });
            }
        };

        let Some(raw_events) = payloads? else {
            return Ok(MapOutcome::Ignored);
        };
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

    fn map_system(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let subtype = v.get("subtype").and_then(Value::as_str).unwrap_or("");
        if subtype == "hook_started" || subtype == "hook_response" {
            return Ok(None);
        }
        if subtype != "init" {
            return Err(format!("unknown system subtype: {subtype}"));
        }
        let mut m = Map::new();
        m.insert("kind".into(), json!("started"));
        m.insert("vendor".into(), json!("claude-code"));
        m.insert(
            "session_id".into(),
            v.get("session_id").cloned().unwrap_or(Value::Null),
        );
        if let Some(model) = v.get("model") {
            m.insert("model".into(), model.clone());
        }
        if let Some(ver) = v.get("claude_code_version") {
            m.insert("cli_version".into(), ver.clone());
        }
        Ok(Some(vec![m]))
    }

    fn map_assistant(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let msg = v.get("message").ok_or("assistant missing message")?;
        let msg_id = msg.get("id").cloned().unwrap_or(Value::Null);
        let blocks = msg
            .get("content")
            .and_then(Value::as_array)
            .ok_or("assistant missing content array")?;

        let mut out = Vec::with_capacity(blocks.len());
        for b in blocks {
            let btype = b.get("type").and_then(Value::as_str).unwrap_or("");
            let update = match btype {
                "text" => json!({
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": msg_id,
                    "content": { "type": "text", "text": b.get("text").cloned().unwrap_or(json!("")) }
                }),
                "thinking" => json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "messageId": msg_id,
                    "content": { "type": "text", "text": b.get("thinking").cloned().unwrap_or(json!("")) }
                }),
                "tool_use" => map_tool_use_block(b),
                other => return Err(format!("unknown assistant block: {other}")),
            };
            let mut m = Map::new();
            m.insert("kind".into(), json!("update"));
            m.insert("update".into(), update);
            out.push(m);
        }
        Ok(Some(out))
    }

    fn map_user(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let blocks = v
            .pointer("/message/content")
            .and_then(Value::as_array)
            .ok_or("user missing content array")?;
        let mut out = Vec::with_capacity(blocks.len());
        for b in blocks {
            let btype = b.get("type").and_then(Value::as_str).unwrap_or("");
            if btype != "tool_result" {
                return Err(format!("unknown user block: {btype}"));
            }
            let is_err = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let mut m = Map::new();
            m.insert("kind".into(), json!("update"));
            m.insert(
                "update".into(),
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": b.get("tool_use_id").cloned().unwrap_or(Value::Null),
                    "status": if is_err { "failed" } else { "completed" },
                    "rawOutput": b.get("content").cloned().unwrap_or(Value::Null),
                }),
            );
            out.push(m);
        }
        Ok(Some(out))
    }

    fn map_rate_limit(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let info = v
            .get("rate_limit_info")
            .ok_or("rate_limit_event missing rate_limit_info")?;
        let status = info
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let mut windows = Vec::new();
        if let Some(map) = info.get("unifiedWindows").and_then(Value::as_object) {
            for (name, w) in map {
                windows.push(json!({
                    "window": name,
                    "utilization": w.get("utilization").cloned().unwrap_or(json!(0.0)),
                    "resets_at": w.get("resetsAt").cloned().unwrap_or(json!(0)),
                }));
            }
        }
        let mut m = Map::new();
        m.insert("kind".into(), json!("seat"));
        m.insert("vendor".into(), json!("claude-code"));
        m.insert("status".into(), json!(status));
        m.insert("windows".into(), Value::Array(windows));
        Ok(Some(vec![m]))
    }

    fn map_result(&self, v: &Value) -> Result<Option<Vec<Map<String, Value>>>, String> {
        let subtype = v.get("subtype").and_then(Value::as_str).unwrap_or("");
        let stop_reason = if subtype == "error_max_turns" {
            "max_turn_requests"
        } else {
            v.get("stop_reason")
                .and_then(Value::as_str)
                .unwrap_or("end_turn")
        };
        let mut m = Map::new();
        m.insert("kind".into(), json!("result"));
        m.insert("stop_reason".into(), json!(stop_reason));
        m.insert(
            "is_error".into(),
            json!(v.get("is_error").and_then(Value::as_bool).unwrap_or(false)),
        );
        if let Some(turns) = v.get("num_turns") {
            m.insert("turns".into(), turns.clone());
        }
        if let Some(cost) = v.get("total_cost_usd") {
            m.insert("cost_usd".into(), cost.clone());
        }
        if let Some(u) = v.get("usage").and_then(Value::as_object) {
            let mut usage = Map::new();
            usage.insert(
                "input_tokens".into(),
                u.get("input_tokens").cloned().unwrap_or(json!(0)),
            );
            usage.insert(
                "output_tokens".into(),
                u.get("output_tokens").cloned().unwrap_or(json!(0)),
            );
            if let Some(cr) = u.get("cache_read_input_tokens") {
                usage.insert("cache_read_tokens".into(), cr.clone());
            }
            if let Some(cw) = u.get("cache_creation_input_tokens") {
                usage.insert("cache_write_tokens".into(), cw.clone());
            }
            m.insert("usage".into(), Value::Object(usage));
        }
        Ok(Some(vec![m]))
    }
}

fn map_tool_use_block(b: &Value) -> Value {
    let name = b.get("name").and_then(Value::as_str).unwrap_or("unknown");
    let input = b.get("input").cloned().unwrap_or(json!({}));
    let path = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .and_then(Value::as_str);
    let title = input
        .get("description")
        .or_else(|| input.get("command"))
        .and_then(Value::as_str)
        .or(path)
        .unwrap_or(name);

    let mut update = Map::new();
    update.insert("sessionUpdate".into(), json!("tool_call"));
    update.insert(
        "toolCallId".into(),
        b.get("id").cloned().unwrap_or(Value::Null),
    );
    update.insert("title".into(), json!(title));
    update.insert("name".into(), json!(name));
    update.insert("kind".into(), json!(claude_tool_kind(name)));
    update.insert("status".into(), json!("in_progress"));
    if let Some(p) = path {
        update.insert("locations".into(), json!([{ "path": p }]));
    }
    update.insert("rawInput".into(), input);
    Value::Object(update)
}
