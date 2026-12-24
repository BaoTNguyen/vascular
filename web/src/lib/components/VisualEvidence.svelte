<script lang="ts">
  import {
    CheckCircle2,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    Code2,
    Globe,
    Image as ImageIcon,
    Maximize2,
    X,
    XCircle,
  } from '@lucide/svelte';
  import type {
    HtmlPreviewEvidence,
    PlaywrightEvidence,
    ScreenshotEvidence,
    VisualEvidenceItem,
  } from '../types';

  interface Props {
    items: VisualEvidenceItem[];
    compact?: boolean;
  }

  let { items, compact = false }: Props = $props();

  let screenshots = $derived(
    items.filter((i): i is ScreenshotEvidence => i.kind === 'screenshot')
  );
  let playwrightRuns = $derived(
    items.filter((i): i is PlaywrightEvidence => i.kind === 'playwright')
  );
  let htmlPreviews = $derived(
    items.filter((i): i is HtmlPreviewEvidence => i.kind === 'html_preview')
  );

  let lightboxIndex = $state<number | null>(null);
  let expandedSteps = $state<Record<string, boolean>>({});
  let openHtml = $state<Record<string, boolean>>({});

  function openLightbox(idx: number) {
    lightboxIndex = idx;
  }

  function closeLightbox() {
    lightboxIndex = null;
  }

  function stepLightbox(delta: number) {
    if (lightboxIndex === null || screenshots.length === 0) return;
    lightboxIndex = (lightboxIndex + delta + screenshots.length) % screenshots.length;
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (lightboxIndex === null) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowRight') stepLightbox(1);
    else if (e.key === 'ArrowLeft') stepLightbox(-1);
  }
</script>

<svelte:window onkeydown={onWindowKeydown} />

{#if items.length > 0}
  <div class="space-y-3">
    <!-- 1. Screenshots Strip (Infinitary PictureViewer pattern) -->
    {#if screenshots.length > 0}
      <div class="space-y-2">
        <div class="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-[var(--text-dim)]">
          <ImageIcon class="w-3.5 h-3.5" />
          Screenshots ({screenshots.length})
        </div>
        <div class="grid grid-cols-1 {compact ? 'sm:grid-cols-2' : 'sm:grid-cols-2 lg:grid-cols-3'} gap-2.5">
          {#each screenshots as shot, idx (shot.id)}
            <button
              type="button"
              onclick={() => openLightbox(idx)}
              class="group text-left rounded-lg overflow-hidden bg-[var(--bg-deep)] border border-[var(--border)] hover:border-[var(--accent-border)] transition-colors cursor-pointer"
            >
              <div class="relative aspect-video bg-[var(--bg-deep)] overflow-hidden">
                <img
                  src={shot.src}
                  alt={shot.title}
                  class="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
                />
                <span
                  class="absolute top-2 right-2 p-1 rounded bg-black/60 text-white/80 opacity-0 group-hover:opacity-100 transition-opacity"
                >
                  <Maximize2 class="w-3 h-3" />
                </span>
              </div>
              <div class="px-3 py-2 space-y-0.5">
                <div class="flex items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-[var(--text-strong)] truncate">{shot.title}</span>
                  {#if shot.viewport}
                    <span class="text-[10px] font-mono text-[var(--text-dim)] shrink-0">{shot.viewport}</span>
                  {/if}
                </div>
                {#if shot.caption}
                  <div class="text-[11px] text-[var(--text-dim)] truncate">{shot.caption}</div>
                {/if}
              </div>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <!-- 2. Playwright Browser Verification (Infinitary TaskBrowser pattern) -->
    {#each playwrightRuns as pw (pw.id)}
      {@const open = !!expandedSteps[pw.id]}
      <div class="rounded-lg bg-[var(--bg-card)]/70 border border-[var(--border)] px-3.5 py-2.5 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <Globe class="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
            <span class="text-xs font-medium text-[var(--text-strong)] truncate">{pw.suite}</span>
            <span class="text-[11px] font-mono text-[var(--text-dim)] truncate hidden sm:inline">
              {pw.url}
            </span>
          </div>
          <div class="flex items-center gap-2 shrink-0 text-xs font-mono tabular-nums">
            <span class="inline-flex items-center gap-1 {pw.status === 'passed' ? 'text-[var(--ok)]' : 'text-[var(--err)]'}">
              {#if pw.status === 'passed'}
                <CheckCircle2 class="w-3.5 h-3.5" />
              {:else}
                <XCircle class="w-3.5 h-3.5" />
              {/if}
              {pw.passed}/{pw.total}
            </span>
            <span class="text-[11px] text-[var(--text-dim)]">{(pw.durationMs / 1000).toFixed(1)}s</span>
          </div>
        </div>

        {#if pw.steps.length > 0}
          <button
            type="button"
            onclick={() => (expandedSteps[pw.id] = !open)}
            class="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-strong)] cursor-pointer"
          >
            {#if open}
              <ChevronDown class="w-3 h-3" />
              Hide browser trail
            {:else}
              <ChevronRight class="w-3 h-3" />
              Playwright action trail ({pw.steps.length} steps)
            {/if}
          </button>

          {#if open}
            <ol class="pl-4 list-decimal space-y-1 text-[11px] font-mono text-[var(--text-muted)] pt-1 border-t border-[var(--border)]">
              {#each pw.steps as step}
                <li>{step}</li>
              {/each}
            </ol>
          {/if}
        {/if}
      </div>
    {/each}

    <!-- 3. Interactive HTML Preview (Infinitary Working Preview pattern) -->
    {#each htmlPreviews as preview (preview.id)}
      {@const shown = openHtml[preview.id] ?? !compact}
      <div class="rounded-lg bg-[var(--bg-card)]/70 border border-[var(--border)] overflow-hidden">
        <button
          type="button"
          onclick={() => (openHtml[preview.id] = !shown)}
          class="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)]/50 transition-colors cursor-pointer"
        >
          <span class="flex items-center gap-2 min-w-0">
            <Code2 class="w-3.5 h-3.5 text-[var(--accent-2)] shrink-0" />
            <span class="text-xs font-medium text-[var(--text-strong)] truncate">{preview.title}</span>
            <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elev)] border border-[var(--border)] text-[var(--text-dim)]">
              interactive HTML
            </span>
          </span>
          {#if shown}
            <ChevronDown class="w-3.5 h-3.5 text-[var(--text-dim)] shrink-0" />
          {:else}
            <ChevronRight class="w-3.5 h-3.5 text-[var(--text-dim)] shrink-0" />
          {/if}
        </button>

        {#if shown}
          {#if preview.caption}
            <div class="px-3.5 pb-2 text-[11px] text-[var(--text-dim)]">{preview.caption}</div>
          {/if}
          <iframe
            title={preview.title}
            sandbox="allow-scripts"
            srcdoc={preview.html}
            style="height: {preview.height ?? 190}px"
            class="w-full border-t border-[var(--border)] bg-[var(--bg-deep)] block"
          ></iframe>
        {/if}
      </div>
    {/each}
  </div>
{/if}

<!-- Full-Window Lightbox (Infinitary PictureViewer over host chrome) -->
{#if lightboxIndex !== null && screenshots[lightboxIndex]}
  {@const activeShot = screenshots[lightboxIndex]}
  <div class="fixed inset-0 z-50 flex flex-col bg-black/85 p-4 sm:p-8" role="dialog" aria-label={activeShot.title}>
    <div class="flex items-center justify-between text-xs text-white/80 mb-3">
      <div class="flex items-center gap-3 min-w-0">
        <span class="font-medium text-white truncate">{activeShot.title}</span>
        {#if activeShot.caption}
          <span class="text-white/60 truncate hidden sm:inline">{activeShot.caption}</span>
        {/if}
      </div>
      <div class="flex items-center gap-3 shrink-0">
        {#if screenshots.length > 1}
          <span class="font-mono tabular-nums text-white/60">
            {lightboxIndex + 1} / {screenshots.length}
          </span>
        {/if}
        <button
          type="button"
          aria-label="Close viewer"
          onclick={closeLightbox}
          class="p-1.5 rounded-md bg-white/10 hover:bg-white/20 text-white cursor-pointer"
        >
          <X class="w-4 h-4" />
        </button>
      </div>
    </div>

    <div class="flex-1 min-h-0 flex items-center justify-center relative">
      {#if screenshots.length > 1}
        <button
          type="button"
          aria-label="Previous screenshot"
          onclick={() => stepLightbox(-1)}
          class="absolute left-2 p-2 rounded-full bg-black/60 hover:bg-black/80 text-white cursor-pointer"
        >
          <ChevronLeft class="w-5 h-5" />
        </button>
      {/if}

      <img
        src={activeShot.src}
        alt={activeShot.title}
        class="max-h-full max-w-full rounded-lg border border-white/15 object-contain"
      />

      {#if screenshots.length > 1}
        <button
          type="button"
          aria-label="Next screenshot"
          onclick={() => stepLightbox(1)}
          class="absolute right-2 p-2 rounded-full bg-black/60 hover:bg-black/80 text-white cursor-pointer"
        >
          <ChevronRight class="w-5 h-5" />
        </button>
      {/if}
    </div>
  </div>
{/if}
