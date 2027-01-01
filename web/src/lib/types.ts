export type ViewTab = 'chief' | 'ops' | 'lab' | 'task' | 'ledger';
export type ThemeMode = 'day' | 'night';

export type DecisionCardKind = 'decision' | 'note' | 'attention';
export type RoutingOverrideScope =
  | 'per_task'
  | 'until_quota_reset'
  | 'until_task_ships'
  | 'permanent';

export interface DecisionCardAction {
  id: string;
  label: string;
  kind?: 'default' | 'secondary' | 'decline';
  offer_id?: string;
  description?: string;
}

export interface PlanPartItem {
  id: string;
  label: string;
  status: 'passed' | 'running' | 'pending' | 'blocked' | 'failed';
  detail?: string;
}

export interface DecisionCardItem {
  card_id: string;
  project: string;
  kind: DecisionCardKind;
  status: 'open' | 'resolved' | 'declined' | 'put_off';
  title: string;
  summary?: string;
  gate_label?: string;
  created_at: string;
  updated_at?: string;
  put_off_until?: string | null;
  /** The author's one line on the latest revision. */
  what_changed?: string | null;
  body_html?: string;
  use_live_frame?: boolean;
  actions: DecisionCardAction[];
  plan_parts?: PlanPartItem[];
  human_steps?: Array<{ action: string; whyOnlyYou?: string }>;
  after_approval_starts?: string[];
  chosen_action_id?: string | null;
  chosen_label?: string | null;
  rationale?: string | null;
  related_task_id?: string | null;
  message_count?: number;
}

export interface PutOffChoice {
  label: string;
  until: { kind: 'date' | 'word'; value?: string };
}

export interface CardThreadMessage {
  id: string;
  card_id: string;
  role: 'user' | 'assistant' | 'system';
  body: string;
  interim?: boolean;
  created_at: string;
}

export interface AdrHistoryItem {
  id: string;
  card_id?: string;
  project: string;
  title: string;
  chosen_option: string;
  rationale: string;
  decided_at: string;
  status: 'accepted' | 'declined' | 'superseded';
  tags?: string[];
}

export interface StandingDirectionItem {
  id: string;
  scope: 'global' | 'project' | 'task';
  project?: string | null;
  title: string;
  body: string;
  until_task_id?: string | null;
  until_label?: string | null;
  supersedes_id?: string | null;
  created_at: string;
  active: boolean;
}

export interface RoutingOverrideItem {
  id: string;
  scope: RoutingOverrideScope;
  project?: string | null;
  task_id?: string | null;
  role_or_tier: string;
  seat_id: string;
  reason?: string | null;
  expires_at?: string | null;
  until_task_id?: string | null;
  created_at: string;
}

export interface DagTaskItem {
  id: string;
  project: string;
  title: string;
  status: string;
  role?: string | null;
  seat_id?: string | null;
}

export interface DagLinkItem {
  from: string;
  to: string;
  kind?: string;
}

export interface TaskGraphReply {
  tasks: DagTaskItem[];
  links: DagLinkItem[];
  readyIds: string[];
}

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

export interface UnifiedAttentionItem {
  createdAt?: string;
  id: string;
  source: 'card' | 'goal' | 'run';
  project: string;
  title: string;
  subtitle: string;
  priority: 'blocking' | 'decision' | 'informational';
  badge: string;
  badgeTone: 'err' | 'warn' | 'accent' | 'rex' | 'neutral';
  cardId?: string;
  goalId?: string;
  runId?: string;
  costUsd?: number;
}

export interface UnifiedRunningItem {
  id: string;
  source: 'run' | 'goal';
  project: string;
  title: string;
  subtitle: string;
  runId?: string;
  goalId?: string;
  costUsd?: number;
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
  created_at?: string;
  updated_at?: string;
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
  last_error?: string | null;
}

export interface RunRow {
  created_at?: string;
  started_at?: string;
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

export interface ChiefModelOption {
  seatId: string;
  model: string;
  vendor: string;
  endpoint?: string | null;
  isDefault?: boolean;
  pinned?: boolean;
}

export interface ChiefModelState {
  activeSeatId: string;
  activeModel: string;
  activeVendor: string;
  activeScope: string;
  expiresAt?: string | null;
  overrideId?: number | null;
  models: ChiefModelOption[];
}

export interface SelfUpdateResult {
  status: 'ok' | 'rolled_back' | 'failed' | 'noop';
  fromSha: string;
  toSha: string;
  rebuiltWeb: boolean;
  restartedPlexus: boolean;
  message: string;
  at: string;
}

export interface SelfUpdateStatus {
  bootId?: string;
  webVersion?: number;
  bootSha: string;
  headSha: string;
  branch: string;
  behindCount: number;
  changedAreas: {
    web: boolean;
    plexus: boolean;
    rust: boolean;
  };
  updateAvailable: boolean;
  dirty: boolean;
  supervisorActive: boolean;
  autoReloadActive?: boolean;
  reloading: boolean;
  lastResult: SelfUpdateResult | null;
}

export interface MergeQueueEntry {
  entry_id: string;
  project: string;
  goal_id: string;
  run_id: string;
  branch: string;
  candidate_sha: string;
  base_branch: string;
  lane: string;
  status: 'queued' | 'reconciling' | 'verifying_gate0' | 'waiting_approval' | 'landed' | 'evicted' | 'paused';
  speculative_base_sha: string | null;
  reconciled_sha: string | null;
  attempt: number;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface MergeQueueSnapshot {
  entries: MergeQueueEntry[];
  paused: boolean;
  reason: string | null;
}

export interface FleetSnapshot {
  briefing: MorningBriefing;
  goals: GoalRow[];
  runs: RunRow[];
  codeHealth: CodeHealthReport;
  ledger: { accepted: LedgerEntry[]; proposed: LedgerEntry[] };
  chiefMessages: ChiefMessage[];
  /** A private project has a Chief thread of its own; the server picks it. */
  chiefThreadId?: string;
  metrics: LiveOperationsMetrics;
  quotas: SeatQuotaRow[];
  projects: RegisteredProject[];
  leases: FileLeaseRow[];
  lab: LabOverview;
  cards: DecisionCardItem[];
  adrHistory: AdrHistoryItem[];
  standingDirections: StandingDirectionItem[];
  routingOverrides: RoutingOverrideItem[];
  taskGraph: TaskGraphReply;
  mergeQueue?: MergeQueueSnapshot;
}
