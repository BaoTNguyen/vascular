export type ViewTab = 'chief' | 'ops' | 'lab' | 'task';
export type ThemeMode = 'day' | 'night';

export interface BriefingCounts {
  active: number;
  completed: number;
  failed: number;
  stalled: number;
  awaitingApproval: number;
  proposedLedgerRules: number;
}

export interface AttentionItem {
  kind: string;
  id: string;
  project: string;
  summary: string;
}

export interface SeatStatus {
  seat_id: string;
  vendor: string;
  status: string;
  utilization?: number | null;
  resets_at?: string | null;
  active_runs: number;
}

export interface MorningBriefing {
  generatedAt: string;
  counts: BriefingCounts;
  needsAttention: AttentionItem[];
  seats: SeatStatus[];
}

export interface MilestoneNode {
  id: string;
  title: string;
  spec: string;
  dependsOn?: string[];
  tier?: string | null;
  tierSource?: string | null;
}

export interface ScreenshotEvidence {
  kind: 'screenshot';
  id: string;
  title: string;
  caption?: string;
  src: string;
  viewport?: string;
}

export interface PlaywrightEvidence {
  kind: 'playwright';
  id: string;
  suite: string;
  url: string;
  status: 'passed' | 'failed' | 'running';
  passed: number;
  total: number;
  durationMs: number;
  steps: string[];
}

export interface HtmlPreviewEvidence {
  kind: 'html_preview';
  id: string;
  title: string;
  caption?: string;
  html: string;
  height?: number;
}

export type VisualEvidenceItem = ScreenshotEvidence | PlaywrightEvidence | HtmlPreviewEvidence;

export interface GoalRow {
  goal_id: string;
  project: string;
  spec: string;
  status: string;
  plan_card: {
    planId: string;
    decisions?: Array<{
      id: string;
      title: string;
      choice: string;
      rationale: string;
      status: string;
    }>;
  };
  milestones?: MilestoneNode[];
  evidence?: VisualEvidenceItem[];
  gateLabel?: string;
  humanSteps?: Array<{ action: string; whyOnlyYou?: string }>;
  afterApprovalStarts?: string[];
  approved_by?: string | null;
}

export interface RunRow {
  run_id: string;
  idempotency_key: string;
  project: string;
  title?: string;
  summary?: string;
  model?: string;
  role?: string | null;
  seat_id?: string | null;
  status: string;
  reviewKind?: 'attention' | 'decision';
  reviewReason?: string;
  exit_code?: number | null;
  session_id?: string | null;
  writer_owner?: string | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  evidence?: VisualEvidenceItem[];
}

export interface VerdictRow {
  run_id: string;
  project: string;
  check_name: string;
  status: string;
  blocking: boolean;
}

export interface RunDetail {
  run: RunRow;
  events: Array<Record<string, unknown>>;
  verdicts: VerdictRow[];
}

export interface QueuedTurn {
  id: number;
  run_id: string;
  position: number;
  message: string;
  status: string;
  pause_reason?: string | null;
}

export interface RunDiffFile {
  path: string;
  added: number;
  removed: number;
  symbols: string[];
  hunkDiff: string;
  fullContextDiff: string;
}

export interface RunDiffReply {
  run_id: string;
  worktree: string;
  files: RunDiffFile[];
}

export interface TraceSpanRow {
  id: number;
  ts: string;
  kind: string;
  start_offset_us: number;
  duration_us: number;
  depth: number;
  category: string;
  label: string;
}

export interface RunTraceReply {
  run_id: string;
  totalDurationUs: number;
  spans: TraceSpanRow[];
}

export interface ChiefMessage {
  id: number;
  thread_id: string;
  role: string;
  content: string;
}

export interface QualityPoint {
  ts: string;
  worst_cognitive: number;
  p90_cognitive: number;
  cognitive_per_ksloc: number;
}

export interface CodeHealthReport {
  project: string;
  snapshotCount: number;
  points: QualityPoint[];
  topWorstFunctions: Array<{
    file: string;
    name: string;
    line: number;
    cognitive: number;
  }>;
  driftBadge: {
    level: string;
    nonBlocking: boolean;
    reasons: string[];
  };
}

export interface ModelCostRow {
  model: string;
  seat: string;
  inTokens: number;
  cachedTokens: number;
  outTokens: number;
  tokenEqUsd: number;
  realApiUsd: number;
  totalUsd: number;
}

export interface CodeQualityMetricRow {
  metric: string;
  value: string;
  target: string;
  state: string;
  note: string;
}

export interface LiveOperationsMetrics {
  project: string;
  generatedAt: string;
  tokenEquivalentCostUsd: number;
  realApiSpendUsd: number;
  hasRealApiSpend: boolean;
  totalTokens: number;
  localFreeTokens: number;
  localFreeSharePct: number;
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  runSuccessRatePct: number;
  wastedTokenPct: number;
  modelBreakdown: ModelCostRow[];
  codeQuality: {
    headline: string;
    goodCount: number;
    warnCount: number;
    badCount: number;
    rows: CodeQualityMetricRow[];
  };
}

export interface SeatQuotaRow {
  provider: string;
  label: string;
  remainingPct?: number | null;
  resetsIn?: string | null;
  available: boolean;
  note?: string | null;
}

export interface RegisteredProject {
  project_id: string;
  name: string;
  repo_path: string;
  default_branch: string;
  symbol_count: number;
}

export interface ExperimentMetricRow {
  metric: string;
  control: string;
  treatment: string;
  delta: string;
  improved?: boolean;
}

export interface EvalExperiment {
  experiment_id: string;
  name: string;
  eval_type: string;
  arm_a_label: string;
  arm_b_label: string;
  config_a?: Record<string, unknown>;
  config_b?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  verdict: string;
  status: string;
  created_at: string;
  hypothesis?: string;
  improves?: string;
  dataset?: {
    name: string;
    sampleSize: number;
    description: string;
  };
  metricRows?: ExperimentMetricRow[];
  justification?: string;
}

export interface LabOverview {
  experiments: EvalExperiment[];
  snapshots: Array<{
    snapshot_id: string;
    run_id: string;
    project: string;
    base_commit_sha: string;
    goal_spec: string;
    outcome: string;
    risk_label?: string | null;
    golden: boolean;
  }>;
  failureTaxonomy: Record<string, number>;
  riskLabelsCollected: number;
  riskLabelTarget: number;
}

export interface LedgerEntry {
  id: number;
  project: string;
  scope: string;
  title: string;
  rationale: string;
  status: string;
}

export interface EditorDescriptor {
  id: string;
  label: string;
  command: string;
  available: boolean;
  kind: string;
}

export interface EditorLaunchReply {
  ok: boolean;
  editorId: string;
  label: string;
  worktreePath: string;
  pid?: number | null;
  error?: string | null;
}

export interface RexHandoffReply {
  run_id: string;
  session_id?: string | null;
  writer_owner: string;
  rex_session_id: string;
  rex_label: string;
  resume_command: string[];
}

export interface FileLeaseRow {
  lease_id: number;
  project: string;
  run_id: string;
  owner: string;
  mode: string;
  files: string[];
}

export interface FleetSnapshot {
  briefing: MorningBriefing;
  goals: GoalRow[];
  runs: RunRow[];
  codeHealth: CodeHealthReport;
  ledger: { accepted: LedgerEntry[]; proposed: LedgerEntry[] };
  chiefMessages: ChiefMessage[];
  metrics: LiveOperationsMetrics;
  quotas: SeatQuotaRow[];
  editors: EditorDescriptor[];
  projects: RegisteredProject[];
  leases: FileLeaseRow[];
  lab: LabOverview;
}
