// T6: modes and loss halt.
import { describe, expect, it } from "vitest";
import type { Mode } from "../src/engine/types";
import { auditKinds, crossOnce, rig, seedPendingBuy, seedPosition, type Rig } from "./helpers";

const MODES: Mode[] = ["LIVE", "EXIT_ONLY", "OFF", "DEMO", "STOPPING"];
const op = (r: Rig, action: "PAUSE" | "STOP" | "RESUME") => r.send({ type: "OPERATOR", action, receivedAtMs: r.clock.now() });
const mark = (r: Rig, cents: number) => r.send({ type: "MARK", liquidationValueCents: cents, receivedAtMs: r.clock.now() });

/** A latched held position on H plus a pending buy on PB. */
function busy(mode: Mode) {
  const r = rig({ mode });
  seedPosition(r, "H", { qty: 5, costCents: 400, entryYesBids: [[79, 10]], latched: true });
  seedPendingBuy(r, "PB", { reservedCents: 81 });
  return r;
}

describe("T6 modes", () => {
  it.each([
    ["LIVE", "EXIT_ONLY", 1],
    ["EXIT_ONLY", "EXIT_ONLY", 0],
    ["OFF", "OFF", 0],
    ["DEMO", "DEMO", 0],
    ["STOPPING", "STOPPING", 0],
  ] as const)("PAUSE from %s ends in %s with %i cancel command(s)", async (from, to, cancels) => {
    const r = busy(from);
    const step = await op(r, "PAUSE");
    expect(r.engine.state.mode).toBe(to);
    expect(step.commands).toHaveLength(cancels);
    if (cancels) expect(step.commands[0]).toMatchObject({ kind: "CANCEL_ORDER", orderId: "ord-PB:seed" });
  });

  it("repeated PAUSE clicks in EXIT_ONLY are idempotent", async () => {
    const r = busy("LIVE");
    await op(r, "PAUSE");
    await op(r, "PAUSE");
    await op(r, "PAUSE");
    expect(r.engine.state.mode).toBe("EXIT_ONLY");
    expect(r.writes()).toEqual([expect.objectContaining({ kind: "CANCEL_ORDER" })]);
    expect(auditKinds(r, "PAUSE_NO_CHANGE")).toHaveLength(2);
  });

  it("PAUSE in DEMO cannot activate production management, and RESUME does not leave DEMO", async () => {
    const r = busy("DEMO");
    await op(r, "PAUSE");
    await op(r, "RESUME");
    expect(r.engine.state.mode).toBe("DEMO");
    expect(r.writes()).toHaveLength(0);
  });

  it.each(["OFF", "DEMO"] as const)("%s emits no production writes for entries, exits, pause or stop", async (mode) => {
    const r = busy(mode);
    await crossOnce(r, "A");
    await r.send(r.book("H", [[70, 10]], [[29, 10]]));
    await op(r, "PAUSE");
    await op(r, "STOP");
    expect(r.writes()).toEqual([]);
    expect(auditKinds(r, "EXIT_BLOCKED").at(-1)?.reason).toBe(`MODE_${mode}`);
  });

  it("STOPPING only cancels existing orders, never places a buy or sell", async () => {
    const r = busy("LIVE");
    seedPendingBuy(r, "UB", { reservedCents: 81 });
    r.engine.state.intents["UB:seed"]!.status = "UNKNOWN";
    await op(r, "STOP");
    expect(r.engine.state.mode).toBe("STOPPING");
    await crossOnce(r, "A");
    await r.send(r.book("H", [[70, 10]], [[29, 10]]));
    expect(r.writes()).toEqual([expect.objectContaining({ kind: "CANCEL_ORDER", orderId: "ord-PB:seed" })]);
    // The unknown order gets a read-only reconcile, not a write.
    expect(r.engine.trace.commands).toContainEqual(expect.objectContaining({ kind: "RECONCILE_ORDER", write: false, orderId: "ord-UB:seed" }));
  });

  it("EXIT_ONLY blocks buys but continues approved exits", async () => {
    const r = busy("EXIT_ONLY");
    await crossOnce(r, "A");
    await r.send(r.book("H", [[70, 10]], [[29, 10]]));
    expect(r.buys()).toHaveLength(0);
    expect(r.sells()).toEqual([expect.objectContaining({ ticker: "H", qty: 5 })]);
  });
});

describe("T6 loss halt (E0 = $500, F = $0, C = $400)", () => {
  function losing(mode: Mode = "LIVE") {
    const r = rig({ mode, ledger: { cashCents: 40_000 } });
    seedPosition(r, "H", { qty: 5, costCents: 400, entryYesBids: [[79, 10]], latched: true });
    seedPosition(r, "K", { qty: 5, costCents: 400, entryYesBids: [[79, 10]] });
    return r;
  }

  it("L = $75 gives a loss of exactly $25 (5% of E0) and halts", async () => {
    const r = losing();
    await mark(r, 7_500);
    expect(r.engine.dailyLossCents()).toBe(2_500);
    expect(r.engine.state.riskHalted).toBe(true);
    expect(r.engine.state.mode).toBe("EXIT_ONLY");
  });

  it("L = $76 gives a $24 loss and does not halt", async () => {
    const r = losing();
    await mark(r, 7_600);
    expect(r.engine.dailyLossCents()).toBe(2_400);
    expect(r.engine.state.riskHalted).toBe(false);
    expect(r.engine.state.mode).toBe("LIVE");
  });

  it("a halt blocks buys, keeps latched exits, and does not sell untriggered positions", async () => {
    const r = losing();
    seedPendingBuy(r, "PB", { reservedCents: 81 });
    await mark(r, 7_500);
    expect(r.writes()).toEqual([expect.objectContaining({ kind: "CANCEL_ORDER", orderId: "ord-PB:seed" })]);

    await crossOnce(r, "A");
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.detail?.allReasons).toContain("RISK_HALTED");

    await r.send(r.book("K", [[79, 10]], [[20, 10]])); // K at equality: untriggered
    await r.send(r.book("H", [[75, 10]], [[24, 10]])); // H already latched
    expect(r.sells()).toEqual([expect.objectContaining({ ticker: "H", qty: 5, limitPriceCents: 73 })]);
    expect(r.engine.state.contracts.K!.position!.qty).toBe(5);
  });

  it("the halt survives save/load, RESUME, price recovery and a deposit", async () => {
    const r = losing();
    await mark(r, 7_500);
    r.restart();
    expect(r.engine.state.riskHalted).toBe(true);
    await op(r, "RESUME");
    await mark(r, 40_000);
    await r.send({ type: "ALLOCATION", amountCents: 100_000, receivedAtMs: r.clock.now() });
    expect(r.engine.state.riskHalted).toBe(true);
    expect(r.engine.state.mode).toBe("EXIT_ONLY");
    expect(r.engine.entryBlockReasons()).toContain("RISK_HALTED");
  });

  it.each(["OFF", "DEMO", "STOPPING"] as const)("a halt in %s does not grant any write permission", async (mode) => {
    const r = losing(mode);
    await mark(r, 7_500);
    expect(r.engine.state.riskHalted).toBe(true);
    expect(r.engine.state.mode).toBe(mode);
    await r.send(r.book("H", [[70, 10]], [[29, 10]]));
    expect(r.writes()).toEqual([]);
  });

  it("a $100 external allocation with the matching cash increase does not hide the loss", async () => {
    const r = losing();
    await r.send({ type: "ALLOCATION", amountCents: 10_000, receivedAtMs: r.clock.now() });
    expect(r.engine.state.ledger.cashCents).toBe(50_000);
    expect(r.engine.state.ledger.openingCashCents).toBe(50_000);
    await mark(r, 7_500);
    // 500 + 100 - 500 - 75 = 25
    expect(r.engine.dailyLossCents()).toBe(2_500);
    expect(r.engine.state.riskHalted).toBe(true);
  });
});
