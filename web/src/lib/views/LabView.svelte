<script lang="ts">
  import { CheckCircle2, ChevronRight, Clock, Database, FlaskConical, X } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';
  import type { EvalExperiment, ExperimentMetricRow } from '../types';

  let experiments = $derived(cockpit.snapshot?.lab.experiments ?? []);
  let selected = $state<EvalExperiment | null>(null);

  function statusStyle(status: string): string {
    const s = status.toLowerCase();
    if (s === 'adopted' || s === 'completed' || s === 'promote' || s === 'b_better') {
      return 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok-border)]';
    }
    if (s === 'running') {
      return 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]';
    }
    return 'bg-[var(--bg-card)] text-[var(--text-muted)] border-[var(--border)]';
  }

  function fmtNum(v: unknown): string {
    if (typeof v === 'number') {
      return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(2);
    }
    return String(v ?? '—');
  }

  function deriveMetrics(exp: EvalExperiment): ExperimentMetricRow[] {
    if (exp.metricRows && exp.metricRows.length > 0) return exp.metricRows;
    const m = exp.metrics ?? {};
    const rows: ExperimentMetricRow[] = [];

    if (typeof m.raw_tokens_per_task_a === 'number' && typeof m.raw_tokens_per_task_b === 'number') {
      const pct = ((m.raw_tokens_per_task_b - m.raw_tokens_per_task_a) / m.raw_tokens_per_task_a) * 100;
      rows.push({
        metric: 'Raw tokens / task',
        control: fmtNum(m.raw_tokens_per_task_a),
        treatment: fmtNum(m.raw_tokens_per_task_b),
        delta: `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`,
        improved: pct <= 0,
      });
    }
    if (typeof m.weighted_tau_per_task_a === 'number' && typeof m.weighted_tau_per_task_b === 'number') {
      const pct = ((m.weighted_tau_per_task_b - m.weighted_tau_per_task_a) / m.weighted_tau_per_task_a) * 100;
      rows.push({
        metric: 'Weighted τ / task',
        control: fmtNum(m.weighted_tau_per_task_a),
        treatment: fmtNum(m.weighted_tau_per_task_b),
        delta: `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`,
        improved: pct <= 0,
      });
    }
    if (typeof m.score_a_pct === 'number' && typeof m.score_b_pct === 'number') {
      const diff = m.score_b_pct - m.score_a_pct;
      rows.push({
        metric: 'Task pass score',
        control: `${m.score_a_pct}%`,
        treatment: `${m.score_b_pct}%`,
        delta: `${diff >= 0 ? '+' : ''}${diff}%`,
        improved: diff >= 0,
      });
    }

    const qg = m.quality_gate as Record<string, unknown> | undefined;
    if (qg) {
      if (typeof qg.resourceDeltaPct === 'number') {
        rows.push({
          metric: 'Resource spend delta',
          control: 'Baseline (100%)',
          treatment: `${(100 + qg.resourceDeltaPct).toFixed(1)}%`,
          delta: `${qg.resourceDeltaPct.toFixed(2)}%`,
          improved: qg.resourceDeltaPct < 0,
        });
      }
      if (typeof qg.deltaQ === 'number') {
        rows.push({
          metric: 'Quality delta (ΔQ)',
          control: '0.00',
          treatment: fmtNum(qg.deltaQ),
          delta: qg.verdict ? String(qg.verdict) : 'non-inferior',
          improved: true,
        });
      }
    }
    if (typeof m.holding_cost_reduction_fold === 'number') {
      rows.push({
        metric: 'Holding cost reduction',
        control: '1.0×',
        treatment: `${m.holding_cost_reduction_fold.toFixed(1)}×`,
        delta: `${m.holding_cost_reduction_fold.toFixed(1)}× lower`,
        improved: true,
      });
    }
    if (typeof m.lymph_passes === 'string') {
      rows.push({
        metric: 'Lymph verification',
        control: '—',
        treatment: m.lymph_passes,
        delta: 'pass',
        improved: true,
      });
    }
    return rows;
  }

  function deriveJustification(exp: EvalExperiment): string {
    if (exp.justification) return exp.justification;
    const m = exp.metrics ?? {};
    const qg = m.quality_gate as Record<string, unknown> | undefined;
    if (typeof qg?.reason === 'string') return qg.reason;
    if (typeof m.takeaway === 'string') return m.takeaway;
    return `Verdict: ${exp.verdict || exp.status}`;
  }

  function deriveDatasetSummary(exp: EvalExperiment): { name: string; sampleSize: number; description: string } | null {
    if (exp.dataset) return exp.dataset;
    const m = exp.metrics ?? {};
    const qg = m.quality_gate as Record<string, unknown> | undefined;
    const n =
      (typeof qg?.taskClusterCount === 'number' ? qg.taskClusterCount : null) ??
      (typeof exp.config_a?.tasks === 'number' ? (exp.config_a.tasks as number) : null);
    if (!n) return null;
    const reps = typeof qg?.replicates === 'number' ? ` · ${qg.replicates.toLocaleString()} bootstrap replicates` : '';
    return {
      name: exp.eval_type,
      sampleSize: n,
      description: `Evaluated across ${n} matched task clusters comparing Control vs. Treatment${reps}.`,
    };
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && selected) selected = null;
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="h-full overflow-y-auto px-4 sm:px-8 py-6">
  <div class="max-w-4xl mx-auto space-y-5">
    <!-- Header -->
    <div class="flex items-center justify-between gap-3">
      <div class="space-y-0.5">
        <h1 class="text-base font-semibold tracking-tight text-[var(--text-strong)]">Experiments</h1>
        <p class="text-xs text-[var(--text-muted)]">
          Paper trail of factory experiments — click any experiment to inspect its setup, dataset, metrics, and justification.
        </p>
      </div>
      <span class="text-xs font-mono tabular-nums text-[var(--text-dim)] shrink-0">
        {experiments.length} total
      </span>
    </div>

    <!-- Experiments Paper Trail List -->
    {#if experiments.length === 0}
      <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-8 text-center text-xs text-[var(--text-dim)]">
        No experiments recorded yet.
      </div>
    {:else}
      <div class="space-y-2.5">
        {#each experiments as exp (exp.experiment_id)}
          <button
            type="button"
            onclick={() => (selected = exp)}
            class="w-full text-left rounded-xl bg-[var(--bg-elev)] hover:bg-[var(--bg-card)] border border-[var(--border)] hover:border-[var(--border-strong)] p-4 transition-colors cursor-pointer group"
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="space-y-1 min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-[11px] font-medium px-2 py-0.5 rounded-full border capitalize {statusStyle(exp.verdict || exp.status)}">
                    {exp.verdict || exp.status}
                  </span>
                  <span class="text-xs font-semibold text-[var(--text-strong)]">
                    {exp.name}
                  </span>
                </div>
                <div class="text-xs text-[var(--text-muted)]">
                  {exp.arm_a_label} <span class="text-[var(--text-dim)] mx-1">vs</span> {exp.arm_b_label}
                </div>
              </div>

              <div class="flex items-center gap-3 shrink-0">
                <span class="text-[11px] font-mono text-[var(--text-dim)]">
                  {exp.created_at.slice(0, 10)}
                </span>
                <ChevronRight class="w-4 h-4 text-[var(--text-dim)] group-hover:text-[var(--text-strong)] transition-colors" />
              </div>
            </div>
          </button>
        {/each}
      </div>
    {/if}
  </div>
</div>

<!-- Experiment Lab Notebook Detail Modal -->
{#if selected}
  {@const rows = deriveMetrics(selected)}
  {@const ds = deriveDatasetSummary(selected)}
  {@const justification = deriveJustification(selected)}
  <div class="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6" role="dialog" aria-label={selected.name}>
    <button
      type="button"
      aria-label="Close experiment detail"
      class="fixed inset-0 bg-black/65"
      onclick={() => (selected = null)}
    ></button>

    <div
      class="relative z-10 w-full max-w-2xl max-h-[88vh] flex flex-col rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
    >
      <!-- Modal Header -->
      <div class="px-5 py-4 border-b border-[var(--border)] bg-[var(--bg-rail)] flex items-start justify-between gap-3">
        <div class="space-y-1 min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <FlaskConical class="w-4 h-4 text-[var(--accent)] shrink-0" />
            <span class="text-[11px] font-medium px-2 py-0.5 rounded-full border capitalize {statusStyle(selected.verdict || selected.status)}">
              {selected.verdict || selected.status}
            </span>
            <span class="text-xs font-mono text-[var(--text-dim)]">{selected.eval_type}</span>
            <span class="text-xs font-mono text-[var(--text-dim)]">· {selected.created_at.slice(0, 10)}</span>
          </div>
          <h2 class="text-base font-semibold text-[var(--text-strong)] leading-snug">
            {selected.name}
          </h2>
        </div>
        <button
          type="button"
          aria-label="Close"
          onclick={() => (selected = null)}
          class="p-1.5 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      <!-- Modal Scrollable Body -->
      <div class="flex-1 overflow-y-auto p-5 space-y-5">
        <!-- 1. Hypothesis / Purpose -->
        {#if selected.hypothesis}
          <section class="space-y-1.5">
            <h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
              Why It Was Run (Hypothesis)
            </h3>
            <p class="text-sm text-[var(--text)] leading-relaxed">{selected.hypothesis}</p>
          </section>
        {/if}

        <!-- 2. Experiment Setup (Control vs Treatment + Specific Dataset) -->
        <section class="space-y-2.5">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
            Experiment Setup
          </h3>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div class="rounded-lg bg-[var(--bg-card)] border border-[var(--border)] p-3 space-y-2">
              <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
                Control (Arm A)
              </div>
              <div class="text-xs font-medium text-[var(--text-strong)]">{selected.arm_a_label}</div>
              {#if selected.config_a}
                <div class="flex flex-wrap gap-1 pt-0.5">
                  {#each Object.entries(selected.config_a) as [k, v]}
                    <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-muted)]">
                      {k}={String(v)}
                    </span>
                  {/each}
                </div>
              {/if}
            </div>
            <div class="rounded-lg bg-[var(--bg-card)] border border-[var(--accent-border)] p-3 space-y-2">
              <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--accent)]">
                Treatment (Arm B)
              </div>
              <div class="text-xs font-medium text-[var(--text-strong)]">{selected.arm_b_label}</div>
              {#if selected.config_b}
                <div class="flex flex-wrap gap-1 pt-0.5">
                  {#each Object.entries(selected.config_b) as [k, v]}
                    <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-muted)]">
                      {k}={String(v)}
                    </span>
                  {/each}
                </div>
              {/if}
            </div>
          </div>

          {#if ds}
            <div class="rounded-lg bg-[var(--bg-deep)]/70 border border-[var(--border)] p-3.5 space-y-1">
              <div class="flex items-center justify-between gap-2 text-xs">
                <span class="flex items-center gap-1.5 font-medium text-[var(--text-strong)]">
                  <Database class="w-3.5 h-3.5 text-[var(--accent-2)]" />
                  Dataset: <span class="font-mono">{ds.name}</span>
                </span>
                <span class="text-[11px] font-mono tabular-nums text-[var(--text-muted)]">
                  n = {ds.sampleSize}
                </span>
              </div>
              <p class="text-xs text-[var(--text-muted)] leading-relaxed">{ds.description}</p>
            </div>
          {/if}
        </section>

        <!-- 3. Metrics & Proof -->
        {#if rows.length > 0}
          <section class="space-y-2">
            <h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
              Metrics &amp; Proof
            </h3>
            <div class="rounded-lg border border-[var(--border)] overflow-hidden">
              <table class="w-full text-xs">
                <thead>
                  <tr class="bg-[var(--bg-card)] text-left text-[var(--text-dim)] border-b border-[var(--border)]">
                    <th class="py-2 px-3 font-medium">Metric</th>
                    <th class="py-2 px-3 font-medium text-right">Control</th>
                    <th class="py-2 px-3 font-medium text-right">Treatment</th>
                    <th class="py-2 px-3 font-medium text-right">Delta</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-[var(--border)]">
                  {#each rows as row}
                    <tr>
                      <td class="py-2 px-3 text-[var(--text-strong)]">{row.metric}</td>
                      <td class="py-2 px-3 font-mono tabular-nums text-right text-[var(--text-muted)]">{row.control}</td>
                      <td class="py-2 px-3 font-mono tabular-nums text-right text-[var(--text-strong)]">{row.treatment}</td>
                      <td class="py-2 px-3 font-mono tabular-nums text-right {row.improved === false ? 'text-[var(--warn)]' : 'text-[var(--ok)]'}">
                        {row.delta}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </section>
        {/if}

        <!-- 4. Justification & Paper Trail -->
        <section class="rounded-lg bg-[var(--bg-card)]/70 border border-[var(--border)] p-3.5 space-y-1.5">
          <div class="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            {#if selected.status === 'running'}
              <Clock class="w-3.5 h-3.5 text-[var(--accent)]" />
              Current Readout
            {:else}
              <CheckCircle2 class="w-3.5 h-3.5 text-[var(--ok)]" />
              Justification &amp; Decision
            {/if}
          </div>
          <p class="text-xs text-[var(--text-muted)] leading-relaxed">{justification}</p>
        </section>
      </div>
    </div>
  </div>
{/if}
