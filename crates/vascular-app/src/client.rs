use reqwest::Client;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::error::{AppError, Result};
use crate::models::{
    ChiefMessage, CodeHealthReport, FleetSnapshot, GoalRow, LedgerState, MorningBriefing,
    QueuedTurn, RexHandoffReply, RunDetail, RunRow, SseFrame,
};

#[derive(Clone)]
pub struct PlexusClient {
    base_url: String,
    http: Client,
}

impl PlexusClient {
    pub fn new(base_url: impl Into<String>) -> Self {
        let base = base_url.into().trim_end_matches('/').to_owned();
        Self {
            base_url: base,
            http: Client::new(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    async fn get_json<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let res = self
            .http
            .get(format!("{}{path}", self.base_url))
            .send()
            .await?;
        decode_response(res).await
    }

    async fn post_json<T: DeserializeOwned>(&self, path: &str, body: &Value) -> Result<T> {
        let res = self
            .http
            .post(format!("{}{path}", self.base_url))
            .json(body)
            .send()
            .await?;
        decode_response(res).await
    }

    pub async fn fetch_snapshot(&self, project: &str) -> Result<FleetSnapshot> {
        #[derive(serde::Deserialize)]
        struct GoalsWrap {
            goals: Vec<GoalRow>,
        }
        #[derive(serde::Deserialize)]
        struct RunsWrap {
            runs: Vec<RunRow>,
        }
        #[derive(serde::Deserialize)]
        struct ChiefWrap {
            messages: Vec<ChiefMessage>,
        }

        let briefing_path = format!("/api/briefing?project={project}");
        let health_path = format!("/api/code-health/{project}");
        let ledger_path = format!("/api/ledger?project={project}");
        let (briefing, goals, runs, code_health, ledger, chief) = tokio::try_join!(
            self.get_json::<MorningBriefing>(&briefing_path),
            self.get_json::<GoalsWrap>("/api/goals"),
            self.get_json::<RunsWrap>("/api/runs"),
            self.get_json::<CodeHealthReport>(&health_path),
            self.get_json::<LedgerState>(&ledger_path),
            self.get_json::<ChiefWrap>("/api/chief/messages?thread_id=default"),
        )?;

        Ok(FleetSnapshot {
            briefing,
            goals: goals.goals,
            runs: runs.runs,
            code_health,
            ledger,
            chief_messages: chief.messages,
        })
    }

    pub async fn fetch_run_detail(&self, run_id: &str) -> Result<(RunDetail, Vec<QueuedTurn>)> {
        #[derive(serde::Deserialize)]
        struct QueueWrap {
            items: Vec<QueuedTurn>,
        }
        let run_path = format!("/api/runs/{run_id}");
        let queue_path = format!("/api/runs/{run_id}/queue");
        let (detail, queue) = tokio::try_join!(
            self.get_json::<RunDetail>(&run_path),
            self.get_json::<QueueWrap>(&queue_path),
        )?;
        Ok((detail, queue.items))
    }

    pub async fn send_chief_message(&self, project: &str, message: &str) -> Result<Value> {
        self.post_json(
            "/api/chief/message",
            &json!({ "project": project, "message": message, "thread_id": "default" }),
        )
        .await
    }

    pub async fn approve_goal(&self, goal_id: &str, approved_by: &str) -> Result<GoalRow> {
        self.post_json(
            &format!("/api/goals/{goal_id}/approve"),
            &json!({ "approved_by": approved_by }),
        )
        .await
    }

    pub async fn enqueue_turn(&self, run_id: &str, message: &str) -> Result<QueuedTurn> {
        self.post_json(
            &format!("/api/runs/{run_id}/queue"),
            &json!({ "message": message }),
        )
        .await
    }

    pub async fn resume_queue(&self, run_id: &str) -> Result<Value> {
        self.post_json(&format!("/api/runs/{run_id}/queue/resume"), &json!({}))
            .await
    }

    pub async fn drain_queue(&self, run_id: &str) -> Result<Value> {
        self.post_json(&format!("/api/runs/{run_id}/queue/drain"), &json!({}))
            .await
    }

    pub async fn steer_run(&self, run_id: &str, message: &str) -> Result<Value> {
        self.post_json(
            &format!("/api/runs/{run_id}/steer"),
            &json!({ "message": message }),
        )
        .await
    }

    pub async fn stop_run(&self, run_id: &str) -> Result<Value> {
        self.post_json(
            &format!("/api/runs/{run_id}/stop"),
            &json!({ "reason": "stopped from vascular-app" }),
        )
        .await
    }

    pub async fn fork_run(&self, run_id: &str, message: Option<&str>) -> Result<Value> {
        let body = match message {
            Some(m) if !m.trim().is_empty() => json!({ "message": m }),
            _ => json!({}),
        };
        self.post_json(&format!("/api/runs/{run_id}/fork"), &body)
            .await
    }

    pub async fn handoff_to_rex(&self, run_id: &str) -> Result<RexHandoffReply> {
        self.post_json(&format!("/api/runs/{run_id}/handoff"), &json!({}))
            .await
    }

    pub async fn reflect_run(&self, run_id: &str) -> Result<Value> {
        self.post_json(&format!("/api/runs/{run_id}/reflect"), &json!({}))
            .await
    }

    pub async fn decide_ledger(&self, id: i64, accept: bool) -> Result<Value> {
        let action = if accept { "accept" } else { "reject" };
        self.post_json(&format!("/api/ledger/{id}/{action}"), &json!({}))
            .await
    }

    /// Streams SSE frames from `GET /api/events` into `tx` until disconnected or receiver drops.
    pub async fn stream_sse(&self, tx: mpsc::Sender<SseFrame>) -> Result<()> {
        let mut res = self
            .http
            .get(format!("{}/api/events", self.base_url))
            .send()
            .await?;
        let status = res.status();
        if !status.is_success() {
            let body = res.text().await.unwrap_or_default();
            return Err(AppError::Api {
                status: status.as_u16(),
                body,
            });
        }
        let mut buf = String::new();
        while let Some(chunk) = res.chunk().await? {
            buf.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(split_at) = buf.find("\n\n") {
                let block = buf[..split_at].to_owned();
                buf.drain(..split_at + 2);
                if let Some(frame) = parse_sse_block(&block)
                    && tx.send(frame).await.is_err()
                {
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

pub fn parse_sse_block(block: &str) -> Option<SseFrame> {
    let mut event = String::from("message");
    let mut data_lines = Vec::new();
    for raw_line in block.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(ev) = line.strip_prefix("event:") {
            event = ev.trim().to_owned();
        } else if let Some(d) = line.strip_prefix("data:") {
            data_lines.push(d.trim().to_owned());
        }
    }
    if data_lines.is_empty() {
        return None;
    }
    Some(SseFrame {
        event,
        data: data_lines.join("\n"),
    })
}

async fn decode_response<T: DeserializeOwned>(res: reqwest::Response) -> Result<T> {
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(AppError::Api {
            status: status.as_u16(),
            body: text,
        });
    }
    Ok(serde_json::from_str(&text)?)
}
