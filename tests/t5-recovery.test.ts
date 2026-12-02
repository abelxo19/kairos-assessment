// T5: unknown outcomes and restart.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScriptedExchange } from "../src/adapter/scriptedExchange";
import { Engine } from "../src/engine/engine";
import { JsonFileStore, ManualClock } from "../src/engine/infra";
import type { FillEvent } from "../src/engine/types";
import { T0, auditKinds, crossOnce, rig } from "./helpers";

describe("T5 unknown outcomes and restart", () => {
  it("keeps every obligation of an UNKNOWN buy across a restart and never resends it", async () => {
    const r = rig({ scripts: { "ord-A:B1": { outcome: { status: "UNKNOWN" } } } });
    await crossOnce(r, "A");
    await r.pump();
    expect(r.engine.state.intents["A:B1"]?.status).toBe("UNKNOWN");

    const engine = r.restart();
    expect(engine.state.awaitingResume).toBe(true);
    expect(engine.state.intents["A:B1"]).toMatchObject({ status: "UNKNOWN", reservedCents: 486, holdsEntrySlot: true });
    expect(engine.reservedCents()).toBe(486);
    expect(engine.freeCashCents()).toBe(50_000 - 486);
    expect(engine.exposureCents()).toBe(486);
    expect(engine.pendingEntrySlots()).toBe(1);
    expect(r.adapter.submits()).toHaveLength(1);

    // No re-entry in that contract, even after RESUME and a fresh signal.
    await r.send({ type: "OPERATOR", action: "RESUME", receivedAtMs: r.clock.now() });
    r.clock.advance(120_000);
    await crossOnce(r, "A");
    expect(r.adapter.submits()).toHaveLength(1);
    expect(auditKinds(r, "ARM_IGNORED").at(-1)?.reason).toBe("ORDER_UNRESOLVED");
  });

  it("reconciles a partial fill plus terminal remainder exactly once, even when the fill is replayed", async () => {
    const r = rig({ scripts: { "ord-A:B1": { outcome: { status: "UNKNOWN" } } } });
    await crossOnce(r, "A");
    await r.pump();
    r.restart();

    const now = r.clock.now();
    const fill: FillEvent = { type: "FILL", fillId: "venue-1", orderId: "ord-A:B1", side: "BUY", qty: 2, priceCents: 80, feeCents: 2, executedAtMs: now, receivedAtMs: now };
    await r.send(fill);
    await r.send({ type: "ORDER_OUTCOME", orderId: "ord-A:B1", status: "TERMINAL", filledQty: 2, receivedAtMs: now });
    await r.send(fill); // replayed report
    await r.send({ type: "ORDER_OUTCOME", orderId: "ord-A:B1", status: "TERMINAL", filledQty: 2, receivedAtMs: now });

    const s = r.engine.state;
    expect(s.contracts.A!.position).toMatchObject({ qty: 2, costCents: 160, feeCents: 2 });
    expect(s.ledger.filledBuysToday).toBe(1);
    expect(s.ledger.cashCents).toBe(50_000 - 162);
    expect(r.engine.reservedCents()).toBe(0);
    expect(auditKinds(r, "RESERVATION_RELEASED")).toEqual([expect.objectContaining({ detail: { releasedCents: 4 * 81 } })]);
    expect(auditKinds(r, "FILL_DUPLICATE")).toHaveLength(1);
    expect(auditKinds(r, "OUTCOME_DUPLICATE")).toHaveLength(1);
  });

  it("a terminal report that runs ahead of its fill keeps the allowance until the fill arrives", async () => {
    const r = rig({ scripts: { "ord-A:B1": { outcome: undefined } } });
    await crossOnce(r, "A");
    const now = r.clock.now();
    await r.send({ type: "ORDER_OUTCOME", orderId: "ord-A:B1", status: "TERMINAL", filledQty: 2, receivedAtMs: now });
    expect(r.engine.reservedCents()).toBe(2 * 81);
    expect(r.engine.pendingEntrySlots()).toBe(1);
    await r.send({ type: "FILL", fillId: "late", orderId: "ord-A:B1", side: "BUY", qty: 2, priceCents: 79, feeCents: 2, executedAtMs: now, receivedAtMs: now + 500 });
    expect(r.engine.reservedCents()).toBe(0);
    expect(r.engine.pendingEntrySlots()).toBe(0);
    expect(r.engine.state.ledger.filledBuysToday).toBe(1);
  });

  it("recovery does not silently resume new entries", async () => {
    const r = rig();
    await r.send({ type: "MARK", liquidationValueCents: 0, receivedAtMs: r.clock.now() });
    r.restart();
    await crossOnce(r, "B");
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("AWAITING_RESUME");

    await r.send({ type: "OPERATOR", action: "RESUME", receivedAtMs: r.clock.now() });
    await crossOnce(r, "C");
    expect(r.buys()).toHaveLength(1);
  });

  it("a submit that errors is UNKNOWN, keeps its reservation and is not retried", async () => {
    const r = rig({ scripts: { "ord-A:B1": { submit: "error" } } });
    await crossOnce(r, "A");
    expect(r.engine.state.intents["A:B1"]).toMatchObject({ status: "UNKNOWN", reservedCents: 486 });
    await r.send(r.book("A", [[79, 10]], [[20, 10]]));
    expect(r.adapter.submits()).toHaveLength(1);
  });

  it("an UNKNOWN exit blocks duplicate sells across a restart until it is reconciled", async () => {
    const r = rig({
      scripts: {
        "ord-A:B1": { fills: [{ qty: 6, priceCents: 80 }], outcome: { status: "TERMINAL" } },
        "ord-A:S2": { outcome: { status: "UNKNOWN" } },
      },
    });
    await crossOnce(r, "A");
    await r.pump();
    await r.send(r.book("A", [[78, 10]], [[21, 10]]));
    await r.pump();
    expect(r.engine.state.intents["A:S2"]?.status).toBe("UNKNOWN");

    r.restart();
    r.clock.advance(5_000);
    await r.send(r.book("A", [[70, 10]], [[29, 10]]));
    expect(r.sells()).toHaveLength(0);
    expect(auditKinds(r, "EXIT_BLOCKED").at(-1)?.reason).toBe("SELL_UNKNOWN");

    await r.send({ type: "ORDER_OUTCOME", orderId: "ord-A:S2", status: "TERMINAL", filledQty: 0, receivedAtMs: r.clock.now() });
    r.clock.advance(2_000);
    await r.send(r.book("A", [[70, 10]], [[29, 10]]));
    expect(r.sells()).toEqual([expect.objectContaining({ qty: 6, limitPriceCents: 68 })]);
  });

  it("round-trips through the JSON file store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kairos-"));
    const store = new JsonFileStore(join(dir, "state.json"));
    const clock = new ManualClock(T0);
    const adapter = new ScriptedExchange(clock, { "ord-A:B1": { outcome: { status: "UNKNOWN" } } });
    const first = Engine.create({ clock, adapter, store });
    await first.process({ type: "BOOK", id: "b1", ticker: "A", seq: 1, executedAtMs: T0, receivedAtMs: T0, yesBids: [[79, 10]], noBids: [[20, 10]] });
    await first.process({ type: "TRADE", id: "t1", ticker: "A", gameId: "G", seq: 1, executedAtMs: T0, receivedAtMs: T0, priceCents: 79 });
    await first.process({ type: "TRADE", id: "t2", ticker: "A", gameId: "G", seq: 2, executedAtMs: T0, receivedAtMs: T0, priceCents: 80 });

    const onDisk = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(onDisk.intents["A:B1"].reservedCents).toBe(486);
    const second = Engine.fromSnapshot(store.load(), { clock, adapter, store });
    expect(second.state.intents["A:B1"]?.entryBook?.yesBids).toEqual([[79, 10]]);
    expect(second.state.seenEventIds).toEqual(["b1", "t1", "t2"]);
    expect(adapter.submits()).toHaveLength(1);
  });

  it("writes the intent to the store before the order leaves", async () => {
    const r = rig();
    let savedBeforeSubmit = "";
    r.adapter.beforeSubmitAck = async () => {
      savedBeforeSubmit = r.store.saved ?? "";
    };
    await crossOnce(r, "A");
    expect(JSON.parse(savedBeforeSubmit).intents["A:B1"].status).toBe("PENDING");
  });
});
