<script lang="ts">
  import {
    BookOpen,
    Clock,
    FlaskConical,
    FolderGit2,
    FolderOpen,
    LayoutDashboard,
    Moon,
    RotateCw,
    Search,
    SlidersHorizontal,
    Sun,
    User,
    XCircle,
  } from '@lucide/svelte';
  import { tick } from 'svelte';
  import { putOffChoices } from '../putOff';
  import { cockpit } from '../store.svelte';

  interface PaletteItem {
    id: string;
    label: string;
    hint?: string;
    group: string;
    keywords?: string;
    icon: 'project' | 'ledger' | 'prefs' | 'ops' | 'lab' | 'chief' | 'decline' | 'putoff' | 'connect' | 'theme' | 'restart';
    run: () => void;
  }

  let query = $state('');
  let activeIndex = $state(0);
  let inputEl = $state<HTMLInputElement | null>(null);

  let items = $derived.by<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];
    const projects = cockpit.availableProjects;

    for (const proj of projects) {
      list.push({
        id: `proj:${proj.name}`,
        label: `Switch project: ${proj.name}`,
        hint: cockpit.project === proj.name ? 'Active' : proj.default_branch,
        group: 'Projects',
        keywords: `project repo switch focus ${proj.name}`,
        icon: 'project',
        run: () => cockpit.setProject(proj.name),
      });
    }
    list.push({
      id: 'proj:all',
      label: 'Switch project: All projects',
      hint: cockpit.project === 'all' ? 'Active' : undefined,
      group: 'Projects',
      keywords: 'project repo switch all',
      icon: 'project',
      run: () => cockpit.setProject('all'),
    });

    list.push(
      {
        id: 'nav:ledger',
        label: 'Open ADR History',
        hint: `${cockpit.filteredAdrHistory.length} decisions`,
        group: 'Navigation',
        keywords: 'adr decision history ledger directions',
        icon: 'ledger',
        run: () => {
          cockpit.view = 'ledger';
        },
      },
      {
        id: 'nav:prefs',
        label: 'Open Models',
        hint: `${cockpit.filteredOverrides.length} overrides`,
        group: 'Navigation',
        keywords: 'models quotas preferences seat routing override directions',
        icon: 'prefs',
        run: () => {
          cockpit.preferencesOpen = true;
        },
      },
      {
        id: 'nav:ops',
        label: cockpit.showOps ? 'Hide Operations pane' : 'Toggle Operations pane',
        group: 'Navigation',
        keywords: 'ops operations runs metrics split',
        icon: 'ops',
        run: () => cockpit.toggleOpsPane(),
      },
      {
        id: 'nav:lab',
        label: cockpit.view === 'lab' ? 'Close Eval Lab' : 'Toggle Eval Lab',
        group: 'Navigation',
        keywords: 'eval lab experiments notebook',
        icon: 'lab',
        run: () => cockpit.toggleLabView(),
      },
      {
        id: 'nav:chief',
        label: 'Focus Chief of Staff',
        group: 'Navigation',
        keywords: 'chief home chat cards',
        icon: 'chief',
        run: () => cockpit.toggleChiefPane(),
      },
      {
        id: 'nav:chief-history',
        label: 'Open Chief Conversation Log',
        hint: `${cockpit.chiefMessages.length} messages`,
        group: 'Navigation',
        keywords: 'chief conversation chat history log transcript',
        icon: 'chief',
        run: () => {
          cockpit.view = 'chief';
          cockpit.showChief = true;
          cockpit.fullChatDrawerOpen = true;
        },
      }
    );

    const topCard = cockpit.openCards[0];
    if (topCard) {
      const decline = topCard.actions.find((a) => a.kind === 'decline');
      const later = putOffChoices()[0];
      list.push(
        ...(decline
          ? [{
          id: 'card:decline',
          label: `Decline card: ${topCard.title}`,
          hint: topCard.project,
          group: 'Active Decision Card',
          keywords: 'decline reject dismiss card',
          icon: 'decline' as const,
          run: () => void cockpit.actOnCard(topCard.card_id, { action_id: decline.id, offer_id: decline.offer_id }),
        }]
          : []),
        {
          id: 'card:putoff',
          label: `Put aside card: ${topCard.title}`,
          hint: 'Later today',
          group: 'Active Decision Card',
          keywords: 'put off aside snooze defer later card',
          icon: 'putoff',
          run: () =>
            void cockpit.actOnCard(topCard.card_id, { put_off_until: later.until }, later.label),
        }
      );
    }

    for (const goal of cockpit.needsYouGoals) {
      const title =
        (goal.spec ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0) || goal.goal_id;
      list.push({
        id: `goal:review:${goal.goal_id}`,
        label: `Review plan: ${title}`,
        hint: goal.goal_id,
        group: 'Plans Awaiting Approval',
        keywords: `goal plan approval ${goal.goal_id} ${title}`,
        icon: 'chief',
        run: () => cockpit.focusGoal(goal.goal_id),
      });
    }

    list.push(
      {
        id: 'act:connect',
        label: 'Connect Repo',
        hint: 'Register local git repository',
        group: 'Workspace',
        keywords: 'connect repository repo git add',
        icon: 'connect',
        run: () => {
          cockpit.connectRepoOpen = true;
        },
      },
      {
        id: 'act:restart',
        label: 'Restart app & control plane',
        hint: 'Ctrl+Shift+R',
        group: 'Workspace',
        keywords: 'restart reload reboot factory plexus daemon refresh',
        icon: 'restart',
        run: () => void cockpit.restartApp(),
      },
      {
        id: 'act:theme',
        label: cockpit.theme === 'day' ? 'Switch to Night (Modern Charcoal)' : 'Switch to Day (Midnight Velvet)',
        group: 'Workspace',
        keywords: 'theme day night dark velvet charcoal',
        icon: 'theme',
        run: () => cockpit.toggleTheme(),
      }
    );

    return list;
  });

  let filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        (item.keywords ?? '').toLowerCase().includes(q)
    );
  });

  $effect(() => {
    if (cockpit.commandPaletteOpen) {
      query = '';
      activeIndex = 0;
      void tick().then(() => inputEl?.focus());
    }
  });

  $effect(() => {
    if (activeIndex >= filtered.length) {
      activeIndex = Math.max(0, filtered.length - 1);
    }
  });

  function execute(item: PaletteItem) {
    cockpit.commandPaletteOpen = false;
    item.run();
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) activeIndex = (activeIndex + 1) % filtered.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) activeIndex = (activeIndex - 1 + filtered.length) % filtered.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (target) execute(target);
    }
  }
</script>

{#if cockpit.commandPaletteOpen}
  <div
    role="dialog"
    aria-modal="true"
    aria-label="Command palette"
    class="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4"
  >
    <button
      type="button"
      aria-label="Close command palette"
      class="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
      onclick={() => (cockpit.commandPaletteOpen = false)}
    ></button>

    <div
      class="relative z-10 w-full max-w-lg rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
    >
      <div class="flex items-center gap-2.5 px-3.5 py-3 border-b border-[var(--border)]">
        <Search class="w-4 h-4 text-[var(--text-dim)] shrink-0" />
        <input
          bind:this={inputEl}
          bind:value={query}
          onkeydown={onKeydown}
          placeholder="Jump to project, ADR history, preferences, or card action..."
          class="flex-1 bg-transparent text-sm text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none"
        />
        <kbd class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-dim)]">
          Esc
        </kbd>
      </div>

      <div class="max-h-80 overflow-y-auto py-1.5">
        {#if filtered.length === 0}
          <div class="px-4 py-6 text-center text-xs text-[var(--text-dim)]">
            No matching commands.
          </div>
        {:else}
          {#each filtered as item, idx (item.id)}
            {@const active = idx === activeIndex}
            <button
              type="button"
              onmouseenter={() => (activeIndex = idx)}
              onclick={() => execute(item)}
              class="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer {active
                ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                : 'text-[var(--text)] hover:bg-[var(--bg-hover)]'}"
            >
              <span class="flex items-center gap-2.5 min-w-0">
                {#if item.icon === 'project'}
                  <FolderOpen class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                {:else if item.icon === 'ledger'}
                  <BookOpen class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                {:else if item.icon === 'prefs'}
                  <SlidersHorizontal class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                {:else if item.icon === 'ops'}
                  <LayoutDashboard class="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                {:else if item.icon === 'lab'}
                  <FlaskConical class="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                {:else if item.icon === 'chief'}
                  <User class="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                {:else if item.icon === 'decline'}
                  <XCircle class="w-3.5 h-3.5 text-[var(--err)] shrink-0" />
                {:else if item.icon === 'putoff'}
                  <Clock class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
                {:else if item.icon === 'connect'}
                  <FolderGit2 class="w-3.5 h-3.5 text-[var(--ok)] shrink-0" />
                {:else if item.icon === 'restart'}
                  <RotateCw class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                {:else if cockpit.theme === 'day'}
                  <Moon class="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                {:else}
                  <Sun class="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                {/if}
                <span class="text-xs font-medium truncate">{item.label}</span>
              </span>

              <span class="flex items-center gap-2 shrink-0">
                {#if item.hint}
                  <span class="text-[11px] text-[var(--text-dim)]">{item.hint}</span>
                {/if}
                <span class="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
                  {item.group}
                </span>
              </span>
            </button>
          {/each}
        {/if}
      </div>
    </div>
  </div>
{/if}
