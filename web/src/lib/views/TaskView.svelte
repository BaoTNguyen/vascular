<script lang="ts">
  import {
    AlertCircle,
    ArrowLeft,
    CheckCircle2,
    Copy,
    ExternalLink,
    GitFork,
    OctagonX,
    Play,
    RotateCcw,
    Send,
    Terminal,
    Trash2,
    XCircle,
  } from '@lucide/svelte';
  import VisualEvidence from '../components/VisualEvidence.svelte';
  import { cockpit } from '../store.svelte';

  type SubTab = 'overview' | 'changes' | 'activity';
  type ComposerMode = 'steer' | 'queue' | 'fork';

  let subTab = $state<SubTab>('overview');
  let composerMode = $state<ComposerMode>('steer');
  let input = $state('');

  let detail = $derived(cockpit.runDetail);
  let run = $derived(detail?.run);
  let editors = $derived(cockpit.snapshot?.editors ?? []);
  let diffFiles = $derived(cockpit.runDiff?.files ?? []);
  let spans = $derived(cockpit.runTrace?.spans ?? []);
  let verdicts = $derived(detail?.verdicts ?? []);
  let totalUs = $derived(Math.max(1, cockpit.runTrace?.totalDurationUs ?? 1));

  let runTitle = $derived.by(() => {
    if (!run) return '';
    if (run.title) return run.title;
    if (run.idempotency_key) {
      return run.idempotency_key
        .replace(/^goal[-_]/, '')
        .replace(/[-_]+/g, ' ')
        .replace(/^\w/, (c) => c.toUpperCase());
    }
    return run.run_id;
  });

  let runModel = $derived(run?.model ?? run?.seat_id ?? 'auto');
  let passedChecks = $derived(verdicts.filter((v) => v.status === 'pass').length);
  let failedChecks = $derived(verdicts.filter((v) => v.status !== 'pass'));

  function statusLabel(status: string): string {
    if (['failed', 'error', 'needs_review', 'awaiting_review', 'stalled'].includes(status)) {
      return 'Needs Review';
    }
    if (status === 'running') return 'Running';
    if (status === 'queued') return 'Queued';
    return 'Done';
  }

  function statusStyle(status: string): string {
    if (['failed', 'error', 'needs_review', 'awaiting_review', 'stalled'].includes(status)) {
      return 'bg-[var(--warn-soft)] text-[var(--warn)] border-[var(--warn-border)]';
    }
    if (status === 'running' || status === 'queued') {
      return 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]';
    }
    return 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok-border)]';
  }

  async function submitComposer() {
    if (!run) return;
    const msg = input.trim();
    if (!msg && composerMode !== 'fork') return;
    input = '';
    if (composerMode === 'steer') await cockpit.steerRun(run.run_id, msg);
    else if (composerMode === 'queue') await cockpit.enqueueTurn(run.run_id, msg);
    else await cockpit.forkRun(run.run_id, msg || undefined);
  }

  async function copyResumeCmd() {
    if (!cockpit.rexHandoff?.resume_command.length) return;
    try {
      await navigator.clipboard.writeText(cockpit.rexHandoff.resume_command.join(' '));
      cockpit.showToast('Copied resume command');
    } catch {
      cockpit.showToast('Copy failed — select text manually');
    }
  }
</script>

<div class="flex flex-col h-full">
  {#if !run}
    <div class="flex-1 flex items-center justify-center text-sm text-[var(--text-dim)]">
      Select a run from the left pane to inspect its overview and changes.
    </div>
  {:else}
    <!-- Infinitary TaskRecord-inspired Header -->
    <div class="px-4 sm:px-8 py-4 border-b border-[var(--border)] bg-[var(--bg-elev)]/60 space-y-3">
      <div class="max-w-4xl mx-auto flex flex-wrap items-start justify-between gap-3">
        <div class="flex items-start gap-2.5 min-w-0">
          <button
            type="button"
            onclick={() => cockpit.backFromTask()}
            title="Back"
            class="mt-0.5 p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <ArrowLeft class="w-4 h-4" />
          </button>
          <div class="space-y-1 min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[11px] font-medium px-2 py-0.5 rounded-full border {statusStyle(run.status)}">
                {statusLabel(run.status)}
              </span>
              <span class="text-xs text-[var(--text-muted)]">{runModel}</span>
              <span class="text-xs font-mono tabular-nums text-[var(--text-dim)]">
                ${run.cost_usd.toFixed(2)}
              </span>
            </div>
            <h1 class="text-base font-semibold text-[var(--text-strong)] leading-snug">
              {runTitle}
            </h1>
          </div>
        </div>

        <!-- Clean Actions: Editor, Rex Handoff, Stop (no Reflect) -->
        <div class="flex flex-wrap items-center gap-1.5">
          {#if editors.length > 0}
            <div class="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] overflow-hidden">
              <select
                aria-label="Choose editor"
                bind:value={cockpit.selectedEditorId}
                class="px-2 py-1.5 text-xs bg-transparent text-[var(--text-strong)] focus:outline-none"
              >
                {#each editors as ed}
                  <option value={ed.id} disabled={!ed.available}>
                    {ed.label}{ed.available ? '' : ' (not installed)'}
                  </option>
                {/each}
              </select>
              <button
                type="button"
                onclick={() => cockpit.openInEditor(run.run_id, cockpit.selectedEditorId)}
                class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border-l border-[var(--border)] text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <ExternalLink class="w-3.5 h-3.5" />
                Open
              </button>
            </div>
          {/if}

          {#if run.writer_owner?.includes('editor')}
            <button
              type="button"
              onclick={() => cockpit.returnFromEditor(run.run_id)}
              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--ok-soft)] text-[var(--ok)] border border-[var(--ok-border)] cursor-pointer"
            >
              <RotateCcw class="w-3.5 h-3.5" />
              Return Editor
            </button>
          {/if}

          {#if run.writer_owner?.includes('rex')}
            <button
              type="button"
              onclick={() => cockpit.returnFromRex(run.run_id)}
              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--rex-soft)] text-[var(--rex)] border border-[var(--rex-border)] cursor-pointer"
            >
              <RotateCcw class="w-3.5 h-3.5" />
              Return Rex
            </button>
          {:else}
            <button
              type="button"
              onclick={() => cockpit.handoffToRex(run.run_id)}
              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--rex-soft)] text-[var(--rex)] border border-[var(--rex-border)] hover:brightness-110 cursor-pointer"
            >
              <Terminal class="w-3.5 h-3.5" />
              Handoff Rex
            </button>
          {/if}

          {#if run.status === 'running'}
            <button
              type="button"
              onclick={() => cockpit.stopRun(run.run_id)}
              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--err-soft)] text-[var(--err)] border border-[var(--err-border)] hover:brightness-110 cursor-pointer"
            >
              <OctagonX class="w-3.5 h-3.5" />
              Stop
            </button>
          {/if}
        </div>
      </div>

      <!-- Rex Handoff Resume Command Banner -->
      {#if cockpit.rexHandoff}
        <div class="max-w-4xl mx-auto rounded-lg bg-[var(--rex-soft)] border border-[var(--rex-border)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <span class="font-medium text-[var(--rex)]">Rex handoff ready ({cockpit.rexHandoff.rex_label}):</span>
            <code class="ml-2 font-mono text-[var(--text-strong)] break-all">
              {cockpit.rexHandoff.resume_command.join(' ')}
            </code>
          </div>
          <button
            type="button"
            onclick={copyResumeCmd}
            class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--bg-elev)] border border-[var(--border-strong)] text-[var(--text-strong)] cursor-pointer shrink-0"
          >
            <Copy class="w-3 h-3" />
            Copy
          </button>
        </div>
      {/if}

      <!-- 3 Clean Executive Tabs: Overview, Changes, Activity -->
      <div class="max-w-4xl mx-auto flex gap-1">
        {#each [
          ['overview', 'Overview'],
          ['changes', `Changes (${diffFiles.length})`],
          ['activity', 'Activity'],
        ] as [id, label]}
          <button
            type="button"
            onclick={() => (subTab = id as SubTab)}
            class="px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer {subTab === id
              ? 'bg-[var(--bg-card)] text-[var(--text-strong)] border border-[var(--border-strong)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-strong)] border border-transparent'}"
          >
            {label}
          </button>
        {/each}
      </div>
    </div>

    <!-- Body -->
    <div class="flex-1 overflow-y-auto px-4 sm:px-8 py-5">
      <div class="max-w-4xl mx-auto space-y-4">
        {#if subTab === 'overview'}
          <!-- Executive Summary / Context -->
          <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-2.5">
            <div class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Summary
            </div>
            <p class="text-sm text-[var(--text)] leading-relaxed">
              {run.summary ??
                'This run is executing in an isolated worktree. Inspect verification checks below or switch to Changes to review modified files.'}
            </p>
          </section>

          <!-- Compact Fact Strip -->
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div class="rounded-lg bg-[var(--bg-elev)] border border-[var(--border)] p-3.5">
              <div class="text-[11px] text-[var(--text-dim)]">Model</div>
              <div class="mt-1 text-xs font-medium text-[var(--text-strong)] truncate">{runModel}</div>
            </div>
            <div class="rounded-lg bg-[var(--bg-elev)] border border-[var(--border)] p-3.5">
              <div class="text-[11px] text-[var(--text-dim)]">Spend</div>
              <div class="mt-1 text-xs font-mono tabular-nums text-[var(--text-strong)]">
                ${run.cost_usd.toFixed(2)}
              </div>
            </div>
            <div class="rounded-lg bg-[var(--bg-elev)] border border-[var(--border)] p-3.5">
              <div class="text-[11px] text-[var(--text-dim)]">Checks</div>
              <div class="mt-1 text-xs font-mono tabular-nums {failedChecks.length > 0 ? 'text-[var(--err)]' : 'text-[var(--ok)]'}">
                {passedChecks}/{verdicts.length} passed
              </div>
            </div>
            <div class="rounded-lg bg-[var(--bg-elev)] border border-[var(--border)] p-3.5">
              <div class="text-[11px] text-[var(--text-dim)]">Files Changed</div>
              <div class="mt-1 text-xs font-mono tabular-nums text-[var(--text-strong)]">
                {diffFiles.length}
              </div>
            </div>
          </div>

          <!-- Visual Evidence (Screenshots, Playwright Browsing, Interactive HTML) -->
          {#if run.evidence && run.evidence.length > 0}
            <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3">
              <div class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Visual Evidence
              </div>
              <VisualEvidence items={run.evidence} />
            </section>
          {/if}

          <!-- Verification & Proof -->
          {#if verdicts.length > 0}
            <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3">
              <div class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Verification &amp; Evidence
              </div>
              <div class="divide-y divide-[var(--border)]">
                {#each verdicts as v}
                  <div class="py-2 flex items-center justify-between gap-3 text-xs">
                    <span class="flex items-center gap-2 text-[var(--text-strong)]">
                      {#if v.status === 'pass'}
                        <CheckCircle2 class="w-3.5 h-3.5 text-[var(--ok)] shrink-0" />
                      {:else}
                        <XCircle class="w-3.5 h-3.5 text-[var(--err)] shrink-0" />
                      {/if}
                      {v.check_name}
                    </span>
                    <span class="font-mono text-[11px] {v.status === 'pass' ? 'text-[var(--ok)]' : 'text-[var(--err)]'}">
                      {v.status}
                    </span>
                  </div>
                {/each}
              </div>
            </section>
          {/if}
        {:else if subTab === 'changes'}
          {#if diffFiles.length === 0}
            <p class="text-xs text-[var(--text-dim)]">No code changes recorded for this run yet.</p>
          {:else}
            {#each diffFiles as file (file.path)}
              <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] overflow-hidden">
                <div class="px-4 py-2.5 bg-[var(--bg-card)] border-b border-[var(--border)] flex items-center justify-between gap-3 text-xs font-mono">
                  <span class="text-[var(--text-strong)] truncate">{file.path}</span>
                  <div class="flex items-center gap-3 shrink-0">
                    <span class="tabular-nums">
                      <span class="text-[var(--ok)]">+{file.added}</span>
                      <span class="text-[var(--err)] ml-1.5">-{file.removed}</span>
                    </span>
                    {#if cockpit.selectedEditorId}
                      <button
                        type="button"
                        onclick={() => cockpit.openInEditor(run.run_id, cockpit.selectedEditorId, file.path)}
                        class="text-[11px] px-2 py-0.5 rounded bg-[var(--bg-elev)] border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-strong)] cursor-pointer"
                      >
                        Open file
                      </button>
                    {/if}
                  </div>
                </div>
                <pre class="p-3.5 text-xs font-mono overflow-x-auto leading-relaxed bg-[var(--bg-deep)]">{#each (file.hunkDiff || file.fullContextDiff).split('\n') as line}<div class={line.startsWith('+') && !line.startsWith('+++') ? 'text-[var(--ok)] bg-[var(--ok-soft)] px-1' : line.startsWith('-') && !line.startsWith('---') ? 'text-[var(--err)] bg-[var(--err-soft)] px-1' : 'text-[var(--text-muted)] px-1'}>{line}</div>{/each}</pre>
              </div>
            {/each}
          {/if}
        {:else}
          <!-- Activity Timeline (steps + timing + queued follow-ups) -->
          {#if spans.length > 0}
            <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3">
              <div class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Execution Timeline
              </div>
              <div class="space-y-2.5">
                {#each spans as sp (sp.id)}
                  {@const leftPct = (sp.start_offset_us / totalUs) * 100}
                  {@const widthPct = Math.max(2, (sp.duration_us / totalUs) * 100)}
                  <div class="space-y-1">
                    <div class="flex items-center justify-between text-xs">
                      <span class="text-[var(--text-strong)] truncate">{sp.label || sp.kind}</span>
                      <span class="text-[11px] font-mono text-[var(--text-dim)] tabular-nums">
                        {(sp.duration_us / 1000).toFixed(0)} ms
                      </span>
                    </div>
                    <div class="h-1.5 rounded bg-[var(--bg-deep)] relative overflow-hidden">
                      <div
                        class="absolute top-0 bottom-0 rounded bg-[var(--accent)]/80"
                        style="left: {leftPct}%; width: {widthPct}%"
                      ></div>
                    </div>
                  </div>
                {/each}
              </div>
            </section>
          {/if}

          {#if cockpit.runQueue.length > 0}
            <section class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-5 space-y-3">
              <div class="flex items-center justify-between">
                <div class="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Queued Follow-ups ({cockpit.runQueue.length})
                </div>
                <div class="flex gap-1.5">
                  <button
                    type="button"
                    onclick={() => cockpit.resumeQueue(run.run_id)}
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs bg-[var(--ok-soft)] text-[var(--ok)] border border-[var(--ok-border)] cursor-pointer"
                  >
                    <Play class="w-3 h-3" />
                    Resume
                  </button>
                  <button
                    type="button"
                    onclick={() => cockpit.drainQueue(run.run_id)}
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs bg-[var(--err-soft)] text-[var(--err)] border border-[var(--err-border)] cursor-pointer"
                  >
                    <Trash2 class="w-3 h-3" />
                    Drain
                  </button>
                </div>
              </div>
              <div class="space-y-2">
                {#each cockpit.runQueue as q (q.id)}
                  <div class="rounded-lg bg-[var(--bg-card)] border border-[var(--border)] px-3.5 py-2.5 text-xs flex items-center justify-between gap-3">
                    <span class="text-[var(--text-strong)]">{q.message}</span>
                    <span class="font-mono text-[11px] text-[var(--text-dim)] shrink-0">{q.status}</span>
                  </div>
                {/each}
              </div>
            </section>
          {/if}

          {#if spans.length === 0 && cockpit.runQueue.length === 0}
            <div class="flex items-center gap-2 text-xs text-[var(--text-dim)]">
              <AlertCircle class="w-3.5 h-3.5" />
              No activity recorded yet.
            </div>
          {/if}
        {/if}
      </div>
    </div>

    <!-- Steer / Queue / Fork Composer -->
    <div class="border-t border-[var(--border)] bg-[var(--bg-rail)]/80 px-4 sm:px-8 py-3">
      <form
        onsubmit={(e) => {
          e.preventDefault();
          void submitComposer();
        }}
        class="max-w-4xl mx-auto flex flex-wrap sm:flex-nowrap items-center gap-2"
      >
        <div class="inline-flex rounded-lg bg-[var(--bg-elev)] border border-[var(--border)] p-0.5 shrink-0">
          {#each ['steer', 'queue', 'fork'] as m}
            <button
              type="button"
              onclick={() => (composerMode = m as ComposerMode)}
              class="px-2.5 py-1 rounded-md text-xs font-medium capitalize transition-colors cursor-pointer {composerMode === m
                ? 'bg-[var(--bg-card)] text-[var(--text-strong)]'
                : 'text-[var(--text-dim)] hover:text-[var(--text-strong)]'}"
            >
              {m}
            </button>
          {/each}
        </div>

        <input
          bind:value={input}
          placeholder={composerMode === 'steer'
            ? 'Give this run an instruction...'
            : composerMode === 'queue'
              ? 'Queue a follow-up turn...'
              : 'Optional direction for forked run...'}
          class="flex-1 min-w-[200px] px-3.5 py-2 rounded-lg text-xs bg-[var(--bg-elev)] border border-[var(--border-strong)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
        />
        <button
          type="submit"
          class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer shrink-0"
        >
          {#if composerMode === 'fork'}
            <GitFork class="w-3.5 h-3.5" />
            Fork
          {:else}
            <Send class="w-3.5 h-3.5" />
            {composerMode === 'steer' ? 'Send' : 'Queue'}
          {/if}
        </button>
      </form>
    </div>
  {/if}
</div>
