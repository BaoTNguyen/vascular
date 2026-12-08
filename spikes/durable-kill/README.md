# Spike A: pi durable under `kill -9`

Throwaway. The finding lives in `docs/adr/2026-11-29-kernel-on-pi-durable.md`.

`worker.ts` runs one pipeline on SQLite storage (`@earendil-works/pi-durable`
1.7.0): eight journaled steps (memo after the effect), each followed by a
durable sleep; a `once()` step guarded by an idempotency key checked in an
external effects log; a durable wait on an approval signal. The pipeline's task
id is created and stored in one commit, so a restart finds it instead of
starting a second one. `controller.ts` runs trials: up to three `kill -9`s at
random times per trial, the approval written at a random time, then a final
uninterrupted run. Only one worker runs at a time (one kernel process per store).

```
npm install
node --experimental-strip-types --no-warnings controller.ts 20
SLOW_EFFECT_MS=300 node --experimental-strip-types --no-warnings controller.ts 20
SLOW_EFFECT_MS=300 ONCE_GUARD=0 node --experimental-strip-types --no-warnings controller.ts 20
```

Results (2026-11-29, Node 22.23.2):

| Run | Kills | Kills between effect and its record | Passed | `once()` effect > 1 |
|---|---|---|---|---|
| plain | 40 | 0 | 20/20 | 0 |
| slow effects (0–300 ms window) | 54 | 32 journaled steps re-ran | 20/20 | 0 |
| slow effects, guard off (control) | — | — | 17/20 | 3 trials |

Every trial resumed and completed with the right total and the approval.
