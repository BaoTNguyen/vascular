import type {
  FleetSnapshot,
  QueuedTurn,
  RunDetail,
  RunDiffReply,
  RunRow,
  RunTraceReply,
} from './types';

function makeSvgShot(title: string, subtitle: string, accent: string, lines: string[]): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = lines
    .map(
      (line, i) =>
        `<text x="28" y="${108 + i * 26}" fill="#c4cbda" font-family="monospace" font-size="13">${esc(line)}</text>`
    )
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <rect width="640" height="360" fill="#131620"/>
    <rect x="16" y="16" width="608" height="328" rx="12" fill="#1b1f2c" stroke="rgba(178,190,218,0.16)"/>
    <circle cx="38" cy="40" r="5" fill="${accent}"/>
    <text x="54" y="45" fill="#e2e7f2" font-family="sans-serif" font-size="15" font-weight="600">${esc(title)}</text>
    <text x="54" y="66" fill="#8a94ac" font-family="sans-serif" font-size="12">${esc(subtitle)}</text>
    <line x1="28" y1="80" x2="612" y2="80" stroke="rgba(178,190,218,0.1)"/>
    ${rows}
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const RATE_LIMIT_HTML = `<!doctype html>
<html><head><style>
  body { margin:0; padding:14px 16px; background:#131620; color:#c4cbda; font:12px/1.5 Inter,system-ui,sans-serif; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:10px; }
  button { background:rgba(130,146,201,0.22); color:#e6ecf8; border:1px solid rgba(130,146,201,0.42); border-radius:6px; padding:6px 12px; font-size:12px; cursor:pointer; }
  button:hover { background:rgba(130,146,201,0.34); }
  .bar { height:6px; background:#1f2432; border-radius:99px; overflow:hidden; margin:8px 0; }
  .fill { height:100%; background:#72b093; transition:width .18s; }
  .log { font-family:monospace; font-size:11px; color:#8a94ac; }
  .warn { color:#c97b89; }
</style></head><body>
  <div class="row">
    <div><strong>Token Bucket Simulator</strong> · <span id="rem">10 / 10</span> approvals available</div>
    <button id="fire">Simulate Approval Request</button>
  </div>
  <div class="bar"><div id="fill" class="fill" style="width:100%"></div></div>
  <div id="log" class="log">Click to test burst limiting (returns 429 Retry-After when bucket hits 0).</div>
  <script>
    let tokens = 10;
    const rem = document.getElementById('rem');
    const fill = document.getElementById('fill');
    const log = document.getElementById('log');
    document.getElementById('fire').onclick = () => {
      if (tokens > 0) {
        tokens--;
        rem.textContent = tokens + ' / 10';
        fill.style.width = (tokens * 10) + '%';
        fill.style.background = tokens <= 2 ? '#c79a5e' : '#72b093';
        log.className = 'log';
        log.textContent = '200 OK · approval recorded in audit log (' + tokens + ' tokens remaining)';
      } else {
        fill.style.background = '#c97b89';
        log.className = 'log warn';
        log.textContent = '429 Too Many Requests · Retry-After: 6s (rate limit enforced)';
      }
    };
  </script>
</body></html>`;

const SAMPLE_RUNS: RunRow[] = [
  {
    run_id: 'run_5a9b2d77',
    idempotency_key: 'goal-runc-cgroups-v2',
    project: 'vascular',
    title: 'Sandbox cgroup v2 memory limits',
    summary:
      'Blocked on host cgroup v2 delegation permissions during integration tests. The sandbox profile changes compiled and unit tests passed, but runc requires either rootless systemd delegation or a fallback memory check. Decide whether to enable systemd user slice delegation or fall back to rlimit.',
    model: 'claude-sonnet-4-6',
    role: 'builder',
    seat_id: 'claude-seat-1',
    status: 'failed',
    reviewKind: 'attention',
    reviewReason: 'Verification failed 2 consecutive times',
    exit_code: 1,
    session_id: 'sess_5a9b',
    writer_owner: null,
    tokens_in: 118_500,
    tokens_out: 14_200,
    cost_usd: 0.59,
    evidence: [
      {
        kind: 'screenshot',
        id: 'shot-cgroup-err',
        title: 'Sandbox cgroup v2 check',
        caption: 'runc rootless delegation blocked on host slice',
        viewport: '1360×860',
        src: makeSvgShot(
          'Sandbox Integration Test — cgroup v2',
          'crates/heartd · runc stage-1 isolation check',
          '#c97b89',
          [
            '[PASS] build sandbox profile (512 MB cap)',
            '[PASS] unit tests (14/14 passed in 0.4s)',
            '[FAIL] runc create: open /sys/fs/cgroup/memory.max: EACCES',
            '       Hint: systemd --user Delegate=memory or fallback rlimit',
          ]
        ),
      },
      {
        kind: 'playwright',
        id: 'pw-sandbox-ui',
        suite: 'cockpit.spec.ts (Needs Review visibility)',
        url: 'http://127.0.0.1:5173/?view=ops',
        status: 'passed',
        passed: 4,
        total: 4,
        durationMs: 1420,
        steps: [
          'goto /?view=ops&theme=day',
          'assert Needs Review section shows failed run',
          'click run -> verify Summary and Verification checklist render',
          'capture visual evidence screenshot',
        ],
      },
    ],
  },
  {
    run_id: 'run_9e4b1a20',
    idempotency_key: 'goal-eval-lab-paper-trail',
    project: 'vascular',
    title: 'Eval Lab experiment notebook UI',
    summary:
      'All CI checks, security scan, and cross-family review passed. Held by Ask-Before-Merge (UX & Taste) so you can confirm the layout and visual hierarchy before fast-forwarding main.',
    model: 'claude-sonnet-4-6',
    role: 'builder',
    seat_id: 'claude-seat-1',
    status: 'awaiting_review',
    reviewKind: 'decision',
    reviewReason: 'Ask Before Merge · UX & Taste',
    exit_code: 0,
    session_id: 'sess_9e4b',
    writer_owner: null,
    tokens_in: 84_100,
    tokens_out: 11_200,
    cost_usd: 0.41,
    evidence: [
      {
        kind: 'playwright',
        id: 'pw-lab-notebook',
        suite: 'cockpit.spec.ts (Experiments notebook)',
        url: 'http://127.0.0.1:5173/?view=lab',
        status: 'passed',
        passed: 4,
        total: 4,
        durationMs: 1350,
        steps: [
          'click Eval Lab icon -> assert Experiments list renders',
          'click Lab 001 experiment -> assert Setup, Dataset, Metrics & Justification modal opens',
          'press Escape -> assert modal closes cleanly',
        ],
      },
    ],
  },
  {
    run_id: 'run_8f3a1c92',
    idempotency_key: 'goal-passkey-rate-limit',
    project: 'vascular',
    title: 'Passkey approval rate limiting',
    summary:
      'Implementing per-seat token-bucket rate limiting in plexus/src/valve.ts with Retry-After headers. Core logic and unit tests are green; cross-family review is in progress.',
    model: 'claude-sonnet-4-6',
    role: 'builder',
    seat_id: 'claude-seat-1',
    status: 'running',
    exit_code: null,
    session_id: 'sess_8f3a',
    writer_owner: 'agent',
    tokens_in: 148_200,
    tokens_out: 19_450,
    cost_usd: 0.74,
    evidence: [
      {
        kind: 'html_preview',
        id: 'html-rate-limit-run',
        title: 'Interactive Token Bucket Preview',
        caption: 'Try clicking to verify 429 Retry-After behavior before merge',
        html: RATE_LIMIT_HTML,
        height: 122,
      },
    ],
  },
  {
    run_id: 'run_3b2d90fe',
    idempotency_key: 'goal-pg-lease-cleanup',
    project: 'vascular',
    title: 'Stale worktree lease cleanup',
    summary: 'Queued to run on local Qwen3-Coder once current worktree checks complete.',
    model: 'qwen3-coder-30b (local)',
    role: 'builder',
    seat_id: 'local-qwen3',
    status: 'queued',
    exit_code: null,
    session_id: null,
    writer_owner: null,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
  },
  {
    run_id: 'run_7d2e9b41',
    idempotency_key: 'goal-svelte-cockpit-sse',
    project: 'vascular',
    title: 'Coalesced SSE updates for web UI',
    summary: 'Added 150ms coalesced SSE refresh loop and verified zero DOM thrashing under bursty events.',
    model: 'gpt-5.3-codex',
    role: 'reviewer',
    seat_id: 'codex-seat-1',
    status: 'completed',
    exit_code: 0,
    session_id: 'sess_7d2e',
    writer_owner: null,
    tokens_in: 92_400,
    tokens_out: 11_800,
    cost_usd: 0.42,
  },
  {
    run_id: 'run_6c1f4a08',
    idempotency_key: 'goal-quality-refactor-pulse',
    project: 'vascular',
    title: 'Lower cognitive complexity in pulse.ts',
    summary: 'Extracted query helpers and lowered p90 cognitive complexity to 10.0 across all passing tests.',
    model: 'qwen3-coder-30b (local)',
    role: 'refactor',
    seat_id: 'local-qwen3',
    status: 'completed',
    exit_code: 0,
    session_id: 'sess_6c1f',
    writer_owner: null,
    tokens_in: 412_000,
    tokens_out: 36_900,
    cost_usd: 0,
  },
  {
    run_id: 'run_4e7c8115',
    idempotency_key: 'goal-otel-span-batching',
    project: 'vascular',
    title: 'OTel trace span batching',
    summary: 'Verified batched span flushes stay under 2ms p95 with zero dropped events.',
    model: 'gpt-5.3-codex',
    role: 'verifier',
    seat_id: 'codex-seat-1',
    status: 'completed',
    exit_code: 0,
    session_id: 'sess_4e7c',
    writer_owner: null,
    tokens_in: 64_100,
    tokens_out: 7_300,
    cost_usd: 0.29,
  },
];

export function isSampleRun(runId: string): boolean {
  return SAMPLE_RUNS.some((r) => r.run_id === runId);
}

export function withSampleDataIfEmpty(snapshot: FleetSnapshot): FleetSnapshot {
  const forceLive =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('live') === '1';
  if (forceLive || snapshot.runs.length > 0 || snapshot.metrics.modelBreakdown.length > 0) {
    return snapshot;
  }

  return {
    ...snapshot,
    briefing: {
      ...snapshot.briefing,
      counts: {
        active: 1,
        completed: 12,
        failed: 2,
        stalled: 0,
        awaitingApproval: 1,
        proposedLedgerRules: 0,
      },
    },
    runs: SAMPLE_RUNS,
    goals:
      snapshot.goals.length > 0
        ? snapshot.goals
        : [
            {
              goal_id: 'goal_demo_01',
              project: 'vascular',
              spec: 'Add rate limiting and audit logging to passkey approval endpoints',
              status: 'awaiting_approval',
              gateLabel: 'Ask Before Build · Auth Boundary',
              humanSteps: [
                {
                  action: 'Confirm burst limit ceiling (10 approvals / min)',
                  whyOnlyYou: 'Security policy threshold on passkey approvals',
                },
              ],
              afterApprovalStarts: [
                'Token-bucket rate limiter middleware (Claude builder)',
                'Append-only approval audit table + integration tests (Codex verifier)',
              ],
              plan_card: {
                planId: 'plan_demo_01',
                decisions: [
                  {
                    id: 'd1',
                    title: 'Rate-limit scope',
                    choice: 'Per-seat + per-IP token bucket',
                    rationale:
                      'Prevents runaway scripts from exhausting approvals without blocking legitimate multi-device requests from your Tailscale network. Estimated cost: ~$0.60 across two short runs.',
                    status: 'proposed',
                  },
                  {
                    id: 'd2',
                    title: 'Audit storage',
                    choice: 'Append-only Postgres table',
                    rationale:
                      'Reuses your existing Pulse database with zero new infrastructure and keeps an immutable trail of every approval.',
                    status: 'proposed',
                  },
                ],
              },
              milestones: [
                {
                  id: 'm1',
                  title: 'Token-bucket rate limiter middleware',
                  spec: 'Add per-IP and per-seat token bucket limits on /api/goals/*/approve with 429 Retry-After headers.',
                  dependsOn: [],
                  tier: 'builder · claude',
                },
                {
                  id: 'm2',
                  title: 'Append-only approval audit table + tests',
                  spec: 'Record actor, goal_id, timestamp, and request digest in Postgres with integration tests.',
                  dependsOn: ['m1'],
                  tier: 'verifier · codex',
                },
              ],
              evidence: [
                {
                  kind: 'screenshot',
                  id: 'shot-approval-flow',
                  title: 'Approval endpoint flow',
                  caption: 'Proposed request path with token bucket & audit write',
                  viewport: 'diagram',
                  src: makeSvgShot(
                    'POST /api/goals/:id/approve',
                    'Per-seat + per-IP bucket → Postgres approval_audit',
                    '#8292c9',
                    [
                      '1. Check token bucket (10 burst / 60 per min)',
                      '2. If empty -> 429 Too Many Requests + Retry-After',
                      '3. Write immutable row to pulse.approval_audit',
                      '4. Dispatch goal to factory orchestrator',
                    ]
                  ),
                },
                {
                  kind: 'html_preview',
                  id: 'html-rate-limit-decision',
                  title: 'Interactive Rate-Limit Simulator',
                  caption: 'Test the proposed burst behavior directly before approving',
                  html: RATE_LIMIT_HTML,
                  height: 122,
                },
              ],
            },
          ],
    chiefMessages:
      snapshot.chiefMessages.length > 0
        ? snapshot.chiefMessages
        : [
            {
              id: 1,
              thread_id: 'default',
              role: 'user',
              content: 'Give me a quick manager update on the factory.',
            },
            {
              id: 2,
              thread_id: 'default',
              role: 'assistant',
              content:
                'Factory is steady this week: 12 tasks landed with an 86% pass rate, and 38% of total token volume ran locally on Qwen3-Coder at zero API cost.\n\nTwo items worth your eyes:\n- **Decision above:** Passkey approval rate limiting is scoped and ready for your sign-off once you agree with the per-seat limit approach.\n- **Needs review:** Sandbox cgroup v2 memory limits hit a host permission error during integration testing — open it from the left pane if you want to steer or hand it off to Rex.',
            },
          ],
    metrics: {
      ...snapshot.metrics,
      tokenEquivalentCostUsd: 14.82,
      realApiSpendUsd: 3.4,
      hasRealApiSpend: true,
      totalTokens: 2_840_000,
      localFreeTokens: 1_079_200,
      localFreeSharePct: 38,
      totalRuns: 14,
      completedRuns: 12,
      failedRuns: 2,
      runSuccessRatePct: 86,
      wastedTokenPct: 4.2,
      modelBreakdown: [
        {
          model: 'claude-sonnet-4-6',
          seat: 'claude-seat-1',
          inTokens: 842_000,
          cachedTokens: 610_000,
          outTokens: 118_500,
          tokenEqUsd: 6.94,
          realApiUsd: 1.85,
          totalUsd: 6.94,
        },
        {
          model: 'gpt-5.3-codex',
          seat: 'codex-seat-1',
          inTokens: 594_000,
          cachedTokens: 390_000,
          outTokens: 86_300,
          tokenEqUsd: 5.12,
          realApiUsd: 1.55,
          totalUsd: 5.12,
        },
        {
          model: 'gemini-2.5-pro',
          seat: 'antigravity-1',
          inTokens: 175_000,
          cachedTokens: 92_000,
          outTokens: 24_200,
          tokenEqUsd: 2.76,
          realApiUsd: 0,
          totalUsd: 2.76,
        },
        {
          model: 'qwen3-coder-30b (local)',
          seat: 'local-gpu-0',
          inTokens: 984_000,
          cachedTokens: 0,
          outTokens: 95_200,
          tokenEqUsd: 0,
          realApiUsd: 0,
          totalUsd: 0,
        },
      ],
    },
    lab:
      snapshot.lab.experiments.length > 0
        ? snapshot.lab
        : {
            riskLabelsCollected: 19,
            riskLabelTarget: 50,
            failureTaxonomy: {
              'sandbox-permission': 3,
              'flaky-test-timeout': 2,
              'type-mismatch': 1,
            },
            experiments: [
              {
                experiment_id: 'exp_01',
                name: 'Prompt compaction @ 60k vs 90k tokens',
                eval_type: 'cost-quality',
                arm_a_label: 'Compact at 90k tokens (Control)',
                arm_b_label: 'Compact at 60k tokens (Treatment)',
                verdict: '+11% pass / -18% tokens',
                status: 'adopted',
                created_at: '2026-12-12',
                hypothesis:
                  'Long multi-file runs degrade in reasoning accuracy once context crosses ~65k tokens. Earlier structured compaction should reduce hallucinations and token spend simultaneously.',
                improves: 'First-pass CI success rate & per-run token cost',
                dataset: {
                  name: 'vascular-historical-runs-v2',
                  sampleSize: 24,
                  description:
                    '24 completed multi-file Rust + TypeScript tasks replayed from identical base commits with leak-free as-of Arteries memory.',
                },
                metricRows: [
                  { metric: 'First-pass CI success', control: '75%', treatment: '86%', delta: '+11%', improved: true },
                  { metric: 'Mean tokens / run', control: '214k', treatment: '175k', delta: '-18%', improved: true },
                  { metric: 'Mean cost / run', control: '$0.89', treatment: '$0.71', delta: '-20%', improved: true },
                  { metric: 'Cross-family review rejects', control: '4', treatment: '2', delta: '-50%', improved: true },
                ],
                justification:
                  'Adopted as default compaction threshold. Earlier compaction improved both pass rate and cost across Rust and TypeScript repos with zero regressions on complex multi-crate refactors.',
              },
              {
                experiment_id: 'exp_02',
                name: 'Cross-family review: Codex vs Sonnet',
                eval_type: 'defect-recall',
                arm_a_label: 'Claude Sonnet 4.6 reviewer (Control)',
                arm_b_label: 'GPT-5.3 Codex reviewer (Treatment)',
                verdict: 'Running (6/10)',
                status: 'running',
                created_at: '2026-12-13',
                hypothesis:
                  'Using a different model family (Codex) to review Claude builder patches catches blind spots and subtle edge cases that same-family review misses.',
                improves: 'Defect recall before merge & false-positive rate',
                dataset: {
                  name: 'seeded-defects-auth-sandbox-v1',
                  sampleSize: 10,
                  description:
                    '10 real PR diffs containing known concurrency, permission, and edge-case bugs from vascular and heartd.',
                },
                metricRows: [
                  { metric: 'Seeded defects caught (6/10)', control: '4 / 6', treatment: '5 / 6', delta: '+17%', improved: true },
                  { metric: 'False-positive blocks', control: '1', treatment: '0', delta: '-1', improved: true },
                  { metric: 'Review latency (p50)', control: '18s', treatment: '22s', delta: '+4s', improved: false },
                ],
                justification:
                  'Still collecting remaining 4 replay cases. Early signal favors cross-family Codex review for concurrency/permission bugs at a negligible +4s latency cost.',
              },
              {
                experiment_id: 'exp_03',
                name: 'Local Qwen3-Coder 30B for complexity refactors',
                eval_type: 'local-offload',
                arm_a_label: 'Cloud Sonnet 4.6 (Control)',
                arm_b_label: 'Local Qwen3-Coder 30B (Treatment)',
                verdict: 'Same pass rate · $0.00 cost',
                status: 'adopted',
                created_at: '2026-12-10',
                hypothesis:
                  'Deterministic complexity refactors (guarded by cargo test + vascular quality) can run entirely on local GPU with no quality drop.',
                improves: 'Cloud spend reduction & seat quota preservation',
                dataset: {
                  name: 'quality-hotspots-dec-2026',
                  sampleSize: 15,
                  description:
                    '15 high-cognitive-complexity functions (>20) across crates/vascular and plexus/src with full unit test suites.',
                },
                metricRows: [
                  { metric: 'All tests green after refactor', control: '14 / 15', treatment: '14 / 15', delta: '0%', improved: true },
                  { metric: 'Mean cognitive reduction', control: '-44%', treatment: '-41%', delta: '-3%', improved: true },
                  { metric: 'Cloud API spend', control: '$6.40', treatment: '$0.00', delta: '-100%', improved: true },
                ],
                justification:
                  'Adopted for all low-risk quality-refactor runs. Saves ~$6+ per batch and preserves cloud seat quota for architectural and UI work.',
              },
            ],
            snapshots: [
              {
                snapshot_id: 'snap_01',
                run_id: 'run_7d2e9b41',
                project: 'vascular',
                base_commit_sha: 'a4c91f20b31e',
                goal_spec: 'Wire coalesced SSE event stream for Svelte cockpit',
                outcome: 'passed',
                risk_label: 'low',
                golden: true,
              },
              {
                snapshot_id: 'snap_02',
                run_id: 'run_5a9b2d77',
                project: 'vascular',
                base_commit_sha: '91b40e7c82a1',
                goal_spec: 'Isolate runc sandbox cgroup v2 memory limits',
                outcome: 'failed',
                risk_label: 'high',
                golden: false,
              },
            ],
          },
  };
}

export function getSampleRunDetail(runId: string): {
  detail: RunDetail;
  queue: QueuedTurn[];
  diff: RunDiffReply;
  trace: RunTraceReply;
} {
  const run = SAMPLE_RUNS.find((r) => r.run_id === runId) ?? SAMPLE_RUNS[0];

  return {
    detail: {
      run,
      events: [
        { ts: '20:14:02Z', kind: 'status', state: 'running', seat: run.seat_id },
        { ts: '20:14:11Z', kind: 'tool_call', tool: 'read_file', path: 'plexus/src/control-plane.ts' },
        { ts: '20:14:29Z', kind: 'tool_call', tool: 'edit_file', path: 'plexus/src/valve.ts', lines: '+28/-4' },
        { ts: '20:14:44Z', kind: 'tool_call', tool: 'run_command', cmd: 'npm run test -w @vascular/plexus', exit: 0 },
      ],
      verdicts: [
        { run_id: run.run_id, project: run.project, check_name: 'cargo fmt --check', status: 'pass', blocking: true },
        { run_id: run.run_id, project: run.project, check_name: 'ts:typecheck (plexus)', status: 'pass', blocking: true },
        {
          run_id: run.run_id,
          project: run.project,
          check_name: 'cross-family-review',
          status: run.status === 'failed' ? 'fail' : 'pass',
          blocking: true,
        },
      ],
    },
    queue: [
      {
        id: 1,
        run_id: run.run_id,
        position: 1,
        message: 'Add unit test covering burst limit reset window',
        status: 'queued',
        pause_reason: null,
      },
    ],
    diff: {
      run_id: run.run_id,
      worktree: `/tmp/vascular-wt/${run.run_id}`,
      files: [
        {
          path: 'plexus/src/valve.ts',
          added: 12,
          removed: 2,
          symbols: ['checkApprovalRateLimit'],
          hunkDiff: `@@ -42,6 +42,16 @@ export function enforceQuota(seat: SeatId) {
-  if (!seat) return true;
+  if (!seat) return { allowed: true, retryAfterMs: 0 };
+  const bucket = buckets.get(seat) ?? createBucket(60, 10);
+  if (bucket.tokens < 1) {
+    return { allowed: false, retryAfterMs: bucket.nextRefillMs() };
+  }
+  bucket.tokens -= 1;
+  buckets.set(seat, bucket);
+  return { allowed: true, retryAfterMs: 0 };
 }`,
          fullContextDiff: '',
        },
      ],
    },
    trace: {
      run_id: run.run_id,
      totalDurationUs: 4_800_000,
      spans: [
        { id: 1, ts: '20:14:02Z', kind: 'plan', start_offset_us: 0, duration_us: 820_000, depth: 0, category: 'llm', label: 'planner.decompose' },
        { id: 2, ts: '20:14:03Z', kind: 'tool', start_offset_us: 850_000, duration_us: 1_950_000, depth: 1, category: 'code', label: 'builder.patch (plexus/src/valve.ts)' },
        { id: 3, ts: '20:14:05Z', kind: 'verify', start_offset_us: 2_820_000, duration_us: 1_240_000, depth: 1, category: 'test', label: 'ci.fast (typecheck + tests)' },
        { id: 4, ts: '20:14:06Z', kind: 'review', start_offset_us: 4_080_000, duration_us: 710_000, depth: 1, category: 'review', label: 'cross-family review' },
      ],
    },
  };
}
