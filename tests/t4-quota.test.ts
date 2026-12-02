// T4: quota, exposure and concurrent requests.
import { describe, expect, it } from "vitest";
import { STD_NO, STD_YES, auditKinds, crossOnce, rig, seedPendingBuy, seedPosition, type Rig } from "./helpers";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function armed(r: Rig, ...tickers: string[]) {
  for (const t of tickers) {
    await r.send(r.book(t, STD_YES, STD_NO));
    await r.send(r.trade(t, 79));
  }
}

describe("T4 quota and concurrency", () => {
  it("with 99 filled buys, two concurrent crossings reserve and dispatch at most once", async () => {
    const r = rig({
      ledger: { filledBuysToday: 99 },
      scripts: { "ord-A:B1": { fills: [{ qty: 2, priceCents: 80 }, { qty: 4, priceCents: 80 }], outcome: { status: "TERMINAL", filledQty: 6 } } },
    });
    await armed(r, "A", "B");

    // Hold the first submit open so the second request arrives mid-dispatch.
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    r.adapter.beforeSubmitAck = () => gate;
    const first = r.send(r.trade("A", 80));
    const second = r.send(r.trade("B", 80));
    await tick();
    expect(r.adapter.submits()).toHaveLength(1);
    expect(r.engine.pendingEntrySlots()).toBe(1);
    expect(auditKinds(r, "ENTRY_SKIPPED")).toHaveLength(0); // B has not been evaluated yet

    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.commands).toHaveLength(1);
    expect(b.commands).toHaveLength(0);
    expect(b.audit.find((x) => x.kind === "ENTRY_SKIPPED")?.reason).toBe("DAILY_BUY_QUOTA_REACHED");
    expect(r.engine.reservedCents()).toBe(486);

    // First partial fill turns the reserved slot into the 100th count; the second fill adds none.
    const [f1, f2, outcome] = r.adapter.drain();
    await r.send(f1!);
    expect(r.engine.state.ledger.filledBuysToday).toBe(100);
    expect(r.engine.pendingEntrySlots()).toBe(0);
    expect(r.engine.reservedCents()).toBe(486 - 2 * 81);
    await r.send(f2!);
    await r.send(outcome!);
    expect(r.engine.state.ledger.filledBuysToday).toBe(100);
    expect(r.engine.state.contracts.A!.position!.qty).toBe(6);
    expect(r.engine.reservedCents()).toBe(0);
  });

  it("a confirmed whole-order zero fill releases its unused slot", async () => {
    const r = rig({ ledger: { filledBuysToday: 99 }, scripts: { "ord-A:B1": { outcome: undefined } } });
    await crossOnce(r, "A");
    await crossOnce(r, "B");
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("DAILY_BUY_QUOTA_REACHED");

    await r.send({ type: "ORDER_OUTCOME", orderId: "ord-A:B1", status: "TERMINAL", filledQty: 0, receivedAtMs: r.clock.now() });
    expect(r.engine.pendingEntrySlots()).toBe(0);
    expect(r.engine.reservedCents()).toBe(0);
    expect(r.engine.state.ledger.filledBuysToday).toBe(99);
    await crossOnce(r, "C");
    expect(r.buys().map((c) => c.kind === "PLACE_ORDER" && c.ticker)).toEqual(["A", "C"]);
  });

  it("at 100 filled buys new entries are blocked but a protective exit still works", async () => {
    const r = rig({ ledger: { filledBuysToday: 100 } });
    seedPosition(r, "H", { qty: 5, costCents: 400, entryYesBids: [[79, 10]] });
    await crossOnce(r, "A");
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("DAILY_BUY_QUOTA_REACHED");
    const step = await r.send(r.book("H", [[70, 10]], [[29, 10]]));
    expect(step.commands[0]).toMatchObject({ ticker: "H", side: "SELL", qty: 5, limitPriceCents: 68 });
    // Sales never refund the daily count.
    await r.send({ type: "FILL", fillId: "h1", orderId: "ord-H:S1", side: "SELL", qty: 5, priceCents: 70, feeCents: 5, executedAtMs: r.clock.now(), receivedAtMs: r.clock.now() });
    expect(r.engine.state.ledger.filledBuysToday).toBe(100);
  });

  describe("per-game cap (2% of E0 = 1000 cents) across two tickers of one game", () => {
    for (const via of ["position", "pending reservation"] as const) {
      const seed = (r: Rig, cents: number) =>
        via === "position"
          ? seedPosition(r, "G-X", { gameId: "G", qty: 1, costCents: cents - 1, feeCents: 1 })
          : seedPendingBuy(r, "G-X", { gameId: "G", reservedCents: cents });

      it(`${via}: 919 + 81 = 1000 exactly is allowed`, async () => {
        const r = rig();
        seed(r, 919);
        await crossOnce(r, "G-Y", { gameId: "G" });
        expect(r.buys()[0]).toMatchObject({ ticker: "G-Y", qty: 1 });
        expect(r.engine.exposureCents("G")).toBe(1_000);
      });

      it(`${via}: 920 + 81 = 1001 is one cent over and skips`, async () => {
        const r = rig();
        seed(r, 920);
        await crossOnce(r, "G-Y", { gameId: "G" });
        expect(r.buys()).toHaveLength(0);
        expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("INSUFFICIENT_GAME_EXPOSURE");
      });
    }
  });

  describe("total cap (20% of E0 = 10000 cents)", () => {
    const seedTotal = (r: Rig, cents: number) => {
      seedPosition(r, "P1", { gameId: "OTHER-1", qty: 1, costCents: 9_000 - 1, feeCents: 1 });
      seedPendingBuy(r, "P2", { gameId: "OTHER-2", reservedCents: cents - 9_000 });
    };

    it("9919 + 81 = 10000 exactly is allowed", async () => {
      const r = rig();
      seedTotal(r, 9_919);
      await crossOnce(r, "NEW");
      expect(r.buys()[0]).toMatchObject({ qty: 1 });
      expect(r.engine.exposureCents()).toBe(10_000);
    });

    it("9920 + 81 is one cent over and skips", async () => {
      const r = rig();
      seedTotal(r, 9_920);
      await crossOnce(r, "NEW");
      expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("INSUFFICIENT_TOTAL_EXPOSURE");
    });
  });

  it("the 20 contract slots are a hard limit", async () => {
    const r = rig();
    for (let i = 0; i < 19; i++) seedPosition(r, `S${i}`, { qty: 1, costCents: 1, feeCents: 0 });
    await crossOnce(r, "A");
    expect(r.buys()).toHaveLength(1);
    await crossOnce(r, "B");
    expect(r.buys()).toHaveLength(1);
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("CONTRACT_SLOTS_FULL");
  });

  it("one intent or position per contract: never top up", async () => {
    const r = rig({ scripts: { "ord-A:B1": { fills: [{ qty: 3, priceCents: 80 }], outcome: { status: "TERMINAL", filledQty: 3 } } } });
    await crossOnce(r, "A");
    await r.pump();
    expect(r.engine.state.contracts.A!.position!.qty).toBe(3);
    r.clock.advance(120_000);
    await crossOnce(r, "A");
    expect(r.buys()).toHaveLength(1);
    expect(auditKinds(r, "ARM_IGNORED").at(-1)?.reason).toBe("POSITION_HELD");
  });
});
