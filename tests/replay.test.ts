// The replay runner is deterministic, survives a restart, and the committed
// export matches what the fixture produces today.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runReplay, type Fixture } from "../src/replay/runner";

const fixture = JSON.parse(readFileSync("fixtures/replay-session.json", "utf8")) as Fixture;

describe("replay runner", () => {
  it("produces the same state and trace on every run", async () => {
    const a = await runReplay(fixture);
    const b = await runReplay(fixture);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("matches the committed export and panel snapshot", async () => {
    const result = await runReplay(fixture);
    const committed = JSON.parse(readFileSync("exports/replay-session.export.json", "utf8"));
    expect(JSON.parse(JSON.stringify(result))).toEqual(committed);
    const snapshot = JSON.parse(readFileSync("panel/public/snapshot.json", "utf8"));
    expect(snapshot).toEqual(JSON.parse(JSON.stringify(result.panel)));
  });

  it("records clear skip and block reasons for the scripted session", async () => {
    const { trace, restarts, finalState } = await runReplay(fixture);
    const reasons = trace.audit.filter((a) => a.reason).map((a) => `${a.kind}:${a.reason}`);
    expect(restarts).toBe(1);
    expect(reasons).toEqual(
      expect.arrayContaining([
        "CROSS_IGNORED:STARTUP_HIGH",
        "EVENT_REJECTED:DUPLICATE_ID",
        "EVENT_REJECTED:STALE",
        "EVENT_REJECTED:FUTURE_TIMESTAMP",
        "EVENT_REJECTED:OUT_OF_ORDER",
        "ENTRY_SKIPPED:ASK_ABOVE_CAP",
        "ARM_IGNORED:COOLDOWN",
        "EXIT_BLOCKED:RETRY_GAP",
        "EXIT_BLOCKED:SELL_UNKNOWN",
        "ORDER_UNKNOWN:SUBMIT_ERROR",
        "ENTRY_SKIPPED:AWAITING_RESUME",
      ]),
    );
    // Only simulated commands, and only the ones the modes allowed.
    expect(trace.commands.map((c) => c.kind)).toEqual(["PLACE_ORDER", "PLACE_ORDER", "PLACE_ORDER", "PLACE_ORDER", "RECONCILE_ORDER"]);
    expect(finalState.ledger.filledBuysToday).toBe(1);
  });
});
