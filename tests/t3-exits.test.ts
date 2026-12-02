// T3: fixed, latched exits.
import { describe, expect, it } from "vitest";
import type { OrderScript } from "../src/adapter/scriptedExchange";
import { grossProceeds } from "../src/engine/book";
import { auditKinds, crossOnce, rig } from "./helpers";

const BUY6: OrderScript = { fills: [{ qty: 6, priceCents: 80 }], outcome: { status: "TERMINAL", filledQty: 6 } };

/** A rig holding 6 contracts bought at 80 with B_entry = 79 (6 x 79 = 474 cents). */
async function holding(scripts: Record<string, OrderScript> = {}) {
  const r = rig({ scripts: { "ord-A:B1": BUY6, ...scripts } });
  await crossOnce(r, "A");
  await r.pump();
  r.clock.advance(1_000);
  return r;
}

const pos = (r: Awaited<ReturnType<typeof holding>>) => r.engine.state.contracts.A!.position!;

describe("T3 fixed latched exits", () => {
  it("equality at 79 does not exit (B_entry is not the 80 purchase price); a fresh 78 bid does", async () => {
    const r = await holding();
    await r.send(r.book("A", [[79, 10]], [[20, 10]]));
    expect(pos(r).exitLatched).toBe(false);
    expect(r.sells()).toHaveLength(0);

    const step = await r.send(r.book("A", [[78, 10]], [[21, 10]]));
    expect(pos(r).exitLatched).toBe(true);
    expect(step.commands).toEqual([expect.objectContaining({ side: "SELL", tif: "IOC", qty: 6, limitPriceCents: 76 })]);
  });

  it("stays latched through a partial sale and an 85 rebound, then prices the retry from the fresh bid after 2s", async () => {
    const r = await holding({ "ord-A:S2": { fills: [{ qty: 2, priceCents: 78 }], outcome: { status: "TERMINAL", filledQty: 2 } } });
    await r.send(r.book("A", [[78, 10]], [[21, 10]]));
    await r.pump();
    expect(pos(r)).toMatchObject({ qty: 4, exitLatched: true });
    const terminalAt = pos(r).lastSellTerminalAtMs!;

    r.clock.set(terminalAt + 1_999);
    await r.send(r.book("A", [[85, 10]], [[14, 10]]));
    expect(r.sells()).toHaveLength(1);
    expect(auditKinds(r, "EXIT_BLOCKED").at(-1)?.reason).toBe("RETRY_GAP");
    expect(pos(r).exitLatched).toBe(true);

    r.clock.set(terminalAt + 2_000);
    const step = await r.send(r.book("A", [[85, 10]], [[14, 10]]));
    // Floor is 85 - 2 = 83 from the fresh book, not entry minus 2.
    expect(step.commands).toEqual([expect.objectContaining({ side: "SELL", qty: 4, limitPriceCents: 83 })]);
  });

  it("a 75 best bid triggers and sells with a 73 floor", async () => {
    const r = await holding();
    const step = await r.send(r.book("A", [[75, 10]], [[24, 10]]));
    expect(step.commands[0]).toMatchObject({ side: "SELL", limitPriceCents: 73, qty: 6 });
  });

  it("unfillable quantity in a fresh book counts as zero proceeds", async () => {
    const r = await holding();
    // 3 x 80 = 240 < 474, even though the best bid is above 79.
    await r.send(r.book("A", [[80, 3]], [[19, 10]]));
    expect(pos(r).exitLatched).toBe(true);
    expect(r.sells()[0]).toMatchObject({ qty: 6, limitPriceCents: 78 });
  });

  it("no bids latches but blocks the sell instead of pretending it sold", async () => {
    const r = await holding();
    const step = await r.send(r.book("A", [], [[30, 10]]));
    expect(pos(r)).toMatchObject({ qty: 6, exitLatched: true });
    expect(step.commands).toHaveLength(0);
    expect(auditKinds(r, "EXIT_BLOCKED").at(-1)?.reason).toBe("NO_BIDS");

    const later = await r.send(r.book("A", [[70, 10]], [[29, 10]]));
    expect(later.commands[0]).toMatchObject({ side: "SELL", limitPriceCents: 68 });
  });

  it("a stale book is not a zero mark: no latch and no sell", async () => {
    const r = await holding();
    await r.send(r.book("A", [[50, 10]], [[49, 10]], { ageMs: 2_001 }));
    expect(pos(r).exitLatched).toBe(false);
    expect(r.sells()).toHaveLength(0);
    expect(auditKinds(r, "EVENT_REJECTED").at(-1)?.reason).toBe("STALE");
  });

  it("never oversells: one sell at a time, sized to owned quantity, and excess fills are refused", async () => {
    const r = await holding({ "ord-A:S2": { outcome: undefined } });
    await r.send(r.book("A", [[78, 10]], [[21, 10]]));
    await r.send(r.book("A", [[77, 10]], [[22, 10]]));
    expect(r.sells()).toHaveLength(1);
    expect(auditKinds(r, "EXIT_BLOCKED").at(-1)?.reason).toBe("SELL_PENDING");

    await r.send({ type: "FILL", fillId: "x1", orderId: "ord-A:S2", side: "SELL", qty: 7, priceCents: 78, feeCents: 7, executedAtMs: r.clock.now(), receivedAtMs: r.clock.now() });
    expect(pos(r).qty).toBe(6);
    expect(r.engine.state.intents["A:S2"]?.status).toBe("UNKNOWN");
    expect(auditKinds(r, "FILL_REJECTED")[0]?.reason).toBe("FILL_EXCEEDS_ORDER");
  });

  it("keeps the latch and the original reference across save/load", async () => {
    const r = await holding({ "ord-A:S2": { outcome: { status: "TERMINAL", filledQty: 0 } } });
    const refBefore = grossProceeds(pos(r).entryBook.yesBids, 6);
    await r.send(r.book("A", [[78, 10]], [[21, 10]]));
    await r.pump();
    expect(pos(r).exitLatched).toBe(true);

    r.restart();
    expect(pos(r).exitLatched).toBe(true);
    expect(grossProceeds(pos(r).entryBook.yesBids, 6)).toBe(refBefore);
    expect(refBefore).toBe(474);

    r.clock.advance(2_000);
    // Rebound after restart: still latched, and exits do not wait for RESUME.
    const step = await r.send(r.book("A", [[85, 10]], [[14, 10]]));
    expect(step.commands[0]).toMatchObject({ side: "SELL", qty: 6, limitPriceCents: 83 });
  });
});
