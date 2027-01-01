<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    ArrowLeftRight,
    BookOpen,
    FlaskConical,
    FolderPlus,
    LayoutDashboard,
    Menu,
    Moon,
    PanelLeft,
    RefreshCw,
    Search,
    SlidersHorizontal,
    Sun,
    User,
    WifiOff,
  } from '@lucide/svelte';
  import CommandPalette from './lib/components/CommandPalette.svelte';
  import ConnectRepoModal from './lib/components/ConnectRepoModal.svelte';
  import CardModal from './lib/components/CardModal.svelte';
  import PreferencesDrawer from './lib/components/PreferencesDrawer.svelte';
  import Rail from './lib/components/Rail.svelte';
  import { isDemoMode } from './lib/demo';
  import ChiefView from './lib/views/ChiefView.svelte';
  import DecisionLedgerView from './lib/views/DecisionLedgerView.svelte';
  import LabView from './lib/views/LabView.svelte';
  import OpsView from './lib/views/OpsView.svelte';
  import TaskView from './lib/views/TaskView.svelte';
  import { cockpit } from './lib/store.svelte';

  let splitContainer = $state<HTMLDivElement | null>(null);
  let dragging = $state<'rail' | 'split' | null>(null);
  let nowTs = $state<number>(Date.now());
  let ageTimer: ReturnType<typeof setInterval> | null = null;

  let isWorkspace = $derived(cockpit.view === 'chief' || cockpit.view === 'ops');
  let isSplit = $derived(isWorkspace && cockpit.showChief && cockpit.showOps);
  let hasWaitingOnChief = $derived(cockpit.attentionItems.length > 0);
  let showStaleBanner = $derived(!isDemoMode() && (Boolean(cockpit.error) || cockpit.stale));

  let lastUpdatedLabel = $derived.by(() => {
    if (!cockpit.lastUpdatedAt) return 'no data received yet';
    const diffSec = Math.max(0, Math.floor((nowTs - cockpit.lastUpdatedAt) / 1000));
    if (diffSec < 15) return 'last updated just now';
    if (diffSec < 60) return `last updated ${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `last updated ${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    return `last updated ${hrs}h ago`;
  });

  function handleGlobalKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      if (e.shiftKey) {
        void cockpit.restartApp();
      } else {
        window.location.reload();
      }
      return;
    }

    if (e.key === 'F5') {
      e.preventDefault();
      window.location.reload();
      return;
    }

    if (cockpit.cardModalId) return;

    if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'k')) {
      e.preventDefault();
      cockpit.commandPaletteOpen = !cockpit.commandPaletteOpen;
      return;
    }

    if (e.key === 'Escape') {
      // Deterministic topmost-first Escape handling
      if (cockpit.commandPaletteOpen) {
        e.preventDefault();
        cockpit.commandPaletteOpen = false;
      } else if (cockpit.chiefModelMenuOpen) {
        e.preventDefault();
        cockpit.chiefModelMenuOpen = false;
      } else if (cockpit.connectRepoOpen) {
        e.preventDefault();
        cockpit.connectRepoOpen = false;
      } else if (cockpit.preferencesOpen) {
        e.preventDefault();
        cockpit.preferencesOpen = false;
      } else if (cockpit.fullChatDrawerOpen) {
        e.preventDefault();
        cockpit.fullChatDrawerOpen = false;
      } else if (cockpit.activeCardThreadId) {
        e.preventDefault();
        cockpit.closeCardThread();
      } else if (cockpit.mobileRailOpen) {
        e.preventDefault();
        cockpit.mobileRailOpen = false;
      } else if (cockpit.projectMenuOpen) {
        e.preventDefault();
        cockpit.projectMenuOpen = false;
      }
    }
  }

  onMount(() => {
    cockpit.init();
    window.addEventListener('keydown', handleGlobalKeydown);
    ageTimer = setInterval(() => {
      nowTs = Date.now();
    }, 10_000);
  });

  onDestroy(() => {
    window.removeEventListener('keydown', handleGlobalKeydown);
    if (ageTimer) clearInterval(ageTimer);
    cockpit.destroy();
  });

  function startRailDrag(e: PointerEvent) {
    e.preventDefault();
    dragging = 'rail';
    const onMove = (ev: PointerEvent) => {
      cockpit.railWidth = Math.min(440, Math.max(196, Math.round(ev.clientX)));
    };
    const onUp = () => {
      dragging = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function startSplitDrag(e: PointerEvent) {
    if (!splitContainer) return;
    e.preventDefault();
    dragging = 'split';
    const rect = splitContainer.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const ratio = (ev.clientX - rect.left) / rect.width;
      cockpit.splitRatio = Math.min(0.75, Math.max(0.25, ratio));
    };
    const onUp = () => {
      dragging = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }
</script>

<div
  class="flex h-full w-full overflow-hidden bg-[var(--bg)] text-[var(--text)] {dragging ? 'select-none cursor-col-resize' : ''}"
>
  <!-- Desktop Resizable Sidebar (collapses cleanly to 0px when closed) -->
  {#if cockpit.railOpen}
    <div class="hidden md:flex h-full shrink-0" style="width: {cockpit.railWidth}px">
      <Rail />
    </div>
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize left pane"
      onpointerdown={startRailDrag}
      class="hidden md:block w-1 shrink-0 cursor-col-resize transition-colors {dragging === 'rail'
        ? 'bg-[var(--accent)]'
        : 'bg-transparent hover:bg-[var(--accent-border)]'}"
    ></div>
  {/if}

  <!-- Mobile Slide-over Drawer -->
  {#if cockpit.mobileRailOpen}
    <div class="fixed inset-0 z-40 flex md:hidden">
      <button
        type="button"
        aria-label="Close navigation"
        class="fixed inset-0 bg-black/50"
        onclick={() => (cockpit.mobileRailOpen = false)}
      ></button>
      <div class="relative z-50 h-full w-72">
        <Rail />
      </div>
    </div>
  {/if}

  <!-- Main Workspace -->
  <div class="flex-1 min-w-0 flex flex-col h-full">
    <!-- Top Bar -->
    <header
      class="h-12 shrink-0 px-3 sm:px-4 border-b border-[var(--border)] bg-[var(--bg-rail)]/70 grid grid-cols-[1fr_auto_1fr] items-center gap-2"
    >
      <!-- Top Left: Sidebar Toggle, Eval Lab, ADR History, Model Preferences -->
      <div class="flex items-center gap-1.5 min-w-0 justify-self-start">
        <button
          type="button"
          aria-label="Toggle left pane"
          title={cockpit.railOpen ? 'Collapse left pane' : 'Expand left pane'}
          onclick={() => (cockpit.railOpen = !cockpit.railOpen)}
          class="hidden md:inline-flex p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
        >
          <PanelLeft class="w-4 h-4" />
        </button>

        <button
          type="button"
          aria-label="Open menu"
          onclick={() => (cockpit.mobileRailOpen = true)}
          class="md:hidden inline-flex p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <Menu class="w-4 h-4" />
        </button>

        <button
          type="button"
          aria-label="Eval Lab"
          title="Eval Lab"
          onclick={() => cockpit.toggleLabView()}
          class="inline-flex items-center justify-center p-1.5 rounded-md transition-colors cursor-pointer border {cockpit.view === 'lab'
            ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
            : 'text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] border-transparent'}"
        >
          <FlaskConical class="w-4 h-4" />
        </button>

        <button
          type="button"
          aria-label="ADR History"
          title="ADR Decision History"
          onclick={() => cockpit.toggleLedgerView()}
          class="inline-flex items-center justify-center p-1.5 rounded-md transition-colors cursor-pointer border {cockpit.view === 'ledger'
            ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
            : 'text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] border-transparent'}"
        >
          <BookOpen class="w-4 h-4" />
        </button>

        <button
          type="button"
          aria-label="Models"
          title="Models"
          onclick={() => (cockpit.preferencesOpen = !cockpit.preferencesOpen)}
          class="inline-flex items-center justify-center p-1.5 rounded-md transition-colors cursor-pointer border {cockpit.preferencesOpen
            ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
            : 'text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] border-transparent'}"
        >
          <SlidersHorizontal class="w-4 h-4" />
        </button>
      </div>

      <!-- Center: Global Project Selector + Connect Repo + Search (Ctrl+F) -->
      <div class="flex items-center gap-1.5 justify-self-center min-w-0">
        <select
          aria-label="Project filter"
          value={cockpit.project}
          onchange={(e) => cockpit.setProject((e.currentTarget as HTMLSelectElement).value)}
          class="max-w-[200px] sm:max-w-[240px] min-w-[130px] text-xs font-medium px-2.5 py-1.5 rounded-md bg-[var(--bg-elev)] border border-[var(--border)] text-[var(--text-strong)] focus:outline-none focus:border-[var(--accent-border)] transition-colors cursor-pointer"
        >
          {#each cockpit.availableProjects.length > 0 ? cockpit.availableProjects : [{ name: 'vascular', project_id: 'default', repo_path: '', default_branch: 'main', symbol_count: 0 }] as proj}
            <option value={proj.name}>{proj.name}</option>
          {/each}
          <option value="all">All projects</option>
        </select>

        <button
          type="button"
          title="Connect repository (or run: vascular repo connect <path>)"
          aria-label="Connect repository"
          onclick={() => (cockpit.connectRepoOpen = true)}
          class="inline-flex items-center justify-center p-1.5 rounded-md bg-[var(--bg-elev)] hover:bg-[var(--bg-hover)] border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-strong)] transition-colors cursor-pointer shrink-0"
        >
          <FolderPlus class="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          aria-label="Search"
          title="Search (Ctrl+F)"
          onclick={() => (cockpit.commandPaletteOpen = true)}
          class="inline-flex items-center justify-center p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0"
        >
          <Search class="w-4 h-4" />
        </button>
      </div>

      <!-- Top Right: [Flip when split] Chief of Staff, Operations, Day/Night -->
      <div class="flex items-center gap-1.5 justify-self-end">
        {#if isSplit}
          <button
            type="button"
            aria-label="Flip panes"
            title="Flip Chief and Operations panes"
            onclick={() => (cockpit.splitSwapped = !cockpit.splitSwapped)}
            class="hidden lg:inline-flex p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <ArrowLeftRight class="w-4 h-4" />
          </button>
        {/if}

        <button
          type="button"
          aria-label="Chief of Staff"
          title="Chief of Staff"
          onclick={() => cockpit.toggleChiefPane()}
          class="relative inline-flex items-center justify-center p-1.5 rounded-md transition-colors cursor-pointer border {isWorkspace && cockpit.showChief
            ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
            : 'text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] border-transparent'}"
        >
          <User class="w-4 h-4" />
          {#if hasWaitingOnChief}
            <span
              class="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-[var(--warn)] ring-2 ring-[var(--bg-rail)]"
            ></span>
          {/if}
        </button>

        <button
          type="button"
          aria-label="Operations"
          title="Operations"
          onclick={() => cockpit.toggleOpsPane()}
          class="inline-flex items-center justify-center p-1.5 rounded-md transition-colors cursor-pointer border {isWorkspace && cockpit.showOps
            ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
            : 'text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] border-transparent'}"
        >
          <LayoutDashboard class="w-4 h-4" />
        </button>

        <div class="w-px h-4 bg-[var(--border)] mx-0.5"></div>

        <button
          type="button"
          aria-label="Toggle Day/Night matte theme"
          onclick={() => cockpit.toggleTheme()}
          title={cockpit.theme === 'day'
            ? 'Day: Midnight Velvet — switch to Modern Charcoal'
            : 'Night: Modern Charcoal — switch to Midnight Velvet'}
          class="p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
        >
          {#if cockpit.theme === 'day'}
            <Sun class="w-4 h-4" />
          {:else}
            <Moon class="w-4 h-4" />
          {/if}
        </button>
      </div>
    </header>

    {#if showStaleBanner}
      <div
        role="status"
        aria-live="polite"
        class="px-4 py-2 text-xs bg-[var(--warn-soft)] text-[var(--text-strong)] border-b border-[var(--warn-border)] flex flex-wrap items-center justify-between gap-2"
      >
        <div class="flex items-center gap-2 min-w-0">
          <WifiOff class="w-3.5 h-3.5 text-[var(--warn)] shrink-0" />
          <span class="font-medium text-[var(--warn)]">Connection lost</span>
          <span class="text-[var(--text-muted)] truncate">
            · Showing last known state ({lastUpdatedLabel})
          </span>
        </div>
        <button
          type="button"
          onclick={() => void cockpit.refresh()}
          class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-[var(--bg-card)] hover:bg-[var(--bg-hover)] text-[var(--text-strong)] border border-[var(--border-strong)] cursor-pointer shrink-0"
        >
          <RefreshCw class="w-3 h-3" />
          <span>Reconnect</span>
        </button>
      </div>
    {/if}

    <!-- Active Workspace / Resizable Split Panes -->
    <main class="flex-1 min-h-0">
      {#if isSplit}
        <div bind:this={splitContainer} class="flex flex-col lg:flex-row h-full min-h-0">
          <div
            class="min-w-0 min-h-0 h-1/2 lg:h-full"
            style="flex: 0 0 {(cockpit.splitRatio * 100).toFixed(2)}%"
          >
            {#if cockpit.splitSwapped}
              <OpsView />
            {:else}
              <ChiefView />
            {/if}
          </div>

          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize split panes"
            onpointerdown={startSplitDrag}
            class="hidden lg:block w-1 shrink-0 cursor-col-resize border-l border-[var(--border)] transition-colors {dragging === 'split'
              ? 'bg-[var(--accent)]'
              : 'bg-transparent hover:bg-[var(--accent-border)]'}"
          ></div>

          <div class="flex-1 min-w-0 min-h-0 h-1/2 lg:h-full border-t lg:border-t-0 border-[var(--border)]">
            {#if cockpit.splitSwapped}
              <ChiefView />
            {:else}
              <OpsView />
            {/if}
          </div>
        </div>
      {:else if cockpit.view === 'lab'}
        <LabView />
      {:else if cockpit.view === 'ledger'}
        <DecisionLedgerView />
      {:else if cockpit.view === 'task'}
        <TaskView />
      {:else if cockpit.showOps && !cockpit.showChief}
        <OpsView />
      {:else}
        <ChiefView />
      {/if}
    </main>
  </div>

  <CardModal />
  <ConnectRepoModal />
  <PreferencesDrawer />
  <CommandPalette />

  {#if cockpit.toast}
    <div
      class="fixed bottom-4 right-4 z-50 px-3.5 py-2 rounded-lg text-xs font-medium bg-[var(--bg-card)] text-[var(--text-strong)] border border-[var(--border-strong)] shadow-lg"
    >
      {cockpit.toast}
    </div>
  {/if}
</div>
