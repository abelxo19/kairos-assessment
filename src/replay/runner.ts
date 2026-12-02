// Replays a fixture through the engine with a manual clock. Adapter fills and
// outcomes are merged back in receive-time order. A RESTART step saves state
// to JSON, throws the engine away and rebuilds it from that JSON.
import { ScriptedExchange, type OrderScript } from "../adapter/scriptedExchange";
import { Engine } from "../engine/engine";
import { ManualClock, MemoryStore, newTrace, type Trace } from "../engine/infra";
import { panelSnapshot, type PanelSnapshot } from "../engine/panelSnapshot";
import type { EngineEvent, EngineState, Level, Mode } from "../engine/types";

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
  description?: string;
  startIso: string;
  mode?: Mode;
  scripts?: Record<string, OrderScript>;
  steps: FixtureStep[];
}

export interface ReplayResult {
  fixture: string;
  finalState: EngineState;
  panel: PanelSnapshot;
  trace: Trace;
  restarts: number;
}

type Queued = { at: number; order: number; event: EngineEvent | { type: "RESTART"; receivedAtMs: number } };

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
  let engine = Engine.create(deps, { mode: fixture.mode ?? "LIVE" });
  let restarts = 0;

  let order = 0;
  const queue: Queued[] = fixture.steps.map((s) => ({ at: startMs + s.at, order: order++, event: toEvent(s, startMs) }));
  const next = () => {
    queue.sort((a, b) => a.at - b.at || a.order - b.order);
    return queue.shift();
  };

  for (let item = next(); item; item = next()) {
    clock.set(item.at);
    if (item.event.type === "RESTART") {
      await store.save(engine.state);
      engine = Engine.fromSnapshot(store.load(), deps);
      restarts += 1;
      continue;
    }
    await engine.process(item.event);
    for (const e of adapter.drain()) queue.push({ at: e.receivedAtMs, order: order++, event: e });
  }

  return {
    fixture: fixture.name,
    finalState: engine.snapshot(),
    panel: panelSnapshot(engine, clock.now()),
    trace,
    restarts,
  };
}
