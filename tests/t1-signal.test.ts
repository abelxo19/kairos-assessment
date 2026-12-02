// T1: signal lifecycle and consumed skips.
import { describe, expect, it } from "vitest";
import { STD_NO, STD_YES, auditKinds, crossOnce, rig } from "./helpers";

describe("T1 signal lifecycle", () => {
  it("79 then 80 produces exactly one IOC buy capped at 80 when guards pass", async () => {
    const r = rig();
    const step = await crossOnce(r, "A");
    expect(step.commands).toEqual([
      expect.objectContaining({ kind: "PLACE_ORDER", side: "BUY", tif: "IOC", limitPriceCents: 80, qty: 6, ticker: "A" }),
    ]);
    // Higher prints after the crossing do not add a second buy.
    await r.send(r.trade("A", 81));
    await r.send(r.trade("A", 82));
    expect(r.buys()).toHaveLength(1);
    expect(r.adapter.submits()).toHaveLength(1);
  });

  it("an already-high startup quote cannot trigger an entry", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 85));
    await r.send(r.trade("A", 80));
    await r.send(r.trade("A", 86));
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "CROSS_IGNORED")[0]?.reason).toBe("STARTUP_HIGH");
  });

  it("a crossing after the 60s arm window does nothing", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 79));
    r.clock.advance(60_001);
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 80));
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "CROSS_IGNORED").map((a) => a.reason)).toContain("ARM_EXPIRED");
  });

  it("a crossing exactly at arm expiry is valid", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 79));
    r.clock.advance(60_000);
    await r.send(r.book("A", STD_YES, STD_NO));
    const step = await r.send(r.trade("A", 80));
    expect(step.commands).toHaveLength(1);
  });

  it("a newer low renews the arm", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 79));
    r.clock.advance(50_000);
    await r.send(r.trade("A", 78));
    r.clock.advance(50_000); // 100s after the first low, 50s after the renewal
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 80));
    expect(r.buys()).toHaveLength(1);
    expect(auditKinds(r, "ARM_RENEWED")).toHaveLength(1);
  });

  it("duplicate, replayed and out-of-order trades cannot trigger", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    const low = r.trade("A", 79);
    await r.send(low);
    r.clock.advance(100);
    const cross = r.trade("A", 80);
    await r.send(cross);
    expect(r.buys()).toHaveLength(1);

    // Replay the same two events, then an older sequence number with a new id.
    await r.send(low);
    await r.send(cross);
    await r.send(r.trade("A", 80, { seq: 1, id: "late" }));
    expect(r.buys()).toHaveLength(1);
    expect(auditKinds(r, "EVENT_REJECTED").map((a) => a.reason)).toEqual(["DUPLICATE_ID", "DUPLICATE_ID", "OUT_OF_ORDER"]);
  });

  it("a duplicate crossing on a fresh engine is rejected by id before it can cross twice", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 79));
    const cross = r.trade("A", 80);
    await Promise.all([r.send(cross), r.send(cross)]);
    expect(r.buys()).toHaveLength(1);
  });

  it("stale lows, stale crossings and future timestamps are ignored", async () => {
    const r = rig();
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 79, { ageMs: 2_001 })); // stale low does not arm
    await r.send(r.trade("A", 80));
    expect(r.buys()).toHaveLength(0);

    await r.send(r.trade("A", 79));
    await r.send(r.trade("A", 80, { ageMs: 2_001 })); // stale crossing
    await r.send(r.trade("A", 80, { ageMs: -1 })); // executed in the future
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "EVENT_REJECTED").map((a) => a.reason)).toEqual(["STALE", "STALE", "FUTURE_TIMESTAMP"]);

    // A trade exactly 2000 ms old is still fresh and crosses from the fresh 79.
    r.clock.advance(3_000);
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 80, { ageMs: 2_000 }));
    expect(r.buys()).toHaveLength(1);
  });

  it("an 81 ask at the crossing skips, and an 80 ask afterwards does not revive it", async () => {
    const r = rig();
    const step = await crossOnce(r, "A", { no: [[19, 10]] });
    expect(step.commands).toHaveLength(0);
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("ASK_ABOVE_CAP");

    await r.send(r.book("A", STD_YES, STD_NO)); // ask now 80
    await r.send(r.trade("A", 81));
    await r.send(r.trade("A", 79)); // cheaper quote inside cooldown does not re-arm
    await r.send(r.trade("A", 80));
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "ARM_IGNORED")[0]?.reason).toBe("COOLDOWN");
  });

  it("after the cooldown a new 79 and a new crossing can qualify", async () => {
    const r = rig();
    await crossOnce(r, "A", { no: [[19, 10]] }); // skipped, cooldown starts at the crossing
    r.clock.advance(60_000);
    await r.send(r.book("A", STD_YES, STD_NO));
    await r.send(r.trade("A", 80)); // no new low yet
    expect(r.buys()).toHaveLength(0);
    await r.send(r.trade("A", 79));
    await r.send(r.trade("A", 80));
    expect(r.buys()).toHaveLength(1);
  });

  it("a zero fill or a rejection consumes the signal and starts a cooldown", async () => {
    for (const script of [{ submit: "reject" as const }, { fills: [], outcome: { status: "TERMINAL" as const, filledQty: 0 } }]) {
      const r = rig({ scripts: { "ord-A:B1": script } });
      await crossOnce(r, "A");
      await r.pump();
      expect(r.engine.state.intents["A:B1"]?.status).toBe("TERMINAL");
      expect(r.engine.reservedCents()).toBe(0);
      await r.send(r.book("A", STD_YES, [[22, 10]])); // cheaper ask
      await r.send(r.trade("A", 79));
      await r.send(r.trade("A", 80));
      expect(r.buys()).toHaveLength(1);
      expect(auditKinds(r, "ENTRY_UNSUCCESSFUL")).toHaveLength(1);
    }
  });
});
