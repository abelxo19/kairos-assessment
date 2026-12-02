# Kairos safe trading simulation (Scenario 1)

A local prototype of the Kairos entry and exit rules. It has an event-driven engine, a scripted local exchange, JSON save/load, a replay runner and a read-only React/Vite status panel. Everything runs on synthetic fixtures. It has no exchange connection, no credentials and no real orders. "LIVE" is just the name of a simulated mode.

![Status panel at the loss-halt step](docs/panel.jpg)

## Commands

Tested on Node 24.15.0 and npm 11.12.1 (`.nvmrc` says 24). No network is needed after install.

```
npm ci                 # install from package-lock.json
npm test               # 80 tests (vitest), no network or credentials
npm run typecheck      # tsc --noEmit
npm run replay         # replays every fixture in fixtures/
npm run dev            # panel at http://localhost:5173
```

`npm run replay -- fixtures/<file>.json` replays just one fixture. For each fixture, the replay writes:

- `exports/<name>.export.json`: the final state, the panel snapshot and the full command/audit trace;
- `panel/public/replays/<name>.json`: one snapshot per step, for the panel.

`panel/public/snapshot.json` is the final snapshot of the main session. The panel falls back to it if no step files exist.

## Layout

| Path | What it is |
|---|---|
| `src/engine/engine.ts` | The engine: signals, admission, sizing, exits, fills, outcomes, modes, loss halt |
| `src/engine/book.ts` | Book helpers: YES asks from NO bids, depth, sell floor, B(q) proceeds |
| `src/engine/config.ts` | The page 2 profile, with percentages stored as basis points |
| `src/engine/infra.ts` | Injected clock, serial admission queue, adapter interface, JSON file store |
| `src/adapter/scriptedExchange.ts` | Scripted exchange: fill, partial, zero-fill, reject, UNKNOWN and submit-error outcomes |
| `src/replay/` | Replay runner and CLI, including a mid-run RESTART that reloads from JSON |
| `panel/` | The React/Vite panel: a read-only status view plus a replay step-through |
| `fixtures/replay-session.json` | Main synthetic session: entry, latched stop, unknown orders, restart |
| `fixtures/loss-halt.json` | Loss-halt session: halt at 5%, latched exit continues, halt survives restart |
| `exports/replay-session.export.json` | Its exported state and action/audit trace |
| `docs/design-notes.md` | Design notes A (requirement review) and B (rollover and production readiness) |

## How it works

- Every event goes through `Engine.process`. A `SerialQueue` runs events one at a time, so a second request can't be checked until the first one's check, reserve, persist and dispatch steps are done. The T4 test holds a submit open and confirms the second crossing isn't even evaluated until it's released. With the queue removed, that test fails.
- An entry reserves its worst-case debit (`qty × (80 + 1)`). It also writes the intent and the pre-submission book to the store **before** the order goes out.
- An acknowledgement changes nothing in the ledger. Fills do the work. The first positive fill counts the order once and turns its pending slot into a count. Each fill swaps `qty × 81` of reservation for the real cost and fee. Unused allowance is released only when a terminal report confirms it.
- The stop compares total proceeds for the same q, `grossProceeds(book, q) < grossProceeds(entryBook, q)`, so there are no fractions. Once latched, the stop holds through rebounds, partial sales and restarts.
- Daily loss = `max(0, E0 + F − C − L)`. It's only checked when L is verified, meaning a mark arrived after the last position change, or nothing is held.

## The panel

The panel loads replay exports and lets you step through them. For each step it shows:

- the input event, in plain words;
- what the engine decided, with skips and blocks in the alert colour;
- the simulated commands it sent;
- the full status: mode, entry-block reasons, cash and reservations, filled buys out of 100, held quantity, stop reference and exit state.

Values that changed since the previous step are highlighted. Prev, Next, Play and the step list only move between recorded snapshots. Nothing in the panel talks to the engine.

You can use ← and → to step, Space to play, and Home or End to jump. A link like `#loss-halt/17` opens a scenario at a given step. [docs/demo.md](docs/demo.md) has a two-minute walkthrough.

## Checklist against the test groups

| Group | Status | Tests |
|---|---|---|
| T1 signal lifecycle and consumed skips | Implemented | `tests/t1-signal.test.ts` |
| T2 fee-inclusive sizing and selling depth | Implemented | `tests/t2-sizing.test.ts` |
| T3 fixed, latched exits | Implemented | `tests/t3-exits.test.ts` |
| T4 quota, exposure and concurrent requests | Implemented | `tests/t4-quota.test.ts` |
| T5 unknown outcomes and restart | Implemented | `tests/t5-recovery.test.ts` |
| T6 modes and loss halt | Implemented, but DEMO only blocks writes (see limitations) | `tests/t6-modes.test.ts` |
| React/Vite panel | Implemented, read-only replay viewer | `tests/panel.test.tsx`, checked in the browser at desktop and mobile widths |
| Replay and export | Implemented, deterministic | `tests/replay.test.ts` |
| Midnight rollover | Not implemented. Entries block with `DAY_BASELINE_MISSING`, and the trace is in note B | `tests/day-baseline.test.ts` |

## Assumptions

- **Event shapes.** I used the suggested contract plus a `type` field. I added `MARK` (fixture-supplied L) and `ALLOCATION` (external flow F, which also moves cash). `ORDER_OUTCOME` can carry the venue's cumulative `filledQty`.
- **Time.** The engine reads an injected clock. Replays set it to each event's `receivedAtMs`. A trade or book is fresh when `now − executedAtMs ≤ 2000`.
- **Ordering.** A stale event that's in order still advances its stream's sequence, but it's never used. Future timestamps, duplicate IDs and old sequence numbers are rejected.
- **Arm window.** The window is inclusive: a crossing at exactly low + 60 000 ms counts.
- **Consumed crossings.** Every crossing that doesn't submit (any skip or block) consumes the arm and starts the 60 s cooldown.
- **Daily spending cap.** Not given in the brief, so I used D. See note A.
- **Sizing.** The planned quantity is capped by ask depth at or below 80¢ ("ask eligibility"). The sell-depth guard then skips rather than resizing.
- **B(q).** It walks all YES depth, and quantity the book can't absorb counts as zero.
- **Partial sales.** They reduce cost and fees in proportion, rounded up, so exposure is never understated.
- **Modes.** STOP moves LIVE/EXIT-ONLY to STOPPING. Other modes don't change. RESUME clears the recovery gate and undoes an operator pause, but never a halt. The starting mode comes from config.

## Known limitations

- Rollover isn't implemented. After UTC midnight, entries stay blocked until a new baseline exists, and there is no code that sets one.
- DEMO doesn't run a separate demo ledger. It only refuses production writes.
- STOPPING never moves to OFF on its own.
- After any fill, entries wait for a fresh `MARK` (`VALUATION_STALE`). Valuation is a fixture input, not computed.
- A fill that's bigger than its order or the held position is refused, and the order is marked UNKNOWN for manual reconciliation.
- The seen-ID lists grow without bound, which is fine for a replay but not for a long-running process.
- The lock is in-process only. There's no lease or fencing across workers.
- Fees are taken from the fill report as-is.

## Time spent

About 35 minutes of wall-clock time on 2 December 2026, with AI assistance:

- 07:44 to 08:06 EAT: reading the brief, the engine, tests, panel and docs;
- 08:07 to 08:20: reworking the panel into a responsive replay viewer.

It doesn't include rehearsing the walkthrough.

## AI and library disclosure

**AI.** I used Claude Code (Anthropic's Claude Opus 5.5) to draft the engine, adapter, tests, panel and these docs from my reading of the brief. I checked its output in these ways:

- the 80 tests, written against the brief's cases rather than against the code. They also caught a real panel bug: an effect that returned a value React then tried to run as a cleanup function;
- deliberate mutations, each of which made at least one test fail: loss halt at `<=` instead of `<`, stop trigger at equality, arm expiry made exclusive, counting every fill, removing the duplicate-fill check, skipping the recovery gate, and removing the serial queue;
- `tsc --noEmit` in strict mode;
- reading the replay trace line by line;
- checking the panel in a browser at desktop and mobile widths.

No API keys, private code or real data went into the tool.

**Libraries.**

- TypeScript: types for the engine.
- tsx: runs the replay CLI without a build step.
- Vitest: the test runner.
- React and Vite with `@vitejs/plugin-react`: the panel, as the brief requires.
- jsdom and `@testing-library/react`: render the panel in tests.

The engine itself has no runtime dependencies.
