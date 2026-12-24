import { getSampleRunDetail, isSampleRun, withSampleDataIfEmpty } from './demo';
import type {
  EditorLaunchReply,
  FleetSnapshot,
  GoalRow,
  QueuedTurn,
  RexHandoffReply,
  RunDetail,
  RunDiffReply,
  RunTraceReply,
} from './types';

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function getOptional<T>(path: string, fallback: T): Promise<T> {
  try {
    return await getJson<T>(path);
  } catch {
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

export async function fetchSnapshot(project: string): Promise<FleetSnapshot> {
  const healthProj = project === 'all' ? 'vascular' : project;

  const [briefing, goalsWrap, runsWrap, codeHealth, ledger, chiefWrap] = await Promise.all([
    getJson<FleetSnapshot['briefing']>(`/api/briefing?project=${encodeURIComponent(healthProj)}`),
    getJson<{ goals: GoalRow[] }>('/api/goals'),
    getJson<{ runs: FleetSnapshot['runs'] }>('/api/runs'),
    getJson<FleetSnapshot['codeHealth']>(`/api/code-health/${encodeURIComponent(healthProj)}`),
    getJson<FleetSnapshot['ledger']>(`/api/ledger?project=${encodeURIComponent(healthProj)}`),
    getJson<{ messages: FleetSnapshot['chiefMessages'] }>('/api/chief/messages?thread_id=default'),
  ]);

  const [metrics, quotasWrap, editorsWrap, projectsWrap, leasesWrap, lab] = await Promise.all([
    getOptional<FleetSnapshot['metrics']>(`/api/metrics?project=${encodeURIComponent(project)}`, {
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
    }),
    getOptional<{ quotas: FleetSnapshot['quotas'] }>('/api/quotas', { quotas: [] }),
    getOptional<{ editors: FleetSnapshot['editors'] }>('/api/editors', { editors: [] }),
    getOptional<{ projects: FleetSnapshot['projects'] }>('/api/projects', { projects: [] }),
    getOptional<{ leases: FleetSnapshot['leases'] }>('/api/leases', { leases: [] }),
    getOptional<FleetSnapshot['lab']>(`/api/lab/overview?project=${encodeURIComponent(project)}`, {
      experiments: [],
      snapshots: [],
      failureTaxonomy: {},
      riskLabelsCollected: 0,
      riskLabelTarget: 50,
    }),
  ]);

  return withSampleDataIfEmpty({
    briefing,
    goals: goalsWrap.goals ?? [],
    runs: runsWrap.runs ?? [],
    codeHealth,
    ledger,
    chiefMessages: chiefWrap.messages ?? [],
    metrics,
    quotas: quotasWrap.quotas ?? [],
    editors: editorsWrap.editors ?? [],
    projects: projectsWrap.projects ?? [],
    leases: leasesWrap.leases ?? [],
    lab,
  });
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
  sendChiefMessage: (project: string, message: string) =>
    postJson('/api/chief/message', { project, message, thread_id: 'default' }),
  approveGoal: (goalId: string) =>
    postJson<GoalRow>(`/api/goals/${encodeURIComponent(goalId)}/approve`, {
      approved_by: 'manager',
    }),
  registerProject: (repoPath: string, name?: string) => {
    const body: Record<string, string> = { repo_path: repoPath.trim() };
    if (name?.trim()) body.name = name.trim();
    return postJson('/api/projects', body);
  },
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
  openInEditor: (runId: string, editorId: string, targetFile?: string) => {
    const body: Record<string, string> = { editor_id: editorId };
    if (targetFile) body.target_file = targetFile;
    return postJson<EditorLaunchReply>(`/api/runs/${encodeURIComponent(runId)}/editor/open`, body);
  },
  returnFromEditor: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/editor/return`, {}),
  handoffToRex: (runId: string) =>
    postJson<RexHandoffReply>(`/api/runs/${encodeURIComponent(runId)}/handoff`, {}),
  returnFromRex: (runId: string) =>
    postJson(`/api/runs/${encodeURIComponent(runId)}/rex/return`, {}),
  setSnapshotGolden: (snapshotId: string, golden: boolean) =>
    postJson(`/api/lab/snapshots/${encodeURIComponent(snapshotId)}/golden`, { golden }),
  decideLedger: (id: number, accept: boolean) =>
    postJson(`/api/ledger/${id}/${accept ? 'accept' : 'reject'}`, {}),
};

export function subscribeEvents(onEvent: () => void, onStatus: (connected: boolean) => void): () => void {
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

  es.onopen = () => onStatus(true);
  es.onerror = () => onStatus(false);
  es.onmessage = scheduleRefresh;
  for (const ev of ['run.updated', 'goal.updated', 'chief.message', 'metrics.updated', 'ledger.updated']) {
    es.addEventListener(ev, scheduleRefresh);
  }

  return () => {
    if (timer) clearTimeout(timer);
    es.close();
  };
}
