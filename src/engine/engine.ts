// The event-driven strategy engine. It is deliberately one class with plain
// methods per event type so the whole decision path can be read top to bottom.
import {
  bestYesAsk,
  buyDepthAtOrBelow,
  grossProceeds,
  qualifyingSellDepth,
  sellFloor,
} from "./book";
import { PROFILE, pct, utcDay, type Profile } from "./config";
import {
  SerialQueue,
  newTrace,
  type Clock,
  type ExchangeAdapter,
  type PlaceOrder,
  type StateStore,
  type Trace,
} from "./infra";
import type {
  AllocationEvent,
  AuditEntry,
  BookEvent,
  Command,
  ContractState,
  EngineEvent,
  EngineState,
  FillEvent,
  Intent,
  MarkEvent,
  Mode,
  OperatorEvent,
  OrderOutcomeEvent,
  TradeEvent,
} from "./types";

export interface EngineDeps {
  clock: Clock;
  adapter: ExchangeAdapter;
  profile?: Profile;
  store?: StateStore;
  /** Shared trace sink, so a replay keeps one trail across restarts. */
  trace?: Trace;
}

export interface StepResult {
  commands: Command[];
  audit: AuditEntry[];
}

export interface InitialState {
  mode?: Mode;
  nowMs: number;
  ledger?: Partial<EngineState["ledger"]>;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function initialState(profile: Profile, init: InitialState): EngineState {
  return {
    version: 1,
    day: utcDay(init.nowMs),
    mode: init.mode ?? "LIVE",
    riskHalted: false,
    awaitingResume: false,
    pausedByOperator: false,
    ledger: {
      openingCashCents: profile.openingCashCents,
      openingEquityCents: profile.openingEquityCents,
      cashCents: profile.openingCashCents,
      externalFlowsCents: 0,
      liquidationValueCents: null,
      valuationCurrent: true,
      filledBuysToday: 0,
      grossBuySpendCents: 0,
      ...init.ledger,
    },
    contracts: {},
    intents: {},
    streamSeq: {},
    seenEventIds: [],
    seenFillIds: [],
    nextIntentNo: 1,
  };
}

/** An order still holds obligations until it is terminal and every reported fill has arrived. */
export const isOpen = (i: Intent) => i.status !== "TERMINAL" || i.filledQty < (i.reportedFilledQty ?? 0);

export class Engine {
  readonly profile: Profile;
  readonly trace: Trace;
  private readonly queue = new SerialQueue();
  private step: StepResult = { commands: [], audit: [] };

  private constructor(
    public state: EngineState,
    private readonly deps: EngineDeps,
  ) {
    this.profile = deps.profile ?? PROFILE;
    this.trace = deps.trace ?? newTrace();
  }

  static create(deps: EngineDeps, init?: Partial<InitialState>): Engine {
    const profile = deps.profile ?? PROFILE;
    return new Engine(initialState(profile, { nowMs: deps.clock.now(), ...init }), deps);
  }

  /**
   * Rebuilds an engine from durable state. Unresolved intents and reservations
   * come back as they were; nothing is resubmitted, and new entries stay
   * blocked until an operator RESUME.
   */
  static fromSnapshot(saved: EngineState, deps: EngineDeps): Engine {
    if (saved.version !== 1) throw new Error(`unsupported state version ${String(saved.version)}`);
    const engine = new Engine(clone(saved), deps);
    engine.state.awaitingResume = true;
    engine.log({ kind: "RECOVERED", reason: "AWAITING_RESUME", detail: { openIntents: engine.openIntents().length } });
    return engine;
  }

  snapshot(): EngineState {
    return clone(this.state);
  }

  /** Processes one event. Calls are serialized, including the awaited dispatch. */
  process(event: EngineEvent): Promise<StepResult> {
    return this.queue.run(async () => {
      this.step = { commands: [], audit: [] };
      await this.handle(event);
      await this.checkLossHalt();
      await this.deps.store?.save(this.state);
      return this.step;
    });
  }

  // ---------------------------------------------------------------- views

  private now() {
    return this.deps.clock.now();
  }

  openIntents(): Intent[] {
    return Object.values(this.state.intents).filter(isOpen);
  }

  reservedCents(gameId?: string): number {
    return Object.values(this.state.intents)
      .filter((i) => i.side === "BUY" && (gameId === undefined || i.gameId === gameId))
      .reduce((s, i) => s + i.reservedCents, 0);
  }

  pendingEntrySlots(): number {
    return Object.values(this.state.intents).filter((i) => i.holdsEntrySlot).length;
  }

  /** Remaining entry cost and fees plus maximum pending buy debits. Not market value. */
  exposureCents(gameId?: string): number {
    const held = Object.values(this.state.contracts)
      .filter((c) => c.position && (gameId === undefined || c.gameId === gameId))
      .reduce((s, c) => s + c.position!.costCents + c.position!.feeCents, 0);
    return held + this.reservedCents(gameId);
  }

  activeContractCount(): number {
    const active = new Set<string>();
    for (const c of Object.values(this.state.contracts)) if (c.position) active.add(c.ticker);
    for (const i of this.openIntents()) active.add(i.ticker);
    return active.size;
  }

  holdsPositions(): boolean {
    return Object.values(this.state.contracts).some((c) => c.position);
  }

  freeCashCents(): number {
    return this.state.ledger.cashCents - this.reservedCents();
  }

  perBuyBudgetCents(): number {
    return pct(this.state.ledger.openingCashCents, this.profile.maxBuyDebitBps);
  }

  /** Daily loss = max(0, E0 + F - C - L). Null when L cannot be verified. */
  dailyLossCents(): number | null {
    const l = this.state.ledger;
    const holding = this.holdsPositions();
    // With nothing held L is zero; with positions, only a mark taken after the last fill counts.
    const liquidation = holding ? (l.valuationCurrent ? l.liquidationValueCents : null) : 0;
    if (liquidation === null) return null;
    return Math.max(0, l.openingEquityCents + l.externalFlowsCents - l.cashCents - liquidation);
  }

  /** Reasons that block any new entry right now, independent of a specific signal. */
  entryBlockReasons(): string[] {
    const s = this.state;
    const reasons: string[] = [];
    if (s.mode !== "LIVE") reasons.push(`MODE_${s.mode}`);
    if (s.riskHalted) reasons.push("RISK_HALTED");
    if (s.awaitingResume) reasons.push("AWAITING_RESUME");
    if (utcDay(this.now()) !== s.day) reasons.push("DAY_BASELINE_MISSING");
    if (this.holdsPositions() && !s.ledger.valuationCurrent) reasons.push("VALUATION_STALE");
    if (s.ledger.filledBuysToday + this.pendingEntrySlots() + 1 > this.profile.maxFilledBuysPerDay)
      reasons.push("DAILY_BUY_QUOTA_REACHED");
    if (this.activeContractCount() + 1 > this.profile.maxContractSlots) reasons.push("CONTRACT_SLOTS_FULL");
    return reasons;
  }

  // ------------------------------------------------------------- plumbing

  private log(entry: Omit<AuditEntry, "atMs">) {
    const full = { atMs: this.now(), ...entry };
    this.step.audit.push(full);
    this.trace.audit.push(full);
  }

  private contract(ticker: string, gameId?: string): ContractState {
    let c = this.state.contracts[ticker];
    if (!c) {
      c = { ticker, gameId: gameId ?? "UNMAPPED", signal: {} };
      this.state.contracts[ticker] = c;
    } else if (gameId && c.gameId === "UNMAPPED") {
      c.gameId = gameId;
    }
    return c;
  }

  private intentByOrder(orderId: string): Intent | undefined {
    return Object.values(this.state.intents).find((i) => i.orderId === orderId);
  }

  /** Final gate on every simulated write. Callers check first; this is defence in depth. */
  private writeAllowed(cmd: Command): boolean {
    if (!cmd.write) return true;
    switch (this.state.mode) {
      case "LIVE":
        return true;
      case "EXIT_ONLY":
        return cmd.kind === "CANCEL_ORDER" || (cmd.kind === "PLACE_ORDER" && cmd.side === "SELL");
      case "STOPPING":
        return cmd.kind === "CANCEL_ORDER";
      case "OFF":
      case "DEMO":
        return false;
    }
  }

  private emit(cmd: Command): boolean {
    if (!this.writeAllowed(cmd)) {
      this.log({ kind: "WRITE_SUPPRESSED", reason: `MODE_${this.state.mode}`, detail: { command: cmd.kind } });
      return false;
    }
    this.step.commands.push(cmd);
    this.trace.commands.push(cmd);
    return true;
  }

  /** Common checks for trade and book streams: id, per-stream order, future time and age. */
  private accept(
    stream: string,
    e: { id: string; seq: number; executedAtMs: number; ticker: string },
    maxAgeMs: number,
  ): boolean {
    const s = this.state;
    const reject = (reason: string) => {
      this.log({ kind: "EVENT_REJECTED", ticker: e.ticker, reason, detail: { id: e.id, seq: e.seq } });
      return false;
    };
    if (s.seenEventIds.includes(e.id)) return reject("DUPLICATE_ID");
    const last = s.streamSeq[stream];
    if (last !== undefined && e.seq <= last) return reject("OUT_OF_ORDER");
    s.seenEventIds.push(e.id);
    if (e.executedAtMs > this.now()) return reject("FUTURE_TIMESTAMP");
    s.streamSeq[stream] = e.seq;
    if (this.now() - e.executedAtMs > maxAgeMs) return reject("STALE");
    return true;
  }

  // --------------------------------------------------------------- events

  private async handle(e: EngineEvent) {
    switch (e.type) {
      case "TRADE":
        return this.onTrade(e);
      case "BOOK":
        return this.onBook(e);
      case "FILL":
        return this.onFill(e);
      case "ORDER_OUTCOME":
        return this.onOutcome(e);
      case "OPERATOR":
        return this.onOperator(e);
      case "MARK":
        return this.onMark(e);
      case "ALLOCATION":
        return this.onAllocation(e);
    }
  }

  private armBlocker(c: ContractState, atMs: number): string | undefined {
    if (c.position) return "POSITION_HELD";
    if (this.openIntents().some((i) => i.ticker === c.ticker)) return "ORDER_UNRESOLVED";
    if (c.signal.cooldownUntilMs !== undefined && atMs < c.signal.cooldownUntilMs) return "COOLDOWN";
    return undefined;
  }

  private async onTrade(e: TradeEvent) {
    const p = this.profile;
    const c = this.contract(e.ticker, e.gameId);
    if (!this.accept(`trade:${e.ticker}`, e, p.maxTradeAgeMs)) return;
    const prev = c.signal.lastPriceCents;
    c.signal.lastPriceCents = e.priceCents;

    if (e.priceCents <= p.armMaxPriceCents) {
      const blocker = this.armBlocker(c, e.executedAtMs);
      if (blocker) return this.log({ kind: "ARM_IGNORED", ticker: c.ticker, reason: blocker });
      const renewed = c.signal.armedUntilMs !== undefined;
      c.signal.armedUntilMs = e.executedAtMs + p.armWindowMs;
      c.signal.armTradeId = e.id;
      return this.log({
        kind: renewed ? "ARM_RENEWED" : "ARMED",
        ticker: c.ticker,
        detail: { priceCents: e.priceCents, armedUntilMs: c.signal.armedUntilMs },
      });
    }

    if (prev === undefined) return this.log({ kind: "CROSS_IGNORED", ticker: c.ticker, reason: "STARTUP_HIGH" });
    const crossed = e.priceCents >= p.crossPriceCents && prev < p.crossPriceCents;
    if (!crossed) return;
    if (c.signal.armedUntilMs === undefined) return this.log({ kind: "CROSS_IGNORED", ticker: c.ticker, reason: "NOT_ARMED" });
    const armedUntil = c.signal.armedUntilMs;
    c.signal.armedUntilMs = undefined;
    c.signal.armTradeId = undefined;
    if (e.executedAtMs > armedUntil) return this.log({ kind: "CROSS_IGNORED", ticker: c.ticker, reason: "ARM_EXPIRED" });
    this.log({ kind: "ARM_CONSUMED", ticker: c.ticker, detail: { tradeId: e.id, priceCents: e.priceCents } });
    await this.tryEntry(c, e);
  }

  private skip(c: ContractState, reason: string, detail?: Record<string, unknown>) {
    c.signal.cooldownUntilMs = this.now() + this.profile.cooldownMs;
    this.log({ kind: "ENTRY_SKIPPED", ticker: c.ticker, reason, detail: { ...detail, cooldownUntilMs: c.signal.cooldownUntilMs } });
  }

  private async tryEntry(c: ContractState, trade: TradeEvent) {
    const p = this.profile;
    const s = this.state;
    const now = this.now();

    const global = this.entryBlockReasons();
    if (global.length) return this.skip(c, global[0]!, { allReasons: global });
    if (c.position) return this.skip(c, "POSITION_HELD");
    if (this.openIntents().some((i) => i.ticker === c.ticker)) return this.skip(c, "ORDER_UNRESOLVED");

    const book = c.lastBook;
    if (!book) return this.skip(c, "BOOK_MISSING");
    if (now - book.executedAtMs > p.maxBookAgeMs) return this.skip(c, "BOOK_STALE", { bookId: book.id });
    const ask = bestYesAsk(book.noBids);
    if (ask === undefined) return this.skip(c, "NO_ASK");
    if (ask > p.buyCapCents) return this.skip(c, "ASK_ABOVE_CAP", { askCents: ask });

    // Sizing: largest whole quantity whose worst-case debit (cap + fee) fits every limit.
    const perContract = p.buyCapCents + p.feeCentsPerContract;
    const e0 = s.ledger.openingEquityCents;
    const reserved = this.reservedCents();
    const limits: Record<string, number> = {
      PER_BUY_BUDGET: this.perBuyBudgetCents(),
      FREE_CASH: this.freeCashCents(),
      DAILY_SPEND: s.ledger.openingCashCents - s.ledger.grossBuySpendCents - reserved,
      TOTAL_EXPOSURE: pct(e0, p.totalExposureCapBps) - this.exposureCents(),
      GAME_EXPOSURE: pct(e0, p.perGameExposureCapBps) - this.exposureCents(trade.gameId),
    };
    const [binding, room] = Object.entries(limits).sort((a, b) => a[1] - b[1])[0]!;
    const capitalQty = Math.floor(Math.max(0, room) / perContract);
    if (capitalQty < 1) return this.skip(c, `INSUFFICIENT_${binding}`, { limits, perContract });
    const askDepth = buyDepthAtOrBelow(book.noBids, p.buyCapCents);
    const qty = Math.min(capitalQty, askDepth);
    const sellDepth = qualifyingSellDepth(book.yesBids, p.depthBandCents, p.minPriceCents);
    if (sellDepth < qty) return this.skip(c, "SELL_DEPTH_INSUFFICIENT", { qty, sellDepth });

    // Admission passed: reserve, persist, then dispatch.
    const intentId = `${c.ticker}:B${s.nextIntentNo++}`;
    const intent: Intent = {
      intentId,
      orderId: `ord-${intentId}`,
      ticker: c.ticker,
      gameId: trade.gameId,
      side: "BUY",
      limitPriceCents: p.buyCapCents,
      qty,
      filledQty: 0,
      status: "PENDING",
      createdAtMs: now,
      reservedCents: qty * perContract,
      holdsEntrySlot: true,
      entryBook: { id: book.id, executedAtMs: book.executedAtMs, yesBids: clone(book.yesBids) },
    };
    s.intents[intentId] = intent;
    this.log({
      kind: "ENTRY_ADMITTED",
      ticker: c.ticker,
      orderId: intent.orderId,
      detail: { qty, reservedCents: intent.reservedCents, askCents: ask, limits, entryBookId: book.id },
    });
    await this.dispatch(intent);
  }

  private async dispatch(intent: Intent) {
    const order: PlaceOrder = {
      kind: "PLACE_ORDER",
      write: true,
      intentId: intent.intentId,
      orderId: intent.orderId,
      ticker: intent.ticker,
      side: intent.side,
      tif: "IOC",
      limitPriceCents: intent.limitPriceCents,
      qty: intent.qty,
      atMs: this.now(),
    };
    // Write-ahead: the intent and its reservation are durable before the order leaves.
    await this.deps.store?.save(this.state);
    if (!this.emit(order)) {
      this.finishTerminal(intent, 0);
      return;
    }
    try {
      const ack = await this.deps.adapter.submit(order);
      if (!ack.accepted) {
        this.log({ kind: "ORDER_REJECTED", ticker: intent.ticker, orderId: intent.orderId, reason: ack.reason });
        this.finishTerminal(intent, 0);
      } else {
        // An acknowledgement is not a fill. Nothing in the ledger changes here.
        this.log({ kind: "ORDER_ACKED", ticker: intent.ticker, orderId: intent.orderId });
      }
    } catch (err) {
      intent.status = "UNKNOWN";
      this.log({ kind: "ORDER_UNKNOWN", ticker: intent.ticker, orderId: intent.orderId, reason: "SUBMIT_ERROR", detail: { error: String(err) } });
    }
  }

  private async onBook(e: BookEvent) {
    const c = this.contract(e.ticker, e.gameId);
    if (!this.accept(`book:${e.ticker}`, e, this.profile.maxBookAgeMs)) return;
    c.lastBook = { id: e.id, executedAtMs: e.executedAtMs, yesBids: clone(e.yesBids), noBids: clone(e.noBids) };
    if (c.position && c.position.qty > 0) await this.evaluateExit(c);
  }

  /** Fixed stop: latch when B(q) < B_entry(q), then sell from the fresh book only. */
  private async evaluateExit(c: ContractState) {
    const p = this.profile;
    const pos = c.position!;
    const book = c.lastBook!;
    if (!pos.exitLatched) {
      const nowProceeds = grossProceeds(book.yesBids, pos.qty);
      const entryProceeds = grossProceeds(pos.entryBook.yesBids, pos.qty);
      if (nowProceeds >= entryProceeds)
        return this.log({ kind: "STOP_HELD", ticker: c.ticker, detail: { qty: pos.qty, proceedsNowCents: nowProceeds, proceedsEntryCents: entryProceeds } });
      pos.exitLatched = true;
      pos.latchedAtMs = this.now();
      this.log({ kind: "EXIT_LATCHED", ticker: c.ticker, detail: { qty: pos.qty, proceedsNowCents: nowProceeds, proceedsEntryCents: entryProceeds } });
    }

    const blocked = (reason: string) => this.log({ kind: "EXIT_BLOCKED", ticker: c.ticker, reason });
    const openSell = this.openIntents().find((i) => i.ticker === c.ticker && i.side === "SELL");
    if (openSell) return blocked(openSell.status === "UNKNOWN" ? "SELL_UNKNOWN" : "SELL_PENDING");
    if (this.state.mode !== "LIVE" && this.state.mode !== "EXIT_ONLY") return blocked(`MODE_${this.state.mode}`);
    if (pos.lastSellTerminalAtMs !== undefined && this.now() - pos.lastSellTerminalAtMs < p.sellRetryGapMs)
      return blocked("RETRY_GAP");
    const floor = sellFloor(book.yesBids, p.depthBandCents, p.minPriceCents);
    if (floor === undefined) return blocked("NO_BIDS");

    const intentId = `${c.ticker}:S${this.state.nextIntentNo++}`;
    const intent: Intent = {
      intentId,
      orderId: `ord-${intentId}`,
      ticker: c.ticker,
      gameId: c.gameId,
      side: "SELL",
      limitPriceCents: floor,
      qty: pos.qty, // verified bot-owned quantity only
      filledQty: 0,
      status: "PENDING",
      createdAtMs: this.now(),
      reservedCents: 0,
      holdsEntrySlot: false,
    };
    this.state.intents[intentId] = intent;
    this.log({ kind: "EXIT_SUBMITTED", ticker: c.ticker, orderId: intent.orderId, detail: { qty: intent.qty, floorCents: floor, bookId: book.id } });
    await this.dispatch(intent);
  }

  private markSuspect(intent: Intent, reason: string, detail: Record<string, unknown>) {
    // Something does not add up. Hold every obligation and require reconciliation.
    intent.status = "UNKNOWN";
    this.log({ kind: "FILL_REJECTED", ticker: intent.ticker, orderId: intent.orderId, reason, detail });
  }

  private async onFill(e: FillEvent) {
    const s = this.state;
    if (s.seenFillIds.includes(e.fillId))
      return this.log({ kind: "FILL_DUPLICATE", orderId: e.orderId, detail: { fillId: e.fillId } });
    const intent = this.intentByOrder(e.orderId);
    if (!intent) return this.log({ kind: "FILL_UNATTRIBUTED", orderId: e.orderId, detail: { fillId: e.fillId } });
    if (e.side !== intent.side || e.qty <= 0 || !Number.isInteger(e.qty))
      return this.markSuspect(intent, "FILL_MISMATCH", { fillId: e.fillId });
    if (intent.filledQty + e.qty > intent.qty)
      return this.markSuspect(intent, "FILL_EXCEEDS_ORDER", { fillId: e.fillId, qty: e.qty });
    const c = this.contract(intent.ticker);
    if (intent.side === "SELL" && e.qty > (c.position?.qty ?? 0))
      return this.markSuspect(intent, "FILL_EXCEEDS_POSITION", { fillId: e.fillId, qty: e.qty });

    s.seenFillIds.push(e.fillId);
    const gross = e.qty * e.priceCents;
    if (intent.side === "BUY") {
      if (intent.filledQty === 0) {
        // Any positive fill counts this order once and turns its pending slot into a count.
        s.ledger.filledBuysToday += 1;
        intent.holdsEntrySlot = false;
      }
      intent.filledQty += e.qty;
      const perContract = intent.limitPriceCents + this.profile.feeCentsPerContract;
      intent.reservedCents = Math.max(0, intent.reservedCents - e.qty * perContract);
      s.ledger.cashCents -= gross + e.feeCents;
      s.ledger.grossBuySpendCents += gross + e.feeCents;
      const pos = (c.position ??= {
        qty: 0,
        costCents: 0,
        feeCents: 0,
        entryBook: intent.entryBook!,
        exitLatched: false,
        realizedProceedsCents: 0,
      });
      pos.qty += e.qty;
      pos.costCents += gross;
      pos.feeCents += e.feeCents;
    } else {
      const pos = c.position!;
      intent.filledQty += e.qty;
      const remaining = pos.qty - e.qty;
      pos.costCents = Math.ceil((pos.costCents * remaining) / pos.qty);
      pos.feeCents = Math.ceil((pos.feeCents * remaining) / pos.qty);
      pos.qty = remaining;
      pos.realizedProceedsCents += gross;
      s.ledger.cashCents += gross - e.feeCents;
    }
    s.ledger.valuationCurrent = false;
    this.log({ kind: "FILL_APPLIED", ticker: intent.ticker, orderId: intent.orderId, detail: { fillId: e.fillId, side: e.side, qty: e.qty, priceCents: e.priceCents, feeCents: e.feeCents } });
    this.settleIfComplete(intent);
    if (c.position && c.position.qty === 0) this.closePosition(c);
  }

  private closePosition(c: ContractState) {
    c.position = undefined;
    c.signal.cooldownUntilMs = this.now() + this.profile.cooldownMs;
    this.log({ kind: "POSITION_CLOSED", ticker: c.ticker, detail: { cooldownUntilMs: c.signal.cooldownUntilMs } });
  }

  /** Once a terminal order has every reported fill, release whatever allowance is left. */
  private settleIfComplete(intent: Intent) {
    if (intent.status !== "TERMINAL" || intent.filledQty < (intent.reportedFilledQty ?? 0)) return;
    if (intent.reservedCents > 0) {
      this.log({ kind: "RESERVATION_RELEASED", ticker: intent.ticker, orderId: intent.orderId, detail: { releasedCents: intent.reservedCents } });
      intent.reservedCents = 0;
    }
    if (intent.holdsEntrySlot) {
      intent.holdsEntrySlot = false;
      this.log({ kind: "ENTRY_SLOT_RELEASED", ticker: intent.ticker, orderId: intent.orderId });
    }
  }

  /** Marks an order terminal with a venue-reported filled quantity. */
  private finishTerminal(intent: Intent, reportedFilledQty: number) {
    intent.status = "TERMINAL";
    intent.reportedFilledQty = Math.max(reportedFilledQty, intent.filledQty);
    const c = this.contract(intent.ticker);
    if (intent.side === "BUY") {
      // Keep allowance only for reported fills that have not arrived yet.
      const perContract = intent.limitPriceCents + this.profile.feeCentsPerContract;
      const keep = (intent.reportedFilledQty - intent.filledQty) * perContract;
      if (intent.reservedCents > keep) {
        this.log({ kind: "RESERVATION_RELEASED", ticker: intent.ticker, orderId: intent.orderId, detail: { releasedCents: intent.reservedCents - keep } });
        intent.reservedCents = keep;
      }
      if (intent.reportedFilledQty === 0) {
        this.settleIfComplete(intent);
        c.signal.cooldownUntilMs = this.now() + this.profile.cooldownMs;
        this.log({ kind: "ENTRY_UNSUCCESSFUL", ticker: intent.ticker, orderId: intent.orderId, detail: { cooldownUntilMs: c.signal.cooldownUntilMs } });
      }
    } else if (c.position) {
      c.position.lastSellTerminalAtMs = this.now();
    }
    this.settleIfComplete(intent);
  }

  private async onOutcome(e: OrderOutcomeEvent) {
    const intent = this.intentByOrder(e.orderId);
    if (!intent) return this.log({ kind: "OUTCOME_UNATTRIBUTED", orderId: e.orderId });
    if (intent.status === "TERMINAL") return this.log({ kind: "OUTCOME_DUPLICATE", orderId: e.orderId, reason: e.status });
    if (e.status === "UNKNOWN") {
      intent.status = "UNKNOWN";
      return this.log({ kind: "ORDER_UNKNOWN", ticker: intent.ticker, orderId: intent.orderId, reason: "VENUE_STATUS_UNKNOWN" });
    }
    const reported = e.filledQty ?? intent.filledQty;
    if (reported > intent.qty) return this.markSuspect(intent, "OUTCOME_EXCEEDS_ORDER", { reported });
    this.log({ kind: "ORDER_TERMINAL", ticker: intent.ticker, orderId: intent.orderId, detail: { reportedFilledQty: reported, receivedFilledQty: intent.filledQty } });
    this.finishTerminal(intent, reported);
  }

  private async cancelOpenOrders(sides: Array<"BUY" | "SELL">) {
    for (const i of this.openIntents()) {
      if (!sides.includes(i.side)) continue;
      if (i.status === "PENDING" && !i.cancelRequested) {
        if (this.emit({ kind: "CANCEL_ORDER", write: true, orderId: i.orderId, atMs: this.now() })) {
          i.cancelRequested = true;
          await this.deps.adapter.cancel(i.orderId);
        }
      } else if (i.status === "UNKNOWN") {
        this.emit({ kind: "RECONCILE_ORDER", write: false, orderId: i.orderId, atMs: this.now() });
        await this.deps.adapter.reconcile(i.orderId);
      }
    }
  }

  private async setMode(mode: Mode, reason: string) {
    const from = this.state.mode;
    this.state.mode = mode;
    this.log({ kind: "MODE_CHANGED", reason, detail: { from, to: mode } });
    if (mode === "EXIT_ONLY") await this.cancelOpenOrders(["BUY"]);
    if (mode === "STOPPING") await this.cancelOpenOrders(["BUY", "SELL"]);
  }

  private async onOperator(e: OperatorEvent) {
    const s = this.state;
    if (e.action === "PAUSE") {
      if (s.mode === "LIVE") {
        s.pausedByOperator = true;
        return this.setMode("EXIT_ONLY", "OPERATOR_PAUSE");
      }
      return this.log({ kind: "PAUSE_NO_CHANGE", reason: `MODE_${s.mode}` });
    }
    if (e.action === "STOP") {
      if (s.mode === "LIVE" || s.mode === "EXIT_ONLY") return this.setMode("STOPPING", "OPERATOR_STOP");
      return this.log({ kind: "STOP_NO_CHANGE", reason: `MODE_${s.mode}` });
    }
    // RESUME clears the recovery gate. It can undo an operator pause, never a risk halt.
    const wasAwaiting = s.awaitingResume;
    s.awaitingResume = false;
    this.log({ kind: "RESUMED", detail: { clearedRecoveryGate: wasAwaiting } });
    if (s.riskHalted) return this.log({ kind: "RESUME_LIMITED", reason: "RISK_HALTED" });
    if (s.mode === "EXIT_ONLY" && s.pausedByOperator) {
      s.pausedByOperator = false;
      await this.setMode("LIVE", "OPERATOR_RESUME");
    }
  }

  private async onMark(e: MarkEvent) {
    this.state.ledger.liquidationValueCents = e.liquidationValueCents;
    this.state.ledger.valuationCurrent = true;
    this.log({ kind: "MARK_APPLIED", detail: { liquidationValueCents: e.liquidationValueCents } });
  }

  private async onAllocation(e: AllocationEvent) {
    // Flows move cash and F together, so they cannot hide a loss. D stays frozen.
    this.state.ledger.externalFlowsCents += e.amountCents;
    this.state.ledger.cashCents += e.amountCents;
    this.log({ kind: "ALLOCATION_APPLIED", detail: { amountCents: e.amountCents } });
  }

  private async checkLossHalt() {
    const s = this.state;
    if (s.riskHalted) return;
    const loss = this.dailyLossCents();
    if (loss === null) return;
    const limit = pct(s.ledger.openingEquityCents, this.profile.lossHaltBps);
    if (loss < limit) return;
    s.riskHalted = true;
    s.haltedAtMs = this.now();
    this.log({ kind: "RISK_HALTED", detail: { lossCents: loss, limitCents: limit } });
    if (s.mode === "LIVE") {
      s.pausedByOperator = false;
      await this.setMode("EXIT_ONLY", "RISK_HALT");
    }
  }
}
