<script lang="ts">
  import {
    AlertTriangle,
    Check,
    CheckCircle2,
    ChevronDown,
    Clock,
    Info,
    Loader2,
    MessageCircleQuestion,
    XCircle,
  } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';
  import { putOffChoices } from '../putOff';
  import type { DecisionCardAction, DecisionCardItem, PutOffChoice } from '../types';
  import { humanStatus } from '../vocabulary';
  import CardFrame from './CardFrame.svelte';
  import CardThread from './CardThread.svelte';

  interface Props {
    card: DecisionCardItem;
  }

  let { card }: Props = $props();

  let frameRef = $state<{ collect: () => Promise<Record<string, unknown>> } | null>(null);
  let replyText = $state('');
  let draftAnswers = $state<Record<string, unknown>>({});
  let putOffOpen = $state(false);
  let acting = $state(false);

  let threadOpen = $derived(cockpit.activeCardThreadId === card.card_id);
  let threadMessages = $derived(cockpit.cardThreads[card.card_id] ?? []);
  let awaitingReply = $derived(Boolean(cockpit.cardAwaitingReply[card.card_id]));

  let declineAction = $derived(card.actions.find((a) => a.kind === 'decline'));

  let choiceActions = $derived(
    card.actions.filter((a) => a.kind !== 'decline')
  );

  function kindBadgeLabel(kind: DecisionCardItem['kind']): string {
    if (kind === 'attention') return 'Attention';
    if (kind === 'note') return 'Note';
    return 'Decision';
  }

  function kindChromeClass(kind: DecisionCardItem['kind']): string {
    if (kind === 'attention') return 'border-[var(--warn-border)]';
    if (kind === 'note') return 'border-[var(--border-strong)]';
    return 'border-[var(--accent-border)]';
  }

  function kindPillClass(kind: DecisionCardItem['kind']): string {
    if (kind === 'attention') {
      return 'bg-[var(--warn-soft)] text-[var(--warn)] border-[var(--warn-border)]';
    }
    if (kind === 'note') {
      return 'bg-[var(--bg-card)] text-[var(--text-muted)] border-[var(--border-strong)]';
    }
    return 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]';
  }

  async function handleChoice(action: DecisionCardAction) {
    if (acting) return;
    acting = true;
    try {
      const collected = frameRef ? await frameRef.collect() : { ...draftAnswers };
      await cockpit.actOnCard(card.card_id, {
        action_id: action.id,
        offer_id: action.offer_id,
        reply_text: replyText.trim() || undefined,
        form_answers: Object.keys(collected).length > 0 ? collected : undefined,
      });
      replyText = '';
    } finally {
      acting = false;
    }
  }

  async function handlePutOff(choice: PutOffChoice) {
    putOffOpen = false;
    if (acting) return;
    acting = true;
    try {
      await cockpit.actOnCard(card.card_id, {
        put_off_until: choice.until,
        reply_text: replyText.trim() || undefined,
      }, choice.label);
      replyText = '';
    } finally {
      acting = false;
    }
  }

  async function handleFooterKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const text = replyText.trim();
      if (!text) {
        await cockpit.openCardThread(card.card_id);
        return;
      }
      replyText = '';
      await cockpit.replyToCard(card.card_id, text);
    }
  }
</script>

<div class="flex flex-col lg:flex-row items-stretch gap-3">
  <section
    data-card-id={card.card_id}
    class="flex-1 min-w-0 rounded-xl bg-[var(--bg-elev)] border {kindChromeClass(card.kind)} p-5 space-y-4 transition-colors"
  >
    <!-- Header Chrome -->
    <div class="flex items-center justify-between gap-2 flex-wrap">
      <div class="flex items-center gap-2 min-w-0">
        <span
          class="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full border {kindPillClass(card.kind)}"
        >
          {#if card.kind === 'attention'}
            <AlertTriangle class="w-3 h-3" />
          {:else if card.kind === 'note'}
            <Info class="w-3 h-3" />
          {/if}
          {kindBadgeLabel(card.kind)}
        </span>
        {#if card.gate_label}
          <span class="text-[11px] text-[var(--text-muted)] truncate">{card.gate_label}</span>
        {/if}
        <span class="text-xs text-[var(--text-dim)]">· {card.project}</span>
      </div>

      <button
        type="button"
        onclick={() =>
          threadOpen ? cockpit.closeCardThread() : cockpit.openCardThread(card.card_id)}
        class="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md transition-colors cursor-pointer {threadOpen
          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
          : 'text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)]'}"
      >
        <MessageCircleQuestion class="w-3 h-3" />
        <span>
          {awaitingReply
            ? 'Awaiting reply…'
            : threadMessages.length > 0 || (card.message_count ?? 0) > 0
              ? `Discuss (${Math.max(threadMessages.length, card.message_count ?? 0)})`
              : 'Discuss'}
        </span>
      </button>
    </div>

    <!-- Title -->
    <div class="space-y-1">
      <h2 class="text-base font-semibold text-[var(--text-strong)] leading-snug">
        {card.title}
      </h2>
      {#if card.what_changed}
        <p class="text-xs text-[var(--accent)] leading-relaxed">Updated: {card.what_changed}</p>
      {/if}
      {#if card.summary && !card.body_html && !card.use_live_frame}
        <p class="text-xs text-[var(--text-muted)] leading-relaxed">{card.summary}</p>
      {/if}
    </div>

    <!-- Host-rendered CI / review / dependency strip (planPartsStrip) -->
    {#if card.plan_parts && card.plan_parts.length > 0}
      <div
        aria-label="Checks and dependencies"
        class="flex flex-wrap items-center gap-1.5 rounded-lg bg-[var(--bg-deep)]/65 border border-[var(--border)] px-3 py-2"
      >
        {#each card.plan_parts as part (part.id)}
          <span
            title={part.detail ?? humanStatus(part.status)}
            class="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md border {part.status === 'passed'
              ? 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok-border)]'
              : part.status === 'failed' || part.status === 'blocked'
                ? 'bg-[var(--err-soft)] text-[var(--err)] border-[var(--err-border)]'
                : part.status === 'running'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                  : 'bg-[var(--bg-card)]/60 text-[var(--text-muted)] border-[var(--border)]'}"
          >
            {#if part.status === 'passed'}
              <CheckCircle2 class="w-3 h-3 shrink-0" />
            {:else if part.status === 'failed' || part.status === 'blocked'}
              <XCircle class="w-3 h-3 shrink-0" />
            {:else if part.status === 'running'}
              <Loader2 class="w-3 h-3 shrink-0 animate-spin" />
            {:else}
              <Clock class="w-3 h-3 shrink-0" />
            {/if}
            <span>{part.label}</span>
          </span>
        {/each}
      </div>
    {/if}

    <!-- Sandboxed Rich Card Frame (SVG, tradeoff table, before/after compare, named form + write-in) -->
    {#if card.body_html || card.use_live_frame}
      <CardFrame
        bind:this={frameRef}
        {card}
        onanswers={(answers) => {
          draftAnswers = answers;
        }}
      />
    {/if}

    <!-- Optional Human Steps / After Approval Strip -->
    {#if (card.human_steps && card.human_steps.length > 0) || (card.after_approval_starts && card.after_approval_starts.length > 0)}
      <div class="rounded-lg bg-[var(--bg-deep)]/50 border border-[var(--border)] px-3.5 py-2.5 space-y-2 text-xs">
        {#if card.human_steps && card.human_steps.length > 0}
          <div class="space-y-0.5">
            <div class="font-medium text-[var(--warn)]">Steps only you can do</div>
            {#each card.human_steps as step}
              <div class="text-[var(--text-strong)]">
                {step.action}
                {#if step.whyOnlyYou}
                  <span class="text-[var(--text-dim)]"> — {step.whyOnlyYou}</span>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
        {#if card.after_approval_starts && card.after_approval_starts.length > 0}
          <div class="space-y-0.5 {card.human_steps && card.human_steps.length > 0 ? 'pt-2 border-t border-[var(--border)]' : ''}">
            <div class="font-medium text-[var(--text-muted)]">After approving, the factory starts</div>
            <ul class="space-y-0.5 text-[var(--text-dim)]">
              {#each card.after_approval_starts as next}
                <li>· {next}</li>
              {/each}
            </ul>
          </div>
        {/if}
      </div>
    {/if}

    <!-- Single Reply / Choice Footer -->
    <div class="pt-3 border-t border-[var(--border)] space-y-2.5">
      <div class="flex items-center gap-2 rounded-lg bg-[var(--bg-deep)]/70 border border-[var(--border)] focus-within:border-[var(--accent-border)] px-3 py-2">
        <MessageCircleQuestion class="w-3.5 h-3.5 text-[var(--text-dim)] shrink-0" />
        <input
          bind:value={replyText}
          onkeydown={handleFooterKeydown}
          placeholder="Ask a question (Enter to discuss) or add a note for your choice..."
          class="flex-1 min-w-0 bg-transparent text-xs text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none"
        />
        {#if awaitingReply}
          <span class="inline-flex items-center gap-1 text-[10px] text-[var(--accent)] shrink-0">
            <Loader2 class="w-3 h-3 animate-spin" />
            awaiting
          </span>
        {/if}
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <!-- Left: quiet Decline + Put off (until) menu -->
        <div class="flex items-center gap-1.5 relative">
          {#if declineAction}
            <button
              type="button"
              disabled={acting}
              title={declineAction.description}
              onclick={() => handleChoice(declineAction)}
              class="px-2.5 py-1.5 rounded-lg text-xs text-[var(--text-muted)] hover:text-[var(--err)] hover:bg-[var(--err-soft)] transition-colors cursor-pointer"
            >
              {declineAction.label}
            </button>
          {/if}

          <div class="relative">
            <button
              type="button"
              disabled={acting}
              aria-haspopup="menu"
              aria-expanded={putOffOpen}
              onclick={() => (putOffOpen = !putOffOpen)}
              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <Clock class="w-3 h-3" />
              <span>Put off</span>
              <ChevronDown class="w-3 h-3" />
            </button>

            {#if putOffOpen}
              <div
                role="menu"
                class="absolute left-0 bottom-full mb-1.5 z-30 w-44 rounded-lg bg-[var(--bg-elev)] border border-[var(--border-strong)] shadow-xl py-1"
              >
                {#each putOffChoices() as choice (choice.label)}
                  <button
                    type="button"
                    role="menuitem"
                    onclick={() => handlePutOff(choice)}
                    class="w-full text-left px-3 py-1.5 text-xs text-[var(--text)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-strong)] cursor-pointer"
                  >
                    {choice.label}
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        </div>

        <!-- Right: 1–2 declared choices (1 primary default) -->
        <div class="flex items-center gap-2">
          {#each choiceActions as action (action.id)}
            {@const isPrimary = action.kind === 'default' || choiceActions.length === 1}
            <button
              type="button"
              disabled={acting}
              title={action.description}
              onclick={() => handleChoice(action)}
              class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 {isPrimary
                ? 'bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] text-[var(--primary-fg)] border border-[var(--primary-border)]'
                : 'bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-strong)] border border-[var(--border-strong)]'}"
            >
              {#if isPrimary}
                <Check class="w-3.5 h-3.5" />
              {/if}
              <span>{action.label}</span>
            </button>
          {/each}
        </div>
      </div>
    </div>
  </section>

  {#if threadOpen}
    <CardThread {card} />
  {/if}
</div>
