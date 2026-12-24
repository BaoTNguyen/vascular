<script lang="ts">
  import {
    Activity,
    AlertCircle,
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    FolderPlus,
  } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';
  import type { RunRow } from '../types';

  let quotas = $derived(cockpit.snapshot?.quotas ?? []);
  let reviewOpen = $state(true);
  let runningOpen = $state(false);
  let doneOpen = $state(false);

  function isNeedsReview(status: string): boolean {
    return ['failed', 'error', 'needs_review', 'awaiting_review', 'stalled', 'blocked'].includes(
      status
    );
  }

  function isAttention(run: RunRow): boolean {
    if (run.reviewKind === 'attention') return true;
    if (run.reviewKind === 'decision') return false;
    return ['failed', 'error', 'stalled', 'blocked'].includes(run.status);
  }

  function isRunning(status: string): boolean {
    return status === 'running' || status === 'queued';
  }

  let reviewRuns = $derived.by(() =>
    cockpit.filteredRuns
      .filter((r) => isNeedsReview(r.status))
      .sort((a, b) => Number(isAttention(b)) - Number(isAttention(a)))
  );
  let totalGlobalReview = $derived(
    (cockpit.snapshot?.runs ?? []).filter((r) => isNeedsReview(r.status)).length
  );
  let runningRuns = $derived(cockpit.filteredRuns.filter((r) => isRunning(r.status)));
  let doneRuns = $derived(
    cockpit.filteredRuns.filter((r) => !isNeedsReview(r.status) && !isRunning(r.status))
  );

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
    if (run.model) return run.model;
    return run.seat_id ?? 'auto';
  }
</script>

<aside
  class="flex flex-col h-full w-full border-r border-[var(--border)] bg-[var(--bg-rail)] select-none"
>
  <!-- Brand + Project selector (All projects at the bottom) -->
  <div class="px-4 py-3.5 border-b border-[var(--border)] shrink-0">
    <div class="flex items-center gap-2 mb-2.5">
      <span class="h-2 w-2 rounded-full bg-[var(--accent)]"></span>
      <span class="text-sm font-semibold tracking-tight text-[var(--text-strong)]">Vascular</span>
    </div>

    <div class="flex items-center gap-1.5">
      <select
        aria-label="Project filter"
        value={cockpit.project}
        onchange={(e) => cockpit.setProject((e.currentTarget as HTMLSelectElement).value)}
        class="flex-1 min-w-0 text-xs font-medium px-2.5 py-1.5 rounded-md bg-[var(--bg-elev)] border border-[var(--border)] text-[var(--text-strong)] focus:outline-none focus:border-[var(--accent-border)] transition-colors"
      >
        {#each cockpit.snapshot?.projects ?? [{ name: 'vascular', project_id: 'default', repo_path: '', default_branch: 'main', symbol_count: 0 }] as proj}
          <option value={proj.name}>{proj.name}</option>
        {/each}
        <option value="all">All projects</option>
      </select>
      <button
        type="button"
        title="Connect repository (or run: vascular repo connect <path>)"
        aria-label="Connect repository"
        onclick={() => (cockpit.connectRepoOpen = true)}
        class="p-1.5 rounded-md bg-[var(--bg-elev)] hover:bg-[var(--bg-hover)] border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-strong)] transition-colors cursor-pointer shrink-0"
      >
        <FolderPlus class="w-3.5 h-3.5" />
      </button>
    </div>
  </div>

  <!-- Categorized Runs List: Needs Review (open) -> Running (hidden) -> Done (hidden) -->
  <div class="flex-1 min-h-0 overflow-y-auto px-2 py-2.5 space-y-2">
    <!-- 1. Needs Review (expanded by default) -->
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
          class="tabular-nums text-[11px] px-1.5 rounded-full {reviewRuns.length > 0
            ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
            : 'text-[var(--text-dim)]'}"
          title={cockpit.project !== 'all' && totalGlobalReview > reviewRuns.length
            ? `${reviewRuns.length} in ${cockpit.project} · ${totalGlobalReview} across all projects`
            : `${reviewRuns.length} needing review`}
        >
          {cockpit.project !== 'all' && totalGlobalReview > reviewRuns.length
            ? `${reviewRuns.length}/${totalGlobalReview}`
            : reviewRuns.length}
        </span>
      </button>

      {#if reviewOpen}
        <div class="mt-1 space-y-0.5">
          {#if reviewRuns.length === 0}
            <div class="px-2.5 py-2 text-[11px] text-[var(--text-dim)]">Nothing needs your review.</div>
          {:else}
            {#each reviewRuns as run (run.run_id)}
              {@const selected = cockpit.view === 'task' && cockpit.selectedRunId === run.run_id}
              {@const attn = isAttention(run)}
              <button
                type="button"
                onclick={() => cockpit.openRun(run.run_id)}
                class="w-full text-left px-2.5 py-2 rounded-md transition-colors cursor-pointer border {selected
                  ? 'bg-[var(--bg-card)] border-[var(--border-strong)] text-[var(--text-strong)]'
                  : 'border-transparent hover:bg-[var(--bg-hover)] text-[var(--text)]'}"
              >
                <div class="flex items-center justify-between gap-1.5 min-w-0">
                  <span class="flex items-center gap-1.5 min-w-0">
                    <AlertCircle class="w-3.5 h-3.5 shrink-0 {attn ? 'text-[var(--err)]' : 'text-[var(--accent)]'}" />
                    <span class="text-xs font-medium truncate">{runLabel(run)}</span>
                  </span>
                  <span
                    class="text-[9px] font-medium uppercase tracking-wider px-1.5 py-0.5 rounded shrink-0 {attn
                      ? 'bg-[var(--err-soft)] text-[var(--err)]'
                      : 'bg-[var(--accent-soft)] text-[var(--accent)]'}"
                  >
                    {attn ? 'Attention' : 'Decision'}
                  </span>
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

    <!-- 2. Running (collapsed by default) -->
    <div>
      <button
        type="button"
        onclick={() => (runningOpen = !runningOpen)}
        class="w-full flex items-center justify-between px-2 py-1 rounded text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)] hover:text-[var(--text-strong)] cursor-pointer"
      >
        <span class="flex items-center gap-1.5">
          {#if runningOpen}
            <ChevronDown class="w-3.5 h-3.5" />
          {:else}
            <ChevronRight class="w-3.5 h-3.5" />
          {/if}
          Running
        </span>
        <span class="tabular-nums text-[11px]">{runningRuns.length}</span>
      </button>

      {#if runningOpen}
        <div class="mt-1 space-y-0.5">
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
        </div>
      {/if}
    </div>

    <!-- 3. Done (collapsed by default) -->
    <div>
      <button
        type="button"
        onclick={() => (doneOpen = !doneOpen)}
        class="w-full flex items-center justify-between px-2 py-1 rounded text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)] hover:text-[var(--text-strong)] cursor-pointer"
      >
        <span class="flex items-center gap-1.5">
          {#if doneOpen}
            <ChevronDown class="w-3.5 h-3.5" />
          {:else}
            <ChevronRight class="w-3.5 h-3.5" />
          {/if}
          Done
        </span>
        <span class="tabular-nums text-[11px]">{doneRuns.length}</span>
      </button>

      {#if doneOpen}
        <div class="mt-1 space-y-0.5">
          {#each doneRuns as run (run.run_id)}
            {@const selected = cockpit.view === 'task' && cockpit.selectedRunId === run.run_id}
            <button
              type="button"
              onclick={() => cockpit.openRun(run.run_id)}
              class="w-full text-left px-2.5 py-2 rounded-md transition-colors cursor-pointer border {selected
                ? 'bg-[var(--bg-card)] border-[var(--border-strong)] text-[var(--text-strong)]'
                : 'border-transparent hover:bg-[var(--bg-hover)] text-[var(--text)]'}"
            >
              <div class="flex items-center gap-1.5 min-w-0">
                <CheckCircle2 class="w-3.5 h-3.5 shrink-0 text-[var(--ok)]" />
                <span class="text-xs font-medium truncate">{runLabel(run)}</span>
              </div>
              <div class="mt-1 pl-5 flex items-center justify-between text-[11px] text-[var(--text-dim)]">
                <span class="truncate">{runModel(run)}</span>
                <span class="font-mono tabular-nums shrink-0">${run.cost_usd.toFixed(2)}</span>
              </div>
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  <!-- Seat Quotas pinned at bottom-left of expandable pane -->
  <div class="shrink-0 border-t border-[var(--border)] px-3.5 py-3 bg-[var(--bg-deep)]/40 space-y-2.5">
    <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
      Seat Quotas
    </div>
    {#if quotas.length === 0}
      <div class="text-[11px] text-[var(--text-dim)]">No seat telemetry</div>
    {:else}
      <div class="space-y-2">
        {#each quotas as q}
          <div class="space-y-1">
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <span class="font-medium text-[var(--text-strong)] truncate">{q.label || q.provider}</span>
              <span class="font-mono tabular-nums text-[var(--text-muted)] shrink-0">
                {q.remainingPct != null ? `${q.remainingPct}%` : q.available ? 'ready' : 'off'}
              </span>
            </div>
            <div class="h-1 rounded-full bg-[var(--bg-deep)] overflow-hidden">
              <div
                class="h-full rounded-full transition-all"
                style="width: {q.remainingPct ?? (q.available ? 100 : 0)}%; background: {!q.available
                  ? 'var(--text-dim)'
                  : (q.remainingPct ?? 100) < 20
                    ? 'var(--err)'
                    : 'var(--accent)'}"
              ></div>
            </div>
            {#if q.resetsIn || q.note}
              <div class="text-[10px] text-[var(--text-dim)] truncate">
                {q.resetsIn ? `Resets ${q.resetsIn}` : q.note}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
</aside>
