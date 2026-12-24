<script lang="ts">
  import { Check, ChevronDown, ChevronRight, CornerDownLeft, MessageCircleQuestion, Sparkles } from '@lucide/svelte';
  import { marked } from 'marked';
  import VisualEvidence from '../components/VisualEvidence.svelte';
  import { cockpit } from '../store.svelte';

  let input = $state('');
  let sending = $state(false);
  let openPlans = $state<Record<string, boolean>>({});
  let questionDrafts = $state<Record<string, string>>({});

  function renderMd(raw: string): string {
    return marked.parse(raw, { async: false, breaks: true }) as string;
  }

  function toggleDetails(goalId: string) {
    openPlans[goalId] = !openPlans[goalId];
  }

  async function submit() {
    if (!input.trim() || sending) return;
    const text = input;
    input = '';
    sending = true;
    await cockpit.sendChief(text);
    sending = false;
  }

  async function askAboutPlan(goalId: string, spec: string) {
    const q = (questionDrafts[goalId] ?? '').trim();
    if (!q) return;
    questionDrafts[goalId] = '';
    await cockpit.sendChief(`Regarding "${spec}": ${q}`);
  }

  function onKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submit();
    }
  }
</script>

<div class="flex flex-col h-full">
  <!-- Scrollable executive feed & decision cards -->
  <div class="flex-1 overflow-y-auto px-4 sm:px-8 py-6">
    <div class="max-w-3xl mx-auto space-y-5">
      <!-- Infinitary-style Decision Cards (only when Chief actually needs your call) -->
      {#each cockpit.needsYouGoals as goal (goal.goal_id)}
        {@const detailsOpen = !!openPlans[goal.goal_id]}
        {@const decisions = goal.plan_card.decisions ?? []}
        <section
          class="rounded-xl bg-[var(--bg-elev)] border border-[var(--accent-border)] p-5 space-y-4"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span
                class="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]"
              >
                Decision
              </span>
              {#if goal.gateLabel}
                <span class="text-[11px] text-[var(--text-muted)]">{goal.gateLabel}</span>
              {/if}
              <span class="text-xs text-[var(--text-dim)]">· {goal.project}</span>
            </div>
            <span class="text-[11px] text-[var(--text-dim)]">
              {goal.milestones?.length ?? 0} workstreams
            </span>
          </div>

          <div class="space-y-2">
            <h2 class="text-base font-semibold text-[var(--text-strong)] leading-snug">
              {goal.spec}
            </h2>

            <!-- Executive trade-offs & rationale (CEO-level context first) -->
            {#if decisions.length > 0}
              <div class="space-y-2 pt-1">
                {#each decisions as d}
                  <div class="rounded-lg bg-[var(--bg-card)]/70 border border-[var(--border)] px-3.5 py-2.5 space-y-1">
                    <div class="flex items-baseline justify-between gap-2">
                      <span class="text-xs font-medium text-[var(--text-strong)]">{d.title}</span>
                      <span class="text-[11px] text-[var(--accent)]">{d.choice}</span>
                    </div>
                    <p class="text-xs text-[var(--text-muted)] leading-relaxed">{d.rationale}</p>
                  </div>
                {/each}
              </div>
            {/if}
          </div>

          <!-- Visual Evidence: Screenshots, Playwright Browsing, Interactive HTML -->
          {#if goal.evidence && goal.evidence.length > 0}
            <VisualEvidence items={goal.evidence} compact={true} />
          {/if}

          <!-- Infinitary Strips: Steps only you can do + After approving, the factory starts -->
          {#if (goal.humanSteps && goal.humanSteps.length > 0) || (goal.afterApprovalStarts && goal.afterApprovalStarts.length > 0)}
            <div class="rounded-lg bg-[var(--bg-deep)]/60 border border-[var(--border)] px-3.5 py-3 space-y-2.5 text-xs">
              {#if goal.humanSteps && goal.humanSteps.length > 0}
                <div class="space-y-1">
                  <div class="font-medium text-[var(--warn)]">Steps only you can do</div>
                  {#each goal.humanSteps as step}
                    <div class="text-[var(--text-strong)]">
                      {step.action}
                      {#if step.whyOnlyYou}
                        <span class="text-[var(--text-dim)]"> — {step.whyOnlyYou}</span>
                      {/if}
                    </div>
                  {/each}
                </div>
              {/if}
              {#if goal.afterApprovalStarts && goal.afterApprovalStarts.length > 0}
                <div class="space-y-1 {goal.humanSteps && goal.humanSteps.length > 0 ? 'pt-2 border-t border-[var(--border)]' : ''}">
                  <div class="font-medium text-[var(--text-muted)]">After approving, the factory starts</div>
                  <ul class="space-y-0.5 text-[var(--text-dim)]">
                    {#each goal.afterApprovalStarts as next}
                      <li>· {next}</li>
                    {/each}
                  </ul>
                </div>
              {/if}
            </div>
          {/if}

          <!-- Progressive disclosure: engineering steps hidden unless you want to inspect -->
          {#if goal.milestones && goal.milestones.length > 0}
            <div>
              <button
                type="button"
                onclick={() => toggleDetails(goal.goal_id)}
                class="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] cursor-pointer"
              >
                {#if detailsOpen}
                  <ChevronDown class="w-3.5 h-3.5" />
                  Hide engineering breakdown
                {:else}
                  <ChevronRight class="w-3.5 h-3.5" />
                  View engineering breakdown ({goal.milestones.length} steps)
                {/if}
              </button>

              {#if detailsOpen}
                <div class="mt-2.5 space-y-2">
                  {#each goal.milestones as m, idx}
                    <div class="rounded-lg bg-[var(--bg-deep)]/60 border border-[var(--border)] px-3.5 py-2.5 space-y-1">
                      <div class="flex items-center justify-between gap-2 text-xs">
                        <span class="font-medium text-[var(--text-strong)]">{idx + 1}. {m.title}</span>
                        {#if m.tier}
                          <span class="text-[11px] text-[var(--text-dim)]">{m.tier}</span>
                        {/if}
                      </div>
                      <p class="text-xs text-[var(--text-muted)] leading-relaxed">{m.spec}</p>
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}

          <!-- Action + Consult Bar -->
          <div class="pt-1 flex flex-wrap items-center gap-2 border-t border-[var(--border)]">
            <form
              onsubmit={(e) => {
                e.preventDefault();
                void askAboutPlan(goal.goal_id, goal.spec);
              }}
              class="flex-1 min-w-[200px] flex items-center gap-1.5 pt-2.5"
            >
              <MessageCircleQuestion class="w-3.5 h-3.5 text-[var(--text-dim)] shrink-0" />
              <input
                value={questionDrafts[goal.goal_id] ?? ''}
                oninput={(e) => (questionDrafts[goal.goal_id] = (e.currentTarget as HTMLInputElement).value)}
                placeholder="Ask Chief a question or suggest a change before approving..."
                class="flex-1 bg-transparent text-xs text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none"
              />
            </form>
            <div class="pt-2.5 flex items-center gap-2">
              <button
                type="button"
                onclick={() => cockpit.approveGoal(goal.goal_id)}
                class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer"
              >
                <Check class="w-3.5 h-3.5" />
                Approve &amp; Start
              </button>
            </div>
          </div>
        </section>
      {/each}

      <!-- Conversation History -->
      {#if (cockpit.snapshot?.chiefMessages.length ?? 0) === 0 && cockpit.needsYouGoals.length === 0}
        <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-6 space-y-2.5">
          <div class="flex items-center gap-2 text-[var(--text-strong)]">
            <Sparkles class="w-4 h-4 text-[var(--accent)]" />
            <h1 class="text-base font-semibold tracking-tight">Chief of Staff</h1>
          </div>
          <p class="text-sm text-[var(--text-muted)] leading-relaxed">
            Tell me what outcome you want. I'll handle planning and execution in the background and
            bring back a decision card only when a trade-off needs your call.
          </p>
        </div>
      {:else}
        {#each cockpit.snapshot?.chiefMessages ?? [] as msg (msg.id)}
          {@const isUser = msg.role === 'user'}
          <div class="space-y-1.5">
            <div class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)] px-1">
              {isUser ? 'You' : 'Chief of Staff'}
            </div>
            <div
              class="rounded-xl px-4 py-3.5 border {isUser
                ? 'bg-[var(--accent-soft)] border-[var(--accent-border)]'
                : 'bg-[var(--bg-elev)] border-[var(--border)]'}"
            >
              <div class="prose-matte">
                {@html renderMd(msg.content)}
              </div>
            </div>
          </div>
        {/each}
      {/if}
    </div>
  </div>

  <!-- Clean, minimal composer (no quick buttons, no footer note) -->
  <div class="border-t border-[var(--border)] bg-[var(--bg-rail)]/80 px-4 sm:px-8 py-3.5">
    <div class="max-w-3xl mx-auto">
      <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] p-3 focus-within:border-[var(--accent-border)] transition-colors flex items-end gap-2">
        <textarea
          bind:value={input}
          onkeydown={onKeydown}
          rows="2"
          placeholder="Tell Chief of Staff what to build or investigate..."
          class="flex-1 resize-none bg-transparent text-sm text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none leading-relaxed"
        ></textarea>
        <button
          type="button"
          disabled={sending || !input.trim()}
          onclick={submit}
          class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer shrink-0"
        >
          <span>{sending ? 'Sending…' : 'Send'}</span>
          <CornerDownLeft class="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  </div>
</div>
