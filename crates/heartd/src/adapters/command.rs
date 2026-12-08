use serde_json::json;
use vascular_contracts::parse_runner_event;
use vascular_contracts::runner_event::RunnerEvent;

pub struct CommandAdapter {
    seq: u64,
    session_id: String,
}

impl CommandAdapter {
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            seq: 0,
            session_id: session_id.into(),
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    pub fn started(&mut self) -> Result<RunnerEvent, String> {
        let seq = self.next_seq();
        let raw = json!({
            "v": 1,
            "seq": seq,
            "kind": "started",
            "vendor": "command",
            "session_id": self.session_id,
            "cli_version": "builtin",
        })
        .to_string();
        parse_runner_event(&raw).map_err(|e| e.to_string())
    }

    pub fn output_chunk(&mut self, text: &str) -> Result<RunnerEvent, String> {
        let seq = self.next_seq();
        let raw = json!({
            "v": 1,
            "seq": seq,
            "kind": "update",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text }
            }
        })
        .to_string();
        parse_runner_event(&raw).map_err(|e| e.to_string())
    }

    pub fn exited(
        &mut self,
        reason: &str,
        code: Option<i32>,
        signal: Option<&str>,
    ) -> Result<RunnerEvent, String> {
        let seq = self.next_seq();
        let raw = json!({
            "v": 1,
            "seq": seq,
            "kind": "exited",
            "reason": reason,
            "code": code,
            "signal": signal,
        })
        .to_string();
        parse_runner_event(&raw).map_err(|e| e.to_string())
    }
}
