import { expect, test, type Page } from '@playwright/test';

const SCREENSHOT_DIR = 'test-results/screenshots';

test.describe('Vascular Cockpit UI', () => {
  test.beforeEach(async ({ page }) => {
    // Isolate E2E tests completely from the live local plexus/Postgres instance.
    await page.route('**/api/**', async (route) => {
      await route.abort();
    });
  });

  test('working bar hides model, tools and partial responses', async ({ page }) => {
    await page.goto('/?demo=1&view=chief');
    await page.getByRole('button', { name: 'Close review' }).click();
    await page.evaluate(async () => {
      const path = '/src/lib/store.svelte.ts';
      const { cockpit } = await import(path);
      cockpit.handleChiefStreamEvent('chief.turn_started', { model: 'hidden-model' });
      cockpit.handleChiefStreamEvent('chief.tool_call', { name: 'hidden-tool' });
      cockpit.handleChiefStreamEvent('chief.text_delta', { text: 'partial answer' });
    });
    await expect(page.getByText('Chief working', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    await expect(page.getByText(/hidden-model|hidden-tool|partial answer|Reply ready/)).toHaveCount(0);
  });

  async function refresh(page: Page) {
    await page.evaluate(async () => {
      const path = '/src/lib/store.svelte.ts';
      const { cockpit } = await import(path);
      await cockpit.refresh(true);
    });
  }

  const first = {
    card_id: 'one', title: 'First decision', presentation: 'decision', project: 'vascular',
    status: 'open', displayActions: [], created_at: '2026-12-20', updated_at: '2026-12-20',
  };

  for (const view of ['chief', 'ops']) {
    test(`review stays centered and stable on ${view}`, async ({ page }) => {
      const cards = [{ ...first }];
      const answers: string[] = [];
      page.on('request', request => {
        if (request.url().endsWith('/api/cards/one/act')) answers.push(request.method());
      });
      await page.route('**/api/cards', route => route.fulfill({ json: { cards } }));
      await page.goto('/?view=' + view);
      const dialog = page.getByRole('dialog', { name: 'Review item' });
      await expect(dialog).toBeFocused();
      const box = (await dialog.boundingBox())!;
      const viewport = page.viewportSize()!;
      expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(3);
      expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(3);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await page.reload();
      const row = page.locator(view === 'chief' ? 'main' : 'aside').getByRole('button', { name: /First decision/ });
      await expect(row).toBeVisible();
      await expect(dialog).toBeHidden();
      expect(answers).toEqual([]);
      await row.click();
      await expect(dialog.getByRole('heading', { name: first.title })).toBeVisible();
      cards.unshift({ ...first, card_id: 'two', title: 'Second decision' });
      await refresh(page);
      await expect(dialog.getByText('1 of 2')).toBeVisible();
      await expect(dialog.getByRole('heading', { name: first.title })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(row).toBeFocused();
      cards[1].updated_at = '2026-12-21';
      await refresh(page);
      await expect(dialog.getByRole('heading', { name: first.title })).toBeVisible();
    });
  }

  test('when the viewed card disappears, advance past seen items and skip failed goals', async ({ page }) => {
    const cards = [first, { ...first, card_id: 'two', title: 'Second decision' },
      { ...first, card_id: 'three', title: 'Third decision' }];
    const goals = [{ project: 'vascular', goal_id: 'failed', status: 'failed', spec: 'Failed goal' }];
    await page.route('**/api/cards', route => route.fulfill({ json: { cards } }));
    await page.route('**/api/goals', route => route.fulfill({ json: { goals } }));
    await page.goto('/?view=chief');
    const dialog = page.getByRole('dialog', { name: 'Review item' });
    await expect(dialog.getByText('1 of 4')).toBeVisible();
    await dialog.getByRole('button', { name: 'Next' }).click();
    await expect(dialog.getByRole('heading', { name: 'Second decision' })).toBeVisible();
    cards.splice(1, 1);
    await refresh(page);
    await expect(dialog.getByRole('heading', { name: 'Third decision' })).toBeVisible();
    cards.pop();
    await refresh(page);
    await expect(dialog).toBeHidden();
    await expect(page.locator('main').getByText(first.title)).toBeVisible();
  });

  test('failed goals wait for a click and Chief rows keep group, age and ID order', async ({ page }) => {
    const failed = { project: 'vascular', goal_id: 'failed', status: 'failed', spec: 'Failed goal' };
    const goals = [failed];
    const cards: typeof first[] = [];
    const runs = [
      { project: 'vascular', run_id: 'review', title: 'Review run', status: 'needs_review' },
      { project: 'vascular', run_id: 'blocked', title: 'Blocking run', status: 'blocked' },
    ];
    await page.route('**/api/goals', route => route.fulfill({ json: { goals } }));
    await page.route('**/api/cards', route => route.fulfill({ json: { cards } }));
    await page.route('**/api/runs', route => route.fulfill({ json: { runs } }));
    await page.goto('/?view=chief');
    const row = page.locator('main').getByRole('button', { name: /Failed goal/ });
    const dialog = page.getByRole('dialog', { name: 'Review item' });
    await expect(row).toBeVisible();
    await expect(dialog).toBeHidden();
    await row.click();
    await expect(dialog.getByRole('heading', { name: 'Failed goal' })).toBeVisible();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Close review' })).toBeFocused();
    await page.mouse.click(5, 5);
    await expect(row).toBeFocused();

    goals.push({ ...failed, goal_id: 'waiting', status: 'awaiting_approval', spec: 'Approval goal' });
    cards.push({ ...first, card_id: 'b', title: 'Card B' }, { ...first, card_id: 'a', title: 'Card A' },
      { ...first, card_id: 'z', title: 'Old card', created_at: '2026-12-01' });
    await refresh(page);
    await dialog.getByRole('button', { name: 'Close review' }).click();
    const rows = page.locator('main button').filter({ hasText: /run|goal|card/i });
    const titles = ['Blocking run', 'Failed goal', 'Old card', 'Card A', 'Card B', 'Approval goal', 'Review run'];
    await expect(rows).toContainText(titles);
    cards.reverse();
    await refresh(page);
    await expect(rows).toContainText(titles);
    await expect(dialog).toBeHidden();
  });

  test('draft and focused composer defer automatic review', async ({ page }) => {
    const cards: typeof first[] = [];
    await page.route('**/api/cards', route => route.fulfill({ json: { cards } }));
    await page.goto('/?view=chief');
    const composer = page.getByPlaceholder('Tell Chief of Staff what to build or investigate...');
    await composer.fill('unfinished');
    await composer.blur();
    cards.push(first);
    await refresh(page);
    await expect(page.locator('main').getByText(first.title)).toBeVisible();
    const dialog = page.getByRole('dialog', { name: 'Review item' });
    await expect(dialog).toBeHidden();
    await composer.fill('');
    await expect(dialog).toBeHidden();
    await composer.blur();
    await expect(dialog).toBeFocused();
  });

  test('topbar icons stay anchored when Flip appears to their left, and Chief chat is clean', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=chief&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();

    // No "cockpit" badge in brand header
    await expect(page.locator('aside').getByText('cockpit')).toHaveCount(0);

    // Top-left: sidebar toggle + icon-only Eval Lab
    const railToggle = page.getByRole('button', { name: 'Toggle left pane' });
    const evalLabBtn = page.getByRole('button', { name: 'Eval Lab', exact: true });
    await expect(railToggle).toBeVisible();
    await expect(evalLabBtn).toBeVisible();
    await expect(evalLabBtn).toHaveText('');

    // Top-right: icon-only Chief of Staff, Operations, Day/Night; NO Refresh or Live SSE badge
    const chiefBtn = page.getByRole('button', { name: 'Chief of Staff' });
    const opsBtn = page.getByRole('button', { name: 'Operations' });
    const themeBtn = page.getByRole('button', { name: 'Toggle Day/Night matte theme' });
    await expect(chiefBtn).toBeVisible();
    await expect(opsBtn).toBeVisible();
    await expect(chiefBtn).toHaveText('');
    await expect(opsBtn).toHaveText('');
    await expect(themeBtn).toBeVisible();
    await expect(page.getByRole('button', { name: 'Refresh' })).toHaveCount(0);
    await expect(page.getByText(/^Live$/)).toHaveCount(0);

    // Chief of Staff has no quick prompt buttons and no footer note
    await expect(page.getByRole('button', { name: '+ Plan a feature' })).toHaveCount(0);
    await expect(page.getByText(/Routing, verification/)).toHaveCount(0);
    await expect(page.locator('main').getByText('Decision', { exact: true }).first()).toBeVisible();

    // Capture Chief & Ops button X positions BEFORE split
    const chiefXBefore = (await chiefBtn.boundingBox())!.x;
    const opsXBefore = (await opsBtn.boundingBox())!.x;

    // Flip button only appears when both Chief and Operations are open
    const flipBtn = page.getByRole('button', { name: 'Flip panes' });
    await expect(flipBtn).toHaveCount(0);

    // Toggle Operations ON -> Flip appears to the LEFT of Chief & Ops without moving them!
    await opsBtn.click();
    await expect(flipBtn).toBeVisible();
    const flipBox = (await flipBtn.boundingBox())!;
    const chiefBoxAfter = (await chiefBtn.boundingBox())!;
    const opsBoxAfter = (await opsBtn.boundingBox())!;
    expect(flipBox.x).toBeLessThan(chiefBoxAfter.x);
    expect(Math.abs(chiefBoxAfter.x - chiefXBefore)).toBeLessThan(2);
    expect(Math.abs(opsBoxAfter.x - opsXBefore)).toBeLessThan(2);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v3-split.png` });

    // Flip panes swaps left/right horizontal positions
    const chiefBefore = await page
      .getByPlaceholder('Tell Chief of Staff what to build or investigate...')
      .boundingBox();
    const opsBefore = await page.getByText('Run Success Rate').boundingBox();
    expect(chiefBefore!.x).toBeLessThan(opsBefore!.x);

    await flipBtn.click();
    const chiefAfter = await page
      .getByPlaceholder('Tell Chief of Staff what to build or investigate...')
      .boundingBox();
    const opsAfter = await page.getByText('Run Success Rate').boundingBox();
    expect(opsAfter!.x).toBeLessThan(chiefAfter!.x);

    // Toggle theme Day -> Night
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'day');
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v3-night.png` });
  });

  test('all panes are resizable via drag dividers', async ({ page }) => {
    await page.goto('/?demo=1&view=chief&split=1&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();

    const rail = page.locator('aside');
    const railBoxBefore = await rail.boundingBox();
    const railSep = page.getByRole('separator', { name: 'Resize left pane' });
    const sepBox = await railSep.boundingBox();

    await page.mouse.move(sepBox!.x + sepBox!.width / 2, sepBox!.y + 200);
    await page.mouse.down();
    await page.mouse.move(sepBox!.x + 80, sepBox!.y + 200, { steps: 5 });
    await page.mouse.up();

    const railBoxAfter = await rail.boundingBox();
    expect(railBoxAfter!.width).toBeGreaterThan(railBoxBefore!.width + 50);

    const splitSep = page.getByRole('separator', { name: 'Resize split panes' });
    const splitSepBefore = await splitSep.boundingBox();

    await page.mouse.move(splitSepBefore!.x + splitSepBefore!.width / 2, splitSepBefore!.y + 200);
    await page.mouse.down();
    await page.mouse.move(splitSepBefore!.x - 100, splitSepBefore!.y + 200, { steps: 5 });
    await page.mouse.up();

    const splitSepAfter = await splitSep.boundingBox();
    expect(splitSepAfter!.x).toBeLessThan(splitSepBefore!.x - 70);
  });

  async function revealBlockedRun(page: Page) {
    // The attention card covers the failed run until it is put aside.
    const dialog = page.getByRole('dialog', { name: 'Review item' });
    await dialog.getByRole('button', { name: 'Next', exact: true }).click();
    await dialog.getByRole('button', { name: 'Next', exact: true }).click();
    await dialog.locator('[data-card-id="card_heartd_cgroup"]').getByRole('button', { name: 'Put off' }).click();
    await dialog.getByRole('menuitem', { name: 'Later today' }).click();
    await dialog.getByRole('button', { name: 'Close review' }).click();
  }

  test('Rail categories, project dropdown order, Seat Quotas, and executive Run Inspector', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=ops&theme=day');
    await revealBlockedRun(page);

    const rail = page.locator('aside');
    const main = page.locator('main');

    // Project dropdown lives in the center of the top header (NOT in the left rail), with "All projects" at the bottom
    await expect(rail.locator('select[aria-label="Project filter"]')).toHaveCount(0);
    const options = await page
      .locator('header select[aria-label="Project filter"] option')
      .allTextContents();
    expect(options[options.length - 1]).toBe('All projects');

    // Run categories: Needs Review open by default; Running and Done collapsed by default
    await expect(rail.getByText('Sandbox cgroup v2 memory limits')).toBeVisible();
    await expect(rail.getByText('Passkey approval rate limiting')).toHaveCount(0);
    await expect(rail.getByText('OTel trace span batching')).toHaveCount(0);

    // Expanding Running reveals active runs
    await rail.getByRole('button', { name: /Running/ }).click();
    await expect(rail.getByText('Passkey approval rate limiting')).toBeVisible();

    // Seat Quotas moved into Models drawer (NOT in left rail or main Operations content)
    await expect(rail.getByText('Seat Quotas')).toHaveCount(0);
    await expect(main.getByText('Seat Quotas')).toHaveCount(0);

    // Operations has 3 KPIs + standalone Code Quality + populated Model Breakdown
    await expect(main.getByRole('cell', { name: 'claude-sonnet-4-6' })).toBeVisible();
    await expect(main.getByText('Complexity Trend')).toHaveCount(0);

    // Clicking the Needs Review run opens the Infinitary-style Run Inspector on Overview with Visual Evidence
    await rail.getByRole('button', { name: /Sandbox cgroup v2 memory limits/ }).click();
    await expect(main.getByText('Summary')).toBeVisible();
    await expect(main.getByText('Visual Evidence')).toBeVisible();
    await expect(main.getByText('Sandbox cgroup v2 check')).toBeVisible();
    await expect(main.getByText(/Playwright action trail/)).toBeVisible();
    await expect(main.getByText('Verification & Evidence')).toBeVisible();
    await expect(main.getByRole('button', { name: 'Reflect' })).toHaveCount(0);
    await expect(main.getByRole('button', { name: /Showing hunks/ })).toHaveCount(0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v4-task-evidence.png` });

    // Clicking screenshot opens full-window PictureViewer lightbox, Esc closes it
    await main.getByRole('button', { name: /Sandbox cgroup v2 check/ }).click();
    await expect(page.getByRole('dialog', { name: 'Sandbox cgroup v2 check' })).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v4-lightbox.png` });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Expanding interactive HTML preview on running task works
    await rail.getByRole('button', { name: /Passkey approval rate limiting/ }).click();
    await expect(main.getByText('Interactive Token Bucket Preview')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v4-task-html-preview.png` });

    // Switching to Changes shows diff cleanly
    await main.getByRole('button', { name: /Changes/ }).click();
    await expect(main.getByText('plexus/src/valve.ts')).toBeVisible();
  });

  test('Eval Lab Experiments paper trail, Connect Repo modal, and mobile drawer', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=chief&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();

    const evalLabBtn = page.getByRole('button', { name: 'Eval Lab', exact: true });
    await evalLabBtn.click();
    await expect(page.getByRole('heading', { name: 'Experiments' })).toBeVisible();
    await expect(page.getByText('Risk Label Dataset')).toHaveCount(0);
    await expect(page.getByText('Task Snapshots')).toHaveCount(0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v5-lab-experiments.png` });

    // Click the first experiment to open its lab notebook modal
    await page.locator('main [data-experiment-id]').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Experiment Setup')).toBeVisible();
    await expect(dialog.getByText('Metrics & Proof')).toBeVisible();
    await expect(dialog.getByText('Justification & Decision')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v5-lab-detail.png` });

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await evalLabBtn.click();
    await expect(page.getByPlaceholder('Tell Chief of Staff what to build or investigate...')).toBeVisible();

    await page.getByRole('button', { name: 'Connect repository' }).click();
    await expect(page.getByText('Connect Repository')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Connect Repository')).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Open menu' }).click();
    await expect(page.getByRole('complementary').getByText('Needs Review')).toBeVisible();
  });

  test('calm shell: centered Search (Ctrl+F), 0px rail collapse, reply drawer & 60s Undo', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=chief&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();

    // Centered magnifying glass Search button (no duplicate top-bar project pill)
    const searchBtn = page.getByRole('button', { name: 'Search' });
    await expect(searchBtn).toBeVisible();
    await expect(page.getByRole('button', { name: 'Focused project' })).toHaveCount(0);

    // Ctrl+F opens Search / Command Palette and Escape closes it
    await page.keyboard.press('Control+f');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);

    // Rail collapses cleanly to 0px (removed from DOM)
    await expect(page.locator('aside')).toHaveCount(1);
    await page.getByRole('button', { name: 'Toggle left pane' }).click();
    await expect(page.locator('aside')).toHaveCount(0);
    await page.getByRole('button', { name: 'Toggle left pane' }).click();
    await expect(page.locator('aside')).toHaveCount(1);

    await expect(page.getByText('Reply ready')).toBeVisible();
    await expect(page.getByText(/Factory is steady/)).toHaveCount(0);
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await expect(page.getByRole('dialog').getByText(/Factory is steady/)).toBeInViewport();
    await expect(page.getByText('Reply ready')).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Full conversation' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Full conversation' })).toHaveCount(0);

    // Adaptive single-line composer + 60-second Undo
    const composer = page.getByPlaceholder('Tell Chief of Staff what to build or investigate...');
    await expect(composer).toHaveAttribute('rows', '1');
    await page.route('**/api/chief/message', route => route.fulfill({ json: { accepted: true } }));
    await composer.fill('Draft a short summary of active leases');
    await composer.press('Enter');

    const undoBtn = page.getByRole('button', { name: /Undo \(\d+s\)/ });
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect(composer).toHaveValue('Draft a short summary of active leases');

    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-calm-chief.png` });
  });

  test('interactive Decision Card, sandboxed CardFrame, CardThread, Put-off, and Decline', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=chief&theme=day');
    const dialog = page.getByRole('dialog', { name: 'Review item' });
    const archCard = dialog.locator('[data-card-id="card_arch_rate_limit"]');
    await expect(archCard).toBeVisible();
    await expect(archCard.getByText('Auth boundary spec')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-card-modal.png` });

    // Sandboxed iframe renders SVG architecture diagram, tradeoff table, and write-in form
    const frame = archCard.frameLocator('iframe');
    await expect(frame.locator('svg[aria-label="Approval request architecture"]')).toBeVisible();
    await expect(frame.locator('table[data-inf-tradeoff]')).toBeVisible();
    await frame.locator('input[data-inf-write-in="rate_limit_strategy"]').fill('Burst 20/min for local CLI');
    await expect(frame.locator('input[data-inf-write-in-radio]')).toBeChecked();

    // Pressing Enter in footer opens side-by-side CardThread without closing the card
    const footerInput = archCard.getByPlaceholder(
      'Ask a question (Enter to discuss) or add a note for your choice...'
    );
    await footerInput.fill('Does this affect local CLI approvals?');
    await footerInput.press('Enter');

    const thread = page.getByRole('complementary', { name: 'Card discussion thread' });
    await expect(thread).toBeVisible();
    await expect(thread.getByText('Does this affect local CLI approvals?')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-card-thread.png` });

    // Escape closes CardThread cleanly while card remains open
    await page.keyboard.press('Escape');
    await expect(thread).toHaveCount(0);
    await expect(archCard).toBeVisible();

    // Put off menu works on the second card
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    const mergeCard = dialog.locator('[data-card-id="card_merge_eval_lab"]');
    await expect(mergeCard).toBeVisible();
    await mergeCard.getByRole('button', { name: 'Put off' }).click();
    await mergeCard.getByRole('menuitem', { name: 'Later today' }).click();
    await expect(mergeCard).toHaveCount(0);

    // Decline removes the architecture card and records it in ADR History
    await page.getByRole('button', { name: 'Previous' }).click();
    await archCard.getByRole('button', { name: 'Decline' }).click();
    await expect(archCard).toHaveCount(0);
  });

  test('cards as Plexus sends them: shown, put off, brought back, and kept when a choice is not saved', async ({ page }) => {
    const stored: Record<string, unknown> = {
      card_id: 'merge-1', project: 'vascular', author: 'host', presentation: 'decision', status: 'open',
      title: 'Merge "Add invoices"?', body_html: '<p>Touches database migration: 2.sql.</p>', offer_id: 'offer_1',
      displayActions: [
        { id: 'merge', label: 'Merge it', default: true },
        { id: 'keep-out', label: "Don't merge", declines: true },
      ],
      put_off_json: null, what_changed: 'Rebuilt after your note', task_id: 'r1',
      created_at: '2026-12-29T10:00:00Z', updated_at: '2026-12-29T10:00:00Z',
    };
    const acts: Record<string, unknown>[] = [];
    let saves = false;
    await page.route('**/api/cards', (route) => route.fulfill({ json: { cards: stored.status === 'resolved' ? [] : [stored] } }));
    await page.route('**/api/cards/merge-1/act', (route) => {
      const body = route.request().postDataJSON();
      acts.push(body);
      if (!saves) return route.fulfill({ status: 500, json: { error: 'database is down' } });
      if (body.put_off_until) Object.assign(stored, { status: 'put_off', put_off_json: body.put_off_until });
      else stored.status = 'resolved';
      return route.fulfill({ json: { card: stored } });
    });
    await page.route('**/api/cards/merge-1/bring-back', (route) => {
      Object.assign(stored, { status: 'open', put_off_json: null });
      return route.fulfill({ json: { card: stored } });
    });
    await page.goto('/?view=chief');
    const card = page.getByRole('dialog', { name: 'Review item' }).locator('[data-card-id="merge-1"]');
    await expect(card.getByRole('heading', { name: 'Merge "Add invoices"?' })).toBeVisible();
    await expect(card.getByText('Updated: Rebuilt after your note')).toBeVisible();
    await expect(card.frameLocator('iframe').getByText('Touches database migration')).toBeVisible();

    await card.getByRole('button', { name: 'Merge it' }).click();
    await expect(page.getByText(/Your choice was not saved/)).toBeVisible();
    await expect(card).toBeVisible();
    expect(acts[0]).toMatchObject({ action_id: 'merge', offer_id: 'offer_1' });

    saves = true;
    await card.getByRole('button', { name: 'Put off' }).click();
    await card.getByRole('menuitem', { name: 'Until I bring it back' }).click();
    const aside = page.getByRole('region', { name: 'Put aside' });
    await expect(aside.getByText('until you bring it back')).toBeVisible();
    expect(acts[1].put_off_until).toEqual({ kind: 'word' });
    await aside.getByRole('button', { name: 'Bring back' }).click();
    await card.getByRole('button', { name: "Don't merge" }).click();
    await expect(card).toHaveCount(0);
    expect(acts[2].action_id).toBe('keep-out');
  });

  test('ADR Decision History view, Scoped Model Preferences drawer, and Cmd+K Command Palette', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=chief&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();

    // Open ADR History from top bar
    await page.getByRole('button', { name: 'ADR History' }).click();
    await expect(page.getByRole('heading', { name: 'ADR Decision History' })).toBeVisible();
    await expect(page.getByText('Require cross-family review on auth & valve changes')).toBeVisible();
    await expect(page.getByText('Coalesce SSE cockpit updates at 150ms')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-adr-history.png` });

    // Open Models drawer from top bar (ADR History has no redundant Model Preferences button)
    await expect(page.locator('main').getByRole('button', { name: 'Model Preferences' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Models', exact: true }).click();
    const prefsDialog = page.getByRole('dialog', { name: 'Models' });
    await expect(prefsDialog).toBeVisible();
    await expect(prefsDialog.getByText('Seat Quotas', { exact: true })).toBeVisible();
    await expect(prefsDialog.getByText('Active Overrides')).toBeVisible();

    // Add a new scoped override and verify it appears
    await prefsDialog.getByLabel('Override scope').selectOption('per_task');
    await prefsDialog.getByLabel('Target seat').fill('claude-seat-2');
    await prefsDialog.getByRole('button', { name: 'Save Override' }).click();
    await expect(prefsDialog.getByText('claude-seat-2').first()).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-preferences-drawer.png` });

    // Open Cmd+K Command Palette over Preferences; Escape closes Palette first (topmost-first!)
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-command-palette.png` });

    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(prefsDialog).toBeVisible();

    // Second Escape closes Preferences drawer
    await page.keyboard.press('Escape');
    await expect(prefsDialog).toHaveCount(0);

    // Use Search (Ctrl+F) to switch project to heartd and confirm left rail project dropdown updates
    await page.keyboard.press('Control+f');
    await palette.locator('input').fill('heartd');
    await palette.locator('input').press('Enter');
    await expect(page.getByRole('combobox', { name: 'Project filter' })).toHaveValue('heartd');
  });

  test('Chief of Staff chat model switcher switches between seats, scopes, and custom models', async ({
    page,
  }) => {
    await page.route('**/api/chief/models', route => route.fulfill({ json: {
      activeSeatId: 'agy-neon', activeModel: 'gemini-4-neon', models: [
        { seatId: 'agy-neon', model: 'gemini-4-neon', vendor: 'agy', pinned: true },
        { seatId: 'local', model: 'qwen4-35b-a3b', vendor: 'local', pinned: true },
        { seatId: 'codex-high', model: 'gpt-6.2-astra', vendor: 'codex', pinned: true },
        { seatId: 'agy-carbon', model: 'gemini-4-carbon', vendor: 'agy' },
      ],
    } }));
    await page.goto('/?demo=1&view=chief&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();

    const switcherBtn = page.getByRole('button', { name: 'Switch driver model' });
    await expect(switcherBtn).toBeVisible();
    await switcherBtn.click();

    const menu = page.getByRole('menu', { name: 'Chief of Staff driver models' });
    await expect(menu).toBeVisible();
    await expect(menu.getByText('gemini-4-neon')).toBeVisible();
    await expect(menu.getByText('qwen4-35b-a3b')).toBeVisible();
    await expect(menu.getByText('gpt-6.2-astra')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v6-chief-model-switcher.png` });

    // Expanding More models reveals additional seats
    await menu.getByRole('button', { name: /More models/ }).click();
    await expect(menu.getByText('gemini-4-carbon')).toBeVisible();

    // Switch to Until reset scope and pick Codex high
    await menu.getByRole('button', { name: 'Until reset' }).click();
    await menu.getByRole('menuitem', { name: /gpt-6\.2-astra/ }).click();
    await expect(menu).toHaveCount(0);
    await expect(switcherBtn).toContainText('gpt-6.2-astra');

    // Reopen and enter a custom model ID
    await switcherBtn.click();
    await menu.getByPlaceholder('Custom model id (Enter)...').fill('claude-sonnet-4-6');
    await menu.getByRole('button', { name: 'Use', exact: true }).click();
    await expect(switcherBtn).toContainText('claude-sonnet-4-6');
  });

  test('Background hot-reload runs without top-bar button clutter and surfaces rollback toast on failure', async ({
    page,
  }) => {
    await page.route('**/api/self-update/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          bootId: 'boot-1',
          webVersion: 1,
          bootSha: 'aaa1111',
          headSha: 'bbb2222',
          branch: 'main',
          behindCount: 1,
          changedAreas: { web: true, plexus: false, rust: false },
          updateAvailable: true,
          dirty: true,
          supervisorActive: true,
          autoReloadActive: true,
          reloading: false,
          lastResult: {
            status: 'rolled_back',
            fromSha: 'aaa1111',
            toSha: 'bbb2222',
            rebuiltWeb: false,
            restartedPlexus: false,
            message: 'Web build failed — rolled back to previous bundle',
            at: '2026-12-28T22:18:00.000Z',
          },
        }),
      });
    });

    await page.goto('/?demo=1&view=chief&theme=day');
    await page.getByRole('button', { name: 'Close review' }).click();
    // No manual reload button cluttering the top bar
    await expect(page.getByRole('button', { name: 'Apply hot reload update' })).toHaveCount(0);
    // Background build failure still surfaces a calm rollback toast
    await expect(page.getByText('Web build failed — rolled back to previous bundle')).toBeVisible();
  });

  test('awaiting-approval goals appear in Chief stage and Rail Needs Review, and approve cleanly', async ({
    page,
  }) => {
    let status: 'awaiting_approval' | 'approved' = 'awaiting_approval';
    let approveCalls = 0;
    const makeGoal = () => ({
      goal_id: 'goal-cfc3db4c',
      project: 'vascular',
      spec: "Unify the operator's local model endpoints.\n\nPHASE 1 - INVESTIGATE (read-only):\n1. Inventory every local model on disk.",
      status,
      plan_card: {
        planId: 'plan-goal-cfc3db4c',
        decisions: [
          {
            id: 'D1',
            title: 'Execution scope',
            choice: "Unify the operator's local model endpoints.",
            rationale: 'Primary goal requested by operator',
            status: 'unread',
          },
        ],
      },
      milestones: [
        {
          id: 'm1',
          title: "Unify the operator's local model endpoints.",
          spec: 'Inventory and reconcile local models.',
          tier: 'low',
        },
      ],
    });

    await page.route('**/api/goals', (route) =>
      route.fulfill({ json: { goals: [makeGoal()] } })
    );
    await page.route('**/api/cards', (route) =>
      route.fulfill({ json: { cards: [] } })
    );
    await page.route('**/api/runs', (route) =>
      route.fulfill({ json: { runs: [] } })
    );
    await page.route('**/api/goals/goal-cfc3db4c/approve', (route) => {
      approveCalls += 1;
      status = 'approved';
      return route.fulfill({ json: makeGoal() });
    });

    await page.goto('/?view=chief');

    const dialog = page.getByRole('dialog', { name: 'Review item' });
    const goalCard = dialog.locator('[data-goal-id="goal-cfc3db4c"]');
    await expect(goalCard).toBeVisible();
    await expect(goalCard.getByRole('heading', { name: "Unify the operator's local model endpoints." })).toBeVisible();
    await expect(page.getByText(/All clear for vascular/)).toHaveCount(0);

    // Rail surfaces the awaiting-approval goal under Needs Review
    const rail = page.locator('aside');
    await expect(rail.getByText("Unify the operator's local model endpoints.")).toBeVisible();
    await expect(rail.getByText('Approval', { exact: true })).toBeVisible();

    // Approve & Start triggers POST /api/goals/:id/approve and clears awaiting state
    await goalCard.getByRole('button', { name: 'Approve & Start' }).click();
    await expect(goalCard).toHaveCount(0);
    await expect(dialog).toBeHidden();
    expect(approveCalls).toBe(1);
  });

  test('P0/P1: unified attention queue deduplicates cards/runs, Briefing renders, and disconnect preserves last-known state', async ({
    page,
  }) => {
    let backendOnline = true;

    await page.route('**/api/cards', (route) => {
      if (!backendOnline) return route.abort();
      return route.fulfill({
        json: {
          cards: [
            {
              card_id: 'card-dedup-1',
              project: 'vascular',
              author: 'chief',
              presentation: 'decision',
              status: 'open',
              title: 'Approve cgroup fallback strategy',
              summary: 'Pick systemd delegation or rlimit fallback.',
              task_id: 'run_dup_1',
              displayActions: [
                { id: 'rlimit', label: 'Use rlimit fallback', default: true },
                { id: 'decline', label: 'Decline', declines: true },
              ],
              created_at: '2026-12-30T08:00:00Z',
              updated_at: '2026-12-30T08:00:00Z',
            },
          ],
        },
      });
    });

    await page.route('**/api/runs', (route) => {
      if (!backendOnline) return route.abort();
      return route.fulfill({
        json: {
          runs: [
            {
              run_id: 'run_dup_1',
              idempotency_key: 'goal-cgroup',
              project: 'vascular',
              title: 'Duplicate run already covered by card',
              status: 'failed',
              tokens_in: 1000,
              tokens_out: 200,
              cost_usd: 0.12,
            },
            {
              run_id: 'run_blocked_2',
              idempotency_key: 'goal-search-idx',
              project: 'vascular',
              title: 'Search indexing blocked on missing categories',
              status: 'blocked',
              reviewKind: 'attention',
              reviewReason: 'Missing category mapping on 12 products',
              tokens_in: 4200,
              tokens_out: 500,
              cost_usd: 0.25,
            },
            {
              run_id: 'run_done_3',
              idempotency_key: 'goal-cache',
              project: 'vascular',
              title: 'Catalog cache warmup',
              status: 'completed',
              tokens_in: 2000,
              tokens_out: 300,
              cost_usd: 0.08,
            },
          ],
        },
      });
    });

    await page.route('**/api/goals', (route) => {
      if (!backendOnline) return route.abort();
      return route.fulfill({ json: { goals: [] } });
    });

    await page.route('**/api/briefing**', (route) => {
      if (!backendOnline) return route.abort();
      return route.fulfill({
        json: {
          generatedAt: '2026-12-30T08:30:00Z',
          counts: { active: 1, completed: 4, failed: 1, stalled: 0, awaitingApproval: 1, proposedLedgerRules: 0 },
          needsAttention: [],
          seats: [],
        },
      });
    });

    await page.goto('/?view=chief&theme=day');

    // Unified attention queue: card-dedup-1 covers run_dup_1, so total is 2 (not 3!)
    const rail = page.locator('aside');
    await expect(rail.getByText('Approve cgroup fallback strategy')).toBeVisible();
    await expect(rail.getByText('Search indexing blocked on missing categories')).toBeVisible();
    await expect(rail.getByText('Duplicate run already covered by card')).toHaveCount(0);

    // Chief surfaces the blocked run directly (no redundant Briefing bar or Latest note)
    await expect(page.locator('main').getByText('Search indexing blocked on missing categories')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/p1-briefing-unified-queue.png` });

    // Simulate backend disconnect -> preserves last-known snapshot & shows banner
    backendOnline = false;
    await page.route('**/api/projects', (route) => route.abort());
    await page.route('**/api/cards/card-dedup-1/act', (route) => route.abort());
    await page.getByRole('dialog', { name: 'Review item' }).locator('[data-card-id="card-dedup-1"]').getByRole('button', { name: 'Use rlimit fallback' }).click();

    // Banner appears with "Connection lost" and "Reconnect", AND the card + blocked run are NOT wiped to 0!
    await expect(page.getByText('Connection lost')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Reconnect' })).toBeVisible();
    await expect(rail.getByText('Search indexing blocked on missing categories')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/p0-disconnected-last-known.png` });

    // Reconnect restores live state and clears the banner
    backendOnline = true;
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await expect(page.getByText('Connection lost')).toHaveCount(0);
  });

  test('P3/P4: Lab findings & tabs, Ops exceptions drill-down, and TaskView confirmations & clean completed state', async ({
    page,
  }) => {
    await page.goto('/?demo=1&view=lab&theme=day');
    await revealBlockedRun(page);

    // Lab: findings-first rows + Observation/Evidence Strength in detail modal
    await expect(page.getByRole('heading', { name: 'Experiments' })).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/p3-lab-experiments.png` });

    await page.locator('main [data-experiment-id]').first().click();
    const expDialog = page.getByRole('dialog');
    await expect(expDialog.getByText('Observation')).toBeVisible();
    await expect(expDialog.getByText('Evidence Strength')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/p3-lab-detail.png` });
    await page.keyboard.press('Escape');
    await expect(expDialog).toHaveCount(0);

    // Lab: pure Experiments (no Checkpoints or Calibration tabs)
    await expect(page.getByRole('tab')).toHaveCount(0);
    await expect(page.getByText('Checkpoints')).toHaveCount(0);
    await expect(page.getByText('Calibration')).toHaveCount(0);

    // Chief: clicking "in background" expands Running tasks in the rail
    await page.getByRole('button', { name: 'Chief of Staff' }).click();
    await expect(page.getByRole('button', { name: /in background/ })).toBeVisible();
    await page.getByRole('button', { name: /in background/ }).click();
    await expect(page.locator('aside').getByText('Passkey approval rate limiting')).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/chief-quiet-and-top-project.png` });

    // Ops: Exceptions-first section drills directly into blocked run
    await page.getByRole('button', { name: 'Operations' }).click();
    const exceptions = page.getByRole('region', { name: 'Operational exceptions' });
    await expect(exceptions).toBeVisible();
    await expect(exceptions.getByText(/item needs investigation|items need investigation/)).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/p3-ops-exceptions.png` });

    await exceptions.getByRole('button', { name: /Sandbox cgroup v2 memory limits/ }).click();
    await expect(page.getByRole('heading', { name: 'Sandbox cgroup v2 memory limits' })).toBeVisible();

    // TaskView: Stop confirmation explains consequences on a running task (Running is already open from "in background")
    const rail = page.locator('aside');
    await expect(rail.getByRole('button', { name: /^Done/ })).toHaveCount(0);
    await rail.getByRole('button', { name: /Passkey approval rate limiting/ }).click();
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    const stopDialog = page.getByRole('dialog', { name: 'Stop worker confirmation' });
    await expect(stopDialog).toBeVisible();
    await expect(stopDialog.getByText(/uncommitted edits in its workspace remain inspectable/i)).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/p4-task-confirm-stop.png` });
    await stopDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(stopDialog).toHaveCount(0);
  });

  test('RUNNING deduplicates active goal + child builder run and opens TaskView with goal title', async ({
    page,
  }) => {
    await page.route('**/api/goals', (route) =>
      route.fulfill({
        json: {
          goals: [
            {
              goal_id: 'goal-4b5f3b6f',
              project: 'vascular',
              spec: 'Two small changes to the Vascular web cockpit.\n\nDetails here.',
              status: 'running',
              plan_card: { planId: 'plan-1', decisions: [] },
            },
          ],
        },
      })
    );
    await page.route('**/api/runs', (route) =>
      route.fulfill({
        json: {
          runs: [
            {
              run_id: 'bld-goal-4b5f3b6f-m1-r3-a1',
              idempotency_key: 'builder/goal-4b5f3b6f/m1/r3/a1',
              project: 'vascular',
              seat_id: 'codex-high',
              model: 'gpt-6.3-astra',
              status: 'running',
              tokens_in: 1200,
              tokens_out: 300,
              cost_usd: 0.04,
            },
          ],
        },
      })
    );
    await page.route('**/api/runs/bld-goal-4b5f3b6f-m1-r3-a1', (route) =>
      route.fulfill({
        json: {
          run: {
            run_id: 'bld-goal-4b5f3b6f-m1-r3-a1',
            idempotency_key: 'builder/goal-4b5f3b6f/m1/r3/a1',
            project: 'vascular',
            seat_id: 'codex-high',
            model: 'gpt-6.3-astra',
            status: 'running',
            tokens_in: 1200,
            tokens_out: 300,
            cost_usd: 0.04,
          },
          events: [],
          verdicts: [],
        },
      })
    );
    await page.route('**/api/runs/bld-goal-4b5f3b6f-m1-r3-a1/queue', (route) =>
      route.fulfill({ json: { items: [] } })
    );
    await page.route('**/api/cards', (route) => route.fulfill({ json: { cards: [] } }));

    await page.goto('/?view=chief&theme=day');

    const rail = page.locator('aside');
    const runningBtn = rail.getByRole('button', { name: /Running/ });
    // Count is 1 (deduplicated), NOT 2!
    await expect(runningBtn).toContainText('1');
    await runningBtn.click();

    // Displays parent Goal's human title, NOT raw "Builder/goal 4b5f3b6f..."
    const itemBtn = rail.getByRole('button', { name: /Two small changes to the Vascular web cockpit/ });
    await expect(itemBtn).toBeVisible();
    await expect(rail.getByText(/Builder\/goal/i)).toHaveCount(0);

    // Clicking opens TaskView with the human Goal title
    await itemBtn.click();
    await expect(page.getByRole('heading', { name: 'Two small changes to the Vascular web cockpit.' })).toBeVisible();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/running-deduplicated-task.png` });
  });
});
