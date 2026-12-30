<script lang="ts">
  import { BookOpen, CheckCircle2, Compass, XCircle } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';
  import { humanScope, humanStatus } from '../vocabulary';

  let decisions = $derived(cockpit.filteredAdrHistory);
  let directions = $derived(cockpit.filteredDirections);

  function formatDate(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }
</script>

<div class="h-full overflow-y-auto px-4 sm:px-8 py-6">
  <div class="max-w-3xl mx-auto space-y-8">
    <!-- Header -->
    <div class="space-y-1">
      <div class="flex items-center gap-2 text-[var(--text-strong)]">
        <BookOpen class="w-4 h-4 text-[var(--accent)]" />
        <h1 class="text-lg font-semibold tracking-tight">ADR Decision History</h1>
      </div>
      <p class="text-xs text-[var(--text-muted)]">
        Chronological record of your resolved Decision Cards and active Standing Directions
        {cockpit.project === 'all' ? 'across all projects' : `for ${cockpit.project}`}.
      </p>
    </div>

    <!-- Active Standing Directions -->
    <section class="space-y-3">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-dim)]">
          <Compass class="w-3.5 h-3.5 text-[var(--accent)]" />
          <span>Standing Directions ({directions.length})</span>
        </div>
      </div>

      {#if directions.length === 0}
        <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] px-4 py-5 text-xs text-[var(--text-dim)]">
          No active standing directions for this scope.
        </div>
      {:else}
        <div class="grid gap-2.5 sm:grid-cols-2">
          {#each directions as dir (dir.id)}
            <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-4 space-y-2">
              <div class="flex items-start justify-between gap-2">
                <h3 class="text-xs font-semibold text-[var(--text-strong)] leading-snug">
                  {dir.title}
                </h3>
                <span
                  class="text-[10px] font-medium px-2 py-0.5 rounded-full shrink-0 border {dir.until_task_id
                    ? 'bg-[var(--warn-soft)] text-[var(--warn)] border-[var(--warn-border)]'
                    : 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'}"
                >
                  {dir.until_label ?? (dir.until_task_id ? `Until ${dir.until_task_id}` : 'Permanent')}
                </span>
              </div>
              <p class="text-xs text-[var(--text-muted)] leading-relaxed">{dir.body}</p>
              <div class="text-[10px] text-[var(--text-dim)] flex items-center gap-1.5">
                <span>{humanScope(dir.scope)}</span>
                {#if dir.project}
                  <span>· {dir.project}</span>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <!-- Chronological ADR Timeline -->
    <section class="space-y-3">
      <div class="text-xs font-semibold uppercase tracking-wider text-[var(--text-dim)]">
        Decision Timeline ({decisions.length})
      </div>

      {#if decisions.length === 0}
        <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] px-4 py-6 text-xs text-[var(--text-dim)]">
          No resolved decisions recorded yet for this project.
        </div>
      {:else}
        <ol class="relative border-l border-[var(--border-strong)] ml-2 space-y-4 pl-5">
          {#each decisions as item (item.id)}
            {@const declined = item.status === 'declined'}
            <li class="relative">
              <span
                class="absolute -left-[27px] top-4 h-3 w-3 rounded-full border-2 border-[var(--bg)] {declined
                  ? 'bg-[var(--err)]'
                  : 'bg-[var(--ok)]'}"
              ></span>

              <article class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-4 space-y-2">
                <div class="flex items-center justify-between gap-2 flex-wrap text-[11px]">
                  <div class="flex items-center gap-2">
                    <span
                      class="inline-flex items-center gap-1 font-medium px-2 py-0.5 rounded-full border {declined
                        ? 'bg-[var(--err-soft)] text-[var(--err)] border-[var(--err-border)]'
                        : 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok-border)]'}"
                    >
                      {#if declined}
                        <XCircle class="w-3 h-3" />
                      {:else}
                        <CheckCircle2 class="w-3 h-3" />
                      {/if}
                      {humanStatus(item.status)}
                    </span>
                    <span class="text-[var(--text-dim)]">{item.project}</span>
                  </div>
                  <time class="text-[var(--text-dim)] tabular-nums">{formatDate(item.decided_at)}</time>
                </div>

                <h2 class="text-sm font-semibold text-[var(--text-strong)] leading-snug">
                  {item.title}
                </h2>

                <div class="text-xs text-[var(--accent)] font-medium">
                  Chosen: {item.chosen_option}
                </div>

                <p class="text-xs text-[var(--text-muted)] leading-relaxed">
                  {item.rationale}
                </p>

                {#if item.tags && item.tags.length > 0}
                  <div class="flex flex-wrap gap-1.5 pt-1">
                    {#each item.tags as tag}
                      <span class="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-card)] text-[var(--text-dim)] border border-[var(--border)]">
                        {tag}
                      </span>
                    {/each}
                  </div>
                {/if}
              </article>
            </li>
          {/each}
        </ol>
      {/if}
    </section>
  </div>
</div>
