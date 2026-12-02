# Design notes

## A. Requirement review

**Source PDF.** The Scenario 1 source PDF wasn't in the packet I got, only the candidate brief. So I can't quote its dollar examples or payment amounts yet. I built everything from the page 2 profile, as the brief says to. Once I have the source I'll add its contradictions here with the corrected arithmetic.

**Numbers in the brief that don't line up on the mock grid**

1. *Rollover example (page 5).* It uses a "$5 original maximum", a "$2 fee-inclusive fill" and "$3 remaining". With whole contracts, an 80¢ cap and a 1¢ fee, the most one buy can reserve is `floor(500 / 81) = 6` contracts, so `6 × 81 = 486¢` ($4.86), not $5.00. A $2.00 fee-inclusive fill needs `q × (p + 1) = 200`, which only works at prices like 4 @ 49¢ or 8 @ 24¢, and those are far from an 80¢ crossing. A version that fits the grid: reserve $4.86, fill 2 @ 80¢ = `2 × 80 + 2 = 162¢`, leaving `4 × 81 = 324¢` reserved. Trace B uses the brief's round numbers, as requested.
2. *"Remaining gross daily spending" has no value.* I capped it at D: `D − gross buys today − reservations` (`src/engine/engine.ts`, `DAILY_SPEND`). This matches `100 buys × $5 = $500 = D`.
3. *The 1% budget leaves change.* `floor(50000 × 1%) = 500¢`, and 6 contracts use 486¢. The leftover 14¢ is never used, because the reservation always assumes the 80¢ cap.
4. *Caps that agree.* Per game: `2% × 50000 = 1000¢ = 2 × 500¢`. Total: `20% × 50000 = 10000¢ = 20 slots × 500¢`. Loss halt: `5% × 50000 = 2500¢`. T6 check: `50000 + 0 − 40000 − 7500 = 2500` halts, and with `L = 7600` the loss is `2400` and nothing halts.

**What I'd ask the owner before a real build**

- Where do D and E0 come from at midnight (which balance, and which valuation of open positions)?
- What is the actual daily gross spending limit?
- Should B(q) use all YES depth, or only depth above the sell floor? I used all of it (`grossProceeds` in `src/engine/book.ts`).
- Who can clear `RISK_HALTED`, and how? Here nothing clears it.
- Should RESUME bring back LIVE after an operator pause? Here it does, but never after a halt.
- Should DEMO run its own simulated ledger? Here it just blocks production writes.

## B. Rollover and production readiness

**Expected ledger trace.** Order O is an IOC buy with a $5.00 maximum reserved. Day 1 is 2026-03-14 UTC and day 2 is 2026-03-15. All times are synthetic, and the order is not resting: the second fill executes 200 ms after midnight but its report arrives 3 s later.

| Time (UTC) | Event | Cash C | Reserved | Day 1 debits / count | Day 2 debits / count |
|---|---|---|---|---|---|
| 23:59:59.000 | O admitted, $5.00 reserved, slot pending | 500.00 | 5.00 | 0 / 0 (+1 pending) | n/a |
| 23:59:59.400 | Fill 1 verified, $2.00 fee-incl. | 498.00 | 3.00 | **2.00 / 1** | n/a |
| 00:00:00.000 | Day 2 baseline: **D = $498.00**, 1% = **$4.98** | 498.00 | 3.00 (carried) | closed | 0 / 0 |
| 00:00:03.000 | Fill 2 received (executed 00:00:00.200), $3.00 | 495.00 | 0.00 | 2.00 / 1 | **3.00 / 0** |

- D2 is cash at midnight. The $3 reservation encumbers cash but isn't debited, so D2 = $498 and not $495. D2 stays frozen when fill 2 lands.
- Debits go to the day the fill *executed*. The buy count goes to the day of the order's *first* positive fill, so O counts once, on day 1.
- On day 2 the carried $3 still reduces free cash ($495) and day 2's spending room until it resolves.

**Alternate: the remainder is cancelled.** A terminal report at 00:00:00.500 says only fill 1 happened. The engine releases the $3 (`finishTerminal`). Day 2 ends with no debits, a count of 0, $0 reserved and $498 free. Day 1 still shows $2.00 and a count of 1.

**Unknown first-fill attribution.** If O is UNKNOWN across midnight, I don't know which day its first fill and count belong to. I'd keep its slot pending against day 2's quota and its reservation against day 2's cash and spending. Then I'd attribute it once, from the venue's execution timestamps, after reconciliation. Fill IDs stop it from counting twice.

**Why a missing baseline blocks entries.** The 1% limit, the spending room, both exposure caps and the loss threshold all come from the midnight snapshot of D and E0. Using yesterday's numbers would size today's buys on stale cash and could hide a loss. So the engine blocks entries with `DAY_BASELINE_MISSING` and lets exits continue (`tests/day-baseline.test.ts`). Rollover itself isn't implemented.

**What the mock does not prove**

| Area | Gap | How I'd check it before LIVE |
|---|---|---|
| Orderbook precision | Real books can have sub-cent or delta updates and depth limits | Replay recorded venue books through the same `Engine` and compare results |
| Fees | Real fees are not a flat 1¢ | Reconcile fee reports against the venue's published schedule; reserve the worst case |
| API budgets and backoff | No rate limits or retries here | Adapter tests with a throttling fake; alert when the budget runs low |
| Authentication | None at all | Keys live only in the worker's secret store, never in the UI or repo |
| Ownership and manual trades | Assumes only the bot trades | Reconcile positions with the venue on start and on a timer; stop on any mismatch |
| Depth-based loss valuation | L comes from a fixture | A valuation service with freshness checks; block entries when it's stale (`VALUATION_STALE`) |
| Worker takeover | One process with an in-memory lock | A lease with fencing tokens checked on every write |
| Observability | An audit array in JSON | Structured logs, metrics and alerts on halts, unknowns and blocks |

**Keeping this away from the browser UI.** The engine and adapter would run as a separate worker with the only credentials. The browser gets read-only snapshots like `panel/public/snapshot.json` and has no write path. Operator actions would go through an authenticated, audited API, not the panel. I'd verify each row above in a sandbox with recorded data before anything is allowed to reach LIVE.
