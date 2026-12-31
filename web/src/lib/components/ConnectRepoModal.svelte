<script lang="ts">
  import { FolderGit2, GitBranch, Trash2, X } from '@lucide/svelte';
  import { cockpit } from '../store.svelte';

  let repoPath = $state('');
  let name = $state('');
  let defaultBranch = $state('');
  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);
  let confirmDisconnect = $state<string | null>(null);
  let disconnecting = $state<string | null>(null);

  async function submit(e: Event) {
    e.preventDefault();
    if (!repoPath.trim() || submitting) return;
    submitting = true;
    errorMsg = null;
    const err = await cockpit.registerProject(repoPath, name, defaultBranch);
    submitting = false;
    if (err) {
      errorMsg = err;
    } else if (!cockpit.connectRepoOpen) {
      repoPath = '';
      name = '';
      defaultBranch = '';
      errorMsg = null;
    }
  }

  async function handleDisconnect(projectName: string) {
    if (confirmDisconnect !== projectName) {
      confirmDisconnect = projectName;
      return;
    }
    disconnecting = projectName;
    errorMsg = null;
    const err = await cockpit.disconnectProject(projectName);
    disconnecting = null;
    confirmDisconnect = null;
    if (err) errorMsg = err;
  }

  function closeModal() {
    cockpit.connectRepoOpen = false;
    errorMsg = null;
    confirmDisconnect = null;
  }
</script>

{#if cockpit.connectRepoOpen}
  <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
    <button
      type="button"
      aria-label="Close modal"
      class="fixed inset-0 bg-black/60"
      onclick={closeModal}
    ></button>

    <div
      class="relative z-10 w-full max-w-md rounded-xl bg-[var(--bg-elev)] border border-[var(--border-strong)] p-5 space-y-4 shadow-2xl max-h-[85vh] overflow-y-auto"
    >
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 text-sm font-semibold text-[var(--text-strong)]">
          <FolderGit2 class="w-4 h-4 text-[var(--accent)]" />
          Connect Repository
        </div>
        <button
          type="button"
          aria-label="Close"
          onclick={closeModal}
          class="p-1 rounded-md text-[var(--text-dim)] hover:text-[var(--text-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      {#if errorMsg}
        <div
          role="alert"
          class="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400"
        >
          {errorMsg}
        </div>
      {/if}

      <form onsubmit={submit} class="space-y-3">
        <label class="block space-y-1">
          <span class="text-xs font-medium text-[var(--text-muted)]">Repository Path</span>
          <input
            bind:value={repoPath}
            required
            placeholder="/path/to/your/repo or ~/Projects/my-app"
            class="w-full px-3 py-2 rounded-lg text-xs font-mono bg-[var(--bg-deep)] border border-[var(--border-strong)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
          />
        </label>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-[var(--text-muted)]">Project Name (optional)</span>
          <input
            bind:value={name}
            placeholder="Defaults to folder name (lowercase, -, _)"
            class="w-full px-3 py-2 rounded-lg text-xs bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
          />
        </label>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-[var(--text-muted)]">Default Branch (optional)</span>
          <input
            bind:value={defaultBranch}
            placeholder="Auto-detected from git (e.g. main)"
            class="w-full px-3 py-2 rounded-lg text-xs font-mono bg-[var(--bg-deep)] border border-[var(--border)] text-[var(--text-strong)] placeholder:text-[var(--text-dim)] focus:outline-none focus:border-[var(--accent-border)]"
          />
        </label>

        <div class="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onclick={closeModal}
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

      {#if cockpit.availableProjects.length > 0}
        <div class="border-t border-[var(--border)] pt-3 space-y-2">
          <div class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)]">
            Connected Repositories ({cockpit.availableProjects.length})
          </div>
          <div class="space-y-1.5">
            {#each cockpit.availableProjects as proj (proj.name)}
              <div
                class="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-deep)] border border-[var(--border)] px-2.5 py-2"
              >
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5">
                    <span class="text-xs font-medium text-[var(--text-strong)] truncate">{proj.name}</span>
                    <span
                      class="inline-flex items-center gap-0.5 text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elev)] text-[var(--text-muted)] border border-[var(--border)]"
                    >
                      <GitBranch class="w-2.5 h-2.5" />
                      {proj.default_branch || 'main'}
                    </span>
                  </div>
                  {#if proj.repo_path}
                    <div class="text-[10px] font-mono text-[var(--text-dim)] truncate" title={proj.repo_path}>
                      {proj.repo_path}
                    </div>
                  {/if}
                </div>
                <button
                  type="button"
                  disabled={disconnecting === proj.name}
                  onclick={() => handleDisconnect(proj.name)}
                  class="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition-colors cursor-pointer {confirmDisconnect === proj.name
                    ? 'bg-red-500/20 text-red-400 border border-red-500/40'
                    : 'text-[var(--text-dim)] hover:text-red-400 hover:bg-[var(--bg-hover)] border border-transparent'}"
                  title="Disconnect repository"
                >
                  <Trash2 class="w-3 h-3" />
                  {#if disconnecting === proj.name}
                    Removing…
                  {:else if confirmDisconnect === proj.name}
                    Confirm
                  {/if}
                </button>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  </div>
{/if}
