<script lang="ts">
  import {
    Activity,
    AlertCircle,
    ChevronDown,
    ChevronRight,
    ClipboardCheck,
    MessageSquareWarning,
  } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';
  import type { GoalRow, RunRow, UnifiedAttentionItem } from '../types';
  import { humanStatus } from '../vocabulary';

  let reviewOpen = $state(true);

  function isRexOwned(run: RunRow): boolean {
    return Boolean(run.writer_owner?.includes('rex'));
  }

  function isRunning(status: string): boolean {
    return status === 'running' || status === 'queued';
  }

  let attentionItems = $derived(cockpit.attentionItems);
  let reviewCount = $derived(attentionItems.length);
  let totalGlobalReview = $derived(cockpit.globalAttentionCount);
  let runningRuns = $derived(cockpit.filteredRuns.filter((r) => isRunning(r.status) && !isRexOwned(r)));
  let runningGoals = $derived(cockpit.runningGoals);
  let runningCount = $derived(runningRuns.length + runningGoals.length);

  function badgeClass(tone: UnifiedAttentionItem['badgeTone']): string {
    if (tone === 'rex') return 'bg-[var(--rex-soft)] text-[var(--rex)]';
    if (tone === 'err') return 'bg-[var(--err-soft)] text-[var(--err)]';
    if (tone === 'warn') return 'bg-[var(--warn-soft)] text-[var(--warn)]';
    if (tone === 'accent') return 'bg-[var(--accent-soft)] text-[var(--accent)]';
    return 'bg-[var(--bg-card)] text-[var(--text-muted)]';
  }

  function iconColorClass(tone: UnifiedAttentionItem['badgeTone']): string {
    if (tone === 'rex') return 'text-[var(--rex)]';
    if (tone === 'err') return 'text-[var(--err)]';
    if (tone === 'warn') return 'text-[var(--warn)]';
    if (tone === 'accent') return 'text-[var(--accent)]';
    return 'text-[var(--text-muted)]';
  }

  function goalLabel(goal: GoalRow): string {
    const firstLine = (goal.spec ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    return firstLine || goal.goal_id;
  }

  function runLabel(run: RunRow): string {
    if (run.title) return run.title;
    if (run.idempotency_key) {
      return run.idempotency_key
        .replace(/^goal[-_]/, '')
        .replace(/[-_]+/g, ' ')
        .replace(/^\w/, (c) => c.toUpperCase());
    }
    return run.run_id.slice(0, 12);
  }

  function runModel(run: RunRow): string {
    return cockpit.formatSeatLabel(run.seat_id, run.model);
  }
</script>

<aside
  class="flex flex-col h-full w-full border-r border-[var(--border)] bg-[var(--bg-rail)] select-none"
>
  <!-- Minimal brand header (no redundant project label; top-center bar owns project scope) -->
  <div class="h-12 px-4 border-b border-[var(--border)] shrink-0 flex items-center gap-2">
    <span class="h-2 w-2 rounded-full bg-[var(--accent)] shrink-0"></span>
    <span class="text-sm font-semibold tracking-tight text-[var(--text-strong)]">Vascular</span>
  </div>

  <!-- Minimal Task List: Running -> Needs Review (Done stays logged in background/ADR/Search) -->
  <div class="flex-1 min-h-0 overflow-y-auto px-2 py-2.5 space-y-2">
    <!-- 1. Running (collapsed by default — shows active autonomous task count without noise) -->
    <div>
      <button
        type="button"
        onclick={() => (cockpit.railRunningOpen = !cockpit.railRunningOpen)}
        class="w-full flex items-center justify-between px-2 py-1 rounded text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-strong)] cursor-pointer"
      >
        <span class="flex items-center gap-1.5">
          {#if cockpit.railRunningOpen}
            <ChevronDown class="w-3.5 h-3.5 text-[var(--text-dim)]" />
          {:else}
            <ChevronRight class="w-3.5 h-3.5 text-[var(--text-dim)]" />
          {/if}
          Running
        </span>
        <span class="tabular-nums text-[11px] px-1.5 min-w-[1.75rem] text-right {runningCount > 0 ? 'text-[var(--accent)]' : 'text-[var(--text-dim)]'}">
          {runningCount}
        </span>
      </button>

      {#if cockpit.railRunningOpen}
        <div class="mt-1 space-y-0.5">
          {#if runningCount === 0}
            <div class="px-2.5 py-2 text-[11px] text-[var(--text-dim)]">
              No active background tasks.
            </div>
          {:else}
            {#each runningGoals as goal (goal.goal_id)}
              <button
                type="button"
                onclick={() => cockpit.focusGoal(goal.goal_id)}
                class="w-full text-left px-2.5 py-2 rounded-md transition-colors cursor-pointer border border-transparent hover:bg-[var(--bg-hover)] text-[var(--text)]"
              >
                <div class="flex items-center gap-1.5 min-w-0">
                  <Activity class="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                  <span class="text-xs font-medium truncate">{goalLabel(goal)}</span>
                </div>
                <div class="mt-1 pl-5 flex items-center justify-between text-[11px] text-[var(--text-dim)]">
                  <span class="truncate">{goal.goal_id} · {humanStatus(goal.status)}</span>
                </div>
              </button>
            {/each}
            {#each runningRuns as run (run.run_id)}
              {@const selected = cockpit.view === 'task' && cockpit.selectedRunId === run.run_id}
              <button
                type="button"
                onclick={() => cockpit.openRun(run.run_id)}
                class="w-full text-left px-2.5 py-2 rounded-md transition-colors cursor-pointer border {selected
                  ? 'bg-[var(--bg-card)] border-[var(--border-strong)] text-[var(--text-strong)]'
                  : 'border-transparent hover:bg-[var(--bg-hover)] text-[var(--text)]'}"
              >
                <div class="flex items-center gap-1.5 min-w-0">
                  <Activity class="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                  <span class="text-xs font-medium truncate">{runLabel(run)}</span>
                </div>
                <div class="mt-1 pl-5 flex items-center justify-between text-[11px] text-[var(--text-dim)]">
                  <span class="truncate">{runModel(run)}</span>
                  <span class="font-mono tabular-nums shrink-0">${run.cost_usd.toFixed(2)}</span>
                </div>
              </button>
            {/each}
          {/if}
        </div>
      {/if}
    </div>

    <!-- 2. Needs Review (expanded by default) -->
    <div>
      <button
        type="button"
        onclick={() => (reviewOpen = !reviewOpen)}
        class="w-full flex items-center justify-between px-2 py-1 rounded text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-strong)] cursor-pointer"
      >
        <span class="flex items-center gap-1.5">
          {#if reviewOpen}
            <ChevronDown class="w-3.5 h-3.5 text-[var(--text-dim)]" />
          {:else}
            <ChevronRight class="w-3.5 h-3.5 text-[var(--text-dim)]" />
          {/if}
          Needs Review
        </span>
        <span
          class="tabular-nums text-[11px] px-1.5 min-w-[1.75rem] text-right rounded-full {reviewCount > 0
            ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
            : 'text-[var(--text-dim)]'}"
          title={cockpit.project !== 'all' && totalGlobalReview > reviewCount
            ? `${reviewCount} in ${cockpit.project} · ${totalGlobalReview} across all projects`
            : `${reviewCount} needing review`}
        >
          {cockpit.project !== 'all' && totalGlobalReview > reviewCount
            ? `${reviewCount}/${totalGlobalReview}`
            : reviewCount}
        </span>
      </button>

      {#if reviewOpen}
        <div class="mt-1 space-y-0.5">
          {#if reviewCount === 0}
            <div class="px-2.5 py-2 text-[11px] text-[var(--text-dim)]">
              Nothing needs your review.
            </div>
          {:else}
            {#each attentionItems as item (item.id)}
              {@const selected =
                item.source === 'run' && cockpit.view === 'task' && cockpit.selectedRunId === item.runId}
              <button
                type="button"
                onclick={() => cockpit.openAttentionItem(item)}
                class="w-full text-left px-2.5 py-2 rounded-md transition-colors cursor-pointer border {selected
                  ? 'bg-[var(--bg-card)] border-[var(--border-strong)] text-[var(--text-strong)]'
                  : 'border-transparent hover:bg-[var(--bg-hover)] text-[var(--text)]'}"
              >
                <div class="flex items-center justify-between gap-1.5 min-w-0">
                  <span class="flex items-center gap-1.5 min-w-0">
                    {#if item.source === 'card'}
                      <MessageSquareWarning class="w-3.5 h-3.5 shrink-0 {iconColorClass(item.badgeTone)}" />
                    {:else if item.source === 'goal' && item.badgeTone !== 'err'}
                      <ClipboardCheck class="w-3.5 h-3.5 shrink-0 {iconColorClass(item.badgeTone)}" />
                    {:else}
                      <AlertCircle class="w-3.5 h-3.5 shrink-0 {iconColorClass(item.badgeTone)}" />
                    {/if}
                    <span class="text-xs font-medium truncate">{item.title}</span>
                  </span>
                  <span
                    class="text-[9px] font-medium uppercase tracking-wider px-1.5 py-0.5 rounded shrink-0 {badgeClass(item.badgeTone)}"
                  >
                    {item.badge}
                  </span>
                </div>
                <div class="mt-1 pl-5 flex items-center justify-between gap-2 text-[11px] text-[var(--text-dim)]">
                  <span class="truncate">{item.subtitle}</span>
                  {#if item.costUsd != null}
                    <span class="font-mono tabular-nums shrink-0">${item.costUsd.toFixed(2)}</span>
                  {/if}
                </div>
              </button>
            {/each}
          {/if}
        </div>
      {/if}
    </div>
  </div>
</aside>
