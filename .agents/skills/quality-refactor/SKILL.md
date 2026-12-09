---
name: quality-refactor
description: >-
  Autonomous background refactoring workflow that iteratively lowers code
  complexity metrics (cognitive, cyclomatic, nesting, log2_npath, structural
  erosion, dead functions) using `vascular quality` while preserving all tests
  and preventing fake fragmentation. Only escalates to the human for manual code
  review when functionality is 100% verified and metrics plateau outside the
  target refactor range.
---

# Quality Refactor (Background Metric-Driven Loop)

Use this skill when running a background agent or post-implementation pass to
improve code quality metrics as far as possible without changing external
behavior.

## Target Refactor Range

A touched file or function is **within range** when every non-test function
satisfies all of the following:

| Metric | Target Range | Source |
| :--- | :--- | :--- |
| `cognitive` | `< 15` | `crates/quality` outlier threshold |
| `cyclomatic` | `<= 10` | Structural erosion threshold (`CC > 10`) |
| `max_nesting` | `<= 3` | Deep-nesting threshold |
| `log2_npath` | `<= 8.0` (`<= 256` paths) | Path explosion threshold |
| `dead_functions` | `0` (no new dead fns) | Dead-code detector |
| `single_caller_tiny_fns` | Non-increasing without a `total_cognitive` drop | Anti-fragmentation guard (`valve.ts`) |

## Workflow

### 1. Lock Functionality & Measure Baseline

1. Run the project's test suite first (e.g. `CI_OFFLINE=1 ./ci` or the scoped
   crate/package test command). Never refactor broken code; fix failing
   behavior first.
2. Snapshot baseline metrics using the helper script:
   ```bash
   .agents/skills/quality-refactor/scripts/check-metrics.sh [target_path_or_dir]
   ```
   For a branch or PR diff against `main`, also inspect:
   ```bash
   vascular quality --diff main --json
   ```
3. If zero functions in scope fall outside the target refactor range, stop
   immediately—no refactoring or human check is needed.

### 2. Iterative Refactor Loop (Up to 5 Passes per Scope)

Repeat while at least one function remains outside the target range:

1. **Pick the highest-leverage outlier** (highest `cognitive`, then
   `cyclomatic`, then `max_nesting` / `log2_npath`).
2. **Apply genuine complexity reduction** (never cosmetic slicing):
   - **Subtract first:** Delete dead code, unreachable branches, and redundant
     defensive checks before restructuring.
   - **Flatten nesting:** Use early returns, guard clauses, `?` / `let ... else`,
     and inverted conditions.
   - **Replace branching ladders with data:** Convert repeated `if/else` or
     nested conditionals into lookup tables, typed enums, state-transition maps,
     or exhaustive `match` dispatch.
   - **Shrink state scope:** Prefer pure returns over mutating shared locals or
     fields across long blocks.
   - **Extract only cohesive boundaries:** Extract a helper only when it owns a
     real sub-concept (`>= 6` SLOC or multiple callers) and lowers
     `total_cognitive` or removes real duplication. Never create single-caller
     forwarding wrappers (`< 6` SLOC, 1 call site).
3. **Verify functionality:** Re-run the full relevant test suite and linters. If
   any test or lint fails, fix or revert the pass immediately.
4. **Verify metrics & anti-fragmentation gate:** Re-run
   `check-metrics.sh [target_path]`.
   - **Accept the pass** only if:
     - All tests & lints pass, AND
     - At least one outlier metric improved (`worst_cognitive`, `cyclomatic`,
       `max_nesting`, `worst_log2_npath`, `structural_erosion`, or
       `dead_functions`), AND
     - **Anti-fragmentation holds:** do NOT accept a pass where
       `worst_cognitive` dropped while `total_cognitive` stayed flat/increased
       AND `single_caller_tiny_fns` increased.
   - **Revert the pass** if metrics regressed or tripped the anti-fragmentation
     gate.
5. **Plateau check:** Stop the loop if:
   - Every function in scope is now inside the target refactor range, OR
   - **2 consecutive passes** fail to improve any out-of-range metric without
     tripping the anti-fragmentation gate or breaking public APIs/tests, OR
   - The pass budget (5 passes) is exhausted.

### 3. Completion & Strict Human Escalation Rule

Follow this decision rule strictly:

- **All functions inside refactor range + tests green:**
  Finish autonomously. Do **not** ask the user to inspect the code; report the
  compact before/after metric table and what changed.
- **Tests failing / functionality incomplete:**
  Do **not** ask for a metric review; keep fixing functionality or report the
  functional failure directly.
- **Refer to the user to check the code themselves ONLY when ALL THREE hold:**
  1. The code **already accomplishes its full functionality** (all tests and
     checks pass).
  2. One or more functions **still sit outside the target refactor range**
     (`cognitive >= 15`, `cyclomatic > 10`, `max_nesting > 3`, or
     `log2_npath > 8.0`).
  3. Metrics **cannot be improved further** via safe behavior-preserving
     refactors without fake fragmentation or changing a public API /
     architecture.

### Escalation Packet Format

When escalating under the rule above, present only:

1. **Verification status:** Exact test/CI commands run and passed.
2. **Before -> After metrics:** Compact table (`worst_cognitive`,
   `total_cognitive`, `worst_cyclomatic`, `max_nesting`, `worst_log2_npath`,
   `structural_erosion`, `single_caller_tiny_fns`, `dead_functions`).
3. **Remaining out-of-range functions:** `file:line`, function name, and exact
   metrics still above target.
4. **Why safe refactoring plateaued:** Concrete structural reason (e.g.
   exhaustive state machine, wire protocol parser, public trait signature).
5. **Options for the user:** Accept the verified baseline as-is, or approve 1–2
   named architectural changes that would unlock further reduction.
