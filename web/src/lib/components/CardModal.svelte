<script lang="ts">
  import { X } from '@lucide/svelte';
  import { untrack } from 'svelte';
  import { cockpit } from '../store.svelte';
  import DecisionCard from './DecisionCard.svelte';
  import GoalApprovalCard from './GoalApprovalCard.svelte';

  let dialog: HTMLDialogElement;
  let editing = $state(false);
  let order = $state<string[]>([]);
  const deferred = new Map<string, string | null>();
  const storageKey = 'vascular.dismissedCards';
  const dismissed = new Map<string, string>();
  try {
    for (const [id, revision] of JSON.parse(localStorage.getItem(storageKey) ?? '[]')) {
      dismissed.set(id, revision);
    }
  } catch {
    // Storage may be unavailable.
  }

  let items = $derived([
    ...cockpit.globalOpenCards.map(card => ({
      id: 'card:' + card.card_id, card, revision: card.updated_at ?? card.created_at ?? '',
    })),
    ...[...cockpit.globalNeedsYouGoals, ...cockpit.globalFailedGoals].map(goal => ({
      id: 'goal:' + goal.goal_id, goal,
      revision: goal.status === 'failed' ? null : JSON.stringify([goal.updated_at, goal.plan_card?.planId]),
    })),
  ]);
  let byId = $derived(new Map(items.map(item => [item.id, item])));
  let current = $derived(cockpit.cardModalId ? byId.get(cockpit.cardModalId) : undefined);
  let index = $derived(order.indexOf(cockpit.cardModalId ?? ''));

  function checkFocus() {
    const active = document.activeElement;
    editing = active instanceof HTMLElement &&
      (active.matches('input, textarea') || active.isContentEditable);
  }

  function select(id: string | null) {
    cockpit.closeCardThread();
    cockpit.cardModalId = id;
  }

  function remember() {
    if (!current || current.revision === null) return;
    dismissed.set(current.id, current.revision);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...dismissed]));
    } catch {
      // Keep the in-memory dismissal in restricted contexts.
    }
  }

  function escape() {
    if (cockpit.activeCardThreadId) cockpit.closeCardThread();
    else close();
  }

  function close() {
    remember();
    // Leave the rest of this batch for manual review until another item arrives.
    for (const item of items) deferred.set(item.id, item.revision);
    select(null);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      escape();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = dialog.querySelectorAll<HTMLElement>(
      'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], iframe'
    );
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && (event.target === first || event.target === dialog)) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  function move(offset: number) {
    remember();
    select(order[index + offset]);
  }

  $effect(() => {
    const ids = new Set(byId.keys());
    const previous = untrack(() => order);
    order = [...previous.filter(id => ids.delete(id)), ...ids];
  });

  $effect(() => {
    if (current) return;
    if (!cockpit.cardModalId && (editing || cockpit.chiefDraft)) return;
    const next = order.find(id => {
      const item = byId.get(id);
      return item && item.revision !== null && dismissed.get(id) !== item.revision &&
        (cockpit.cardModalId || deferred.get(id) !== item.revision);
    });
    select(next ?? null);
  });

  $effect(() => {
    if (cockpit.cardModalId) {
      if (!dialog.open) {
        dialog.autofocus = true;
        dialog.showModal();
      }
      dialog.focus();
    } else {
      dialog.close();
    }
  });
</script>

<svelte:window onfocusin={checkFocus} onfocusout={() => queueMicrotask(checkFocus)} />

<dialog
  bind:this={dialog}
  aria-modal="true"
  aria-label="Review item"
  class="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-3xl max-h-[85vh] overflow-hidden rounded-xl bg-[var(--bg-rail)] text-[var(--text)] shadow-2xl backdrop:bg-black/55"
  onkeydown={handleKeydown}
  oncancel={(event) => { event.preventDefault(); escape(); }}
  onclick={(event) => { if (event.target === dialog) close(); }}
>
  {#if current}
    <div class="h-10 flex items-center justify-end gap-3 bg-[var(--bg-rail)] px-4 py-2 text-xs text-[var(--text-muted)]">
      {#if order.length > 1}
        <button disabled={index === 0} class="disabled:opacity-40" onclick={() => move(-1)}>Previous</button>
        <span>{index + 1} of {order.length}</span>
        <button disabled={index === order.length - 1} class="disabled:opacity-40" onclick={() => move(1)}>Next</button>
      {/if}
      <button aria-label="Close review" class="p-1 hover:bg-[var(--bg-hover)] rounded" onclick={close}><X class="size-4" /></button>
    </div>
    {#key current.id}
      <div class="max-h-[calc(85vh-2.5rem)] overflow-y-auto">
        {#if 'card' in current}
          <DecisionCard card={current.card} />
        {:else}
          <GoalApprovalCard goal={current.goal} />
        {/if}
      </div>
    {/key}
  {/if}
</dialog>
