import { api, fetchCardDetail, fetchRunDetail, fetchSnapshot, subscribeEvents } from './api';
import { isDemoMode } from './demo';
import { humanStatus, vendorLabel } from './vocabulary';
import type {
  AdrHistoryItem,
  CardThreadMessage,
  ChiefMessage,
  ChiefModelState,
  DecisionCardItem,
  FleetSnapshot,
  GoalRow,
  PutOffChoice,
  QueuedTurn,
  RexHandoffReply,
  RoutingOverrideItem,
  RoutingOverrideScope,
  RunDetail,
  RunDiffReply,
  RunRow,
  RunTraceReply,
  SelfUpdateStatus,
  StandingDirectionItem,
  ThemeMode,
  UnifiedAttentionItem,
  UnifiedRunningItem,
  ViewTab,
} from './types';

function scheduledTheme(): ThemeMode {
  const h = new Date().getHours();
  return h >= 6 && h < 18 ? 'day' : 'night';
}

export class CockpitStore {
  view = $state<ViewTab>('chief');
  showChief = $state<boolean>(true);
  showOps = $state<boolean>(false);
  railWidth = $state<number>(264);
  splitRatio = $state<number>(0.5);
  project = $state<string>('all');
  theme = $state<ThemeMode>(scheduledTheme());
  manualTheme = $state<boolean>(false);
  railOpen = $state<boolean>(true);
  railRunningOpen = $state<boolean>(false);
  mobileRailOpen = $state<boolean>(false);
  splitSwapped = $state<boolean>(false);
  connectRepoOpen = $state<boolean>(false);
  commandPaletteOpen = $state<boolean>(false);
  preferencesOpen = $state<boolean>(false);
  fullChatDrawerOpen = $state<boolean>(false);
  projectMenuOpen = $state<boolean>(false);

  activeCardThreadId = $state<string | null>(null);
  cardThreads = $state<Record<string, CardThreadMessage[]>>({});
  cardAwaitingReply = $state<Record<string, boolean>>({});
  localCardStatus = $state<Record<string, { status: DecisionCardItem['status']; put_off_until?: string | null }>>({});
  localAdrAdditions = $state<AdrHistoryItem[]>([]);
  localOverrideAdditions = $state<RoutingOverrideItem[]>([]);
  localOverrideDeleted = $state<Record<string, boolean>>({});
  localDirectionAdditions = $state<StandingDirectionItem[]>([]);
  localChiefMessages = $state<ChiefMessage[]>([]);
  undoneMessageIds = $state<Record<number, boolean>>({});
  dismissedChiefMsgId = $state<number>(
    typeof window !== 'undefined'
      ? Number(window.localStorage.getItem('vascular.dismissedChiefMsgId') || '0') || 0
      : 0
  );

  lastSentMessage = $state<{ id: number; content: string; expiresAt: number } | null>(null);
  undoRemainingSec = $state<number>(0);

  connected = $state<boolean>(false);
  loading = $state<boolean>(true);
  stale = $state<boolean>(false);
  lastUpdatedAt = $state<number | null>(null);
  error = $state<string | null>(null);
  toast = $state<string | null>(null);

  snapshot = $state<FleetSnapshot | null>(null);
  chiefModelState = $state<ChiefModelState>({
    activeSeatId: 'claude-high',
    activeModel: 'claude-opus-5-6',
    activeVendor: 'claude-code',
    activeScope: 'default',
    expiresAt: null,
    overrideId: null,
    models: [
      { seatId: 'claude-high', model: 'claude-opus-5-6', vendor: 'claude-code', isDefault: true, pinned: true },
      { seatId: 'codex-high', model: 'gpt-6.3-astra', vendor: 'codex', pinned: true },
      { seatId: 'local', model: 'qwen4-35b-a3b', vendor: 'local', pinned: true },
      { seatId: 'claude-primary', model: 'claude-sonnet-5-5', vendor: 'claude-code' },
      { seatId: 'codex-primary', model: 'gpt-6.2-sol', vendor: 'codex' },
    ],
  });
  chiefModelMenuOpen = $state<boolean>(false);
  chiefStreaming = $state<boolean>(false);
  chiefStreamText = $state<string>('');
  chiefStreamModel = $state<string | null>(null);
  chiefActiveTools = $state<Array<{ callId: string; name: string; ok?: boolean }>>([]);
  chiefPausedReason = $state<string | null>(null);
  selfUpdate = $state<SelfUpdateStatus | null>(null);
  applyingUpdate = $state<boolean>(false);
  private knownBootId: string | null = null;
  private knownWebVersion: number | null = null;
  private pendingAutoReload = false;
  private lastRollbackAt: string | null = null;

  selectedRunId = $state<string | null>(null);
  taskSubTab = $state<'overview' | 'changes' | 'activity'>('overview');
  selectedExperimentId = $state<string | null>(null);
  viewHistory = $state<ViewTab[]>([]);
  previousView = $state<ViewTab>('chief');
  runDetail = $state<RunDetail | null>(null);
  runQueue = $state<QueuedTurn[]>([]);
  runDiff = $state<RunDiffReply | null>(null);
  runTrace = $state<RunTraceReply | null>(null);
  rexHandoff = $state<RexHandoffReply | null>(null);

  private unsubscribeSse: (() => void) | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private selfUpdateTimer: ReturnType<typeof setInterval> | null = null;
  private undoTimer: ReturnType<typeof setInterval> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshSeq = 0;
  private loadRunSeq = 0;

  allCards = $derived.by(() => {
    const base = this.snapshot?.cards ?? [];
    return base.map((card) => {
      const override = this.localCardStatus[card.card_id];
      if (!override) return card;
      return {
        ...card,
        status: override.status,
        put_off_until: override.put_off_until ?? card.put_off_until,
      };
    });
  });

  openCards = $derived.by(() => {
    const open = this.allCards.filter((c) => c.status === 'open');
    if (this.project === 'all') return open;
    return open.filter((c) => c.project === this.project);
  });

  putOffCards = $derived.by(() =>
    this.allCards.filter((c) => c.status === 'put_off' && (this.project === 'all' || c.project === this.project))
  );

  availableProjects = $derived.by(() => {
    const base = this.snapshot?.projects ?? [];
    const seen = new Set(base.map((p) => p.name));
    const extras = [
      ...this.allCards.map((c) => c.project),
      ...(this.snapshot?.goals ?? []).map((g) => g.project),
    ]
      .filter((name) => {
        if (!name || seen.has(name)) return false;
        seen.add(name);
        return true;
      })
      .map((name) => ({
        project_id: `card_proj_${name}`,
        name,
        repo_path: '',
        default_branch: 'main',
        symbol_count: 0,
      }));
    return [...base, ...extras];
  });

  waitingElsewhereCount = $derived.by(() => {
    if (this.project === 'all') return 0;
    const otherCards = this.allCards.filter((c) => c.status === 'open' && c.project !== this.project).length;
    const otherGoals = (this.snapshot?.goals ?? []).filter(
      (g) => g.status === 'awaiting_approval' && g.project !== this.project
    ).length;
    return otherCards + otherGoals;
  });

  chiefMessages = $derived.by(() => {
    const base = this.snapshot?.chiefMessages ?? [];
    const seen = new Set(base.map((m) => m.id));
    const extras = this.localChiefMessages.filter((m) => !seen.has(m.id));
    return [...base, ...extras].filter((m) => !this.undoneMessageIds[m.id]);
  });

  latestUnreadChiefReply = $derived.by<ChiefMessage | null>(() => {
    const msgs = this.chiefMessages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== 'user' && m.content.trim()) {
        return m.id > this.dismissedChiefMsgId ? m : null;
      }
    }
    return null;
  });

  dismissChiefReply(id: number) {
    this.dismissedChiefMsgId = Math.max(this.dismissedChiefMsgId, id);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('vascular.dismissedChiefMsgId', String(this.dismissedChiefMsgId));
      } catch {
        // Ignore storage errors in restricted contexts.
      }
    }
  }

  filteredAdrHistory = $derived.by(() => {
    const merged = [...this.localAdrAdditions, ...(this.snapshot?.adrHistory ?? [])];
    if (this.project === 'all') return merged;
    return merged.filter((item) => item.project === this.project);
  });

  filteredDirections = $derived.by(() => {
    const merged = [...this.localDirectionAdditions, ...(this.snapshot?.standingDirections ?? [])].filter(
      (d) => d.active
    );
    if (this.project === 'all') return merged;
    return merged.filter((d) => d.scope === 'global' || !d.project || d.project === this.project);
  });

  filteredOverrides = $derived.by(() => {
    const merged = [...this.localOverrideAdditions, ...(this.snapshot?.routingOverrides ?? [])].filter(
      (o) => !this.localOverrideDeleted[o.id]
    );
    if (this.project === 'all') return merged;
    return merged.filter((o) => !o.project || o.project === this.project);
  });

  needsYouGoals = $derived.by(() => {
    const goals = (this.snapshot?.goals ?? []).filter((g) => g.status === 'awaiting_approval');
    if (this.project === 'all') return goals;
    return goals.filter((g) => g.project === this.project);
  });

  failedGoals = $derived.by(() => {
    const goals = (this.snapshot?.goals ?? []).filter((g) => g.status === 'failed');
    if (this.project === 'all') return goals;
    return goals.filter((g) => g.project === this.project);
  });

  runningGoals = $derived.by(() => {
    const goals = (this.snapshot?.goals ?? []).filter(
      (g) => g.status === 'running' || g.status === 'approved'
    );
    if (this.project === 'all') return goals;
    return goals.filter((g) => g.project === this.project);
  });

  filteredRuns = $derived.by(() => {
    const runs = this.snapshot?.runs ?? [];
    if (this.project === 'all') return runs;
    return runs.filter((r) => r.project === this.project);
  });

  activeRunsCount = $derived.by(
    () => this.filteredRuns.filter((r) => r.status === 'running' || r.status === 'queued').length
  );

  completedRunsCount = $derived.by(
    () =>
      this.filteredRuns.filter(
        (r) =>
          !['failed', 'error', 'crashed', 'needs_review', 'awaiting_review', 'stalled', 'blocked', 'running', 'queued'].includes(
            r.status
          ) && !r.writer_owner?.includes('rex')
      ).length
  );

  private isSubCheckRun(run: RunRow): boolean {
    return run.run_id.startsWith('chk-') || run.role === 'checker';
  }

  private isSupersededRun(run: RunRow): boolean {
    const match = /(goal-[a-z0-9]+)/i.exec(run.run_id);
    if (!match) return false;
    const goal = (this.snapshot?.goals ?? []).find((g) => g.goal_id === match[1]);
    return goal?.status === 'completed' || goal?.status === 'dismissed' || goal?.status === 'running';
  }

  private isNeedsReviewStatus(status: string): boolean {
    return ['failed', 'error', 'crashed', 'needs_review', 'awaiting_review', 'stalled', 'blocked'].includes(
      status
    );
  }

  private goalFirstLine(goal: GoalRow): string {
    const firstLine = (goal.spec ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    return firstLine || goal.goal_id;
  }

  private extractGoalIdFromRun(run: RunRow): string | null {
    const m = /(goal-[a-z0-9]+)/i.exec(run.run_id) ?? /(goal-[a-z0-9]+)/i.exec(run.idempotency_key ?? '');
    return m ? m[1] : null;
  }

  displayRunTitle(run: RunRow): string {
    if (run.title) return run.title;
    const goalId = this.extractGoalIdFromRun(run);
    if (goalId) {
      const goal = (this.snapshot?.goals ?? []).find((g) => g.goal_id === goalId);
      if (goal) return this.goalFirstLine(goal);
    }
    if (run.idempotency_key) {
      return run.idempotency_key
        .replace(/^goal[-_]/, '')
        .replace(/[-_]+/g, ' ')
        .replace(/^\w/, (c) => c.toUpperCase());
    }
    return run.run_id.slice(0, 12);
  }

  private runDisplayTitle(run: RunRow): string {
    return this.displayRunTitle(run);
  }

  private buildRunningItems(projectFilter: string): UnifiedRunningItem[] {
    const matchesProject = (p: string) => projectFilter === 'all' || p === projectFilter;
    const items: UnifiedRunningItem[] = [];
    const coveredGoalIds = new Set<string>();

    // 1. Active worker runs (excluding Rex handoffs and sub-checkers)
    const activeRuns = (this.snapshot?.runs ?? []).filter(
      (r) =>
        matchesProject(r.project) &&
        (r.status === 'running' || r.status === 'queued') &&
        !r.writer_owner?.includes('rex') &&
        !this.isSubCheckRun(r)
    );
    for (const run of activeRuns) {
      const gid = this.extractGoalIdFromRun(run);
      if (gid) coveredGoalIds.add(gid);
      items.push({
        id: `run:${run.run_id}`,
        source: 'run',
        project: run.project,
        title: this.displayRunTitle(run),
        subtitle: this.formatSeatLabel(run.seat_id, run.model),
        runId: run.run_id,
        goalId: gid ?? undefined,
        costUsd: run.cost_usd,
      });
    }

    // 2. Running/approved goals that don't yet have an active worker run spawned
    const activeGoals = (this.snapshot?.goals ?? []).filter(
      (g) =>
        matchesProject(g.project) &&
        (g.status === 'running' || g.status === 'approved') &&
        !coveredGoalIds.has(g.goal_id)
    );
    for (const goal of activeGoals) {
      items.push({
        id: `goal:${goal.goal_id}`,
        source: 'goal',
        project: goal.project,
        title: this.goalFirstLine(goal),
        subtitle: `${goal.goal_id} · ${humanStatus(goal.status)}`,
        goalId: goal.goal_id,
      });
    }

    return items;
  }

  private buildAttentionItems(projectFilter: string): UnifiedAttentionItem[] {
    const matchesProject = (p: string) => projectFilter === 'all' || p === projectFilter;
    const items: UnifiedAttentionItem[] = [];
    const coveredRunIds = new Set<string>();
    const coveredGoalIds = new Set<string>();

    // 1. Open Decision Cards
    const cards = this.allCards.filter((c) => c.status === 'open' && matchesProject(c.project));
    for (const card of cards) {
      if (card.related_task_id) {
        coveredRunIds.add(card.related_task_id);
        const goalMatch = /(goal-[a-z0-9]+)/i.exec(card.related_task_id);
        if (goalMatch) coveredGoalIds.add(goalMatch[1]);
      }
      const isAttn = card.kind === 'attention';
      const isNote = card.kind === 'note';
      items.push({
        id: `card:${card.card_id}`,
        source: 'card',
        project: card.project,
        title: card.title,
        subtitle: card.gate_label || card.summary || (isAttn ? 'Needs your call' : 'Decision waiting'),
        priority: isAttn ? 'blocking' : isNote ? 'informational' : 'decision',
        badge: isAttn ? 'Attention' : isNote ? 'Note' : 'Decision',
        badgeTone: isAttn ? 'warn' : isNote ? 'neutral' : 'accent',
        cardId: card.card_id,
      });
    }

    // 2. Awaiting-approval & failed Goals
    const goals = (this.snapshot?.goals ?? []).filter(
      (g) => (g.status === 'awaiting_approval' || g.status === 'failed') && matchesProject(g.project)
    );
    for (const goal of goals) {
      coveredGoalIds.add(goal.goal_id);
      const failed = goal.status === 'failed';
      items.push({
        id: `goal:${goal.goal_id}`,
        source: 'goal',
        project: goal.project,
        title: this.goalFirstLine(goal),
        subtitle: failed
          ? goal.last_error || `${goal.goal_id} · ${humanStatus(goal.status)}`
          : `${goal.goal_id} · ${humanStatus(goal.status)}`,
        priority: failed ? 'blocking' : 'decision',
        badge: failed ? 'Failed' : 'Approval',
        badgeTone: failed ? 'err' : 'accent',
        goalId: goal.goal_id,
      });
    }

    // 3. Unattached Runs needing review or in Rex handoff (deduplicated against cards & goals)
    const runs = (this.snapshot?.runs ?? []).filter((r) => {
      if (!matchesProject(r.project)) return false;
      if (this.isSubCheckRun(r) || this.isSupersededRun(r)) return false;
      const rex = Boolean(r.writer_owner?.includes('rex'));
      if (!rex && !this.isNeedsReviewStatus(r.status)) return false;
      if (coveredRunIds.has(r.run_id)) return false;
      const goalMatch = /(goal-[a-z0-9]+)/i.exec(r.run_id);
      if (goalMatch && coveredGoalIds.has(goalMatch[1])) return false;
      if (r.idempotency_key && coveredGoalIds.has(r.idempotency_key)) return false;
      return true;
    });

    for (const run of runs) {
      const rex = Boolean(run.writer_owner?.includes('rex'));
      const isAttn =
        run.reviewKind === 'attention' ||
        (run.reviewKind !== 'decision' && ['failed', 'error', 'crashed', 'stalled', 'blocked'].includes(run.status));
      const modelLabel = this.formatSeatLabel(run.seat_id, run.model);
      items.push({
        id: `run:${run.run_id}`,
        source: 'run',
        project: run.project,
        title: this.runDisplayTitle(run),
        subtitle: `${modelLabel} · ${rex ? 'In Rex session' : run.reviewReason || humanStatus(run.status)}`,
        priority: rex || isAttn ? 'blocking' : 'decision',
        badge: rex ? 'Rex' : isAttn ? 'Attention' : 'Decision',
        badgeTone: rex ? 'rex' : isAttn ? 'err' : 'accent',
        runId: run.run_id,
        costUsd: run.cost_usd,
      });
    }

    const rank: Record<UnifiedAttentionItem['priority'], number> = {
      blocking: 0,
      decision: 1,
      informational: 2,
    };
    const sourceRank: Record<UnifiedAttentionItem['source'], number> = {
      card: 0,
      goal: 1,
      run: 2,
    };
    return items.sort((a, b) => {
      const rexDiff = Number(b.badgeTone === 'rex') - Number(a.badgeTone === 'rex');
      if (rexDiff !== 0) return rexDiff;
      const priDiff = rank[a.priority] - rank[b.priority];
      if (priDiff !== 0) return priDiff;
      return sourceRank[a.source] - sourceRank[b.source];
    });
  }

  attentionItems = $derived.by(() => this.buildAttentionItems(this.project));
  globalAttentionItems = $derived.by(() => this.buildAttentionItems('all'));
  globalAttentionCount = $derived.by(() => this.globalAttentionItems.length);
  globalOpenCards = $derived.by(() => this.allCards.filter((c) => c.status === 'open'));
  globalNeedsYouGoals = $derived.by(() =>
    (this.snapshot?.goals ?? []).filter((g) => g.status === 'awaiting_approval')
  );
  globalFailedGoals = $derived.by(() =>
    (this.snapshot?.goals ?? []).filter((g) => g.status === 'failed')
  );
  globalPutOffCards = $derived.by(() => this.allCards.filter((c) => c.status === 'put_off'));
  runningItems = $derived.by(() => this.buildRunningItems(this.project));
  globalRunningItems = $derived.by(() => this.buildRunningItems('all'));
  globalRunningTotal = $derived.by(() => this.globalRunningItems.length);

  constructor() {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const v = params.get('view');
      if (v === 'chief') {
        this.view = 'chief';
        this.showChief = true;
        this.showOps = false;
      } else if (v === 'ops') {
        this.view = 'ops';
        this.showChief = false;
        this.showOps = true;
      } else if (v === 'lab' || v === 'task' || v === 'ledger') {
        this.view = v;
      }
      const t = params.get('theme');
      if (t === 'day' || t === 'night') {
        this.theme = t;
        this.manualTheme = true;
      }
      if (params.get('split') === '1') {
        this.view = 'chief';
        this.showChief = true;
        this.showOps = true;
      }
      if (params.get('modal') === 'connect') {
        this.connectRepoOpen = true;
      }
    }
    this.applyTheme();
  }

  formatSeatLabel(seatId?: string | null, modelHint?: string | null): string {
    const rawSeat = (seatId ?? '').trim();
    const rawModel = (modelHint ?? '').trim();
    const catalog = this.chiefModelState.models;
    const hit =
      (rawModel ? catalog.find((m) => m.model === rawModel) : undefined) ??
      (rawSeat ? catalog.find((m) => m.seatId === rawSeat || m.model === rawSeat) : undefined);
    if (hit) {
      return `${vendorLabel(hit.vendor)} · ${hit.model}`;
    }
    const knownSeats: Record<string, [string, string]> = {
      'agy-neon': ['Antigravity', 'gemini-4-neon'],
      'agy-carbon': ['Antigravity', 'gemini-4-carbon'],
      'agy-hydrogen': ['Antigravity', 'gemini-4-hydrogen'],
      'codex-high': ['Codex', 'gpt-6.3-astra'],
      'codex-primary': ['Codex', 'gpt-6.2-sol'],
      'claude-high': ['Claude', 'claude-opus-5-6'],
      'claude-primary': ['Claude', 'claude-sonnet-5-5'],
      local: ['Local', 'qwen4-35b-a3b'],
    };
    if (rawSeat && knownSeats[rawSeat]) {
      const [prov, mod] = knownSeats[rawSeat];
      return `${prov} · ${rawModel || mod}`;
    }
    if (rawModel) {
      const lower = rawModel.toLowerCase();
      if (lower.startsWith('gpt-') || lower.startsWith('codex')) return `Codex · ${rawModel}`;
      if (lower.startsWith('claude-')) return `Claude · ${rawModel}`;
      if (lower.startsWith('gemini-')) return `Antigravity · ${rawModel}`;
      return rawModel;
    }
    return rawSeat || 'auto';
  }

  toggleChiefPane() {
    if (this.view === 'lab' || this.view === 'task' || this.view === 'ledger') {
      this.view = 'chief';
      this.showChief = true;
      return;
    }
    if (this.showChief && !this.showOps) return;
    this.showChief = !this.showChief;
    this.view = this.showChief ? 'chief' : 'ops';
  }

  toggleOpsPane() {
    if (this.view === 'lab' || this.view === 'task' || this.view === 'ledger') {
      this.view = 'ops';
      this.showOps = true;
      return;
    }
    if (this.showOps && !this.showChief) return;
    this.showOps = !this.showOps;
    this.view = this.showOps ? 'ops' : 'chief';
  }

  toggleLabView() {
    if (this.view === 'lab') {
      this.view = this.showChief ? 'chief' : 'ops';
    } else {
      this.view = 'lab';
    }
  }

  toggleLedgerView() {
    if (this.view === 'ledger') {
      this.view = this.showChief ? 'chief' : 'ops';
    } else {
      this.view = 'ledger';
    }
  }

  init() {
    void this.refresh();
    let sseEverOpened = false;
    this.unsubscribeSse = subscribeEvents(
      () => void this.refresh(true),
      (ok) => {
        this.connected = ok;
        if (ok) {
          sseEverOpened = true;
          this.stale = false;
        } else if (sseEverOpened && !isDemoMode() && this.lastUpdatedAt !== null) {
          this.stale = true;
        }
      },
      (event, payload) => this.handleChiefStreamEvent(event, payload),
    );
    this.clockTimer = setInterval(() => {
      if (!this.manualTheme) {
        const next = scheduledTheme();
        if (next !== this.theme) {
          this.theme = next;
          this.applyTheme();
        }
      }
    }, 30_000);
    this.selfUpdateTimer = setInterval(() => {
      void api.getSelfUpdateStatus().then((st) => {
        if (st) this.handleSelfUpdateStatus(st);
      });
    }, 3_000);
  }

  destroy() {
    this.unsubscribeSse?.();
    this.unsubscribeSse = null;
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = null;
    if (this.selfUpdateTimer) clearInterval(this.selfUpdateTimer);
    this.selfUpdateTimer = null;
    if (this.undoTimer) clearInterval(this.undoTimer);
    this.undoTimer = null;
  }

  applyTheme() {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', this.theme);
    }
  }

  async selectChiefModel(
    seatId: string,
    scope: 'permanent' | 'until_reset' = 'permanent'
  ) {
    const trimmed = seatId.trim();
    if (!trimmed) return;
    const expiresAt =
      scope === 'until_reset'
        ? new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString()
        : undefined;
    const matched = this.chiefModelState.models.find(
      (m) => m.seatId === trimmed || m.model === trimmed
    );
    this.chiefModelState = {
      ...this.chiefModelState,
      activeSeatId: trimmed,
      activeModel: matched?.model ?? trimmed,
      activeVendor: matched?.vendor ?? 'custom',
      activeScope: scope,
      expiresAt: expiresAt ?? null,
    };
    this.chiefModelMenuOpen = false;
    try {
      const res = await api.setChiefModel({
        seat_id: trimmed,
        scope,
        expires_at: expiresAt,
        project: this.project === 'all' ? 'vascular' : this.project,
      });
      this.chiefModelState = {
        ...this.chiefModelState,
        activeSeatId: res.activeSeatId,
        activeModel: res.activeModel,
        activeVendor: res.activeVendor,
        activeScope: res.activeScope,
        expiresAt: res.expiresAt ?? null,
        overrideId: res.overrideId ?? null,
      };
      this.showToast(
        `Chief driver switched to ${res.activeModel}${scope === 'until_reset' ? ' (until reset)' : ''}`
      );
      void this.refresh(true);
    } catch {
      this.showToast(
        `Chief driver set to ${matched?.model ?? trimmed}${scope === 'until_reset' ? ' (until reset)' : ''}`
      );
    }
  }

  private isUserTyping(): boolean {
    if (typeof document === 'undefined') return false;
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable;
  }

  private triggerSeamlessReload() {
    if (typeof window === 'undefined') return;
    if (this.isUserTyping()) {
      if (!this.pendingAutoReload) {
        this.pendingAutoReload = true;
        const onBlur = () => {
          if (!this.isUserTyping() && this.pendingAutoReload) {
            this.pendingAutoReload = false;
            window.removeEventListener('focusout', onBlur);
            window.location.reload();
          }
        };
        window.addEventListener('focusout', onBlur);
      }
      return;
    }
    window.location.reload();
  }

  handleSelfUpdateStatus(status: SelfUpdateStatus) {
    this.selfUpdate = status;
    if (
      status.lastResult?.status === 'rolled_back' &&
      status.lastResult.at !== this.lastRollbackAt
    ) {
      this.lastRollbackAt = status.lastResult.at;
      this.showToast(status.lastResult.message);
    }

    const nextBootId = status.bootId ?? null;
    const nextWebVersion = status.webVersion ?? null;

    if (this.knownBootId === null && nextBootId !== null) {
      this.knownBootId = nextBootId;
    }
    if (this.knownWebVersion === null && nextWebVersion !== null) {
      this.knownWebVersion = nextWebVersion;
    }

    const bootChanged =
      this.knownBootId !== null && nextBootId !== null && nextBootId !== this.knownBootId;
    const webBumped =
      this.knownWebVersion !== null &&
      nextWebVersion !== null &&
      nextWebVersion > this.knownWebVersion;

    if (bootChanged || webBumped) {
      this.knownBootId = nextBootId;
      this.knownWebVersion = nextWebVersion;
      this.triggerSeamlessReload();
    }
  }

  async applySelfUpdate(opts?: { skipReload?: boolean; restart?: boolean }) {
    if (this.applyingUpdate) return;
    this.applyingUpdate = true;
    const prevBootId = this.knownBootId;
    try {
      if (opts?.restart) {
        this.showToast('Restarting app and control plane…');
      }
      const res = await api.applySelfUpdate({ target: 'all', restart: Boolean(opts?.restart) });
      if (res.status === 'rolled_back' || res.status === 'failed') {
        this.showToast(res.message);
        return;
      }
      if (res.status === 'noop') {
        if (opts?.restart && !opts?.skipReload && typeof window !== 'undefined') {
          window.location.reload();
          return;
        }
        this.showToast(res.message);
        if (this.selfUpdate) {
          this.selfUpdate = { ...this.selfUpdate, updateAvailable: false };
        }
        return;
      }
      this.showToast(res.message);
      if (this.selfUpdate) {
        this.selfUpdate = { ...this.selfUpdate, updateAvailable: false, lastResult: res };
      }
      if (opts?.skipReload || typeof window === 'undefined') return;

      if (res.restartedPlexus) {
        const prevSha = res.fromSha;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const st = await api.getSelfUpdateStatus();
          if (st && ((prevBootId && st.bootId && st.bootId !== prevBootId) || st.bootSha !== prevSha || !st.reloading)) {
            window.location.reload();
            return;
          }
        }
        window.location.reload();
        return;
      }
      if (res.rebuiltWeb) {
        setTimeout(() => {
          window.location.reload();
        }, 250);
      }
    } catch (err) {
      if (opts?.restart && typeof window !== 'undefined') {
        // If plexus exited mid-response, poll briefly for the restarted supervisor process then reload.
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const st = await api.getSelfUpdateStatus();
          if (st) {
            window.location.reload();
            return;
          }
        }
      }
      this.showToast(`Hot reload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.applyingUpdate = false;
    }
  }

  async restartApp() {
    return this.applySelfUpdate({ restart: true });
  }

  toggleTheme() {
    this.theme = this.theme === 'day' ? 'night' : 'day';
    this.manualTheme = true;
    this.applyTheme();
  }

  /** Chief of Staff is one central global chat across all projects. */
  get chiefProject(): string {
    return 'vascular';
  }

  setProject(project: string) {
    this.project = project;
    this.selectedExperimentId = null;
    // If inspecting a run from another project, return to Chief so every project-scoped view stays consistent.
    if (
      project !== 'all' &&
      this.view === 'task' &&
      this.runDetail?.run.project &&
      this.runDetail.run.project !== project
    ) {
      this.view = 'chief';
      this.selectedRunId = null;
    }
    void this.refresh();
  }

  revealBackgroundTasks() {
    this.railOpen = true;
    this.railRunningOpen = true;
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      this.mobileRailOpen = true;
    }
  }

  showToast(msg: string) {
    this.toast = msg;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
    }, 3200);
  }

  async refresh(silent = false) {
    const seq = ++this.refreshSeq;
    const reqProject = this.project;
    if (!silent) this.loading = true;
    try {
      const [snap, chiefModels, selfUpdate] = await Promise.all([
        fetchSnapshot(reqProject),
        api.getChiefModels(),
        api.getSelfUpdateStatus(),
      ]);
      // Drop stale response if user switched projects or a newer refresh finished first.
      if (seq !== this.refreshSeq || this.project !== reqProject) return;
      this.snapshot = snap;
      this.lastUpdatedAt = Date.now();
      this.stale = false;
      if (chiefModels && chiefModels.models.length > 0) {
        this.chiefModelState = chiefModels;
      }
      if (selfUpdate) {
        this.handleSelfUpdateStatus(selfUpdate);
      }
      this.error = null;
      if (this.selectedRunId) {
        void this.loadRun(this.selectedRunId);
      }
      if (this.activeCardThreadId && !isDemoMode()) {
        void this.reloadCardThread(this.activeCardThreadId).catch(() => {});
      }
    } catch (err) {
      if (seq !== this.refreshSeq || this.project !== reqProject) return;
      this.error = err instanceof Error ? err.message : String(err);
      this.stale = true;
    } finally {
      if (seq === this.refreshSeq) this.loading = false;
    }
  }

  async openRun(runId: string) {
    if (this.view !== 'task') {
      this.previousView = this.view;
      this.viewHistory = [...this.viewHistory.slice(-10), this.view];
    }
    const isDifferentRun = this.selectedRunId !== runId;
    this.selectedRunId = runId;
    if (isDifferentRun) {
      this.taskSubTab = 'overview';
      this.rexHandoff = null;
    }
    this.view = 'task';
    this.mobileRailOpen = false;
    await this.loadRun(runId);
  }

  backFromTask() {
    const prev = this.viewHistory.at(-1);
    if (prev && prev !== 'task') {
      this.viewHistory = this.viewHistory.slice(0, -1);
      this.view = prev;
      return;
    }
    this.view = this.previousView === 'task' ? 'chief' : this.previousView;
  }

  async loadRun(runId: string) {
    const seq = ++this.loadRunSeq;
    try {
      const res = await fetchRunDetail(runId);
      // Guard against out-of-order responses when switching runs rapidly.
      if (seq !== this.loadRunSeq || this.selectedRunId !== runId) return;
      this.runDetail = res.detail;
      this.runQueue = res.queue;
      this.runDiff = res.diff;
      this.runTrace = res.trace;
    } catch (err) {
      if (seq !== this.loadRunSeq || this.selectedRunId !== runId) return;
      this.showToast(`Failed to load run: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handleChiefStreamEvent(event: string, payload: Record<string, unknown>) {
    if (typeof payload.thread_id === 'string' && payload.thread_id !== this.snapshot?.chiefThreadId) return;
    switch (event) {
      case 'chief.turn_started':
        this.chiefStreaming = true;
        this.chiefStreamText = '';
        this.chiefActiveTools = [];
        this.chiefPausedReason = null;
        this.chiefStreamModel = typeof payload.model === 'string' ? payload.model : null;
        break;
      case 'chief.text_delta':
        this.chiefStreaming = true;
        if (typeof payload.text === 'string') {
          this.chiefStreamText += payload.text;
        }
        break;
      case 'chief.tool_call':
        this.chiefStreaming = true;
        if (typeof payload.name === 'string') {
          const callId = typeof payload.call_id === 'string' ? payload.call_id : `${Date.now()}`;
          this.chiefActiveTools = [...this.chiefActiveTools.slice(-5), { callId, name: payload.name }];
        }
        break;
      case 'chief.tool_result':
        if (typeof payload.call_id === 'string') {
          this.chiefActiveTools = this.chiefActiveTools.map((t) =>
            t.callId === payload.call_id ? { ...t, ok: Boolean(payload.ok) } : t
          );
        }
        break;
      case 'chief.paused':
        this.chiefStreaming = false;
        this.chiefPausedReason = typeof payload.reason === 'string' ? payload.reason : 'Chief paused';
        break;
      case 'chief.resumed':
        this.chiefPausedReason = null;
        break;
      case 'chief.turn_closed':
        this.chiefStreaming = false;
        this.chiefStreamText = '';
        this.chiefActiveTools = [];
        this.localChiefMessages = [];
        void this.refresh(true);
        break;
      default:
        break;
    }
  }

  async sendChief(message: string): Promise<boolean> {
    const trimmed = message.trim();
    if (!trimmed) return false;
    const tempId = Date.now();
    this.localChiefMessages = [
      ...this.localChiefMessages,
      { id: tempId, thread_id: 'default', role: 'user', content: trimmed },
    ];
    this.startUndoWindow(tempId, trimmed);
    try {
      const res = await api.sendChiefMessage(this.chiefProject, trimmed);
      if (res?.message?.id) {
        this.localChiefMessages = this.localChiefMessages.filter((m) => m.id !== tempId);
      }
      if (res?.steered) {
        this.showToast('Steered active Chief turn');
      } else if (res?.accepted) {
        // Show live working indicator immediately on 202 Accepted before first SSE chunk arrives.
        this.chiefStreaming = true;
        this.chiefStreamModel = this.chiefModelState.activeModel;
      }
      await this.refresh(true);
      return true;
    } catch (err) {
      // Never silently pretend a failed send was queued — remove optimistic row and surface the error.
      this.localChiefMessages = this.localChiefMessages.filter((m) => m.id !== tempId);
      this.lastSentMessage = null;
      this.undoRemainingSec = 0;
      const reason = err instanceof Error ? err.message : 'connection failed';
      this.showToast(`Failed to reach Chief of Staff (${reason})`);
      return false;
    }
  }

  async interruptChief() {
    try {
      await api.interruptChief(this.chiefProject);
      this.showToast('Interrupt sent to Chief');
    } catch {
      this.showToast('Failed to interrupt Chief');
    }
  }

  async retryChief() {
    try {
      await api.retryChief(this.chiefProject);
      this.chiefPausedReason = null;
      this.showToast('Chief resumed');
    } catch {
      this.showToast('Failed to resume Chief');
    }
  }

  private startUndoWindow(id: number, content: string) {
    const expiresAt = Date.now() + 60_000;
    this.lastSentMessage = { id, content, expiresAt };
    this.undoRemainingSec = 60;
    if (this.undoTimer) clearInterval(this.undoTimer);
    this.undoTimer = setInterval(() => {
      if (!this.lastSentMessage) {
        if (this.undoTimer) clearInterval(this.undoTimer);
        this.undoTimer = null;
        return;
      }
      const left = Math.max(0, Math.ceil((this.lastSentMessage.expiresAt - Date.now()) / 1000));
      this.undoRemainingSec = left;
      if (left <= 0) {
        this.lastSentMessage = null;
        if (this.undoTimer) clearInterval(this.undoTimer);
        this.undoTimer = null;
      }
    }, 1000);
  }

  undoLastChiefMessage(): string | null {
    if (!this.lastSentMessage) return null;
    const { id, content } = this.lastSentMessage;
    this.undoneMessageIds = { ...this.undoneMessageIds, [id]: true };
    this.localChiefMessages = this.localChiefMessages.filter((m) => m.id !== id);
    this.lastSentMessage = null;
    this.undoRemainingSec = 0;
    if (this.undoTimer) {
      clearInterval(this.undoTimer);
      this.undoTimer = null;
    }
    this.showToast('Message pulled back to composer');
    return content;
  }

  async openCardThread(cardId: string) {
    this.activeCardThreadId = cardId;
    if (!this.cardThreads[cardId]) {
      await this.reloadCardThread(cardId).catch(() => this.showToast('The discussion could not be loaded.'));
    }
  }

  closeCardThread() {
    this.activeCardThreadId = null;
  }

  async replyToCard(cardId: string, body: string) {
    const trimmed = body.trim();
    if (!trimmed) return;
    await this.openCardThread(cardId);
    const userMsg: CardThreadMessage = {
      id: `msg_${Date.now()}`,
      card_id: cardId,
      role: 'user',
      body: trimmed,
      created_at: new Date().toISOString(),
    };
    this.cardThreads = {
      ...this.cardThreads,
      [cardId]: [...(this.cardThreads[cardId] ?? []), userMsg],
    };
    this.cardAwaitingReply = { ...this.cardAwaitingReply, [cardId]: true };
    if (isDemoMode()) return;
    try {
      await api.replyToCard(cardId, trimmed);
      await this.reloadCardThread(cardId);
    } catch {
      this.cardThreads = {
        ...this.cardThreads,
        [cardId]: (this.cardThreads[cardId] ?? []).filter((m) => m.id !== userMsg.id),
      };
      this.cardAwaitingReply = { ...this.cardAwaitingReply, [cardId]: false };
      this.showToast('Your message was not sent. Try again.');
    }
  }

  /** Waiting ends when someone else has had the last full word. */
  async reloadCardThread(cardId: string) {
    const { messages } = await fetchCardDetail(cardId);
    this.cardThreads = { ...this.cardThreads, [cardId]: messages };
    const last = messages.filter((m) => !m.interim).at(-1);
    this.cardAwaitingReply = { ...this.cardAwaitingReply, [cardId]: last?.role === 'user' };
  }

  async bringBackCard(cardId: string) {
    const { [cardId]: _gone, ...rest } = this.localCardStatus;
    this.localCardStatus = rest;
    if (isDemoMode()) return;
    try {
      await api.bringBackCard(cardId);
      await this.refresh(true);
    } catch {
      this.showToast('That card could not be brought back.');
    }
  }

  async actOnCard(
    cardId: string,
    payload: {
      action_id?: string;
      offer_id?: string;
      reply_text?: string;
      form_answers?: Record<string, unknown>;
      put_off_until?: PutOffChoice['until'];
    },
    putOffLabel = 'later'
  ) {
    const card = this.allCards.find((c) => c.card_id === cardId);
    const isDecline = card?.actions.find((a) => a.id === payload.action_id)?.kind === 'decline';
    const isPutOff = Boolean(payload.put_off_until);
    const nextStatus: DecisionCardItem['status'] = isPutOff
      ? 'put_off'
      : isDecline
        ? 'declined'
        : 'resolved';

    this.localCardStatus = {
      ...this.localCardStatus,
      [cardId]: { status: nextStatus, put_off_until: isPutOff ? putOffLabel.toLowerCase() : null },
    };
    if (this.activeCardThreadId === cardId) {
      this.activeCardThreadId = null;
    }

    const adrBefore = this.localAdrAdditions;
    if (card && !isPutOff) {
      const action = card.actions.find((a) => a.id === payload.action_id);
      const chosenOption = action?.label ?? payload.action_id ?? '';
      const answerSummary =
        payload.form_answers && Object.keys(payload.form_answers).length > 0
          ? `Selections: ${Object.entries(payload.form_answers)
              .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(', ') : String(v)}`)
              .join(' · ')}`
          : '';
      const rationale = [payload.reply_text?.trim(), answerSummary, card.summary]
        .filter(Boolean)
        .join(' — ');
      this.localAdrAdditions = [
        {
          id: `adr_${Date.now()}`,
          card_id: card.card_id,
          project: card.project,
          title: card.title,
          chosen_option: chosenOption,
          rationale: rationale || 'Decided from Chief of Staff cockpit.',
          decided_at: new Date().toISOString(),
          status: isDecline ? 'declined' : 'accepted',
          tags: card.gate_label ? [card.gate_label.split('·')[0].trim().toLowerCase()] : [],
        },
        ...this.localAdrAdditions,
      ];
    }

    const toastLabel = isPutOff
      ? `Put aside (${putOffLabel.toLowerCase()})`
      : isDecline
        ? 'Card declined and logged to ADR history'
        : 'Decision recorded and dispatched';
    if (isDemoMode()) {
      this.showToast(toastLabel);
      return;
    }
    let failure = '';
    try {
      await api.actOnCard(cardId, payload);
      this.showToast(toastLabel);
    } catch (err) {
      failure = err instanceof Error ? err.message : 'no reply from Plexus';
    }
    await this.refresh(true);
    // From here the server's answer is the truth. A choice that was not saved puts the card back.
    const { [cardId]: _done, ...rest } = this.localCardStatus;
    this.localCardStatus = rest;
    this.localAdrAdditions = adrBefore;
    if (failure) this.showToast(`Your choice was not saved: ${failure}`);
  }

  async addOverride(body: {
    scope: RoutingOverrideScope;
    project?: string | null;
    task_id?: string | null;
    role_or_tier: string;
    seat_id: string;
    reason?: string;
    expires_at?: string;
    until_task_id?: string;
  }) {
    const optimistic: RoutingOverrideItem = {
      id: `ovr_${Date.now()}`,
      scope: body.scope,
      project: body.project ?? null,
      task_id: body.task_id ?? null,
      role_or_tier: body.role_or_tier,
      seat_id: body.seat_id,
      reason: body.reason ?? null,
      expires_at: body.expires_at ?? null,
      until_task_id: body.until_task_id ?? null,
      created_at: new Date().toISOString(),
    };
    this.localOverrideAdditions = [optimistic, ...this.localOverrideAdditions];
    if (isDemoMode()) {
      this.showToast(`Override saved: ${body.role_or_tier} → ${body.seat_id}`);
      return;
    }
    try {
      await api.createOverride(body);
      this.showToast(`Override saved: ${body.role_or_tier} → ${body.seat_id}`);
      await this.refresh(true);
    } catch (err) {
      this.localOverrideAdditions = this.localOverrideAdditions.filter((o) => o.id !== optimistic.id);
      this.showToast(
        `Failed to save override: ${err instanceof Error ? err.message : 'connection error'}`
      );
    }
  }

  async revokeOverride(id: string) {
    const prevAdditions = this.localOverrideAdditions;
    this.localOverrideDeleted = { ...this.localOverrideDeleted, [id]: true };
    this.localOverrideAdditions = this.localOverrideAdditions.filter((o) => o.id !== id);
    if (isDemoMode()) {
      this.showToast('Model override revoked');
      return;
    }
    try {
      await api.deleteOverride(id);
      this.showToast('Model override revoked');
      await this.refresh(true);
    } catch (err) {
      const { [id]: _restored, ...rest } = this.localOverrideDeleted;
      this.localOverrideDeleted = rest;
      this.localOverrideAdditions = prevAdditions;
      this.showToast(
        `Failed to revoke override: ${err instanceof Error ? err.message : 'connection error'}`
      );
    }
  }

  async addDirection(body: {
    scope: 'global' | 'project' | 'task';
    project?: string | null;
    title: string;
    body: string;
    until_task_id?: string;
    supersedes_id?: string;
  }) {
    const optimistic: StandingDirectionItem = {
      id: `dir_${Date.now()}`,
      scope: body.scope,
      project: body.project ?? null,
      title: body.title,
      body: body.body,
      until_task_id: body.until_task_id ?? null,
      until_label: body.until_task_id ? `Until ${body.until_task_id}` : 'Permanent',
      supersedes_id: body.supersedes_id ?? null,
      created_at: new Date().toISOString(),
      active: true,
    };
    this.localDirectionAdditions = [optimistic, ...this.localDirectionAdditions];
    if (isDemoMode()) {
      this.showToast(`Standing direction saved: ${body.title}`);
      return;
    }
    try {
      await api.createDirection(body);
      this.showToast(`Standing direction saved: ${body.title}`);
      await this.refresh(true);
    } catch (err) {
      this.localDirectionAdditions = this.localDirectionAdditions.filter((d) => d.id !== optimistic.id);
      this.showToast(
        `Failed to save direction: ${err instanceof Error ? err.message : 'connection error'}`
      );
    }
  }

  focusCard(cardId: string) {
    this.view = 'chief';
    this.showChief = true;
    this.mobileRailOpen = false;
    if (typeof document !== 'undefined') {
      requestAnimationFrame(() => {
        document.querySelector(`[data-card-id="${cardId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }
  }

  openAttentionItem(item: UnifiedAttentionItem) {
    if (item.source === 'card' && item.cardId) {
      this.focusCard(item.cardId);
    } else if (item.source === 'goal' && item.goalId) {
      this.focusGoal(item.goalId);
    } else if (item.source === 'run' && item.runId) {
      void this.openRun(item.runId);
    }
  }

  openRunningItem(item: UnifiedRunningItem) {
    if (item.runId) {
      void this.openRun(item.runId);
    } else if (item.goalId) {
      this.focusGoal(item.goalId);
    }
  }

  focusGoal(goalId: string) {
    this.view = 'chief';
    this.showChief = true;
    this.mobileRailOpen = false;
    if (typeof document !== 'undefined') {
      requestAnimationFrame(() => {
        document.getElementById(`goal-${goalId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }
  }

  async approveGoal(goalId: string) {
    try {
      await api.approveGoal(goalId);
      this.showToast('Plan approved — dispatched to factory');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Approve failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async retryGoal(goalId: string) {
    try {
      await api.dispatchGoal(goalId);
      this.showToast('Goal re-dispatched to factory');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Retry failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async dismissGoal(goalId: string) {
    try {
      await api.dismissGoal(goalId, 'Dismissed by operator');
      this.showToast('Goal dismissed');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Dismiss failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async steerRun(runId: string, message: string) {
    if (!message.trim()) return;
    try {
      await api.steerRun(runId, message.trim());
      this.showToast('Steer instruction sent');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Steer failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async stopRun(runId: string) {
    try {
      await api.stopRun(runId);
      this.showToast('Stop signal sent');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Stop failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async toggleGolden(snapshotId: string, golden: boolean) {
    try {
      await api.setSnapshotGolden(snapshotId, golden);
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async registerProject(repoPath: string, name?: string, defaultBranch?: string): Promise<string | null> {
    if (!repoPath.trim()) return 'Repository path is required';
    try {
      await api.registerProject(repoPath, name, defaultBranch);
      this.connectRepoOpen = false;
      this.showToast('Repository connected');
      await this.refresh(true);
      return null;
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      let friendly = raw;
      const jsonIdx = raw.indexOf('{');
      if (jsonIdx >= 0) {
        try {
          const parsed = JSON.parse(raw.slice(jsonIdx)) as { error?: string };
          if (parsed.error) friendly = parsed.error;
        } catch {
          // Keep raw error message.
        }
      }
      this.showToast(`Connect failed: ${friendly}`);
      return friendly;
    }
  }

  async disconnectProject(name: string): Promise<string | null> {
    try {
      await api.disconnectProject(name);
      if (this.project === name) {
        this.project = 'all';
      }
      this.showToast(`Disconnected ${name}`);
      await this.refresh(true);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showToast(`Disconnect failed: ${msg}`);
      return msg;
    }
  }

  async toggleMergeQueuePause(paused: boolean) {
    const target = this.project === 'all' ? 'vascular' : this.project;
    try {
      await api.pauseMergeQueue(target, paused, paused ? 'Paused from Operations view' : undefined);
      this.showToast(paused ? `Merge queue paused for ${target}` : `Merge queue resumed for ${target}`);
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Queue update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async evictMergeEntry(entryId: string) {
    try {
      await api.evictMergeQueueEntry(entryId, 'Evicted from Operations view');
      this.showToast('Entry evicted from merge queue');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Evict failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async forceSerialMergeEntry(entryId: string) {
    try {
      await api.forceSerialMergeQueueEntry(entryId);
      this.showToast('Moved entry to serial_critical lane');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Force serial failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async promoteActiveProject() {
    const target = this.project === 'all' ? 'vascular' : this.project;
    try {
      const res = await api.promoteProject(target);
      this.showToast(`Promotion (${target}): ${res.result.status}`);
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Promotion failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async decideLedger(id: number, accept: boolean) {
    try {
      await api.decideLedger(id, accept);
      this.showToast(accept ? 'Ledger rule accepted' : 'Ledger rule rejected');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Ledger action failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async enqueueTurn(runId: string, message: string) {
    if (!message.trim()) return;
    try {
      await api.enqueueTurn(runId, message.trim());
      this.showToast('Turn queued');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Queue failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async resumeQueue(runId: string) {
    try {
      await api.resumeQueue(runId);
      this.showToast('Queue resumed');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Resume failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async drainQueue(runId: string) {
    try {
      await api.drainQueue(runId);
      this.showToast('Queue drained');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Drain failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async forkRun(runId: string, message?: string) {
    try {
      await api.forkRun(runId, message);
      this.showToast('Run forked');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Fork failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async reflectRun(runId: string) {
    try {
      await api.reflectRun(runId);
      this.showToast('Reflection triggered');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Reflect failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async openTaskTerminal(runId: string) {
    try {
      this.rexHandoff = await api.openTaskTerminal(runId, true);
      this.showToast(`Opened Rex terminal (${this.rexHandoff.rex_label || 'Rex'})`);
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Terminal open failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async closeTaskTerminal(runId: string) {
    try {
      await api.closeTaskTerminal(runId);
      this.rexHandoff = null;
      this.showToast('Closed task Rex terminal');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Close terminal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async handoffToRex(runId: string) {
    return this.openTaskTerminal(runId);
  }

  async returnFromRex(runId: string) {
    return this.closeTaskTerminal(runId);
  }
}

export const cockpit = new CockpitStore();
