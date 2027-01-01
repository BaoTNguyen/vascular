import {
  getSampleCardThread,
  getSampleRunDetail,
  isDemoMode,
  isSampleRun,
  withSampleDataIfEmpty,
} from './demo';
import type {
  AdrHistoryItem,
  CardThreadMessage,
  ChiefModelState,
  DecisionCardItem,
  PutOffChoice,
  FleetSnapshot,
  GoalRow,
  QueuedTurn,
  RexHandoffReply,
  RoutingOverrideItem,
  RoutingOverrideScope,
  RunDetail,
  RunDiffReply,
  RunTraceReply,
  SelfUpdateResult,
  SelfUpdateStatus,
  StandingDirectionItem,
  TaskGraphReply,
} from './types';

async function getJson<T>(path: string, timeoutMs = 4000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(path, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`${res.status} ${res.statusText}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function getOptional<T>(path: string, fallback: T): Promise<T> {
  try {
    return await getJson<T>(path, 2500);
  } catch {
    return fallback;
  }
}

async function getTracked<T>(
  path: string,
  fallback: T,
  tracker: { ok: number; fail: number; lastError: string | null }
): Promise<T> {
  try {
    const res = await getJson<T>(path, 2500);
    tracker.ok += 1;
    return res;
  } catch (err) {
    tracker.fail += 1;
    tracker.lastError = err instanceof Error ? err.message : String(err);
    return fallback;
  }
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function deleteJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { method: 'DELETE' });
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}: ${await res.text()}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : { ok: true }) as T;
}

export async function fetchSnapshot(project: string): Promise<FleetSnapshot> {
  const effectiveProject = project || 'all';
  const projectQuery = project && project !== 'all' ? `?project=${encodeURIComponent(project)}` : '';
  const tracker = { ok: 0, fail: 0, lastError: null as string | null };

  const [
    briefing,
    goalsWrap,
    runsWrap,
    codeHealth,
    ledger,
    chiefWrap,
    metrics,
    quotasWrap,
    projectsWrap,
    leasesWrap,
    lab,
    cardsWrap,
    adrWrap,
    prefsWrap,
    taskGraph,
    mergeQueue,
  ] = await Promise.all([
    getTracked<FleetSnapshot['briefing']>(`/api/briefing?project=${encodeURIComponent(effectiveProject)}`, {
      generatedAt: '',
      counts: {
        active: 0,
        completed: 0,
        failed: 0,
        stalled: 0,
        awaitingApproval: 0,
        proposedLedgerRules: 0,
      },
      needsAttention: [],
      seats: [],
    }, tracker),
    getTracked<{ goals: GoalRow[] }>('/api/goals', { goals: [] }, tracker),
    getTracked<{ runs: FleetSnapshot['runs'] }>('/api/runs', { runs: [] }, tracker),
    getTracked<FleetSnapshot['codeHealth']>(`/api/code-health/${encodeURIComponent(effectiveProject)}`, {
      project: effectiveProject,
      snapshotCount: 0,
      points: [],
      topWorstFunctions: [],
      driftBadge: { level: 'ok', nonBlocking: true, reasons: [] },
    }, tracker),
    getTracked<FleetSnapshot['ledger']>(`/api/ledger?project=${encodeURIComponent(effectiveProject)}`, {
      accepted: [],
      proposed: [],
    }, tracker),
    // Chief of Staff is one central global conversation across the factory.
    getTracked<{ thread_id?: string; messages: FleetSnapshot['chiefMessages'] }>(
      '/api/chief/messages?project=vascular',
      { messages: [] },
      tracker
    ),
    getTracked<FleetSnapshot['metrics']>(`/api/metrics?project=${encodeURIComponent(project)}`, {
      project,
      generatedAt: '',
      tokenEquivalentCostUsd: 0,
      realApiSpendUsd: 0,
      hasRealApiSpend: false,
      totalTokens: 0,
      localFreeTokens: 0,
      localFreeSharePct: 0,
      totalRuns: 0,
      completedRuns: 0,
      failedRuns: 0,
      runSuccessRatePct: 0,
      wastedTokenPct: 0,
      modelBreakdown: [],
      codeQuality: { headline: '', goodCount: 0, warnCount: 0, badCount: 0, rows: [] },
    }, tracker),
    getTracked<{ quotas: FleetSnapshot['quotas'] }>('/api/quotas', { quotas: [] }, tracker),
    getTracked<{ projects: FleetSnapshot['projects'] }>('/api/projects', { projects: [] }, tracker),
    getTracked<{ leases: FleetSnapshot['leases'] }>('/api/leases', { leases: [] }, tracker),
    getTracked<FleetSnapshot['lab']>(`/api/lab/overview?project=${encodeURIComponent(project)}`, {
      experiments: [],
      snapshots: [],
      failureTaxonomy: {},
      riskLabelsCollected: 0,
      riskLabelTarget: 50,
    }, tracker),
    // Always fetch all cards so the Top-Bar Project Focus Pill can show "N waiting elsewhere"
    getTracked<{ cards: ServerCard[] }>('/api/cards', { cards: [] }, tracker),
    getTracked<{ decisions: ServerDecision[]; directions: StandingDirectionItem[] }>(
      `/api/adr-history${projectQuery}`,
      { decisions: [], directions: [] },
      tracker
    ),
    getTracked<{ overrides: RoutingOverrideItem[]; directions: StandingDirectionItem[] }>(
      `/api/preferences${projectQuery}`,
      { overrides: [], directions: [] },
      tracker
    ),
    getTracked<TaskGraphReply>(`/api/tasks/graph${projectQuery}`, {
      tasks: [],
      links: [],
      readyIds: [],
    }, tracker),
    getTracked<NonNullable<FleetSnapshot['mergeQueue']>>(
      `/api/merge-queue?project=${encodeURIComponent(effectiveProject)}`,
      { entries: [], paused: false, reason: null },
      tracker
    ),
  ]);

  // If the backend is completely unreachable outside demo mode, throw so the store
  // preserves the last-known snapshot and surfaces a trustworthy disconnected state
  // instead of silently displaying zeros.
  if (!isDemoMode() && tracker.ok === 0) {
    throw new Error(tracker.lastError || 'Plexus backend unreachable');
  }

  const mergedDirections =
    prefsWrap.directions?.length > 0 ? prefsWrap.directions : (adrWrap.directions ?? []);

  return withSampleDataIfEmpty({
    briefing,
    goals: goalsWrap.goals ?? [],
    runs: runsWrap.runs ?? [],
    codeHealth,
    ledger,
    chiefMessages: chiefWrap.messages ?? [],
    chiefThreadId: chiefWrap.thread_id ?? 'default',
    metrics,
    quotas: quotasWrap.quotas ?? [],
    projects: projectsWrap.projects ?? [],
    leases: leasesWrap.leases ?? [],
    lab,
    cards: (cardsWrap.cards ?? []).map(fromServerCard),
    adrHistory: fromServerDecisions(adrWrap.decisions ?? []),
    standingDirections: mergedDirections,
    routingOverrides: prefsWrap.overrides ?? [],
    taskGraph,
    mergeQueue,
  });
}

/** A card as Plexus stores it (`DecoratedCard` in plexus/src/cards.ts). */
interface ServerCard {
  card_id: string;
  project: string;
  presentation: DecisionCardItem['kind'];
  status: 'open' | 'resolved' | 'put_off' | 'withdrawn';
  title: string;
  body_html: string;
  displayActions: { id: string; label: string; default?: boolean; declines?: boolean; description?: string }[];
  offer_id: string;
  put_off_json: { kind: 'date' | 'close' | 'word'; value?: string } | null;
  what_changed: string | null;
  task_id: string | null;
  created_at: string;
  updated_at: string;
}

export function fromServerCard(c: ServerCard): DecisionCardItem {
  const off = c.put_off_json;
  return {
    card_id: c.card_id,
    project: c.project,
    kind: c.presentation,
    status: c.status === 'withdrawn' ? 'resolved' : c.status,
    title: c.title,
    body_html: c.body_html,
    what_changed: c.what_changed,
    created_at: c.created_at,
    updated_at: c.updated_at,
    related_task_id: c.task_id,
    put_off_until: !off
      ? null
      : off.kind === 'date'
        ? `until ${new Date(off.value ?? '').toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
        : off.kind === 'close'
          ? `until ${off.value} finishes`
          : 'until you bring it back',
    actions: c.displayActions.map((a) => ({
      id: a.id,
      label: a.label,
      kind: a.declines ? 'decline' : a.default ? 'default' : 'secondary',
      offer_id: c.offer_id,
      description: a.description,
    })),
  };
}

interface ServerDecision {
  kind: 'card_decision' | 'standing_direction';
  id: string;
  project: string | null;
  title: string;
  summary: string;
  decidedAt: string;
  card?: { resolution_json: { actionLabel?: string; declined?: boolean } | null };
}

function fromServerDecisions(rows: ServerDecision[]): AdrHistoryItem[] {
  return rows
    .filter((r) => r.kind === 'card_decision')
    .map((r) => ({
      id: r.id,
      card_id: r.id,
      project: r.project ?? '',
      title: r.title,
      chosen_option: r.card?.resolution_json?.actionLabel ?? 'Settled in discussion',
      rationale: r.summary,
      decided_at: r.decidedAt,
      status: r.card?.resolution_json?.declined ? 'declined' : 'accepted',
      tags: [],
    }));
}

export async function fetchCardDetail(cardId: string): Promise<{ messages: CardThreadMessage[] }> {
  if (isDemoMode()) return getSampleCardThread(cardId);
  const res = await getJson<{
    messages: { id: number; author: 'manager' | 'chief' | 'worker' | 'host'; body: string; interim: boolean; created_at: string }[];
  }>(`/api/cards/${encodeURIComponent(cardId)}`);
  return {
    messages: res.messages.map((m) => ({
      id: String(m.id),
      card_id: cardId,
      role: m.author === 'manager' ? 'user' : 'assistant',
      body: m.body,
      interim: m.interim,
      created_at: m.created_at,
    })),
  };
}

export async function fetchRunDetail(
  runId: string
): Promise<{ detail: RunDetail; queue: QueuedTurn[]; diff: RunDiffReply; trace: RunTraceReply }> {
  if (isSampleRun(runId)) {
    return getSampleRunDetail(runId);
  }
  const [detail, queueWrap, diff, trace] = await Promise.all([
    getJson<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`),
    getJson<{ items: QueuedTurn[] }>(`/api/runs/${encodeURIComponent(runId)}/queue`),
    getOptional<RunDiffReply>(`/api/runs/${encodeURIComponent(runId)}/diff`, {
      run_id: runId,
      worktree: '',
      files: [],
    }),
    getOptional<RunTraceReply>(`/api/runs/${encodeURIComponent(runId)}/trace`, {
      run_id: runId,
      totalDurationUs: 0,
      spans: [],
    }),
  ]);
  return { detail, queue: queueWrap.items ?? [], diff, trace };
}

export const api = {
  getSecretRefs: () =>
    getOptional<{
      providers: Array<{
        provider: string;
        secret_ref: string | null;
        mode: 'subscription' | 'secret_ref';
        updated_at: string | null;
      }>;
    }>('/api/preferences/secrets', {
      providers: [
        { provider: 'claude', secret_ref: null, mode: 'subscription', updated_at: null },
        { provider: 'codex', secret_ref: null, mode: 'subscription', updated_at: null },
        { provider: 'gemini', secret_ref: null, mode: 'subscription', updated_at: null },
      ],
    }),
  setSecretRef: async (provider: string, secret_ref: string) => {
    const res = await fetch('/api/preferences/secrets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, secret_ref }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data as { ok: boolean; provider: string; secret_ref: string | null; mode: 'subscription' | 'secret_ref' };
  },
  storeKeyringSecret: async (provider: string, value: string, namespace = 'vascular') => {
    const res = await fetch('/api/preferences/secrets/keyring', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, namespace, name: provider, value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data as { ok: boolean; provider: string; secret_ref: string; mode: 'secret_ref' };
  },
  sendChiefMessage: (project: string, message: string) =>
    postJson<{
      accepted?: boolean;
      steered?: boolean;
      message?: { id: number; thread_id: string; role: 'user' | 'chief' | 'system'; content: string };
      inbox_id?: number | null;
    }>('/api/chief/message', { project, message }),
  interruptChief: (project: string, reason = 'Interrupted by operator') =>
    postJson<{ ok: boolean; interrupted: boolean }>('/api/chief/interrupt', { project, reason }),
  retryChief: (project: string) => postJson<{ ok: boolean }>('/api/chief/retry', { project }),
  getChiefSchedules: () =>
    getOptional<{
      schedules: Array<{
        schedule_id: string;
        name: string;
        prompt: string;
        cadence_json: { kind?: string; minutes?: number; at?: string };
        status: 'draft' | 'active' | 'paused';
        created_by: string;
        next_run_at: string | null;
        last_run_at: string | null;
      }>;
    }>('/api/chief/schedules', { schedules: [] }),
  setChiefScheduleStatus: (scheduleId: string, status: 'active' | 'paused') =>
    postJson<{ ok: boolean; schedule: { schedule_id: string; status: 'active' | 'paused'; next_run_at: string | null } }>(
      `/api/chief/schedules/${encodeURIComponent(scheduleId)}/status`,
      { status }
    ),
  getChiefModels: () =>
    getOptional<ChiefModelState>('/api/chief/models', {
      activeSeatId: 'claude-high',
      activeModel: 'claude-opus-5-6',
      activeVendor: 'claude-code',
      activeScope: 'default',
      expiresAt: null,
      overrideId: null,
      models: [
        { seatId: 'claude-high', model: 'claude-opus-5-6', vendor: 'claude-code', isDefault: true, pinned: true },
        { seatId: 'codex-high', model: 'gpt-6.2-astra', vendor: 'codex', pinned: true },
        { seatId: 'local', model: 'qwen4-35b-a3b', vendor: 'local', pinned: true },
        { seatId: 'claude-primary', model: 'claude-sonnet-5-5', vendor: 'claude-code' },
        { seatId: 'codex-primary', model: 'gpt-6.2-sol', vendor: 'codex' },
      ],
    }),
  setChiefModel: (body: {
    seat_id: string;
    scope?: 'permanent' | 'until_reset' | 'until_task' | 'task';
    expires_at?: string;
    project?: string;
  }) =>
    postJson<{
      ok: boolean;
      activeSeatId: string;
      activeModel: string;
      activeVendor: string;
      activeScope: string;
      expiresAt?: string | null;
      overrideId?: number | null;
    }>('/api/chief/model', body),
  getSelfUpdateStatus: () =>
    getOptional<SelfUpdateStatus | null>('/api/self-update/status', null),
  applySelfUpdate: (body?: { target?: 'web' | 'all'; force?: boolean; restart?: boolean }) =>
    postJson<SelfUpdateResult>('/api/self-update/apply', body ?? { target: 'all' }),
  approveGoal: (goalId: string) =>
    postJson<GoalRow>(`/api/goals/${encodeURIComponent(goalId)}/approve`, {
      approved_by: 'manager',
    }),
  dispatchGoal: (goalId: string) =>
    postJson<Record<string, unknown>>(`/api/goals/${encodeURIComponent(goalId)}/dispatch`, {}),
  dismissGoal: (goalId: string, reason?: string) =>
    postJson<GoalRow>(`/api/goals/${encodeURIComponent(goalId)}/dismiss`, { reason }),
  registerProject: (repoPath: string, name?: string, defaultBranch?: string) => {
    const body: Record<string, string> = { repo_path: repoPath.trim() };
    if (name?.trim()) body.name = name.trim();
    if (defaultBranch?.trim()) body.default_branch = defaultBranch.trim();
    return postJson('/api/projects', body);
  },
  disconnectProject: (name: string) =>
    deleteJson<{ ok: boolean; name: string }>(`/api/projects/${encodeURIComponent(name)}`),
  pauseMergeQueue: (project: string, paused: boolean, reason?: string) =>
    postJson<{ ok: boolean; project: string; paused: boolean }>('/api/merge-queue/pause', {
      project,
      paused,
      reason,
    }),
  evictMergeQueueEntry: (entryId: string, reason?: string) =>
    postJson<{ ok: boolean }>(`/api/merge-queue/${encodeURIComponent(entryId)}/evict`, { reason }),
  forceSerialMergeQueueEntry: (entryId: string) =>
    postJson<{ ok: boolean }>(`/api/merge-queue/${encodeURIComponent(entryId)}/force-serial`, {}),
  promoteProject: (project: string) =>
    postJson<{ ok: boolean; result: { status: string; reason?: string } }>(
      `/api/projects/${encodeURIComponent(project)}/promote`,
      {}
    ),
  steerRun: (runId: string, message: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/steer`, { message }),
  enqueueTurn: (runId: string, message: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/queue`, { message }),
  resumeQueue: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/queue/resume`, {}),
  drainQueue: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/queue/drain`, {}),
  forkRun: (runId: string, message?: string) =>
    postJson(
      `/api/runs/${encodeURIComponent(runId)}/fork`,
      message?.trim() ? { message: message.trim() } : {}
    ),
  reflectRun: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/reflect`, {}),
  stopRun: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/stop`, { reason: 'stopped from web cockpit' }),
  openTaskTerminal: (runId: string, withContextPane = true) =>
    postJson<RexHandoffReply>(`/api/runs/${encodeURIComponent(runId)}/terminal/open`, {
      with_context_pane: withContextPane,
    }),
  closeTaskTerminal: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/terminal/close`, {}),
  handoffToRex: (runId: string) =>
    postJson<RexHandoffReply>(`/api/runs/${encodeURIComponent(runId)}/terminal/open`, {
      with_context_pane: true,
    }),
  returnFromRex: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/terminal/close`, {}),
  setSnapshotGolden: (snapshotId: string, golden: boolean) =>
    postJson(`/api/lab/snapshots/${encodeURIComponent(snapshotId)}/golden`, { golden }),
  decideLedger: (id: number, accept: boolean) =>
    postJson(`/api/ledger/${id}/${accept ? 'accept' : 'reject'}`, {}),
  bringBackCard: (cardId: string) => postJson(`/api/cards/${encodeURIComponent(cardId)}/bring-back`, {}),
  actOnCard: (
    cardId: string,
    body: {
      action_id?: string;
      offer_id?: string;
      reply_text?: string;
      form_answers?: Record<string, unknown>;
      put_off_until?: PutOffChoice['until'];
    }
  ) => postJson(`/api/cards/${encodeURIComponent(cardId)}/act`, body),
  replyToCard: (cardId: string, body: string) =>
    postJson(`/api/cards/${encodeURIComponent(cardId)}/reply`, { body }),
  getAdrHistory: (project?: string) =>
    getOptional<{ decisions: AdrHistoryItem[]; directions: StandingDirectionItem[] }>(
      project && project !== 'all'
        ? `/api/adr-history?project=${encodeURIComponent(project)}`
        : '/api/adr-history',
      { decisions: [], directions: [] }
    ),
  getPreferences: (project?: string) =>
    getOptional<{ overrides: RoutingOverrideItem[]; directions: StandingDirectionItem[] }>(
      project && project !== 'all'
        ? `/api/preferences?project=${encodeURIComponent(project)}`
        : '/api/preferences',
      { overrides: [], directions: [] }
    ),
  createOverride: (body: {
    scope: RoutingOverrideScope;
    project?: string | null;
    task_id?: string | null;
    role_or_tier: string;
    seat_id: string;
    reason?: string;
    expires_at?: string;
    until_task_id?: string;
  }) => postJson<RoutingOverrideItem>('/api/preferences/override', body),
  deleteOverride: (id: string) =>
    deleteJson<{ ok: boolean }>(`/api/preferences/override/${encodeURIComponent(id)}`),
  createDirection: (body: {
    scope: 'global' | 'project' | 'task';
    project?: string | null;
    title: string;
    body: string;
    until_task_id?: string;
    supersedes_id?: string;
  }) => postJson<StandingDirectionItem>('/api/preferences/direction', body),
  getTaskGraph: (project?: string) =>
    getOptional<TaskGraphReply>(
      project && project !== 'all'
        ? `/api/tasks/graph?project=${encodeURIComponent(project)}`
        : '/api/tasks/graph',
      { tasks: [], links: [], readyIds: [] }
    ),
};

export function subscribeEvents(
  onEvent: () => void,
  onStatus: (connected: boolean) => void,
  onChiefEvent?: (event: string, payload: Record<string, unknown>) => void,
): () => void {
  const es = new EventSource('/api/events');
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleRefresh = () => {
    if (timer) return;
    // Coalesce bursty SSE events to ~6-7 Hz max so UI stays calm and low-CPU
    timer = setTimeout(() => {
      timer = null;
      onEvent();
    }, 150);
  };

  let openedOnce = false;
  es.onopen = () => {
    onStatus(true);
    if (openedOnce) scheduleRefresh();
    openedOnce = true;
  };
  es.onerror = () => onStatus(false);
  es.onmessage = scheduleRefresh;
  for (const ev of [
    'vascular_pulse_events',
    'run.updated',
    'goal.created',
    'goal.approved',
    'goal.running',
    'goal.completed',
    'goal.failed',
    'goal.dismissed',
    'goal.updated',
    'chief.message',
    'chief.reply',
    'metrics.updated',
    'ledger.updated',
    'card.updated',
    'preferences.updated',
    'adr.updated',
    'self_update.reloaded',
    'self_update.failed',
  ]) {
    es.addEventListener(ev, scheduleRefresh);
  }

  for (const chiefEv of [
    'chief.turn_started',
    'chief.text_delta',
    'chief.tool_call',
    'chief.tool_result',
    'chief.turn_closed',
    'chief.steered',
    'chief.paused',
    'chief.resumed',
    'chief.guard_tripped',
    'chief.compacted',
  ]) {
    es.addEventListener(chiefEv, (e: MessageEvent) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(String(e.data ?? '{}')) as Record<string, unknown>;
      } catch {
        payload = {};
      }
      onChiefEvent?.(chiefEv, payload);
      if (chiefEv === 'chief.turn_closed' || chiefEv === 'chief.paused' || chiefEv === 'chief.resumed') {
        scheduleRefresh();
      }
    });
  }

  return () => {
    if (timer) clearTimeout(timer);
    es.close();
  };
}
