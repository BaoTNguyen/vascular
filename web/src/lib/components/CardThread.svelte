<script lang="ts">
  import { CornerDownLeft, Loader2, MessageSquare, X } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';
  import type { DecisionCardItem } from '../types';

  interface Props {
    card: DecisionCardItem;
  }

  let { card }: Props = $props();

  let draft = $state('');

  let messages = $derived(cockpit.cardThreads[card.card_id] ?? []);
  let awaiting = $derived(Boolean(cockpit.cardAwaitingReply[card.card_id]));

  async function send() {
    const text = draft.trim();
    if (!text) return;
    draft = '';
    await cockpit.replyToCard(card.card_id, text);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  }
</script>

<aside
  aria-label="Card discussion thread"
  class="w-full lg:w-80 xl:w-96 shrink-0 lg:sticky lg:top-4 self-start rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] flex flex-col max-h-[520px]"
>
  <div class="px-3.5 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
    <div class="flex items-center gap-2 min-w-0">
      <MessageSquare class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
      <span class="text-xs font-semibold text-[var(--text-strong)] truncate">Card Discussion</span>
    </div>
    <button
      type="button"
      aria-label="Close card discussion"
      onclick={() => cockpit.closeCardThread()}
      class="p-1 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
    >
      <X class="w-3.5 h-3.5" />
    </button>
  </div>

  <div class="flex-1 overflow-y-auto px-3.5 py-3 space-y-2.5">
    {#if messages.length === 0 && !awaiting}
      <p class="text-xs text-[var(--text-dim)] leading-relaxed">
        Ask clarifying questions here. The decision card stays open on the left until you pick a choice.
      </p>
    {:else}
      {#each messages as msg (msg.id)}
        {@const isUser = msg.role === 'user'}
        <div class="space-y-1">
          <div class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]">
            {isUser ? 'You' : 'Chief of Staff'}
          </div>
          <div
            class="rounded-lg px-3 py-2 text-xs leading-relaxed border {isUser
              ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--text-strong)]'
              : 'bg-[var(--bg-card)]/70 border-[var(--border)] text-[var(--text)]'}"
          >
            {msg.body}
          </div>
        </div>
      {/each}
    {/if}

    {#if awaiting}
      <div class="flex items-center gap-1.5 text-[11px] text-[var(--accent)] pt-1">
        <Loader2 class="w-3 h-3 animate-spin" />
        <span>Awaiting Chief of Staff…</span>
      </div>
    {/if}
  </div>

  <form
    onsubmit={(e) => {
      e.preventDefault();
      void send();
    }}
    class="p-2.5 border-t border-[var(--border)] flex items-center gap-1.5"
  >
    <input
      bind:value={draft}
      onkeydown={onKeydown}
      placeholder="Reply on this card..."
      class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
    />
    <button
      type="submit"
      disabled={!draft.trim()}
      aria-label="Send card reply"
      class="p-1.5 rounded-lg bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] border border-[var(--primary-border)] cursor-pointer"
    >
      <CornerDownLeft class="w-3.5 h-3.5" />
    </button>
  </form>
</aside>
