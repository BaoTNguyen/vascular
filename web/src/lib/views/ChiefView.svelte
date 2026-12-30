<script lang="ts">
  import {
    Activity,
    AlertCircle,
    AlertTriangle,
    Check,
    ChevronDown,
    ChevronRight,
    CornerDownLeft,
    Cpu,
    History,
    RotateCcw,
    Square,
    Wrench,
    X,
  } from '@lucide/svelte';
  import { marked } from 'marked';
  import { tick } from 'svelte';
  import DecisionCard from '../components/DecisionCard.svelte';
  import GoalApprovalCard from '../components/GoalApprovalCard.svelte';
  import { cockpit } from '../store.svelte';

  let input = $state('');
  let sending = $state(false);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let switchScope = $state<'permanent' | 'until_reset'>('permanent');
  let customModelInput = $state('');
  let showMoreModels = $state(false);

  // Chief of Staff is global across the factory, ordered strictly by importance:
  // blocking runs & failed goals -> urgent attention cards -> decisions/approvals -> notes.
  let blockingRunItems = $derived(
    cockpit.globalAttentionItems.filter((i) => i.source === 'run' && i.priority === 'blocking')
  );
  let reviewRunItems = $derived(
    cockpit.globalAttentionItems.filter((i) => i.source === 'run' && i.priority !== 'blocking')
  );
  let sortedCards = $derived.by(() => {
    const rank = { attention: 0, decision: 1, note: 2 } as const;
    return [...cockpit.globalOpenCards].sort((a, b) => rank[a.kind] - rank[b.kind]);
  });
  let runningTotal = $derived(cockpit.globalRunningTotal);

  const vendorLabels: Record<string, string> = {
    'claude-code': 'Claude',
    codex: 'Codex',
    agy: 'Antigravity',
    local: 'Local',
  };

  let pinnedChiefModels = $derived.by(() => {
    const pinned = cockpit.chiefModelState.models.filter((m) => m.pinned);
    return pinned.length > 0 ? pinned : cockpit.chiefModelState.models.slice(0, 4);
  });

  let moreChiefModels = $derived.by(() => {
    const pinnedIds = new Set(pinnedChiefModels.map((m) => m.seatId));
    return cockpit.chiefModelState.models.filter((m) => !pinnedIds.has(m.seatId));
  });

  function submitCustomChiefModel(e: Event) {
    e.preventDefault();
    const val = customModelInput.trim();
    if (!val) return;
    customModelInput = '';
    void cockpit.selectChiefModel(val, switchScope);
  }

  function renderMd(raw: string): string {
    return marked.parse(raw, { async: false, breaks: true }) as string;
  }

  function plainPreview(raw: string): string {
    return raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function autoResize() {
    if (!textareaEl) return;
    textareaEl.style.height = 'auto';
    textareaEl.style.height = `${Math.min(168, textareaEl.scrollHeight)}px`;
  }

  async function submit() {
    if (!input.trim() || sending) return;
    const text = input;
    input = '';
    await tick();
    autoResize();
    sending = true;
    const ok = await cockpit.sendChief(text);
    if (!ok && !input.trim()) {
      input = text;
      await tick();
      autoResize();
    }
    sending = false;
  }

  async function handleUndo() {
    const restored = cockpit.undoLastChiefMessage();
    if (restored) {
      input = restored;
      await tick();
      autoResize();
      textareaEl?.focus();
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submit();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }
</script>

<div class="flex flex-col h-full">
  <!-- Clean, priority-ordered stage: completely clear unless an issue, decision, or completed review needs you -->
  <div class="flex-1 overflow-y-auto px-4 sm:px-8 py-6">
    <div class="max-w-4xl mx-auto space-y-5">
      {#if cockpit.latestUnreadChiefReply && !cockpit.chiefStreaming}
        {@const reply = cockpit.latestUnreadChiefReply}
        <section
          aria-label="Chief of Staff report"
          class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] p-5 space-y-3"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-semibold uppercase tracking-wider text-[var(--accent)]">
              Chief of Staff
            </span>
            <button
              type="button"
              aria-label="Dismiss report"
              title="Dismiss"
              onclick={() => cockpit.dismissChiefReply(reply.id)}
              class="p-1 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <X class="w-3.5 h-3.5" />
            </button>
          </div>
          <div class="prose-matte text-sm leading-relaxed">
            {@html renderMd(reply.content)}
          </div>
        </section>
      {/if}

      {#if blockingRunItems.length > 0}
        <div class="space-y-1.5">
          {#each blockingRunItems as item (item.id)}
            <button
              type="button"
              onclick={() => cockpit.openAttentionItem(item)}
              class="w-full text-left px-3.5 py-2.5 rounded-xl bg-[var(--bg-elev)] hover:bg-[var(--bg-hover)] border border-[var(--err-border)]/70 flex items-center justify-between gap-3 transition-colors cursor-pointer group"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <AlertCircle
                  class="w-3.5 h-3.5 shrink-0 {item.badgeTone === 'rex'
                    ? 'text-[var(--rex)]'
                    : 'text-[var(--err)]'}"
                />
                <div class="min-w-0">
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xs font-medium text-[var(--text-strong)] truncate">{item.title}</span>
                    <span class="text-[11px] text-[var(--text-dim)] shrink-0">· {item.project}</span>
                  </div>
                  <div class="text-[11px] text-[var(--text-muted)] truncate">{item.subtitle}</div>
                </div>
              </div>
              <span class="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] group-hover:text-[var(--text-strong)] shrink-0">
                <span>Inspect</span>
                <ChevronRight class="w-3.5 h-3.5" />
              </span>
            </button>
          {/each}
        </div>
      {/if}

      {#each cockpit.globalFailedGoals as goal (goal.goal_id)}
        <GoalApprovalCard {goal} />
      {/each}

      {#each sortedCards as card (card.card_id)}
        <DecisionCard {card} />
      {/each}

      {#each cockpit.globalNeedsYouGoals as goal (goal.goal_id)}
        <GoalApprovalCard {goal} />
      {/each}

      {#if reviewRunItems.length > 0}
        <div class="space-y-1.5">
          {#each reviewRunItems as item (item.id)}
            <button
              type="button"
              onclick={() => cockpit.openAttentionItem(item)}
              class="w-full text-left px-3.5 py-2.5 rounded-xl bg-[var(--bg-elev)] hover:bg-[var(--bg-hover)] border border-[var(--border)] flex items-center justify-between gap-3 transition-colors cursor-pointer group"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <AlertCircle class="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                <div class="min-w-0">
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xs font-medium text-[var(--text-strong)] truncate">{item.title}</span>
                    <span class="text-[11px] text-[var(--text-dim)] shrink-0">· {item.project}</span>
                  </div>
                  <div class="text-[11px] text-[var(--text-muted)] truncate">{item.subtitle}</div>
                </div>
              </div>
              <span class="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] group-hover:text-[var(--text-strong)] shrink-0">
                <span>Review</span>
                <ChevronRight class="w-3.5 h-3.5" />
              </span>
            </button>
          {/each}
        </div>
      {/if}

      {#if cockpit.globalPutOffCards.length > 0}
        <section aria-label="Put aside" class="space-y-1.5 pt-2">
          <h2 class="text-[11px] font-medium text-[var(--text-dim)]">Put aside</h2>
          {#each cockpit.globalPutOffCards as card (card.card_id)}
            <div class="flex items-center justify-between gap-3 text-xs text-[var(--text-muted)]">
              <span class="truncate">{card.title} <span class="text-[var(--text-dim)]">· {card.put_off_until}</span></span>
              <button
                type="button"
                onclick={() => cockpit.bringBackCard(card.card_id)}
                class="shrink-0 px-2 py-1 rounded-md hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                Bring back
              </button>
            </div>
          {/each}
        </section>
      {/if}
    </div>
  </div>

  <!-- Quiet Composer Bar (only shows active streaming, pause issue, or 60s Undo) -->
  <div class="border-t border-[var(--border)] bg-[var(--bg-rail)]/80 px-4 sm:px-8 py-3 space-y-2 shrink-0">
    <div class="max-w-3xl mx-auto space-y-2">
      {#if cockpit.lastSentMessage && cockpit.undoRemainingSec > 0}
        <div
          aria-label="Recent delegation"
          class="rounded-lg px-3 py-1.5 text-xs border border-[var(--accent-border)] bg-[var(--accent-soft)]/60 text-[var(--text-strong)] flex items-center justify-between gap-2"
        >
          <span class="truncate">
            <span class="text-[10px] font-semibold uppercase tracking-wider text-[var(--accent)] mr-1.5">Sent</span>
            {plainPreview(cockpit.lastSentMessage.content)}
          </span>
          <button
            type="button"
            onclick={handleUndo}
            class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-strong)] border border-[var(--border-strong)] shrink-0 cursor-pointer"
          >
            <RotateCcw class="w-3 h-3" />
            <span>Undo ({cockpit.undoRemainingSec}s)</span>
          </button>
        </div>
      {/if}

      {#if cockpit.chiefPausedReason}
        <div
          role="alert"
          class="rounded-lg px-3 py-2 text-xs border border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--text-strong)] flex items-center justify-between gap-3"
        >
          <div class="flex items-center gap-2 min-w-0">
            <AlertTriangle class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
            <span class="truncate">{cockpit.chiefPausedReason}</span>
          </div>
          <button
            type="button"
            onclick={() => void cockpit.retryChief()}
            class="px-2.5 py-1 rounded-md text-[11px] font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] text-[var(--primary-fg)] shrink-0 cursor-pointer"
          >
            Retry Chief
          </button>
        </div>
      {/if}

      {#if cockpit.chiefStreaming}
        <div
          aria-live="polite"
          class="rounded-lg px-3 py-2 text-xs border border-[var(--accent-border)] bg-[var(--bg-elev)]/90 space-y-1.5"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <span class="inline-block w-2 h-2 rounded-full bg-[var(--accent)] animate-pulse shrink-0"></span>
              <span class="text-[10px] font-semibold uppercase tracking-wider text-[var(--accent)]">
                Chief working{cockpit.chiefStreamModel ? ` · ${cockpit.chiefStreamModel}` : ''}
              </span>
              {#if cockpit.chiefActiveTools.length > 0}
                <div class="flex items-center gap-1 overflow-hidden">
                  {#each cockpit.chiefActiveTools as tool (tool.callId)}
                    <span
                      class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border {tool.ok === false
                        ? 'border-[var(--bad-border)] bg-[var(--bad-soft)] text-[var(--bad)]'
                        : 'border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-muted)]'}"
                    >
                      <Wrench class="w-2.5 h-2.5" />
                      <span>{tool.name}</span>
                    </span>
                  {/each}
                </div>
              {/if}
            </div>
            <button
              type="button"
              onclick={() => void cockpit.interruptChief()}
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-strong)] border border-[var(--border-strong)] shrink-0 cursor-pointer"
            >
              <Square class="w-2.5 h-2.5 fill-current" />
              <span>Stop</span>
            </button>
          </div>
          {#if cockpit.chiefStreamText}
            <div class="text-xs text-[var(--text)] leading-relaxed line-clamp-3 whitespace-pre-wrap">
              {cockpit.chiefStreamText}
            </div>
          {/if}
        </div>
      {/if}

      {#if runningTotal > 0}
        <div class="flex items-center justify-between gap-2 px-1">
          <button
            type="button"
            onclick={() => cockpit.revealBackgroundTasks()}
            class="inline-flex items-center gap-1.5 text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
          >
            <Activity class="w-3 h-3" />
            <span>{runningTotal} in background</span>
          </button>
        </div>
      {/if}

      <!-- Adaptive single-line composer (rows=1, expands on newline) + Chief Model Switcher -->
      <div class="relative rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] px-3 py-2 focus-within:border-[var(--accent-border)] transition-colors flex items-end gap-2">
        <textarea
          bind:this={textareaEl}
          bind:value={input}
          oninput={autoResize}
          onkeydown={onKeydown}
          rows="1"
          placeholder="Tell Chief of Staff what to build or investigate..."
          class="flex-1 resize-none bg-transparent text-sm text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none leading-relaxed max-h-40 py-0.5"
        ></textarea>

        <!-- Chief Driver Model Switcher -->
        <div class="relative shrink-0">
          <button
            type="button"
            aria-label="Switch driver model"
            aria-expanded={cockpit.chiefModelMenuOpen}
            onclick={() => (cockpit.chiefModelMenuOpen = !cockpit.chiefModelMenuOpen)}
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-strong)] border border-[var(--border)] transition-colors cursor-pointer"
          >
            <Cpu class="w-3 h-3 text-[var(--accent)]" />
            <span class="max-w-[140px] truncate">{cockpit.chiefModelState.activeModel}</span>
            {#if cockpit.chiefModelState.activeScope === 'until_reset'}
              <span class="text-[9px] uppercase tracking-wider px-1 py-0.2 rounded bg-[var(--warn-soft)] text-[var(--warn)]">
                reset
              </span>
            {/if}
            <ChevronDown class="w-3 h-3 text-[var(--text-dim)]" />
          </button>

          {#if cockpit.chiefModelMenuOpen}
            <button
              type="button"
              aria-label="Close model switcher"
              class="fixed inset-0 z-30 cursor-default"
              onclick={() => (cockpit.chiefModelMenuOpen = false)}
            ></button>

            <div
              role="menu"
              aria-label="Chief of Staff driver models"
              class="absolute bottom-full right-0 mb-2 z-40 w-72 rounded-xl bg-[var(--bg-rail)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
            >
              <div class="px-3 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
                <span class="text-[11px] font-semibold text-[var(--text-strong)]">Chief Driver</span>
                <div class="inline-flex rounded-md bg-[var(--bg-deep)] p-0.5 border border-[var(--border)]">
                  <button
                    type="button"
                    onclick={() => (switchScope = 'permanent')}
                    class="px-2 py-0.5 rounded text-[10px] font-medium transition-colors cursor-pointer {switchScope === 'permanent'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-dim)] hover:text-[var(--text-strong)]'}"
                  >
                    Permanent
                  </button>
                  <button
                    type="button"
                    onclick={() => (switchScope = 'until_reset')}
                    class="px-2 py-0.5 rounded text-[10px] font-medium transition-colors cursor-pointer {switchScope === 'until_reset'
                      ? 'bg-[var(--warn-soft)] text-[var(--warn)]'
                      : 'text-[var(--text-dim)] hover:text-[var(--text-strong)]'}"
                  >
                    Until reset
                  </button>
                </div>
              </div>

              <div class="max-h-72 overflow-y-auto py-1.5">
                {#each pinnedChiefModels as item (item.seatId)}
                  {@const isActive =
                    cockpit.chiefModelState.activeSeatId === item.seatId ||
                    cockpit.chiefModelState.activeModel === item.model}
                  <button
                    type="button"
                    role="menuitem"
                    onclick={() => void cockpit.selectChiefModel(item.seatId, switchScope)}
                    class="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-xs hover:bg-[var(--bg-hover)] transition-colors cursor-pointer {isActive
                      ? 'text-[var(--accent)] bg-[var(--accent-soft)]/50'
                      : 'text-[var(--text-strong)]'}"
                  >
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5">
                        <span class="font-medium truncate">{item.model}</span>
                        {#if item.isDefault}
                          <span class="text-[9px] uppercase tracking-wider px-1 rounded bg-[var(--accent-soft)] text-[var(--accent)]">
                            default
                          </span>
                        {:else if item.vendor === 'local'}
                          <span class="text-[9px] uppercase tracking-wider px-1 rounded bg-[var(--ok-soft)] text-[var(--ok)]">
                            local
                          </span>
                        {/if}
                      </div>
                      <div class="text-[10px] text-[var(--text-dim)] truncate">
                        {vendorLabels[item.vendor] ?? item.vendor}
                      </div>
                    </div>
                    {#if isActive}
                      <Check class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                    {/if}
                  </button>
                {/each}

                {#if moreChiefModels.length > 0}
                  <div class="mt-1 pt-1 border-t border-[var(--border)]">
                    <button
                      type="button"
                      onclick={() => (showMoreModels = !showMoreModels)}
                      class="w-full px-3 py-1.5 text-left flex items-center justify-between text-[11px] text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                    >
                      <span>{showMoreModels ? 'Hide more models' : `More models (${moreChiefModels.length})…`}</span>
                      <ChevronDown
                        class="w-3 h-3 transition-transform {showMoreModels ? 'rotate-180' : ''}"
                      />
                    </button>

                    {#if showMoreModels}
                      {#each moreChiefModels as item (item.seatId)}
                        {@const isActive =
                          cockpit.chiefModelState.activeSeatId === item.seatId ||
                          cockpit.chiefModelState.activeModel === item.model}
                        <button
                          type="button"
                          role="menuitem"
                          onclick={() => void cockpit.selectChiefModel(item.seatId, switchScope)}
                          class="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-xs hover:bg-[var(--bg-hover)] transition-colors cursor-pointer {isActive
                            ? 'text-[var(--accent)] bg-[var(--accent-soft)]/50'
                            : 'text-[var(--text-strong)]'}"
                        >
                          <div class="min-w-0">
                            <div class="font-medium truncate">{item.model}</div>
                            <div class="text-[10px] text-[var(--text-dim)] truncate">
                              {vendorLabels[item.vendor] ?? item.vendor}
                            </div>
                          </div>
                          {#if isActive}
                            <Check class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                          {/if}
                        </button>
                      {/each}
                    {/if}
                  </div>
                {/if}
              </div>

              <form
                onsubmit={submitCustomChiefModel}
                class="px-2.5 py-2 border-t border-[var(--border)] bg-[var(--bg-deep)]/60 flex items-center gap-1.5"
              >
                <input
                  bind:value={customModelInput}
                  placeholder="Custom model id (Enter)..."
                  class="flex-1 min-w-0 bg-[var(--bg-elev)] border border-[var(--border)] rounded-md px-2 py-1 text-[11px] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
                />
                <button
                  type="submit"
                  disabled={!customModelInput.trim()}
                  class="px-2 py-1 rounded-md text-[10px] font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] cursor-pointer"
                >
                  Use
                </button>
              </form>
            </div>
          {/if}
        </div>

        <button
          type="button"
          disabled={sending || !input.trim()}
          onclick={submit}
          class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer shrink-0"
        >
          <span>{sending ? 'Sending…' : cockpit.chiefStreaming ? 'Steer' : 'Send'}</span>
          <CornerDownLeft class="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  </div>
</div>

<!-- Full Conversation Slide-Over Drawer -->
{#if cockpit.fullChatDrawerOpen}
  <div
    role="dialog"
    aria-modal="true"
    aria-label="Full conversation"
    class="fixed inset-0 z-50 flex justify-end"
  >
    <button
      type="button"
      aria-label="Close conversation drawer"
      class="fixed inset-0 bg-black/55"
      onclick={() => (cockpit.fullChatDrawerOpen = false)}
    ></button>

    <div class="relative z-10 w-full max-w-lg h-full bg-[var(--bg-rail)] border-l border-[var(--border-strong)] shadow-2xl flex flex-col">
      <div class="px-5 py-4 border-b border-[var(--border)] flex items-center justify-between">
        <div class="flex items-center gap-2">
          <History class="w-4 h-4 text-[var(--accent)]" />
          <h2 class="text-sm font-semibold text-[var(--text-strong)]">Full Conversation</h2>
        </div>
        <button
          type="button"
          aria-label="Close full conversation"
          onclick={() => (cockpit.fullChatDrawerOpen = false)}
          class="p-1.5 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      <div class="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {#each cockpit.chiefMessages as msg (msg.id)}
          {@const isUser = msg.role === 'user'}
          <div class="space-y-1">
            <div class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)] px-1">
              {isUser ? 'You' : 'Chief of Staff'}
            </div>
            <div
              class="rounded-xl px-4 py-3 border {isUser
                ? 'bg-[var(--accent-soft)] border-[var(--accent-border)]'
                : 'bg-[var(--bg-elev)] border-[var(--border)]'}"
            >
              <div class="prose-matte">
                {@html renderMd(msg.content)}
              </div>
            </div>
          </div>
        {/each}
      </div>
    </div>
  </div>
{/if}
