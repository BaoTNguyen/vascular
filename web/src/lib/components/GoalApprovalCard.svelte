<script lang="ts">
  import {
    AlertTriangle,
    Check,
    ChevronDown,
    ChevronRight,
    Layers,
    Loader2,
    MessageCircleQuestion,
    RotateCcw,
    X,
  } from '@lucide/svelte';
  import { marked } from 'marked';
  import { cockpit } from '../store.svelte';
  import type { GoalRow } from '../types';
  import { humanStatus } from '../vocabulary';
  import VisualEvidence from './VisualEvidence.svelte';

  interface Props {
    goal: GoalRow;
  }

  let { goal }: Props = $props();

  let planOpen = $state(false);
  let question = $state('');
  let approving = $state(false);
  let dismissing = $state(false);
  let confirmDismiss = $state(false);
  let asking = $state(false);

  let titleAndBody = $derived.by(() => {
    const raw = (goal.spec ?? '').trim();
    const lines = raw.split(/\r?\n/);
    const firstIdx = lines.findIndex((l) => l.trim().length > 0);
    if (firstIdx === -1) return { title: goal.goal_id, body: '' };
    const title = lines[firstIdx].trim();
    const body = lines.slice(firstIdx + 1).join('\n').trim();
    return { title, body };
  });

  let isFailed = $derived(goal.status === 'failed');
  let decisions = $derived(goal.plan_card?.decisions ?? []);
  let milestones = $derived(goal.milestones ?? []);

  function renderMd(raw: string): string {
    return marked.parse(raw, { async: false, breaks: true }) as string;
  }

  async function handlePrimaryAction() {
    if (approving) return;
    approving = true;
    try {
      if (isFailed) {
        await cockpit.retryGoal(goal.goal_id);
      } else {
        await cockpit.approveGoal(goal.goal_id);
      }
    } finally {
      approving = false;
    }
  }

  async function handleDismiss() {
    if (dismissing) return;
    confirmDismiss = false;
    dismissing = true;
    try {
      await cockpit.dismissGoal(goal.goal_id);
    } finally {
      dismissing = false;
    }
  }

  async function handleAsk(e: Event) {
    e.preventDefault();
    const text = question.trim();
    if (!text || asking) return;
    asking = true;
    question = '';
    try {
      const ok = await cockpit.sendChief(`[Re: ${goal.goal_id}] ${text}`);
      if (!ok) question = text;
    } finally {
      asking = false;
    }
  }
</script>

<section
  id="goal-{goal.goal_id}"
  data-goal-id={goal.goal_id}
  class="rounded-xl bg-[var(--bg-elev)] border {isFailed
    ? 'border-[var(--err-border)]'
    : 'border-[var(--accent-border)]'} p-5 space-y-4 transition-colors"
>
  <!-- Header Chrome -->
  <div class="flex items-center justify-between gap-2 flex-wrap">
    <div class="flex items-center gap-2 min-w-0">
      <span
        class="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full border {isFailed
          ? 'bg-[var(--err-soft)] text-[var(--err)] border-[var(--err-border)]'
          : 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'}"
      >
        {#if isFailed}
          <AlertTriangle class="w-3 h-3" />
          Attention
        {:else}
          Decision
        {/if}
      </span>
      <span class="text-[11px] text-[var(--text-muted)] truncate">
        {isFailed ? 'Execution failed' : (goal.gateLabel ?? 'Plan approval')}
      </span>
      <span class="text-xs text-[var(--text-dim)]">· {goal.project}</span>
    </div>

    <div class="flex items-center gap-2 shrink-0">
      <span class="text-[11px] font-mono text-[var(--text-dim)]">{goal.goal_id}</span>
      <span
        class="text-[10px] font-medium px-2 py-0.5 rounded-full border {isFailed
          ? 'bg-[var(--err-soft)] text-[var(--err)] border-[var(--err-border)]'
          : 'bg-[var(--warn-soft)] text-[var(--warn)] border-[var(--warn-border)]'}"
      >
        {humanStatus(goal.status)}
      </span>
    </div>
  </div>

  <!-- Title + Spec Body -->
  <div class="space-y-2.5">
    <h2 class="text-base font-semibold text-[var(--text-strong)] leading-snug">
      {titleAndBody.title}
    </h2>

    {#if isFailed && goal.last_error}
      <div
        role="alert"
        class="rounded-lg bg-[var(--err-soft)] border border-[var(--err-border)] px-3.5 py-2.5 text-xs text-[var(--err)] font-mono break-words"
      >
        {goal.last_error}
      </div>
    {/if}

    {#if titleAndBody.body}
      <div
        class="rounded-lg bg-[var(--bg-deep)]/60 border border-[var(--border)] px-4 py-3 max-h-72 overflow-y-auto"
      >
        <div class="prose-matte text-xs leading-relaxed">
          {@html renderMd(titleAndBody.body)}
        </div>
      </div>
    {/if}
  </div>

  <!-- Human steps / What starts after approval -->
  {#if (goal.humanSteps?.length ?? 0) > 0 || (goal.afterApprovalStarts?.length ?? 0) > 0}
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
      {#if (goal.humanSteps?.length ?? 0) > 0}
        <div class="rounded-lg bg-[var(--bg-deep)]/50 border border-[var(--border)] p-3 space-y-1.5">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
            Needs your call
          </div>
          <ul class="space-y-1 text-[var(--text)]">
            {#each goal.humanSteps ?? [] as step}
              <li>
                <span class="font-medium text-[var(--text-strong)]">{step.action}</span>
                {#if step.whyOnlyYou}
                  <span class="text-[var(--text-muted)]"> — {step.whyOnlyYou}</span>
                {/if}
              </li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if (goal.afterApprovalStarts?.length ?? 0) > 0}
        <div class="rounded-lg bg-[var(--bg-deep)]/50 border border-[var(--border)] p-3 space-y-1.5">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
            Starts after approval
          </div>
          <ul class="space-y-1 text-[var(--text-muted)] list-disc list-inside">
            {#each goal.afterApprovalStarts ?? [] as item}
              <li>{item}</li>
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  {/if}

  <!-- Optional Visual Evidence -->
  {#if (goal.evidence?.length ?? 0) > 0}
    <VisualEvidence items={goal.evidence ?? []} />
  {/if}

  <!-- Expandable Plan & Milestones -->
  {#if milestones.length > 0 || decisions.length > 0}
    <div>
      <button
        type="button"
        onclick={() => (planOpen = !planOpen)}
        class="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] transition-colors cursor-pointer"
      >
        {#if planOpen}
          <ChevronDown class="w-3.5 h-3.5" />
        {:else}
          <ChevronRight class="w-3.5 h-3.5" />
        {/if}
        <Layers class="w-3.5 h-3.5 text-[var(--text-dim)]" />
        <span>
          {milestones.length} {milestones.length === 1 ? 'milestone' : 'milestones'}
          {#if decisions.length > 0}
            · {decisions.length} {decisions.length === 1 ? 'decision' : 'decisions'}
          {/if}
        </span>
      </button>

      {#if planOpen}
        <div class="mt-2.5 space-y-2">
          {#each milestones as m (m.id)}
            <div class="rounded-lg bg-[var(--bg-deep)]/50 border border-[var(--border)] px-3 py-2.5 space-y-1">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-[var(--text-strong)] truncate">
                  <span class="font-mono text-[var(--text-dim)] mr-1.5">{m.id}</span>
                  {m.title.split(/\r?\n/)[0]}
                </span>
                {#if m.tier}
                  <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-card)] text-[var(--text-muted)] border border-[var(--border)] shrink-0">
                    tier: {m.tier}
                  </span>
                {/if}
              </div>
            </div>
          {/each}

          {#if decisions.length > 0}
            <div class="space-y-1.5">
              {#each decisions as d (d.id)}
                <div class="rounded-lg bg-[var(--bg-deep)]/40 border border-[var(--border)] px-3 py-2 text-xs space-y-0.5">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-medium text-[var(--text-strong)]">
                      <span class="font-mono text-[var(--text-dim)] mr-1.5">{d.id}</span>
                      {d.title}
                    </span>
                    <span class="text-[10px] text-[var(--text-dim)]">{d.status}</span>
                  </div>
                  {#if d.rationale}
                    <p class="text-[11px] text-[var(--text-muted)]">{d.rationale}</p>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <!-- Footer: Ask Chief + Approve & Start -->
  <div class="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-[var(--border)]">
    <form onsubmit={handleAsk} class="flex-1 min-w-[200px] flex items-center gap-1.5">
      <MessageCircleQuestion class="w-3.5 h-3.5 text-[var(--text-dim)] shrink-0" />
      <input
        bind:value={question}
        disabled={asking}
        placeholder="Ask Chief a question or suggest a change before approving..."
        class="flex-1 bg-transparent text-xs text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none"
      />
    </form>

    <div class="flex items-center gap-2 shrink-0">
      {#if confirmDismiss}
        <span class="text-[11px] text-[var(--err)]">Cancel this goal?</span>
        <button
          type="button"
          disabled={dismissing}
          onclick={() => (confirmDismiss = false)}
          class="px-2 py-1.5 rounded-lg text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          Keep
        </button>
        <button
          type="button"
          disabled={dismissing}
          onclick={() => void handleDismiss()}
          class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--err-soft)] hover:brightness-110 disabled:opacity-50 text-[var(--err)] border border-[var(--err-border)] transition-colors cursor-pointer"
        >
          <X class="w-3.5 h-3.5" />
          <span>{dismissing ? 'Dismissing…' : 'Confirm dismiss'}</span>
        </button>
      {:else}
        <button
          type="button"
          disabled={dismissing || approving}
          onclick={() => (confirmDismiss = true)}
          class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] disabled:opacity-50 text-[var(--text-muted)] hover:text-[var(--text-strong)] border border-[var(--border)] transition-colors cursor-pointer"
        >
          <X class="w-3.5 h-3.5" />
          <span>Dismiss</span>
        </button>
      {/if}

      <button
        type="button"
        disabled={approving || dismissing}
        onclick={() => void handlePrimaryAction()}
        class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-50 text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer"
      >
        {#if approving}
          <Loader2 class="w-3.5 h-3.5 animate-spin" />
          <span>{isFailed ? 'Retrying…' : 'Approving…'}</span>
        {:else if isFailed}
          <RotateCcw class="w-3.5 h-3.5" />
          <span>Retry Goal</span>
        {:else}
          <Check class="w-3.5 h-3.5" />
          <span>Approve &amp; Start</span>
        {/if}
      </button>
    </div>
  </div>
</section>
