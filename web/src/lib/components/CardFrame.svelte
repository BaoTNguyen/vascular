<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { cockpit } from '../store.svelte';
  import type { DecisionCardItem } from '../types';

  interface Props {
    card: DecisionCardItem;
    onanswers?: (answers: Record<string, unknown>) => void;
  }

  let { card, onanswers }: Props = $props();

  let iframeEl = $state<HTMLIFrameElement | null>(null);
  let frameHeight = $state<number>(220);
  let latestAnswers = $state<Record<string, unknown>>({});

  const pendingCollects = new Map<string, (answers: Record<string, unknown>) => void>();

  const THEME_VARS = [
    '--bg-deep',
    '--bg',
    '--bg-rail',
    '--bg-elev',
    '--bg-card',
    '--bg-hover',
    '--border',
    '--border-strong',
    '--text',
    '--text-strong',
    '--text-muted',
    '--text-dim',
    '--accent',
    '--accent-2',
    '--accent-soft',
    '--accent-border',
    '--ok',
    '--ok-soft',
    '--ok-border',
    '--warn',
    '--warn-soft',
    '--warn-border',
    '--err',
    '--err-soft',
    '--err-border',
  ];

  function readHostThemeTokens(): Record<string, string> {
    if (typeof window === 'undefined') return {};
    const style = getComputedStyle(document.documentElement);
    const tokens: Record<string, string> = {};
    for (const key of THEME_VARS) {
      const val = style.getPropertyValue(key).trim();
      if (val) tokens[key] = val;
    }
    return tokens;
  }

  function postThemeToFrame() {
    const win = iframeEl?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: 'vascular:theme',
        cardId: card.card_id,
        theme: cockpit.theme,
        tokens: readHostThemeTokens(),
      },
      '*'
    );
  }

  function buildSrcdoc(bodyHtml: string, cardId: string): string {
    const safeCardId = JSON.stringify(cardId);
    const initialTokens = JSON.stringify(readHostThemeTokens());
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  :root {
    color-scheme: dark;
    --bg-deep: #131620;
    --bg: #171a24;
    --bg-elev: #1f2432;
    --bg-card: #242938;
    --bg-hover: #2c3244;
    --border: rgba(178, 190, 218, 0.12);
    --border-strong: rgba(178, 190, 218, 0.22);
    --text: #c4cbda;
    --text-strong: #e2e7f2;
    --text-muted: #8a94ac;
    --text-dim: #646e86;
    --accent: #8292c9;
    --accent-soft: rgba(130, 146, 201, 0.14);
    --accent-border: rgba(130, 146, 201, 0.34);
    --ok: #72b093;
    --ok-soft: rgba(114, 176, 147, 0.14);
    --warn: #c79a5e;
    --warn-soft: rgba(199, 154, 94, 0.14);
    --err: #c97b89;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--text);
    font: 13px/1.55 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    overflow: hidden;
  }
  .inf-stack { display: flex; flex-direction: column; gap: 14px; padding: 2px 1px; }
  .inf-lead { margin: 0; color: var(--text); font-size: 13px; line-height: 1.6; }
  code {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.86em;
    background: var(--bg-deep);
    border: 1px solid var(--border);
    padding: 1px 5px;
    border-radius: 4px;
    color: var(--text-strong);
  }
  .inf-diagram {
    border: 1px solid var(--border);
    background: var(--bg-deep);
    border-radius: 10px;
    padding: 10px;
  }
  table[data-inf-tradeoff] {
    width: 100%;
    border-collapse: collapse;
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    background: var(--bg-deep);
    font-size: 12px;
  }
  table[data-inf-tradeoff] th {
    text-align: left;
    font-weight: 600;
    font-size: 11px;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--text-dim);
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elev);
  }
  table[data-inf-tradeoff] td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    color: var(--text);
  }
  table[data-inf-tradeoff] tr:last-child td { border-bottom: none; }
  table[data-inf-tradeoff] td[data-score="good"] { color: var(--ok); }
  table[data-inf-tradeoff] td[data-score="mid"] { color: var(--accent); }
  table[data-inf-tradeoff] td[data-score="warn"] { color: var(--warn); }

  figure[data-inf-compare] {
    margin: 0;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--bg-deep);
    padding: 10px;
  }
  .inf-compare-stage {
    position: relative;
    overflow: hidden;
    border-radius: 8px;
    user-select: none;
  }
  .inf-compare-after {
    position: absolute;
    inset: 0;
    clip-path: inset(0 0 0 var(--split, 50%));
  }
  .inf-compare-divider {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--split, 50%);
    width: 2px;
    background: var(--accent);
    pointer-events: none;
  }
  .inf-compare-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 8px;
    font-size: 11px;
    color: var(--text-muted);
  }
  .inf-compare-controls input[type="range"] {
    flex: 1;
    accent-color: var(--accent);
    cursor: ew-resize;
  }

  .inf-form { display: flex; flex-direction: column; gap: 12px; }
  .inf-form fieldset {
    margin: 0;
    padding: 0;
    border: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .inf-form legend {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-dim);
    margin-bottom: 6px;
  }
  .inf-option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 9px 11px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--bg-card);
    cursor: pointer;
    transition: border-color 120ms ease, background 120ms ease;
  }
  .inf-option:hover { border-color: var(--border-strong); background: var(--bg-hover); }
  .inf-option:has(input:checked) { border-color: var(--accent-border); background: var(--accent-soft); }
  .inf-option input[type="radio"] { margin-top: 3px; accent-color: var(--accent); }
  .inf-option span { display: flex; flex-direction: column; gap: 2px; flex: 1; }
  .inf-option strong { color: var(--text-strong); font-weight: 600; font-size: 12.5px; }
  .inf-option small { color: var(--text-muted); font-size: 11.5px; }
  .inf-write-in-wrap input[type="text"] {
    margin-top: 4px;
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--border-strong);
    background: var(--bg-deep);
    color: var(--text-strong);
    font-size: 12px;
    outline: none;
  }
  .inf-write-in-wrap input[type="text"]:focus { border-color: var(--accent-border); }
  .inf-check {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: var(--text);
    cursor: pointer;
    padding: 3px 2px;
  }
  .inf-check input[type="checkbox"] { accent-color: var(--accent); }
</style>
</head>
<body>
${bodyHtml}
<script>
(function () {
  const CARD_ID = ${safeCardId};
  const root = document.documentElement;

  function applyTokens(tokens) {
    if (!tokens) return;
    for (const [k, v] of Object.entries(tokens)) {
      root.style.setProperty(k, String(v));
    }
  }
  applyTokens(${initialTokens});

  // Enhance <figure data-inf-compare> into an interactive before/after slider
  document.querySelectorAll('figure[data-inf-compare]').forEach((fig) => {
    const before = fig.querySelector('[data-inf-before]');
    const after = fig.querySelector('[data-inf-after]');
    if (!before || !after) return;
    const stage = document.createElement('div');
    stage.className = 'inf-compare-stage';
    stage.style.setProperty('--split', '50%');
    after.classList.add('inf-compare-after');
    const divider = document.createElement('div');
    divider.className = 'inf-compare-divider';
    stage.appendChild(before);
    stage.appendChild(after);
    stage.appendChild(divider);

    const controls = document.createElement('div');
    controls.className = 'inf-compare-controls';
    const bLabel = document.createElement('span');
    bLabel.textContent = fig.getAttribute('data-before-label') || 'Before';
    const range = document.createElement('input');
    range.type = 'range';
    range.min = '5';
    range.max = '95';
    range.value = '50';
    range.setAttribute('aria-label', 'Compare before and after');
    range.addEventListener('input', () => {
      stage.style.setProperty('--split', range.value + '%');
    });
    const aLabel = document.createElement('span');
    aLabel.textContent = fig.getAttribute('data-after-label') || 'After';
    controls.appendChild(bLabel);
    controls.appendChild(range);
    controls.appendChild(aLabel);

    fig.innerHTML = '';
    fig.appendChild(stage);
    fig.appendChild(controls);
  });

  // Enhance [data-inf-write-in] inputs so typing selects their paired radio button
  document.querySelectorAll('[data-inf-write-in]').forEach((el) => {
    el.addEventListener('focus', () => selectWriteInRadio(el));
    el.addEventListener('input', () => selectWriteInRadio(el));
  });
  function selectWriteInRadio(el) {
    const group = el.getAttribute('data-inf-write-in');
    const row = el.closest('label');
    const radio = (row && row.querySelector('input[type="radio"]')) ||
      (group && document.querySelector('input[type="radio"][name="' + group + '"][data-inf-write-in-radio]'));
    if (radio && !radio.checked) {
      radio.checked = true;
      emitAnswers();
    }
  }

  function collectAnswers() {
    const answers = {};
    const checkboxes = {};
    document.querySelectorAll('input[name], textarea[name], select[name]').forEach((el) => {
      const name = el.getAttribute('name');
      if (!name) return;
      if (el.type === 'radio') {
        if (el.checked) answers[name] = el.value;
      } else if (el.type === 'checkbox') {
        if (!checkboxes[name]) checkboxes[name] = [];
        if (el.checked) checkboxes[name].push(el.value);
      } else {
        const val = el.value.trim();
        if (val) answers[name] = val;
      }
    });
    for (const [k, vals] of Object.entries(checkboxes)) {
      answers[k] = vals;
    }
    return answers;
  }

  function emitAnswers() {
    parent.postMessage({ type: 'vascular:answers', cardId: CARD_ID, answers: collectAnswers() }, '*');
  }

  function emitHeight() {
    const h = Math.ceil(document.body.scrollHeight);
    parent.postMessage({ type: 'vascular:resize', cardId: CARD_ID, height: Math.max(80, h) }, '*');
  }

  document.addEventListener('input', emitAnswers);
  document.addEventListener('change', emitAnswers);

  window.addEventListener('message', (ev) => {
    const data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'vascular:theme') {
      applyTokens(data.tokens);
      emitHeight();
    } else if (data.type === 'vascular:collect' && data.cardId === CARD_ID) {
      parent.postMessage({
        type: 'vascular:collected',
        cardId: CARD_ID,
        requestId: data.requestId,
        answers: collectAnswers(),
      }, '*');
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(emitHeight).observe(document.body);
  }
  emitHeight();
  emitAnswers();
})();
<\/script>
</body>
</html>`;
  }

  let srcdoc = $derived(
    card.use_live_frame ? undefined : buildSrcdoc(card.body_html ?? '', card.card_id)
  );

  export async function collect(): Promise<Record<string, unknown>> {
    const win = iframeEl?.contentWindow;
    if (!win) return { ...latestAnswers };
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingCollects.delete(requestId);
        resolve({ ...latestAnswers });
      }, 250);
      pendingCollects.set(requestId, (answers) => {
        clearTimeout(timer);
        resolve(answers);
      });
      win.postMessage({ type: 'vascular:collect', cardId: card.card_id, requestId }, '*');
    });
  }

  function onWindowMessage(ev: MessageEvent) {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.cardId !== card.card_id) return;

    if (data.type === 'vascular:resize' && typeof data.height === 'number') {
      frameHeight = Math.min(920, Math.max(96, Math.ceil(data.height) + 4));
    } else if (data.type === 'vascular:answers' && data.answers && typeof data.answers === 'object') {
      latestAnswers = data.answers as Record<string, unknown>;
      onanswers?.(latestAnswers);
    } else if (
      data.type === 'vascular:collected' &&
      typeof data.requestId === 'string' &&
      data.answers &&
      typeof data.answers === 'object'
    ) {
      latestAnswers = data.answers as Record<string, unknown>;
      const resolver = pendingCollects.get(data.requestId);
      if (resolver) {
        pendingCollects.delete(data.requestId);
        resolver(latestAnswers);
      }
    }
  }

  $effect(() => {
    void cockpit.theme;
    postThemeToFrame();
  });

  onMount(() => {
    window.addEventListener('message', onWindowMessage);
  });

  onDestroy(() => {
    window.removeEventListener('message', onWindowMessage);
  });
</script>

<div class="w-full overflow-hidden rounded-lg">
  {#if card.use_live_frame}
    <iframe
      bind:this={iframeEl}
      title={card.title}
      src="/card-frame/{encodeURIComponent(card.card_id)}"
      sandbox="allow-scripts"
      onload={postThemeToFrame}
      class="w-full border-0 bg-transparent block transition-[height] duration-150"
      style="height: {frameHeight}px"
    ></iframe>
  {:else}
    <iframe
      bind:this={iframeEl}
      title={card.title}
      {srcdoc}
      sandbox="allow-scripts"
      onload={postThemeToFrame}
      class="w-full border-0 bg-transparent block transition-[height] duration-150"
      style="height: {frameHeight}px"
    ></iframe>
  {/if}
</div>
