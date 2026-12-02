// @vitest-environment jsdom
// The panel renders a replay-exported snapshot and has no controls.
import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusPanel } from "../panel/src/StatusPanel";
import { runReplay, type Fixture } from "../src/replay/runner";

afterEach(cleanup);

const fixture = JSON.parse(readFileSync("fixtures/replay-session.json", "utf8")) as Fixture;

describe("React status panel", () => {
  it("shows mode, block reasons, cash, buys out of 100, held quantity, stop reference and exit state", async () => {
    const { panel } = await runReplay(fixture);
    render(<StatusPanel snapshot={panel} />);

    expect(screen.getByTestId("mode").textContent).toBe("EXIT-ONLY");
    expect(screen.getByTestId("entry-state").textContent).toBe("Entries blocked");
    expect(screen.getByText("MODE_EXIT_ONLY")).toBeTruthy();
    expect(screen.getByTestId("cash").textContent).toBe("$498.30");
    expect(screen.getByTestId("reserved").textContent).toBe("$0.00");
    expect(screen.getByTestId("buys").textContent).toBe("1 / 100");
    expect(screen.getByText("SIM-G1-HOME")).toBeTruthy();
    expect(screen.getByText("$1.58 for 2 (79¢ each)")).toBeTruthy();
    expect(screen.getByText(/Sell status unknown/)).toBeTruthy();
    expect(screen.getByText(/Simulation only/)).toBeTruthy();
  });

  it("has no buttons or inputs", async () => {
    const { panel } = await runReplay(fixture);
    const { container } = render(<StatusPanel snapshot={panel} />);
    expect(container.querySelectorAll("button, input, select, form")).toHaveLength(0);
  });

  it("shows when entries are allowed and nothing is held", async () => {
    const { panel } = await runReplay({ name: "empty", startIso: fixture.startIso, steps: [] });
    render(<StatusPanel snapshot={panel} />);
    expect(screen.getByTestId("entry-state").textContent).toBe("Entries allowed");
    expect(screen.getByText("No held positions or open orders.")).toBeTruthy();
  });
});
