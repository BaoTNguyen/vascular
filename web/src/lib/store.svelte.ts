import { api, fetchRunDetail, fetchSnapshot, subscribeEvents } from './api';
import type {
  FleetSnapshot,
  QueuedTurn,
  RexHandoffReply,
  RunDetail,
  RunDiffReply,
  RunTraceReply,
  ThemeMode,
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
  project = $state<string>('vascular');
  theme = $state<ThemeMode>(scheduledTheme());
  manualTheme = $state<boolean>(false);
  railOpen = $state<boolean>(true);
  mobileRailOpen = $state<boolean>(false);
  splitSwapped = $state<boolean>(false);
  connectRepoOpen = $state<boolean>(false);

  connected = $state<boolean>(false);
  loading = $state<boolean>(true);
  error = $state<string | null>(null);
  toast = $state<string | null>(null);

  snapshot = $state<FleetSnapshot | null>(null);

  selectedRunId = $state<string | null>(null);
  previousView = $state<ViewTab>('chief');
  runDetail = $state<RunDetail | null>(null);
  runQueue = $state<QueuedTurn[]>([]);
  runDiff = $state<RunDiffReply | null>(null);
  runTrace = $state<RunTraceReply | null>(null);
  rexHandoff = $state<RexHandoffReply | null>(null);
  selectedEditorId = $state<string>('');

  private unsubscribeSse: (() => void) | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  needsYouGoals = $derived.by(() =>
    (this.snapshot?.goals ?? []).filter((g) => g.status === 'awaiting_approval')
  );

  filteredRuns = $derived.by(() => {
    const runs = this.snapshot?.runs ?? [];
    if (this.project === 'all') return runs;
    return runs.filter((r) => r.project === this.project);
  });

  activeRunsCount = $derived.by(
    () => this.filteredRuns.filter((r) => r.status === 'running' || r.status === 'queued').length
  );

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
      } else if (v === 'lab' || v === 'task') {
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

  toggleChiefPane() {
    if (this.view === 'lab' || this.view === 'task') {
      this.view = 'chief';
      this.showChief = true;
      return;
    }
    if (this.showChief && !this.showOps) return;
    this.showChief = !this.showChief;
    this.view = this.showChief ? 'chief' : 'ops';
  }

  toggleOpsPane() {
    if (this.view === 'lab' || this.view === 'task') {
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

  init() {
    void this.refresh();
    this.unsubscribeSse = subscribeEvents(
      () => void this.refresh(true),
      (ok) => {
        this.connected = ok;
      }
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
  }

  destroy() {
    this.unsubscribeSse?.();
    this.unsubscribeSse = null;
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = null;
  }

  applyTheme() {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', this.theme);
    }
  }

  toggleTheme() {
    this.theme = this.theme === 'day' ? 'night' : 'day';
    this.manualTheme = true;
    this.applyTheme();
  }

  setProject(project: string) {
    this.project = project;
    void this.refresh();
  }

  showToast(msg: string) {
    this.toast = msg;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
    }, 3200);
  }

  async refresh(silent = false) {
    if (!silent) this.loading = true;
    try {
      this.snapshot = await fetchSnapshot(this.project);
      if (!this.selectedEditorId && this.snapshot.editors.length > 0) {
        const avail = this.snapshot.editors.find((e) => e.available) ?? this.snapshot.editors[0];
        this.selectedEditorId = avail.id;
      }
      this.error = null;
      if (this.selectedRunId) {
        void this.loadRun(this.selectedRunId);
      }
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
    }
  }

  async openRun(runId: string) {
    if (this.view !== 'task') this.previousView = this.view;
    this.selectedRunId = runId;
    this.rexHandoff = null;
    this.view = 'task';
    this.mobileRailOpen = false;
    await this.loadRun(runId);
  }

  backFromTask() {
    this.view = this.previousView === 'task' ? 'chief' : this.previousView;
  }

  async loadRun(runId: string) {
    try {
      const res = await fetchRunDetail(runId);
      this.runDetail = res.detail;
      this.runQueue = res.queue;
      this.runDiff = res.diff;
      this.runTrace = res.trace;
    } catch (err) {
      this.showToast(`Failed to load run: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async sendChief(message: string) {
    const trimmed = message.trim();
    if (!trimmed) return;
    try {
      await api.sendChiefMessage(this.project === 'all' ? 'vascular' : this.project, trimmed);
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Send failed: ${err instanceof Error ? err.message : String(err)}`);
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

  async registerProject(repoPath: string, name?: string) {
    if (!repoPath.trim()) return;
    try {
      await api.registerProject(repoPath, name);
      this.connectRepoOpen = false;
      this.showToast('Repository connected');
      await this.refresh(true);
    } catch (err) {
      this.showToast(`Connect failed: ${err instanceof Error ? err.message : String(err)}`);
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

  async openInEditor(runId: string, editorId: string, targetFile?: string) {
    if (!editorId) return;
    try {
      const reply = await api.openInEditor(runId, editorId, targetFile);
      if (reply.ok) {
        this.showToast(`Opened in ${reply.label || editorId}`);
      } else {
        this.showToast(reply.error || 'Editor launch failed');
      }
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Editor launch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async returnFromEditor(runId: string) {
    try {
      await api.returnFromEditor(runId);
      this.showToast('Returned writer lock from editor');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Return failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async handoffToRex(runId: string) {
    try {
      this.rexHandoff = await api.handoffToRex(runId);
      this.showToast(`Handed off to ${this.rexHandoff.rex_label || 'Rex'}`);
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Handoff failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async returnFromRex(runId: string) {
    try {
      await api.returnFromRex(runId);
      this.rexHandoff = null;
      this.showToast('Returned control from Rex');
      await this.loadRun(runId);
    } catch (err) {
      this.showToast(`Return from Rex failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const cockpit = new CockpitStore();
