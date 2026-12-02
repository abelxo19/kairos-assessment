// @vitest-environment jsdom
// The panel shows replay-exported snapshots and steps through a replay
// timeline. Its buttons only move between recorded snapshots.
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReplayViewer, type Timeline } from "../panel/src/ReplayViewer";
import { StatusPanel } from "../panel/src/StatusPanel";
import { describeAudit } from "../panel/src/describe";
import { runReplay, type Fixture } from "../src/replay/runner";

afterEach(cleanup);

const load = (name: string) => JSON.parse(readFileSync(`fixtures/${name}.json`, "utf8")) as Fixture;
const session = load("replay-session");

async function timelineOf(fixture: Fixture): Promise<Timeline> {
  const { timeline } = await runReplay(fixture);
  return { name: fixture.name, title: fixture.title ?? fixture.name, description: "", steps: timeline };
}

describe("status panel", () => {
  it("shows mode, block reasons, cash, reservations, buys out of 100, held quantity, stop reference and exit state", async () => {
    const { panel } = await runReplay(session);
    render(<StatusPanel snapshot={panel} />);

    expect(screen.getByTestId("mode").textContent).toBe("EXIT-ONLY");
    expect(screen.getByTestId("entry-state").textContent).toBe("Blocked");
    expect(screen.getByText("MODE_EXIT_ONLY")).toBeTruthy();
    expect(screen.getByTestId("cash").textContent).toBe("$498.30");
    expect(screen.getByTestId("reserved").textContent).toBe("$0.00");
    expect(screen.getByTestId("buys").textContent).toBe("1 / 100");
    expect(screen.getByTestId("held-SIM-G1-HOME").textContent).toBe("2");
    expect(screen.getByText("$1.58 for 2 (79¢ each)")).toBeTruthy();
    expect(screen.getByText(/Exit sell UNKNOWN/)).toBeTruthy();
  });

  it("has no buttons or inputs of its own", async () => {
    const { panel } = await runReplay(session);
    const { container } = render(<StatusPanel snapshot={panel} />);
    expect(container.querySelectorAll("button, input, select, form")).toHaveLength(0);
  });

  it("shows a risk halt", async () => {
    const { panel } = await runReplay(load("loss-halt"));
    render(<StatusPanel snapshot={panel} />);
    expect(screen.getByText("RISK_HALTED")).toBeTruthy();
    expect(screen.getByText(/RISK HALTED\. Buys blocked/)).toBeTruthy();
  });

  it("marks values that changed since the previous snapshot", async () => {
    const t = await timelineOf(session);
    const admitted = t.steps.findIndex((s) => s.audit.some((a) => a.kind === "ENTRY_ADMITTED"));
    render(<StatusPanel snapshot={t.steps[admitted]!.snapshot} previous={t.steps[admitted - 1]!.snapshot} />);
    expect(screen.getByTestId("reserved").closest(".stat")?.className).toContain("changed");
    expect(screen.getByTestId("cash").closest(".stat")?.className).not.toContain("changed");
  });
});

describe("replay viewer", () => {
  it("steps forward and back, jumps from the step list, and explains each step", async () => {
    const t = await timelineOf(session);
    render(<ReplayViewer timeline={t} />);
    expect(screen.getByTestId("step-count").textContent).toMatch(/^Step 0 of 39/);

    fireEvent.click(screen.getByText("Next →"));
    expect(screen.getByTestId("step-title").textContent).toMatch(/^Book SIM-G1-HOME/);
    fireEvent.click(screen.getByText("← Prev"));
    expect(screen.getByTestId("step-count").textContent).toMatch(/^Step 0/);

    const list = screen.getByRole("list", { name: "" }).closest(".log") as HTMLElement | null;
    const admitted = t.steps.findIndex((s) => s.audit.some((a) => a.kind === "ENTRY_ADMITTED"));
    fireEvent.click(within(list ?? document.body).getAllByRole("button")[admitted]!);
    expect(screen.getByText(/buy admitted: 6 contracts, \$4\.86 reserved/)).toBeTruthy();
    expect(screen.getByText(/BUY 6 SIM-G1-HOME IOC at most 80¢/)).toBeTruthy();
  });

  it("supports the keyboard", async () => {
    const t = await timelineOf(session);
    render(<ReplayViewer timeline={t} />);
    fireEvent.keyDown(window, { key: "End" });
    expect(screen.getByTestId("step-count").textContent).toMatch(/^Step 39 of 39/);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("step-count").textContent).toMatch(/^Step 38/);
    fireEvent.keyDown(window, { key: "Home" });
    expect(screen.getByTestId("step-count").textContent).toMatch(/^Step 0/);
  });

  it("opens at a requested step and reports step changes", async () => {
    const t = await timelineOf(session);
    const seen: number[] = [];
    render(<ReplayViewer timeline={t} initialStep={5} onStepChange={(s) => seen.push(s)} />);
    expect(screen.getByTestId("step-count").textContent).toMatch(/^Step 5/);
    fireEvent.click(screen.getByText("Next →"));
    expect(seen.at(-1)).toBe(6);
  });

  it("has a plain-language sentence for every audit kind the fixtures produce", async () => {
    for (const name of ["replay-session", "loss-halt"]) {
      const { trace } = await runReplay(load(name));
      for (const a of trace.audit) expect(describeAudit(a).text).not.toMatch(/undefined|NaN/);
    }
  });
});
