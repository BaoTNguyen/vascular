<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    ArrowLeftRight,
    FlaskConical,
    LayoutDashboard,
    Menu,
    Moon,
    PanelLeft,
    Sun,
    User,
  } from '@lucide/svelte';
  import ConnectRepoModal from './lib/components/ConnectRepoModal.svelte';
  import Rail from './lib/components/Rail.svelte';
  import ChiefView from './lib/views/ChiefView.svelte';
  import OpsView from './lib/views/OpsView.svelte';
  import LabView from './lib/views/LabView.svelte';
  import TaskView from './lib/views/TaskView.svelte';
  import { cockpit } from './lib/store.svelte';

  let splitContainer = $state<HTMLDivElement | null>(null);
  let dragging = $state<'rail' | 'split' | null>(null);

  let isWorkspace = $derived(cockpit.view === 'chief' || cockpit.view === 'ops');
  let isSplit = $derived(isWorkspace && cockpit.showChief && cockpit.showOps);

  onMount(() => {
    cockpit.init();
  });

  onDestroy(() => {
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
  <!-- Desktop Resizable Sidebar -->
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
      class="h-12 shrink-0 px-3 sm:px-4 border-b border-[var(--border)] bg-[var(--bg-rail)]/70 flex items-center justify-between gap-3"
    >
      <!-- Top Left: Sidebar Toggle + Eval Lab -->
      <div class="flex items-center gap-1.5 min-w-0">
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
      </div>

      <!-- Top Right: [Flip when split] Chief of Staff, Operations, Day/Night -->
      <div class="flex items-center gap-1.5">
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
          {#if cockpit.needsYouGoals.length > 0}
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

    {#if cockpit.error}
      <div class="px-4 py-2 text-xs bg-[var(--err-soft)] text-[var(--err)] border-b border-[var(--err-border)]">
        Backend connection error: {cockpit.error}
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
      {:else if cockpit.view === 'task'}
        <TaskView />
      {:else if cockpit.showOps && !cockpit.showChief}
        <OpsView />
      {:else}
        <ChiefView />
      {/if}
    </main>
  </div>

  <ConnectRepoModal />

  {#if cockpit.toast}
    <div
      class="fixed bottom-4 right-4 z-50 px-3.5 py-2 rounded-lg text-xs font-medium bg-[var(--bg-card)] text-[var(--text-strong)] border border-[var(--border-strong)] shadow-lg"
    >
      {cockpit.toast}
    </div>
  {/if}
</div>
