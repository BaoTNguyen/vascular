<script lang="ts">
  import { AlertCircle, AlertTriangle, ArrowUpRight, CheckCircle2, ChevronRight, GitMerge, Pause, Play, ShieldAlert, XCircle } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';

  let metrics = $derived(cockpit.snapshot?.metrics);
  let health = $derived(cockpit.snapshot?.codeHealth);
  let mergeQueue = $derived(cockpit.snapshot?.mergeQueue ?? { entries: [], paused: false, reason: null });
  let blockingRuns = $derived(
    cockpit.attentionItems.filter((i) => i.source === 'run' && i.priority === 'blocking')
  );
  let lowCapacitySeats = $derived(
    (cockpit.snapshot?.quotas ?? []).filter(
      (q) => q.available && q.remainingPct != null && q.remainingPct < 20
    )
  );
  let highWaste = $derived((metrics?.wastedTokenPct ?? 0) >= 15);
  let qualityAlert = $derived(
    (metrics?.codeQuality.badCount ?? 0) > 0 ||
      Boolean(health?.driftBadge && health.driftBadge.level !== 'ok')
  );
  let exceptionCount = $derived(
    blockingRuns.length + lowCapacitySeats.length + (highWaste ? 1 : 0) + (qualityAlert ? 1 : 0)
  );
  let tokensPerCompleted = $derived.by(() => {
    const completed = metrics?.completedRuns ?? 0;
    const total = metrics?.totalTokens ?? 0;
    if (completed <= 0 || total <= 0) return null;
    return total / completed;
  });

  function fmtTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(Math.round(n));
  }

  function stateColor(state: string): string {
    const s = state.toLowerCase();
    if (s === 'good' || s === 'ok' || s === 'healthy') return 'text-[var(--ok)]';
    if (s === 'warn' || s === 'warning') return 'text-[var(--warn)]';
    return 'text-[var(--err)]';
  }
</script>

<div class="@container h-full overflow-y-auto px-4 sm:px-6 py-6">
  <div class="max-w-5xl mx-auto space-y-6">
    <!-- Exceptions-First Operational Triage -->
    <section aria-label="Operational exceptions" class="space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          {#if exceptionCount > 0}
            <AlertTriangle class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
            <h2 class="text-xs font-semibold uppercase tracking-wider text-[var(--text-strong)]">
              {exceptionCount} {exceptionCount === 1 ? 'item needs' : 'items need'} investigation
            </h2>
          {:else}
            <CheckCircle2 class="w-3.5 h-3.5 text-[var(--ok)] shrink-0" />
            <h2 class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              No operational exceptions
            </h2>
          {/if}
        </div>
        {#if cockpit.stale}
          <span class="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[var(--warn-soft)] text-[var(--warn)] border border-[var(--warn-border)]">
            Last known
          </span>
        {/if}
      </div>

      {#if exceptionCount > 0}
        <div class="space-y-1.5">
          {#each blockingRuns as item (item.id)}
            <button
              type="button"
              onclick={() => cockpit.openAttentionItem(item)}
              class="w-full text-left px-3.5 py-2.5 rounded-lg bg-[var(--bg-elev)] hover:bg-[var(--bg-hover)] border border-[var(--err-border)]/70 flex items-center justify-between gap-3 transition-colors cursor-pointer group"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <AlertCircle class="w-3.5 h-3.5 text-[var(--err)] shrink-0" />
                <div class="min-w-0">
                  <div class="text-xs font-medium text-[var(--text-strong)] truncate">{item.title}</div>
                  <div class="text-[11px] text-[var(--text-muted)] truncate">{item.subtitle}</div>
                </div>
              </div>
              <span class="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] group-hover:text-[var(--text-strong)] shrink-0">
                Inspect <ChevronRight class="w-3.5 h-3.5" />
              </span>
            </button>
          {/each}

          {#each lowCapacitySeats as seat (seat.label || seat.provider)}
            <button
              type="button"
              onclick={() => (cockpit.preferencesOpen = true)}
              class="w-full text-left px-3.5 py-2.5 rounded-lg bg-[var(--bg-elev)] hover:bg-[var(--bg-hover)] border border-[var(--warn-border)]/70 flex items-center justify-between gap-3 transition-colors cursor-pointer group"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <AlertTriangle class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
                <div class="min-w-0">
                  <div class="text-xs font-medium text-[var(--text-strong)] truncate">
                    Capacity low on {seat.label || seat.provider} ({seat.remainingPct}% remaining)
                  </div>
                  <div class="text-[11px] text-[var(--text-muted)] truncate">
                    {seat.resetsIn ? `Resets ${seat.resetsIn}` : 'Consider routing routine tasks to another seat'}
                  </div>
                </div>
              </div>
              <span class="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] group-hover:text-[var(--text-strong)] shrink-0">
                Routing <ChevronRight class="w-3.5 h-3.5" />
              </span>
            </button>
          {/each}

          {#if highWaste}
            <div class="px-3.5 py-2.5 rounded-lg bg-[var(--bg-elev)] border border-[var(--warn-border)]/70 flex items-center gap-2.5">
              <AlertTriangle class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
              <div class="text-xs text-[var(--text-strong)]">
                High wasted token share ({(metrics?.wastedTokenPct ?? 0).toFixed(1)}%) — inspect failed or retried runs.
              </div>
            </div>
          {/if}

          {#if qualityAlert}
            <div class="px-3.5 py-2.5 rounded-lg bg-[var(--bg-elev)] border border-[var(--warn-border)]/70 flex items-center gap-2.5">
              <AlertTriangle class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
              <div class="text-xs text-[var(--text-strong)]">
                Code quality drift detected
                {#if health?.driftBadge?.reasons?.length}
                  — {health.driftBadge.reasons[0]}
                {/if}
              </div>
            </div>
          {/if}
        </div>
      {/if}
    </section>

    <!-- Top 3-Column KPI Strip -->
    <div class="grid grid-cols-1 @sm:grid-cols-3 gap-3.5">
      <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-4 space-y-1.5">
        <div class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)]">
          Run Success Rate
        </div>
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <span class="text-2xl font-semibold tabular-nums text-[var(--text-strong)]">
            {metrics?.runSuccessRatePct ?? 0}%
          </span>
          <span class="text-xs font-mono tabular-nums text-[var(--text-muted)]">
            {metrics?.completedRuns ?? 0}/{metrics?.totalRuns ?? 0} runs
          </span>
        </div>
        <div class="text-xs text-[var(--text-dim)]">
          {cockpit.activeRunsCount} active · {metrics?.failedRuns ?? 0} failed
        </div>
      </div>

      <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-4 space-y-1.5">
        <div class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)]">
          Token-Eq Spend
        </div>
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <span class="text-2xl font-semibold tabular-nums text-[var(--text-strong)]">
            ${(metrics?.tokenEquivalentCostUsd ?? 0).toFixed(2)}
          </span>
          <span class="text-xs font-mono tabular-nums text-[var(--text-muted)]">
            {tokensPerCompleted ? `${fmtTokens(tokensPerCompleted)}/run` : `${fmtTokens(metrics?.totalTokens ?? 0)} tok`}
          </span>
        </div>
        <div class="text-xs text-[var(--text-dim)]">
          Real API: ${(metrics?.realApiSpendUsd ?? 0).toFixed(2)} · Wasted {(metrics?.wastedTokenPct ?? 0).toFixed(1)}%
        </div>
      </div>

      <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-4 space-y-1.5">
        <div class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)]">
          Local Free Share
        </div>
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <span class="text-2xl font-semibold tabular-nums text-[var(--ok)]">
            {metrics?.localFreeSharePct ?? 0}%
          </span>
          <span class="text-xs font-mono tabular-nums text-[var(--text-muted)]">
            {fmtTokens(metrics?.localFreeTokens ?? 0)} tok
          </span>
        </div>
        <div class="text-xs text-[var(--text-dim)]">Offloaded from cloud seats</div>
      </div>
    </div>

    <!-- Standalone Code Quality Board -->
    <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3.5">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          Code Quality
        </h2>
        {#if metrics?.codeQuality.headline}
          <span class="text-xs text-[var(--text-dim)]">{metrics.codeQuality.headline}</span>
        {/if}
      </div>

      {#if (metrics?.codeQuality.rows.length ?? 0) === 0}
        <p class="text-xs text-[var(--text-dim)] py-2">
          {health?.snapshotCount ?? 0} quality snapshots indexed.
        </p>
      {:else}
        <div class="divide-y divide-[var(--border)]">
          {#each metrics?.codeQuality.rows ?? [] as row}
            <div class="py-2.5 flex items-center justify-between gap-4 text-xs">
              <div class="min-w-0">
                <div class="font-medium text-[var(--text-strong)]">{row.metric}</div>
                {#if row.note}
                  <div class="text-[11px] text-[var(--text-dim)]">{row.note}</div>
                {/if}
              </div>
              <div class="text-right shrink-0 font-mono tabular-nums">
                <span class={stateColor(row.state)}>{row.value}</span>
                <span class="text-[var(--text-dim)]"> / {row.target}</span>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      {#if (health?.topWorstFunctions?.length ?? 0) > 0}
        <details class="pt-2 border-t border-[var(--border)]">
          <summary class="text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] cursor-pointer select-none">
            Complexity hotspots ({health?.topWorstFunctions.length})
          </summary>
          <div class="mt-2.5 divide-y divide-[var(--border)] text-xs font-mono">
            {#each health?.topWorstFunctions ?? [] as fn}
              <div class="py-1.5 flex items-center justify-between gap-3">
                <span class="text-[var(--text-strong)] truncate">{fn.file}:{fn.line} · {fn.name}</span>
                <span class="text-[var(--warn)] tabular-nums shrink-0">cog {fn.cognitive}</span>
              </div>
            {/each}
          </div>
        </details>
      {/if}
    </section>

    <!-- Merge Queue & Trunk Promotion -->
    <section aria-label="Merge Queue" class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <GitMerge class="w-4 h-4 text-[var(--accent)]" />
          <h2 class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Merge Queue &amp; Promotion
          </h2>
          <span
            class="text-[10px] font-medium px-2 py-0.5 rounded-full border {mergeQueue.paused
              ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
              : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'}"
          >
            {mergeQueue.paused ? 'Paused' : 'Active'}
          </span>
        </div>
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            onclick={() => cockpit.promoteActiveProject()}
            class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-[var(--bg-deep)] hover:bg-[var(--bg-hover)] text-[var(--text-strong)] border border-[var(--border)] cursor-pointer"
            title="Run Gate 1 and promote dev to main"
          >
            <ArrowUpRight class="w-3 h-3" />
            Promote dev → main
          </button>
          <button
            type="button"
            onclick={() => cockpit.toggleMergeQueuePause(!mergeQueue.paused)}
            class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-[var(--bg-deep)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-strong)] border border-[var(--border)] cursor-pointer"
          >
            {#if mergeQueue.paused}
              <Play class="w-3 h-3" />
              Resume Queue
            {:else}
              <Pause class="w-3 h-3" />
              Pause Queue
            {/if}
          </button>
        </div>
      </div>

      {#if mergeQueue.entries.length === 0}
        <p class="text-xs text-[var(--text-dim)] py-2">
          Merge queue is clear. Finished commits land into parallel lanes and promote to main after Gate 1.
        </p>
      {:else}
        <div class="space-y-2">
          {#each mergeQueue.entries as entry (entry.entry_id)}
            <div class="rounded-lg bg-[var(--bg-deep)] border border-[var(--border)] px-3 py-2.5 space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="text-xs font-mono font-medium text-[var(--text-strong)] truncate" title={entry.branch}>
                    {entry.branch}
                  </span>
                  <span
                    class="shrink-0 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono border {entry.lane === 'serial_critical'
                      ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                      : 'bg-[var(--bg-elev)] text-[var(--text-muted)] border-[var(--border)]'}"
                  >
                    {entry.lane}
                  </span>
                </div>
                <span class="text-[11px] font-medium text-[var(--text-strong)] shrink-0">
                  {entry.status}
                </span>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="text-[10px] font-mono text-[var(--text-dim)]">
                    {entry.project} · {entry.candidate_sha.slice(0, 8)} → {entry.base_branch}
                  </div>
                  {#if entry.reason}
                    <div class="text-[10px] text-amber-400/90 truncate max-w-[340px]" title={entry.reason}>
                      {entry.reason}
                    </div>
                  {/if}
                </div>
                {#if ['queued', 'reconciling', 'verifying_gate0', 'waiting_approval', 'paused'].includes(entry.status)}
                  <div class="inline-flex items-center gap-1 shrink-0">
                    {#if entry.lane !== 'serial_critical'}
                      <button
                        type="button"
                        onclick={() => cockpit.forceSerialMergeEntry(entry.entry_id)}
                        class="inline-flex items-center gap-0.5 px-2 py-0.5 rounded text-[10px] text-[var(--text-muted)] hover:text-amber-400 hover:bg-[var(--bg-hover)] border border-[var(--border)] cursor-pointer"
                        title="Force into serial_critical lane"
                      >
                        <ShieldAlert class="w-3 h-3" />
                        Serial
                      </button>
                    {/if}
                    <button
                      type="button"
                      onclick={() => cockpit.evictMergeEntry(entry.entry_id)}
                      class="inline-flex items-center gap-0.5 px-2 py-0.5 rounded text-[10px] text-[var(--text-muted)] hover:text-red-400 hover:bg-[var(--bg-hover)] border border-[var(--border)] cursor-pointer"
                      title="Evict from merge queue"
                    >
                      <XCircle class="w-3 h-3" />
                      Evict
                    </button>
                  </div>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <!-- Model & Seat Breakdown -->
    <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3">
      <h2 class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
        Model &amp; Seat Breakdown
      </h2>
      {#if (metrics?.modelBreakdown.length ?? 0) === 0}
        <p class="text-xs text-[var(--text-dim)] py-3">No model usage recorded yet.</p>
      {:else}
        <div class="overflow-x-auto">
          <table class="w-full text-xs">
            <thead>
              <tr class="text-left text-[var(--text-dim)] border-b border-[var(--border)]">
                <th class="pb-2 font-medium">Model</th>
                <th class="pb-2 font-medium text-right">In / Out</th>
                <th class="pb-2 font-medium text-right">Total</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[var(--border)]">
              {#each metrics?.modelBreakdown ?? [] as row}
                <tr>
                  <td class="py-2 pr-3 font-mono text-[var(--text-strong)]">{row.model}</td>
                  <td class="py-2 px-2 font-mono tabular-nums text-right text-[var(--text-muted)]">
                    {fmtTokens(row.inTokens)} / {fmtTokens(row.outTokens)}
                  </td>
                  <td class="py-2 pl-2 font-mono tabular-nums text-right text-[var(--text-strong)]">
                    ${row.totalUsd.toFixed(2)}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  </div>
</div>
