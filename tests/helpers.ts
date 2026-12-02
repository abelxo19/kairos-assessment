// Test helpers: a fresh engine per test with a manual clock, a scripted
// exchange and an in-memory store, plus small event builders.
import { ScriptedExchange, type OrderScript } from "../src/adapter/scriptedExchange";
import { Engine, type InitialState } from "../src/engine/engine";
import { ManualClock, MemoryStore } from "../src/engine/infra";
import type { BookEvent, Command, EngineEvent, Level, Mode, TradeEvent } from "../src/engine/types";

export const T0 = Date.UTC(2026, 2, 14, 18, 0, 0);

export interface Rig {
  clock: ManualClock;
  adapter: ScriptedExchange;
  store: MemoryStore;
  engine: Engine;
  send(e: EngineEvent): ReturnType<Engine["process"]>;
  trade(ticker: string, priceCents: number, opts?: { gameId?: string; ageMs?: number; id?: string; seq?: number }): TradeEvent;
  book(ticker: string, yesBids: Level[], noBids: Level[], opts?: { ageMs?: number; id?: string; seq?: number }): BookEvent;
  /** Feeds queued adapter events back in, moving the clock to each receive time. */
  pump(): Promise<void>;
  restart(): Engine;
  buys(): Command[];
  sells(): Command[];
  writes(): Command[];
}

export function rig(opts: { mode?: Mode; ledger?: InitialState["ledger"]; scripts?: Record<string, OrderScript>; at?: number } = {}): Rig {
  const clock = new ManualClock(opts.at ?? T0);
  const adapter = new ScriptedExchange(clock, opts.scripts ?? {});
  const store = new MemoryStore();
  const deps = { clock, adapter, store };
  const seq: Record<string, number> = {};
  let n = 0;
  const nextSeq = (k: string) => (seq[k] = (seq[k] ?? 0) + 1);

  const r: Rig = {
    clock,
    adapter,
    store,
    engine: Engine.create(deps, { mode: opts.mode ?? "LIVE", ledger: opts.ledger }),
    send: (e) => r.engine.process(e),
    trade(ticker, priceCents, o = {}) {
      const now = clock.now();
      return {
        type: "TRADE",
        id: o.id ?? `t${++n}`,
        ticker,
        gameId: o.gameId ?? `GAME-${ticker}`,
        seq: o.seq ?? nextSeq(`t:${ticker}`),
        executedAtMs: now - (o.ageMs ?? 0),
        receivedAtMs: now,
        priceCents,
      };
    },
    book(ticker, yesBids, noBids, o = {}) {
      const now = clock.now();
      return {
        type: "BOOK",
        id: o.id ?? `b${++n}`,
        ticker,
        seq: o.seq ?? nextSeq(`b:${ticker}`),
        executedAtMs: now - (o.ageMs ?? 0),
        receivedAtMs: now,
        yesBids,
        noBids,
      };
    },
    async pump() {
      for (let batch = adapter.drain(); batch.length; batch = adapter.drain()) {
        batch.sort((a, b) => a.receivedAtMs - b.receivedAtMs);
        for (const e of batch) {
          if (e.receivedAtMs > clock.now()) clock.set(e.receivedAtMs);
          await r.engine.process(e);
        }
      }
    },
    restart() {
      r.engine = Engine.fromSnapshot(store.load(), deps);
      return r.engine;
    },
    buys: () => r.engine.trace.commands.filter((c) => c.kind === "PLACE_ORDER" && c.side === "BUY"),
    sells: () => r.engine.trace.commands.filter((c) => c.kind === "PLACE_ORDER" && c.side === "SELL"),
    writes: () => r.engine.trace.commands.filter((c) => c.write),
  };
  return r;
}

/** Standard fresh book from T2: YES bid 79 x 10, NO bid 20 x 10 (YES ask 80). */
export const STD_YES: Level[] = [[79, 10]];
export const STD_NO: Level[] = [[20, 10]];

/** Arms and crosses one ticker with a fresh standard book. */
export async function crossOnce(r: Rig, ticker: string, o: { gameId?: string; yes?: Level[]; no?: Level[] } = {}) {
  await r.send(r.book(ticker, o.yes ?? STD_YES, o.no ?? STD_NO));
  await r.send(r.trade(ticker, 79, { gameId: o.gameId }));
  r.clock.advance(100);
  return r.send(r.trade(ticker, 80, { gameId: o.gameId }));
}

/** Seeds a held position directly in state (the brief allows seeding ledger state). */
export function seedPosition(
  r: Rig,
  ticker: string,
  o: { gameId?: string; qty: number; costCents: number; feeCents?: number; entryYesBids?: Level[]; latched?: boolean },
) {
  const gameId = o.gameId ?? `GAME-${ticker}`;
  r.engine.state.contracts[ticker] = {
    ticker,
    gameId,
    signal: {},
    position: {
      qty: o.qty,
      costCents: o.costCents,
      feeCents: o.feeCents ?? o.qty,
      entryBook: { id: `seed-${ticker}`, executedAtMs: r.clock.now(), yesBids: o.entryYesBids ?? [[79, 100]] },
      exitLatched: o.latched ?? false,
      realizedProceedsCents: 0,
    },
  };
}

/** Seeds an unresolved pending buy that holds a reservation and an entry slot. */
export function seedPendingBuy(r: Rig, ticker: string, o: { gameId?: string; reservedCents: number; qty?: number }) {
  const gameId = o.gameId ?? `GAME-${ticker}`;
  r.engine.state.contracts[ticker] ??= { ticker, gameId, signal: {} };
  const intentId = `${ticker}:seed`;
  r.engine.state.intents[intentId] = {
    intentId,
    orderId: `ord-${intentId}`,
    ticker,
    gameId,
    side: "BUY",
    limitPriceCents: 80,
    qty: o.qty ?? 1,
    filledQty: 0,
    status: "PENDING",
    createdAtMs: r.clock.now(),
    reservedCents: o.reservedCents,
    holdsEntrySlot: true,
    entryBook: { id: "seed", executedAtMs: r.clock.now(), yesBids: [[79, 10]] },
  };
}

export const auditKinds = (r: Rig, kind: string) => r.engine.trace.audit.filter((a) => a.kind === kind);
