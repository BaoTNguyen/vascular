# Lab 001: MiniMax Code Harness Efficiency Evaluation for Vascular

Reproduces the three-layer efficiency methodology from *MiniMax Code: Harness Engineering for Agent Efficiency* against Vascular without polluting the core factory codebase.

## Layout

- `lib/minimax-eval.ts` — Ratio-of-totals token/cost ledgers ($\tau$, $C_{\text{cost}}$, $G_k$, $I_k$), 10k paired task-cluster bootstrap non-inferiority gate ($\varepsilon = 0.05$, Table 2), `FrozenPrefixWindow` + budgeted skill catalog (Sec 3.4), MCP deferral curve (Sec 3.2), 45-point attention sensitivity grid (Sec 4.2–4.3), 90/10 pairing Pareto analysis (Sec 4.4), holding-cost audit (Sec 5.3), and cross-harness Pareto ranking (Sec 6.5).
- `lib/metered-gateway.ts` — Single OpenAI/Anthropic-compatible Metered Model Gateway (JSON + SSE streaming) with URL-prefix arm/task/attempt/role attribution, pinned model/output controls, real KV prefix-cache hit accounting, and `judge`/`sim_user` exclusion.
- `bin/metered-gateway.ts` — Standalone gateway daemon for routing external benchmark suites (Harbor, Terminal-Bench, SWE-bench Verified, etc.).
- `bench-minimax.ts` — Layer 1/3 offline audits (prefix-freeze replay, 25–2,000 skill scaling, MCP deferral curve, Vascular 20-skill holding-cost audit) + 10-task inner-loop diagnostic slice.
- `bench-vascular-e2e.ts` — Real end-to-end apples-to-apples benchmark running the full Vascular stack (`ControlPlane` $\rightarrow$ `workflow.ts` $\rightarrow$ `capillaries` $\rightarrow$ `heartd` `runc` sandbox running `claude` 2.1.341 $\rightarrow$ `vsbx-proxy` $\rightarrow$ `MeteredModelGateway` $\rightarrow$ `lymph` network-off verifier $\rightarrow$ `pulse`) against standalone `claude`, `pi`, and `opencode` on the same pinned model and tasks.
- `test/minimax-eval.test.ts` — Unit tests for the math engine and Metered Model Gateway.
- `out/` *(gitignored)* — Saved JSON reports and JSONL gateway ledgers from runs.

## Usage

```bash
# Run lab unit tests
node --experimental-strip-types --no-warnings --test lab/001-minimax-harness-eval/test/minimax-eval.test.ts

# Run offline Layer 1/3 audits only (zero LLM calls)
node --experimental-strip-types --no-warnings lab/001-minimax-harness-eval/bench-minimax.ts --mode=offline

# Run real end-to-end apples-to-apples Vascular vs peer CLIs on local qwen4-35b-a3b
node --experimental-strip-types --no-warnings lab/001-minimax-harness-eval/bench-vascular-e2e.ts \
  --limit=5 --model=qwen4-35b-a3b --peers=claude,pi,opencode \
  --ledger=lab/001-minimax-harness-eval/out/e2e-gateway.jsonl \
  --out=lab/001-minimax-harness-eval/out/e2e-report.json

# Run standalone Metered Model Gateway for external suites
node --experimental-strip-types --no-warnings lab/001-minimax-harness-eval/bin/metered-gateway.ts \
  --upstream=http://127.0.0.1:8001 --port=8799 --pinned-model=qwen4-35b-a3b
```

## Baseline Results (2026-12-10, `qwen4-35b-a3b`, 5 E2E tasks, 1 epoch)

| Harness | Score | Raw Tok / Task | Weighted $\tau$ / Task | KV Cache Hit | Pareto |
|---|---:|---:|---:|---:|:---:|
| `pi-standalone` (1.8.0) | 100% | 15,039 | 8,792 | 88.4% | Yes |
| `opencode-standalone` (1.18.27) | 100% | 79,803 | 29,959 | 83.4% | No |
| `vascular-e2e(claude,all)` (0.1.0) | 100% | 106,997 | 38,059 | 87.5% | No |
| `claude-standalone` (2.1.341) | 100% | 252,140 | 72,813 | 93.4% | No |

- Vascular wrapping `claude` cut weighted $\tau$ by **−47.73%** vs. bare `claude` ($G_{\text{tok}} = 1.91\times$, `VALID_OPTIMIZATION`), with 5/5 `lymph` network-off passes and 136 Pulse events (`gradeTrajectory: clean`).
- Main takeaway: swapping the sandboxed worker CLI from `claude` to `pi` is a **~7× token reduction** opportunity; multi-task execution also surfaced and fixed the `WorkflowDoc` singleton bug in `plexus/src/workflow.ts`.
