// Rollover itself is not implemented. Crossing UTC midnight without a new
// opening baseline must block entries while exits keep working.
import { describe, expect, it } from "vitest";
import { auditKinds, crossOnce, rig, seedPosition } from "./helpers";

describe("missing midnight baseline", () => {
  it("blocks new entries after UTC midnight but still allows a protective exit", async () => {
    const r = rig({ at: Date.UTC(2026, 2, 14, 23, 59, 59) });
    seedPosition(r, "H", { qty: 5, costCents: 400, entryYesBids: [[79, 10]] });
    r.clock.set(Date.UTC(2026, 2, 15, 0, 0, 1));
    await crossOnce(r, "A");
    expect(r.buys()).toHaveLength(0);
    expect(auditKinds(r, "ENTRY_SKIPPED")[0]?.reason).toBe("DAY_BASELINE_MISSING");

    const step = await r.send(r.book("H", [[70, 10]], [[29, 10]]));
    expect(step.commands[0]).toMatchObject({ side: "SELL", ticker: "H" });
  });
});
