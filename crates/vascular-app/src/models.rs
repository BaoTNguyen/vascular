use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct BriefingCounts {
    pub active: usize,
    pub completed: usize,
    pub failed: usize,
    pub stalled: usize,
    #[serde(rename = "awaitingApproval")]
    pub awaiting_approval: usize,
    #[serde(rename = "proposedLedgerRules")]
    pub proposed_ledger_rules: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AttentionItem {
    pub kind: String,
    pub id: String,
    pub project: String,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatStatus {
    pub seat_id: String,
    pub vendor: String,
    pub status: String,
    pub utilization: Option<f64>,
    pub resets_at: Option<String>,
    pub active_runs: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatUsageToday {
    pub seat_id: String,
    pub runs_today: u64,
    pub tokens_in_today: u64,
    pub tokens_out_today: u64,
    pub cost_usd_today: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MorningBriefing {
    #[serde(rename = "generatedAt", default)]
    pub generated_at: String,
    #[serde(default)]
    pub counts: BriefingCounts,
    #[serde(rename = "needsAttention", default)]
    pub needs_attention: Vec<AttentionItem>,
    #[serde(default)]
    pub seats: Vec<SeatStatus>,
    #[serde(rename = "usageToday", default)]
    pub usage_today: Vec<SeatUsageToday>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlanDecision {
    pub id: String,
    pub title: String,
    pub choice: String,
    pub rationale: String,
    pub status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlanCard {
    #[serde(rename = "planId")]
    pub plan_id: String,
    #[serde(default)]
    pub decisions: Vec<PlanDecision>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MilestoneNode {
    pub id: String,
    pub title: String,
    pub spec: String,
    #[serde(rename = "dependsOn", default)]
    pub depends_on: Vec<String>,
    pub tier: Option<String>,
    #[serde(rename = "tierSource")]
    pub tier_source: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GoalRow {
    pub goal_id: String,
    pub project: String,
    pub spec: String,
    pub status: String,
    pub plan_card: PlanCard,
    #[serde(default)]
    pub milestones: Vec<MilestoneNode>,
    pub approved_by: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunRow {
    pub run_id: String,
    pub idempotency_key: String,
    pub project: String,
    pub role: Option<String>,
    pub seat_id: Option<String>,
    pub status: String,
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub artifact_hashes: Value,
    pub session_id: Option<String>,
    pub writer_owner: Option<String>,
    #[serde(default)]
    pub tokens_in: f64,
    #[serde(default)]
    pub tokens_out: f64,
    #[serde(default)]
    pub cost_usd: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VerdictRow {
    pub run_id: String,
    pub project: String,
    pub check_name: String,
    pub status: String,
    pub blocking: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunDetail {
    pub run: RunRow,
    #[serde(default)]
    pub events: Vec<Value>,
    #[serde(default)]
    pub verdicts: Vec<VerdictRow>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct QueuedTurn {
    pub id: i64,
    pub run_id: String,
    pub position: i32,
    pub message: String,
    pub status: String,
    pub pause_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct QualityPoint {
    pub ts: String,
    pub worst_cognitive: f64,
    pub p90_cognitive: f64,
    pub cognitive_per_ksloc: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct QualityOutlier {
    pub file: String,
    pub name: String,
    pub line: u64,
    pub cognitive: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DriftBadge {
    #[serde(default)]
    pub level: String,
    #[serde(rename = "nonBlocking", default)]
    pub non_blocking: bool,
    #[serde(default)]
    pub reasons: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CodeHealthReport {
    #[serde(default)]
    pub project: String,
    #[serde(rename = "snapshotCount", default)]
    pub snapshot_count: usize,
    #[serde(default)]
    pub points: Vec<QualityPoint>,
    #[serde(rename = "topWorstFunctions", default)]
    pub top_worst_functions: Vec<QualityOutlier>,
    #[serde(rename = "driftBadge", default)]
    pub drift_badge: DriftBadge,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LedgerEntry {
    pub id: i64,
    pub project: String,
    pub scope: String,
    pub title: String,
    pub rationale: String,
    pub status: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LedgerState {
    #[serde(default)]
    pub accepted: Vec<LedgerEntry>,
    #[serde(default)]
    pub proposed: Vec<LedgerEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChiefMessage {
    pub id: i64,
    pub thread_id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub actions: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RexHandoffReply {
    pub run_id: String,
    pub session_id: Option<String>,
    pub writer_owner: String,
    pub rex_session_id: String,
    pub rex_label: String,
    #[serde(default)]
    pub resume_command: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct SseFrame {
    pub event: String,
    pub data: String,
}

#[derive(Clone, Debug, Default)]
pub struct FleetSnapshot {
    pub briefing: MorningBriefing,
    pub goals: Vec<GoalRow>,
    pub runs: Vec<RunRow>,
    pub code_health: CodeHealthReport,
    pub ledger: LedgerState,
    pub chief_messages: Vec<ChiefMessage>,
}
