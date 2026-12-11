---
trigger: always_on
description: Require screenshots of every touched page/view as visual verification proof for all UI and visual changes.
---

# Visual Verification Screenshot Proof

Whenever you make any visual, UI, layout, styling, or rendering change (in `vascular-app`, web dashboards, HTML playgrounds, reports, or any other visual artifact):

1. **Screenshot every page, tab, or view that your code touches** after building/restarting with the change live.
2. **Inspect the captured screenshots** to verify layout, readability, data rendering, and absence of regressions or clipping before claiming completion.
3. **Show/link the screenshots to the user as proof** in your response (or embed them in the artifact when presenting an artifact).
4. If a headless or display limitation prevents capturing a screenshot, state the exact blocker explicitly rather than skipping verification silently.
