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

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ModelCostRow {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub seat: String,
    #[serde(rename = "inTokens", default)]
    pub in_tokens: f64,
    #[serde(rename = "cachedTokens", default)]
    pub cached_tokens: f64,
    #[serde(rename = "outTokens", default)]
    pub out_tokens: f64,
    #[serde(rename = "inRatePerM", default)]
    pub in_rate_per_m: f64,
    #[serde(rename = "outRatePerM", default)]
    pub out_rate_per_m: f64,
    #[serde(rename = "tokenEqUsd", default)]
    pub token_eq_usd: f64,
    #[serde(rename = "realApiUsd", default)]
    pub real_api_usd: f64,
    #[serde(rename = "totalUsd", default)]
    pub total_usd: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CodeQualityMetricRow {
    #[serde(default)]
    pub metric: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CodeQualitySummary {
    #[serde(default)]
    pub headline: String,
    #[serde(rename = "goodCount", default)]
    pub good_count: usize,
    #[serde(rename = "warnCount", default)]
    pub warn_count: usize,
    #[serde(rename = "badCount", default)]
    pub bad_count: usize,
    #[serde(default)]
    pub rows: Vec<CodeQualityMetricRow>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LiveOperationsMetrics {
    #[serde(default)]
    pub project: String,
    #[serde(rename = "generatedAt", default)]
    pub generated_at: String,
    #[serde(rename = "tokenEquivalentCostUsd", default)]
    pub token_equivalent_cost_usd: f64,
    #[serde(rename = "realApiSpendUsd", default)]
    pub real_api_spend_usd: f64,
    #[serde(rename = "hasRealApiSpend", default)]
    pub has_real_api_spend: bool,
    #[serde(rename = "totalTokens", default)]
    pub total_tokens: f64,
    #[serde(rename = "cloudInputTokens", default)]
    pub cloud_input_tokens: f64,
    #[serde(rename = "cloudCachedTokens", default)]
    pub cloud_cached_tokens: f64,
    #[serde(rename = "cloudOutputTokens", default)]
    pub cloud_output_tokens: f64,
    #[serde(rename = "localFreeTokens", default)]
    pub local_free_tokens: f64,
    #[serde(rename = "localFreeSharePct", default)]
    pub local_free_share_pct: u32,
    #[serde(rename = "totalRuns", default)]
    pub total_runs: usize,
    #[serde(rename = "completedRuns", default)]
    pub completed_runs: usize,
    #[serde(rename = "failedRuns", default)]
    pub failed_runs: usize,
    #[serde(rename = "runSuccessRatePct", default)]
    pub run_success_rate_pct: u32,
    #[serde(rename = "wastedTokenPct", default)]
    pub wasted_token_pct: f64,
    #[serde(rename = "modelBreakdown", default)]
    pub model_breakdown: Vec<ModelCostRow>,
    #[serde(rename = "codeQuality", default)]
    pub code_quality: CodeQualitySummary,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SeatQuotaRow {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub label: String,
    #[serde(rename = "remainingPct")]
    pub remaining_pct: Option<u32>,
    #[serde(rename = "resetsIn")]
    pub resets_in: Option<String>,
    #[serde(default)]
    pub available: bool,
    pub note: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EditorDescriptor {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub kind: String,
}

impl std::fmt::Display for EditorDescriptor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.available {
            write!(f, "{}", self.label)
        } else {
            write!(f, "{} (not installed)", self.label)
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EditorLaunchReply {
    #[serde(default)]
    pub ok: bool,
    #[serde(rename = "editorId", default)]
    pub editor_id: String,
    #[serde(default)]
    pub label: String,
    #[serde(rename = "worktreePath", default)]
    pub worktree_path: String,
    pub pid: Option<u32>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RegisteredProject {
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub repo_path: String,
    #[serde(default)]
    pub default_branch: String,
    #[serde(default)]
    pub symbol_count: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RunDiffFile {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub added: usize,
    #[serde(default)]
    pub removed: usize,
    #[serde(default)]
    pub symbols: Vec<String>,
    #[serde(rename = "hunkDiff", default)]
    pub hunk_diff: String,
    #[serde(rename = "fullContextDiff", default)]
    pub full_context_diff: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RunDiffReply {
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub worktree: String,
    #[serde(default)]
    pub files: Vec<RunDiffFile>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EvalExperimentRow {
    #[serde(default)]
    pub experiment_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub eval_type: String,
    #[serde(default)]
    pub arm_a_label: String,
    #[serde(default)]
    pub arm_b_label: String,
    #[serde(default)]
    pub metrics: Value,
    #[serde(default)]
    pub verdict: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TaskSnapshotRow {
    #[serde(default)]
    pub snapshot_id: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub base_commit_sha: String,
    #[serde(default)]
    pub goal_spec: String,
    #[serde(default)]
    pub arteries_as_of_ts: String,
    #[serde(default)]
    pub outcome: String,
    pub risk_label: Option<String>,
    #[serde(default)]
    pub golden: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FileLeaseRow {
    #[serde(default)]
    pub lease_id: i64,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LabOverview {
    #[serde(default)]
    pub experiments: Vec<EvalExperimentRow>,
    #[serde(default)]
    pub snapshots: Vec<TaskSnapshotRow>,
    #[serde(rename = "failureTaxonomy", default)]
    pub failure_taxonomy: std::collections::BTreeMap<String, usize>,
    #[serde(rename = "riskLabelsCollected", default)]
    pub risk_labels_collected: usize,
    #[serde(rename = "riskLabelTarget", default)]
    pub risk_label_target: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TraceSpanRow {
    #[serde(default)]
    pub id: i64,
    #[serde(default)]
    pub ts: String,
    #[serde(default)]
    pub kind: String,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    #[serde(default)]
    pub start_offset_us: u64,
    #[serde(default)]
    pub duration_us: u64,
    #[serde(default)]
    pub depth: usize,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PulseFlushStats {
    #[serde(rename = "lastFlushUs", default)]
    pub last_flush_us: u64,
    #[serde(rename = "p95FlushUs", default)]
    pub p95_flush_us: u64,
    #[serde(rename = "batchesFlushed", default)]
    pub batches_flushed: u64,
    #[serde(rename = "eventsFlushed", default)]
    pub events_flushed: u64,
    #[serde(rename = "bufferedCount", default)]
    pub buffered_count: usize,
    #[serde(rename = "droppedCount", default)]
    pub dropped_count: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RunTraceReply {
    #[serde(default)]
    pub run_id: String,
    #[serde(rename = "totalDurationUs", default)]
    pub total_duration_us: u64,
    #[serde(default)]
    pub spans: Vec<TraceSpanRow>,
    #[serde(rename = "flushStats", default)]
    pub flush_stats: PulseFlushStats,
}

#[derive(Clone, Debug, Default)]
pub struct FleetSnapshot {
    pub briefing: MorningBriefing,
    pub goals: Vec<GoalRow>,
    pub runs: Vec<RunRow>,
    pub code_health: CodeHealthReport,
    pub ledger: LedgerState,
    pub chief_messages: Vec<ChiefMessage>,
    pub metrics: LiveOperationsMetrics,
    pub quotas: Vec<SeatQuotaRow>,
    pub editors: Vec<EditorDescriptor>,
    pub projects: Vec<RegisteredProject>,
    pub leases: Vec<FileLeaseRow>,
    pub lab: LabOverview,
}
