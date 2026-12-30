<script lang="ts">
  import { Activity, Compass, KeyRound, Plus, ShieldCheck, SlidersHorizontal, Trash2, X } from '@lucide/svelte';
  import { api } from '../api';
  import { cockpit } from '../store.svelte';
  import type { RoutingOverrideScope } from '../types';
  import { humanRole, humanScope } from '../vocabulary';

  let activeTab = $state<'overrides' | 'directions' | 'credentials'>('overrides');

  // Provider credential references (zero raw keys stored in Vascular; blank = subscription seat)
  interface ProviderCred {
    provider: string;
    secret_ref: string | null;
    mode: 'subscription' | 'secret_ref';
    updated_at: string | null;
  }
  let providerCreds = $state<ProviderCred[]>([
    { provider: 'claude', secret_ref: null, mode: 'subscription', updated_at: null },
    { provider: 'codex', secret_ref: null, mode: 'subscription', updated_at: null },
    { provider: 'gemini', secret_ref: null, mode: 'subscription', updated_at: null },
  ]);
  let refDrafts = $state<Record<string, string>>({ claude: '', codex: '', gemini: '' });
  let keyringDrafts = $state<Record<string, string>>({ claude: '', codex: '', gemini: '' });
  let credError = $state<string | null>(null);
  let credBusy = $state<string | null>(null);

  const providerLabels: Record<string, string> = {
    claude: 'Claude (Anthropic)',
    codex: 'Codex (OpenAI)',
    gemini: 'Gemini API',
  };

  async function loadCredentials() {
    const res = await api.getSecretRefs();
    providerCreds = res.providers;
    for (const p of res.providers) {
      refDrafts[p.provider] = p.secret_ref ?? '';
    }
  }

  interface ChiefScheduleItem {
    schedule_id: string;
    name: string;
    prompt: string;
    cadence_json: { kind?: string; minutes?: number; at?: string };
    status: 'draft' | 'active' | 'paused';
    created_by: string;
    next_run_at: string | null;
    last_run_at: string | null;
  }
  let chiefSchedules = $state<ChiefScheduleItem[]>([]);
  let schedBusy = $state<string | null>(null);

  async function loadSchedules() {
    const res = await api.getChiefSchedules();
    chiefSchedules = res.schedules;
  }

  async function toggleSchedule(item: ChiefScheduleItem) {
    schedBusy = item.schedule_id;
    const next: 'active' | 'paused' = item.status === 'active' ? 'paused' : 'active';
    try {
      await api.setChiefScheduleStatus(item.schedule_id, next);
      await loadSchedules();
      cockpit.showToast(`${item.name}: ${next === 'active' ? 'enabled' : 'paused'}`);
    } catch {
      cockpit.showToast(`Failed to update ${item.name}`);
    } finally {
      schedBusy = null;
    }
  }

  $effect(() => {
    if (cockpit.preferencesOpen && activeTab === 'credentials') {
      void loadCredentials();
    }
    if (cockpit.preferencesOpen && activeTab === 'directions') {
      void loadSchedules();
    }
  });

  async function saveSecretRef(provider: string, refVal: string) {
    credError = null;
    credBusy = provider;
    try {
      await api.setSecretRef(provider, refVal);
      await loadCredentials();
      cockpit.showToast(refVal.trim() ? `Saved secret_ref for ${provider}` : `${provider} reset to subscription seat`);
    } catch (err) {
      credError = err instanceof Error ? err.message : String(err);
    } finally {
      credBusy = null;
    }
  }

  async function saveToKeyring(provider: string) {
    const raw = (keyringDrafts[provider] ?? '').trim();
    if (!raw) return;
    credError = null;
    credBusy = provider;
    try {
      await api.storeKeyringSecret(provider, raw);
      keyringDrafts[provider] = '';
      await loadCredentials();
      cockpit.showToast(`Stored ${provider} key in OS keyring`);
    } catch (err) {
      credError = err instanceof Error ? err.message : String(err);
    } finally {
      credBusy = null;
    }
  }

  // New override form state
  let ovrScope = $state<RoutingOverrideScope>('until_quota_reset');
  let ovrRole = $state('builder');
  let ovrSeat = $state('local-qwen3');
  let ovrTaskId = $state('');
  let ovrReason = $state('');

  // New direction form state
  let dirScope = $state<'global' | 'project' | 'task'>('project');
  let dirTitle = $state('');
  let dirBody = $state('');
  let dirUntilTask = $state('');

  let overrides = $derived(cockpit.filteredOverrides);
  let directions = $derived(cockpit.filteredDirections);
  let quotas = $derived(cockpit.snapshot?.quotas ?? []);

  function expiryBadge(scope: RoutingOverrideScope, expiresAt?: string | null, untilTaskId?: string | null): string {
    if (scope === 'permanent') return 'Permanent';
    if (scope === 'until_task_ships') return untilTaskId ? `Until ${untilTaskId} ships` : 'Until task ships';
    if (scope === 'per_task') return untilTaskId ? `Task ${untilTaskId}` : 'Per-task';
    if (expiresAt) {
      const d = new Date(expiresAt);
      if (!Number.isNaN(d.getTime())) {
        return `Resets ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      }
    }
    return 'Until quota resets';
  }

  async function submitOverride(e: Event) {
    e.preventDefault();
    if (!ovrRole.trim() || !ovrSeat.trim()) return;
    await cockpit.addOverride({
      scope: ovrScope,
      project: cockpit.project === 'all' ? null : cockpit.project,
      task_id: ovrScope === 'per_task' ? ovrTaskId.trim() || null : null,
      until_task_id: ovrScope === 'until_task_ships' ? ovrTaskId.trim() || undefined : undefined,
      role_or_tier: ovrRole.trim(),
      seat_id: ovrSeat.trim(),
      reason: ovrReason.trim() || undefined,
    });
    ovrReason = '';
    ovrTaskId = '';
  }

  async function submitDirection(e: Event) {
    e.preventDefault();
    if (!dirTitle.trim() || !dirBody.trim()) return;
    await cockpit.addDirection({
      scope: dirScope,
      project: dirScope === 'global' ? null : cockpit.project === 'all' ? 'vascular' : cockpit.project,
      title: dirTitle.trim(),
      body: dirBody.trim(),
      until_task_id: dirUntilTask.trim() || undefined,
    });
    dirTitle = '';
    dirBody = '';
    dirUntilTask = '';
  }
</script>

{#if cockpit.preferencesOpen}
  <div
    role="dialog"
    aria-modal="true"
    aria-label="Models"
    class="fixed inset-0 z-50 flex justify-end"
  >
    <button
      type="button"
      aria-label="Close Models"
      class="fixed inset-0 bg-black/55"
      onclick={() => (cockpit.preferencesOpen = false)}
    ></button>

    <div
      class="relative z-10 w-full max-w-md h-full bg-[var(--bg-rail)] border-l border-[var(--border-strong)] shadow-2xl flex flex-col"
    >
      <!-- Header -->
      <div class="px-5 py-4 border-b border-[var(--border)] flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <SlidersHorizontal class="w-4 h-4 text-[var(--accent)]" />
          <div>
            <h2 class="text-sm font-semibold text-[var(--text-strong)]">Models</h2>
            <p class="text-[11px] text-[var(--text-dim)]">
              Seat quotas, routing overrides &amp; credentials
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Close drawer"
          onclick={() => (cockpit.preferencesOpen = false)}
          class="p-1.5 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      <!-- Seat Quotas -->
      <div class="px-5 py-3.5 border-b border-[var(--border)] bg-[var(--bg-deep)]/40 space-y-2.5 shrink-0">
        <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
          Seat Quotas
        </div>
        {#if quotas.length === 0}
          <div class="text-xs text-[var(--text-dim)]">No seat telemetry</div>
        {:else}
          <div class="space-y-2">
            {#each quotas as q}
              <div class="space-y-1">
                <div class="flex items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-[var(--text-strong)] truncate">{q.label || q.provider}</span>
                  <span class="font-mono tabular-nums text-[11px] text-[var(--text-muted)] shrink-0">
                    {q.remainingPct != null ? `${q.remainingPct}%` : q.available ? 'ready' : 'off'}
                  </span>
                </div>
                <div class="h-1.5 rounded-full bg-[var(--bg-deep)] overflow-hidden">
                  <div
                    class="h-full rounded-full transition-all"
                    style="width: {q.remainingPct ?? (q.available ? 100 : 0)}%; background: {!q.available
                      ? 'var(--text-dim)'
                      : (q.remainingPct ?? 100) < 20
                        ? 'var(--err)'
                        : 'var(--accent)'}"
                  ></div>
                </div>
                {#if q.resetsIn || q.note}
                  <div class="text-[10px] text-[var(--text-dim)] truncate">
                    {q.resetsIn ? `Resets ${q.resetsIn}` : q.note}
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Tabs -->
      <div class="px-5 pt-3 flex items-center gap-2 border-b border-[var(--border)]">
        <button
          type="button"
          onclick={() => (activeTab = 'overrides')}
          class="pb-2.5 px-1 text-xs font-medium border-b-2 transition-colors cursor-pointer {activeTab === 'overrides'
            ? 'border-[var(--accent)] text-[var(--text-strong)]'
            : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-strong)]'}"
        >
          Seat Overrides ({overrides.length})
        </button>
        <button
          type="button"
          onclick={() => (activeTab = 'directions')}
          class="pb-2.5 px-1 text-xs font-medium border-b-2 transition-colors cursor-pointer {activeTab === 'directions'
            ? 'border-[var(--accent)] text-[var(--text-strong)]'
            : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-strong)]'}"
        >
          Directions ({directions.length})
        </button>
        <button
          type="button"
          onclick={() => (activeTab = 'credentials')}
          class="pb-2.5 px-1 text-xs font-medium border-b-2 transition-colors cursor-pointer {activeTab === 'credentials'
            ? 'border-[var(--accent)] text-[var(--text-strong)]'
            : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-strong)]'}"
        >
          Credentials
        </button>
      </div>

      <!-- Body -->
      <div class="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        {#if activeTab === 'overrides'}
          <!-- Add Override Form -->
          <form
            onsubmit={submitOverride}
            class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3.5 space-y-3"
          >
            <div class="text-xs font-semibold text-[var(--text-strong)]">Add Routing Override</div>

            <div class="grid grid-cols-2 gap-2">
              <label class="space-y-1">
                <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Scope</span>
                <select
                  aria-label="Override scope"
                  bind:value={ovrScope}
                  class="w-full px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] focus:outline-none focus:border-[var(--accent-border)]"
                >
                  <option value="per_task">Per-task</option>
                  <option value="until_quota_reset">Until quota reset</option>
                  <option value="until_task_ships">Until task ships</option>
                  <option value="permanent">Permanent</option>
                </select>
              </label>

              <label class="space-y-1">
                <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Role / Tier</span>
                <select
                  aria-label="Role or tier"
                  bind:value={ovrRole}
                  class="w-full px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] focus:outline-none focus:border-[var(--accent-border)]"
                >
                  <option value="builder">Builder</option>
                  <option value="reviewer">Reviewer</option>
                  <option value="verifier">Verifier</option>
                  <option value="refactor">Refactor</option>
                  <option value="planner">Planner</option>
                </select>
              </label>
            </div>

            <label class="block space-y-1">
              <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Target Model</span>
              <input
                aria-label="Target seat"
                bind:value={ovrSeat}
                placeholder="e.g. gpt-6.3-astra, claude-opus-5-6, qwen4-35b-a3b"
                class="w-full px-2.5 py-1.5 rounded-lg text-xs font-mono bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
              />
            </label>

            {#if ovrScope === 'per_task' || ovrScope === 'until_task_ships'}
              <label class="block space-y-1">
                <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Task ID</span>
                <input
                  bind:value={ovrTaskId}
                  placeholder="e.g. run_8f3a1c92"
                  class="w-full px-2.5 py-1.5 rounded-lg text-xs font-mono bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
                />
              </label>
            {/if}

            <label class="block space-y-1">
              <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Reason (optional)</span>
              <input
                bind:value={ovrReason}
                placeholder="Why route this role here?"
                class="w-full px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
              />
            </label>

            <button
              type="submit"
              class="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer"
            >
              <Plus class="w-3.5 h-3.5" />
              <span>Save Override</span>
            </button>
          </form>

          <!-- Active Overrides List -->
          <div class="space-y-2">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
              Active Overrides
            </div>
            {#if overrides.length === 0}
              <p class="text-xs text-[var(--text-dim)]">No active model overrides.</p>
            {:else}
              {#each overrides as ovr (ovr.id)}
                <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3.5 space-y-2">
                  <div class="flex items-start justify-between gap-2">
                    <div class="space-y-0.5 min-w-0">
                      <div class="text-xs font-semibold text-[var(--text-strong)]">
                        {humanRole(ovr.role_or_tier)} → <span class="font-mono text-[var(--accent)]">{cockpit.formatSeatLabel(ovr.seat_id)}</span>
                      </div>
                      {#if ovr.reason}
                        <p class="text-[11px] text-[var(--text-muted)]">{ovr.reason}</p>
                      {/if}
                    </div>
                    <button
                      type="button"
                      aria-label="Revoke override {ovr.role_or_tier}"
                      onclick={() => cockpit.revokeOverride(ovr.id)}
                      class="p-1.5 rounded-md text-[var(--text-dim)] hover:text-[var(--err)] hover:bg-[var(--err-soft)] transition-colors cursor-pointer shrink-0"
                    >
                      <Trash2 class="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span
                      class="text-[10px] font-medium px-2 py-0.5 rounded-full border {ovr.scope === 'permanent'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                        : 'bg-[var(--warn-soft)] text-[var(--warn)] border-[var(--warn-border)]'}"
                    >
                      {expiryBadge(ovr.scope, ovr.expires_at, ovr.until_task_id ?? ovr.task_id)}
                    </span>
                    <span class="text-[10px] text-[var(--text-dim)]">
                      {ovr.project ? ovr.project : 'All projects'}
                    </span>
                  </div>
                </div>
              {/each}
            {/if}
          </div>
        {:else if activeTab === 'directions'}
          <!-- Built-in 55-min Heartbeat & Scheduled Wakes -->
          {#if chiefSchedules.length > 0}
            <div class="space-y-2">
              <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)] flex items-center gap-1.5">
                <Activity class="w-3 h-3 text-[var(--accent)]" />
                <span>Chief Heartbeat &amp; Schedules</span>
              </div>
              {#each chiefSchedules as sched (sched.schedule_id)}
                <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3 flex items-center justify-between gap-3">
                  <div class="min-w-0 space-y-0.5">
                    <div class="flex items-center gap-1.5">
                      <span class="text-xs font-semibold text-[var(--text-strong)] truncate">{sched.name}</span>
                      <span
                        class="text-[10px] px-1.5 py-0.2 rounded-full border {sched.status === 'active'
                          ? 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok-border)]'
                          : sched.status === 'draft'
                            ? 'bg-[var(--warn-soft)] text-[var(--warn)] border-[var(--warn-border)]'
                            : 'bg-[var(--bg-card)] text-[var(--text-dim)] border-[var(--border)]'}"
                      >
                        {sched.status}
                      </span>
                    </div>
                    <div class="text-[10px] text-[var(--text-dim)] truncate">
                      {sched.cadence_json.kind === 'interval'
                        ? `Every ${sched.cadence_json.minutes ?? 55} min`
                        : 'One-shot'} · {sched.prompt}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={schedBusy === sched.schedule_id}
                    onclick={() => void toggleSchedule(sched)}
                    class="px-2.5 py-1 rounded-lg text-[11px] font-medium shrink-0 cursor-pointer border transition-colors {sched.status === 'active'
                      ? 'bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border)]'
                      : 'bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] text-[var(--primary-fg)] border-[var(--primary-border)]'}"
                  >
                    {sched.status === 'active' ? 'Pause' : 'Enable'}
                  </button>
                </div>
              {/each}
            </div>
          {/if}

          <!-- Add Standing Direction Form -->
          <form
            onsubmit={submitDirection}
            class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3.5 space-y-3"
          >
            <div class="text-xs font-semibold text-[var(--text-strong)]">Add Standing Direction</div>

            <div class="grid grid-cols-2 gap-2">
              <label class="space-y-1">
                <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Scope</span>
                <select
                  aria-label="Direction scope"
                  bind:value={dirScope}
                  class="w-full px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] focus:outline-none focus:border-[var(--accent-border)]"
                >
                  <option value="project">This project</option>
                  <option value="global">All projects</option>
                  <option value="task">Single task</option>
                </select>
              </label>

              <label class="space-y-1">
                <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Until task (optional)</span>
                <input
                  bind:value={dirUntilTask}
                  placeholder="run_..."
                  class="w-full px-2.5 py-1.5 rounded-lg text-xs font-mono bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
                />
              </label>
            </div>

            <label class="block space-y-1">
              <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Title</span>
              <input
                aria-label="Direction title"
                bind:value={dirTitle}
                placeholder="e.g. Prefer local models for refactors"
                class="w-full px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
              />
            </label>

            <label class="block space-y-1">
              <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">Guidance</span>
              <textarea
                aria-label="Direction guidance"
                bind:value={dirBody}
                rows="2"
                placeholder="Describe the standing rule for Chief of Staff and builders..."
                class="w-full px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)] resize-none"
              ></textarea>
            </label>

            <button
              type="submit"
              disabled={!dirTitle.trim() || !dirBody.trim()}
              class="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] border border-[var(--primary-border)] transition-colors cursor-pointer"
            >
              <Compass class="w-3.5 h-3.5" />
              <span>Save Standing Direction</span>
            </button>
          </form>

          <!-- Active Directions List -->
          <div class="space-y-2">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">
              Active Directions
            </div>
            {#each directions as dir (dir.id)}
              <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3.5 space-y-1.5">
                <div class="flex items-start justify-between gap-2">
                  <span class="text-xs font-semibold text-[var(--text-strong)]">{dir.title}</span>
                  <span class="text-[10px] px-2 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)] shrink-0">
                    {dir.until_label ?? (dir.until_task_id ? `Until ${dir.until_task_id}` : 'Permanent')}
                  </span>
                </div>
                <p class="text-[11px] text-[var(--text-muted)] leading-relaxed">{dir.body}</p>
                <div class="text-[10px] text-[var(--text-dim)]">
                  {humanScope(dir.scope)}{dir.project ? ` · ${dir.project}` : ''}
                </div>
              </div>
            {/each}
          </div>
        {:else if activeTab === 'credentials'}
          <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3.5 space-y-1.5">
            <div class="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <ShieldCheck class="w-3.5 h-3.5 text-[var(--accent)]" />
              <span>Zero Raw Keys in Factory</span>
            </div>
            <p class="text-[11px] text-[var(--text-muted)] leading-relaxed">
              Leave blank to use your default <strong class="text-[var(--text-strong)]">subscription seat</strong>.
              Optional API keys are referenced via <code class="font-mono text-[10px]">keyring://</code> or
              <code class="font-mono text-[10px]">vault://</code> and injected just-in-time—never stored in Postgres or <code class="font-mono text-[10px]">.env</code>.
            </p>
          </div>

          {#if credError}
            <div
              role="alert"
              class="rounded-lg px-3 py-2 text-[11px] border border-[var(--bad-border)] bg-[var(--bad-soft)] text-[var(--bad)]"
            >
              {credError}
            </div>
          {/if}

          <div class="space-y-3">
            {#each providerCreds as item (item.provider)}
              <div class="rounded-xl bg-[var(--bg-elev)] border border-[var(--border)] p-3.5 space-y-2.5">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5">
                    <KeyRound class="w-3.5 h-3.5 text-[var(--text-dim)]" />
                    <span class="text-xs font-semibold text-[var(--text-strong)]">
                      {providerLabels[item.provider] ?? item.provider}
                    </span>
                  </div>
                  <span
                    class="text-[10px] px-2 py-0.5 rounded-full border {item.mode === 'subscription'
                      ? 'bg-[var(--ok-soft)] text-[var(--ok)] border-[var(--ok-border)]'
                      : 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'}"
                  >
                    {item.mode === 'subscription' ? 'Subscription seat' : 'External secret_ref'}
                  </span>
                </div>

                <div class="flex items-center gap-1.5">
                  <input
                    aria-label="{item.provider} secret reference"
                    bind:value={refDrafts[item.provider]}
                    placeholder="keyring://vascular/{item.provider} or vault://..."
                    class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-[11px] font-mono bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
                  />
                  <button
                    type="button"
                    disabled={credBusy === item.provider}
                    onclick={() => void saveSecretRef(item.provider, refDrafts[item.provider] ?? '')}
                    class="px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] cursor-pointer shrink-0"
                  >
                    Save
                  </button>
                  {#if item.secret_ref}
                    <button
                      type="button"
                      disabled={credBusy === item.provider}
                      onclick={() => void saveSecretRef(item.provider, '')}
                      class="px-2 py-1.5 rounded-lg text-[11px] bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)] border border-[var(--border)] cursor-pointer shrink-0"
                    >
                      Clear
                    </button>
                  {/if}
                </div>

                <div class="flex items-center gap-1.5 pt-1 border-t border-[var(--border)]/60">
                  <input
                    type="password"
                    aria-label="Store {item.provider} key in OS keyring"
                    bind:value={keyringDrafts[item.provider]}
                    placeholder="Paste key to save straight to OS keyring..."
                    class="flex-1 min-w-0 px-2.5 py-1 rounded-lg text-[11px] bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
                  />
                  <button
                    type="button"
                    disabled={credBusy === item.provider || !(keyringDrafts[item.provider] ?? '').trim()}
                    onclick={() => void saveToKeyring(item.provider)}
                    class="px-2.5 py-1 rounded-lg text-[10px] font-medium bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-strong)] border border-[var(--border)] cursor-pointer shrink-0"
                  >
                    Store in Keyring
                  </button>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}
