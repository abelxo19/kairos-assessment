// Replays a fixture through the engine with a manual clock. Adapter fills and
// outcomes are merged back in receive-time order. A RESTART step saves state
// to JSON, throws the engine away and rebuilds it from that JSON.
// Besides the final state, it records a timeline: one panel snapshot per step,
// with that step's audit entries and commands, so the panel can walk through it.
import { ScriptedExchange, type OrderScript } from "../adapter/scriptedExchange";
import { Engine } from "../engine/engine";
import { ManualClock, MemoryStore, newTrace, type Trace } from "../engine/infra";
import { panelSnapshot, type PanelSnapshot } from "../engine/panelSnapshot";
import type { AuditEntry, Command, EngineEvent, EngineState, LedgerState, Level, Mode } from "../engine/types";

/** Fixture steps use offsets from the start time so the file stays readable. */
export type FixtureStep =
  | { at: number; type: "TRADE"; id: string; ticker: string; gameId: string; seq: number; priceCents: number; ageMs?: number }
  | { at: number; type: "BOOK"; id: string; ticker: string; gameId?: string; seq: number; yesBids: Level[]; noBids: Level[]; ageMs?: number }
  | { at: number; type: "OPERATOR"; action: "PAUSE" | "STOP" | "RESUME" }
  | { at: number; type: "MARK"; liquidationValueCents: number }
  | { at: number; type: "ALLOCATION"; amountCents: number }
  | { at: number; type: "RESTART" };

export interface Fixture {
  name: string;
  title?: string;
  description?: string;
  startIso: string;
  mode?: Mode;
  /** Optional seeded ledger state, e.g. earlier losses today. */
  ledger?: Partial<LedgerState>;
  scripts?: Record<string, OrderScript>;
  steps: FixtureStep[];
}

export interface TimelineStep {
  index: number;
  atMs: number;
  /** Short plain-language label for the input event. */
  label: string;
  source: "fixture" | "exchange" | "restart" | "start";
  audit: AuditEntry[];
  commands: Command[];
  snapshot: PanelSnapshot;
}

export interface ReplayResult {
  fixture: string;
  finalState: EngineState;
  panel: PanelSnapshot;
  trace: Trace;
  restarts: number;
  timeline: TimelineStep[];
}

type RestartMarker = { type: "RESTART"; receivedAtMs: number };
type Queued = { at: number; order: number; source: "fixture" | "exchange"; event: EngineEvent | RestartMarker };

const cents = (c: number) => `${c}¢`;
const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
const levels = (ls: Level[]) => (ls.length ? ls.map(([p, q]) => `${q}@${p}¢`).join(", ") : "none");

/** One-line description of an input event, used as the step title in the panel. */
export function describeEvent(e: EngineEvent | RestartMarker): string {
  switch (e.type) {
    case "TRADE":
      return `Trade ${e.ticker} at ${cents(e.priceCents)} (id ${e.id}, seq ${e.seq})`;
    case "BOOK":
      return `Book ${e.ticker}: YES bids ${levels(e.yesBids)}; NO bids ${levels(e.noBids)}`;
    case "FILL":
      return `Exchange fill: ${e.side} ${e.qty} @ ${cents(e.priceCents)}, fee ${cents(e.feeCents)} on ${e.orderId}`;
    case "ORDER_OUTCOME":
      return `Exchange outcome: ${e.orderId} is ${e.status}${e.filledQty !== undefined ? ` (filled ${e.filledQty})` : ""}`;
    case "OPERATOR":
      return `Operator ${e.action}`;
    case "MARK":
      return `Valuation mark: L = ${dollars(e.liquidationValueCents)}`;
    case "ALLOCATION":
      return `External allocation ${e.amountCents >= 0 ? "+" : ""}${dollars(e.amountCents)} (cash moves with it)`;
    case "RESTART":
      return "Restart: state saved to JSON and engine rebuilt from it";
  }
}

function toEvent(step: FixtureStep, startMs: number): Queued["event"] {
  const receivedAtMs = startMs + step.at;
  switch (step.type) {
    case "TRADE":
    case "BOOK": {
      const { at: _at, ageMs, ...rest } = step;
      return { ...rest, receivedAtMs, executedAtMs: receivedAtMs - (ageMs ?? 0) } as EngineEvent;
    }
    case "RESTART":
      return { type: "RESTART", receivedAtMs };
    default: {
      const { at: _at, ...rest } = step;
      return { ...rest, receivedAtMs } as EngineEvent;
    }
  }
}

export async function runReplay(fixture: Fixture): Promise<ReplayResult> {
  const startMs = Date.parse(fixture.startIso);
  const clock = new ManualClock(startMs);
  const adapter = new ScriptedExchange(clock, structuredClone(fixture.scripts ?? {}));
  const store = new MemoryStore();
  const trace = newTrace();
  const deps = { clock, adapter, store, trace };
  let engine = Engine.create(deps, { mode: fixture.mode ?? "LIVE", ledger: fixture.ledger });
  let restarts = 0;

  const timeline: TimelineStep[] = [
    { index: 0, atMs: startMs, label: "Start: opening state", source: "start", audit: [], commands: [], snapshot: panelSnapshot(engine, startMs) },
  ];

  let order = 0;
  const queue: Queued[] = fixture.steps.map((s) => ({ at: startMs + s.at, order: order++, source: "fixture", event: toEvent(s, startMs) }));
  const next = () => {
    queue.sort((a, b) => a.at - b.at || a.order - b.order);
    return queue.shift();
  };

  for (let item = next(); item; item = next()) {
    clock.set(item.at);
    const auditBefore = trace.audit.length;
    let commands: Command[] = [];
    if (item.event.type === "RESTART") {
      await store.save(engine.state);
      engine = Engine.fromSnapshot(store.load(), deps);
      restarts += 1;
    } else {
      commands = (await engine.process(item.event)).commands;
      for (const e of adapter.drain()) queue.push({ at: e.receivedAtMs, order: order++, source: "exchange", event: e });
    }
    timeline.push({
      index: timeline.length,
      atMs: item.at,
      label: describeEvent(item.event),
      source: item.event.type === "RESTART" ? "restart" : item.source,
      audit: trace.audit.slice(auditBefore),
      commands,
      snapshot: panelSnapshot(engine, clock.now()),
    });
  }

  return {
    fixture: fixture.name,
    finalState: engine.snapshot(),
    panel: panelSnapshot(engine, clock.now()),
    trace,
    restarts,
    timeline,
  };
}
