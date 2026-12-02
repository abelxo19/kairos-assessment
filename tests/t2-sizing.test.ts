// T2: fee-inclusive sizing and selling depth.
import { describe, expect, it } from "vitest";
import { grossProceeds } from "../src/engine/book";
import { STD_NO, STD_YES, auditKinds, crossOnce, rig } from "./helpers";

describe("T2 sizing and depth", () => {
  it("sizes 6 contracts: floor(500 / (80 + 1)), reserving 486 cents against the 1% budget", async () => {
    const r = rig({ scripts: { "ord-A:B1": { fills: [{ qty: 6, priceCents: 80 }], outcome: { status: "TERMINAL", filledQty: 6 } } } });
    expect(r.engine.state.ledger.openingCashCents).toBe(50_000);
    expect(r.engine.freeCashCents()).toBe(50_000);
    expect(r.engine.exposureCents()).toBe(0);

    const step = await crossOnce(r, "A");
    expect(step.commands[0]).toMatchObject({ qty: 6, limitPriceCents: 80 });
    const intent = r.engine.state.intents["A:B1"]!;
    expect(intent.reservedCents).toBe(486); // 7 x 81 = 567 would exceed 500
    expect(r.engine.freeCashCents()).toBe(50_000 - 486);
    expect(r.engine.state.ledger.cashCents).toBe(50_000); // reserved, not debited
    expect(intent.entryBook?.yesBids).toEqual([[79, 10]]);

    await r.pump();
    const pos = r.engine.state.contracts.A!.position!;
    expect(pos).toMatchObject({ qty: 6, costCents: 480, feeCents: 6 });
    expect(r.engine.state.ledger.cashCents).toBe(50_000 - 486);
    expect(r.engine.state.ledger.grossBuySpendCents).toBe(486);
    expect(r.engine.reservedCents()).toBe(0);
    // The stop reference comes from the persisted pre-submission book: 6 x 79.
    expect(pos.entryBook.id).toBe(intent.entryBook!.id);
    expect(grossProceeds(pos.entryBook.yesBids, pos.qty)).toBe(474);
  });

  it("free cash limits the size when it is the tightest limit", async () => {
    // A $498 withdrawal leaves $2 cash without a trading loss (E0 + F - C - L = 0).
    const r = rig({ ledger: { cashCents: 200, externalFlowsCents: -49_800 } });
    await crossOnce(r, "A");
    expect(r.buys()[0]).toMatchObject({ qty: 2 }); // floor(200 / 81)
  });

  it("the plan is capped by eligible ask depth at or below 80", async () => {
    const r = rig();
    await crossOnce(r, "A", { no: [[20, 3], [15, 50]] }); // only 3 contracts offered at 80, the rest at 85
    expect(r.buys()[0]).toMatchObject({ qty: 3 });
  });

  it.each([
    ["absent YES depth", []],
    ["too little YES depth", [[79, 5]]],
    ["depth only below best bid - 2", [[79, 3], [76, 10]]],
  ])("skips on %s instead of resizing", async (_name, yes) => {
    const r = rig();
    await crossOnce(r, "A", { yes: yes as Array<[number, number]> });
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("SELL_DEPTH_INSUFFICIENT");
  });

  it("accepts depth spread across levels within two cents of the best bid", async () => {
    const r = rig();
    await crossOnce(r, "A", { yes: [[79, 3], [77, 3]] });
    expect(r.buys()[0]).toMatchObject({ qty: 6 });
  });

  it("a stale or missing book skips the entry", async () => {
    const r = rig();
    await r.send(r.trade("A", 79));
    await r.send(r.trade("A", 80));
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("BOOK_MISSING");

    const r2 = rig();
    await r2.send(r2.book("A", STD_YES, STD_NO));
    r2.clock.advance(2_001);
    await r2.send(r2.trade("A", 79));
    await r2.send(r2.trade("A", 80));
    expect(auditKinds(r2, "ENTRY_SKIPPED")[0]?.reason).toBe("BOOK_STALE");
  });

  it("deposits, sales and fee reconciliation never raise frozen D or the per-buy allocation", async () => {
    const r = rig({
      scripts: {
        "ord-A:B1": { fills: [{ qty: 6, priceCents: 80 }], outcome: { status: "TERMINAL" } },
        "ord-A:S2": { fills: [{ qty: 6, priceCents: 90, feeCents: 6 }], outcome: { status: "TERMINAL" } },
      },
    });
    await crossOnce(r, "A");
    await r.pump();
    await r.send({ type: "ALLOCATION", amountCents: 10_000, receivedAtMs: r.clock.now() });
    // Sell the position (with its fee) so cash rises from a sale too.
    r.engine.state.contracts.A!.position!.exitLatched = true;
    await r.send(r.book("A", [[92, 10]], [[8, 10]]));
    await r.pump();
    expect(r.engine.state.contracts.A!.position).toBeUndefined();
    expect(r.engine.state.ledger.cashCents).toBe(50_000 - 486 + 10_000 + 540 - 6);
    expect(r.engine.state.ledger.openingCashCents).toBe(50_000);
    expect(r.engine.perBuyBudgetCents()).toBe(500);

    r.clock.advance(60_000);
    await crossOnce(r, "B");
    expect(r.buys().at(-1)).toMatchObject({ ticker: "B", qty: 6 });
  });
});
