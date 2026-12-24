import { expect, test } from '@playwright/test';

const SCREENSHOT_DIR = 'test-results/screenshots';

test.describe('Vascular Cockpit UI', () => {
  test('topbar icons stay anchored when Flip appears to their left, and Chief chat is clean', async ({
    page,
  }) => {
    await page.goto('/?view=chief&theme=day');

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
    await expect(page.locator('main').getByText('Decision', { exact: true })).toBeVisible();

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
    await page.goto('/?view=chief&split=1&theme=day');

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

  test('Rail categories, project dropdown order, Seat Quotas, and executive Run Inspector', async ({
    page,
  }) => {
    await page.goto('/?view=ops&theme=day');

    const rail = page.locator('aside');
    const main = page.locator('main');

    // Project dropdown has "All projects" at the bottom
    const options = await rail.locator('select[aria-label="Project filter"] option').allTextContents();
    expect(options[options.length - 1]).toBe('All projects');

    // Run categories: Needs Review open by default; Running and Done collapsed by default
    await expect(rail.getByText('Sandbox cgroup v2 memory limits')).toBeVisible();
    await expect(rail.getByText('Passkey approval rate limiting')).toHaveCount(0);
    await expect(rail.getByText('OTel trace span batching')).toHaveCount(0);

    // Expanding Running reveals active runs
    await rail.getByRole('button', { name: /Running/ }).click();
    await expect(rail.getByText('Passkey approval rate limiting')).toBeVisible();

    // Seat Quotas in sidebar, NOT in main Operations content
    await expect(rail.getByText('Seat Quotas')).toBeVisible();
    await expect(main.getByText('Seat Quotas')).toHaveCount(0);

    // Operations has 3 KPIs + standalone Code Quality + populated Model Breakdown
    await expect(main.getByText('claude-sonnet-4-6')).toBeVisible();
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
    await page.goto('/?view=chief&theme=day');

    const evalLabBtn = page.getByRole('button', { name: 'Eval Lab', exact: true });
    await evalLabBtn.click();
    await expect(page.getByRole('heading', { name: 'Experiments' })).toBeVisible();
    await expect(page.getByText('Risk Label Dataset')).toHaveCount(0);
    await expect(page.getByText('Task Snapshots')).toHaveCount(0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/v5-lab-experiments.png` });

    // Click the first experiment to open its lab notebook modal
    await page.locator('main button').first().click();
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
    await expect(page.getByRole('complementary').getByText('Seat Quotas')).toBeVisible();
  });
});
