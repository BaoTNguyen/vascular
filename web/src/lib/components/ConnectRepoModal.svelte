<script lang="ts">
  import { FolderGit2, X } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';

  let repoPath = $state('');
  let name = $state('');
  let submitting = $state(false);

  async function submit(e: Event) {
    e.preventDefault();
    if (!repoPath.trim() || submitting) return;
    submitting = true;
    await cockpit.registerProject(repoPath, name);
    submitting = false;
    if (!cockpit.connectRepoOpen) {
      repoPath = '';
      name = '';
    }
  }
</script>

{#if cockpit.connectRepoOpen}
  <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <button
      type="button"
      aria-label="Close modal"
      class="fixed inset-0 bg-black/60"
      onclick={() => (cockpit.connectRepoOpen = false)}
    ></button>

    <form
      onsubmit={submit}
      class="relative z-10 w-full max-w-md rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] p-5 space-y-4 shadow-2xl"
    >
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 text-sm font-semibold text-[var(--text-strong)]">
          <FolderGit2 class="w-4 h-4 text-[var(--accent)]" />
          Connect Repository
        </div>
        <button
          type="button"
          onclick={() => (cockpit.connectRepoOpen = false)}
          class="p-1 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      <div class="space-y-3">
        <label class="block space-y-1">
          <span class="text-xs font-medium text-[var(--text-muted)]">Repository Path</span>
          <input
            bind:value={repoPath}
            required
            placeholder="/path/to/your/repo"
            class="w-full px-3 py-2 rounded-lg text-xs font-mono bg-[var(--bg-deep)] border border-[var(--border-strong)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
          />
        </label>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-[var(--text-muted)]">Project Name (optional)</span>
          <input
            bind:value={name}
            placeholder="Defaults to folder name"
            class="w-full px-3 py-2 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
          />
        </label>
      </div>

      <div class="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onclick={() => (cockpit.connectRepoOpen = false)}
          class="px-3 py-1.5 rounded-lg text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={submitting || !repoPath.trim()}
          class="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary-bg)] hover:bg-[var(--primary-hover)] disabled:opacity-40 text-[var(--primary-fg)] border border-[var(--primary-border)] cursor-pointer"
        >
          {submitting ? 'Connecting…' : 'Connect'}
        </button>
      </div>
    </form>
  </div>
{/if}
