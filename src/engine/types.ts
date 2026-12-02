// Shared types for the simulated engine. All money is integer cents, all
// quantities are whole contracts and all times are epoch milliseconds (UTC).

export type Mode = "LIVE" | "EXIT_ONLY" | "OFF" | "DEMO" | "STOPPING";

/** A price level: [priceCents, qty]. */
export type Level = [number, number];

export interface TradeEvent {
  type: "TRADE";
  id: string;
  ticker: string;
  gameId: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  priceCents: number;
}

export interface BookEvent {
  type: "BOOK";
  id: string;
  ticker: string;
  gameId?: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  yesBids: Level[];
  noBids: Level[];
}

export interface FillEvent {
  type: "FILL";
  fillId: string;
  orderId: string;
  side: "BUY" | "SELL";
  qty: number;
  priceCents: number;
  feeCents: number;
  executedAtMs: number;
  receivedAtMs: number;
}

export interface OrderOutcomeEvent {
  type: "ORDER_OUTCOME";
  orderId: string;
  /** TERMINAL = the order is done; UNKNOWN = we cannot tell what happened. */
  status: "TERMINAL" | "UNKNOWN";
  /** Cumulative filled quantity the venue reports for a TERMINAL order. */
  filledQty?: number;
  receivedAtMs: number;
}

export interface OperatorEvent {
  type: "OPERATOR";
  action: "PAUSE" | "STOP" | "RESUME";
  receivedAtMs: number;
}

/** Conservative net liquidation value L of held positions, supplied by a fixture. */
export interface MarkEvent {
  type: "MARK";
  liquidationValueCents: number;
  receivedAtMs: number;
}

/** External net allocated flow (deposit > 0, withdrawal < 0). Cash moves by the same amount. */
export interface AllocationEvent {
  type: "ALLOCATION";
  amountCents: number;
  receivedAtMs: number;
}

export type EngineEvent =
  | TradeEvent
  | BookEvent
  | FillEvent
  | OrderOutcomeEvent
  | OperatorEvent
  | MarkEvent
  | AllocationEvent;

/** Simulated write commands. Nothing here reaches a real venue. */
export type Command =
  | {
      kind: "PLACE_ORDER";
      write: true;
      intentId: string;
      orderId: string;
      ticker: string;
      side: "BUY" | "SELL";
      tif: "IOC";
      limitPriceCents: number;
      qty: number;
      atMs: number;
    }
  | { kind: "CANCEL_ORDER"; write: true; orderId: string; atMs: number }
  | { kind: "RECONCILE_ORDER"; write: false; orderId: string; atMs: number };

export interface AuditEntry {
  atMs: number;
  kind: string;
  ticker?: string;
  orderId?: string;
  reason?: string;
  detail?: Record<string, unknown>;
}

export type IntentStatus = "PENDING" | "UNKNOWN" | "TERMINAL";

export interface Intent {
  intentId: string;
  orderId: string;
  ticker: string;
  gameId: string;
  side: "BUY" | "SELL";
  limitPriceCents: number;
  qty: number;
  filledQty: number;
  status: IntentStatus;
  createdAtMs: number;
  /** BUY only: unresolved maximum debit still reserved (cap price + fee per contract). */
  reservedCents: number;
  /** BUY only: true while this order holds a pending entry slot (no positive fill yet). */
  holdsEntrySlot: boolean;
  /** Quantity the venue reported filled when it went TERMINAL (may run ahead of received fills). */
  reportedFilledQty?: number;
  cancelRequested?: boolean;
  /** BUY only: the fresh pre-submission book, persisted before dispatch. */
  entryBook?: { id: string; executedAtMs: number; yesBids: Level[] };
}

export interface SignalState {
  /** Last accepted (fresh, ordered) trade price; undefined until the first one. */
  lastPriceCents?: number;
  armedUntilMs?: number;
  armTradeId?: string;
  cooldownUntilMs?: number;
}

export interface PositionState {
  qty: number;
  /** Remaining entry cost (gross, excluding fees) of the held quantity. */
  costCents: number;
  /** Remaining entry fees of the held quantity. */
  feeCents: number;
  /** The fresh pre-submission book persisted at entry; source of B_entry(q). */
  entryBook: { id: string; executedAtMs: number; yesBids: Level[] };
  exitLatched: boolean;
  latchedAtMs?: number;
  /** Last time a sell order became terminal, used for the two-second retry gap. */
  lastSellTerminalAtMs?: number;
  realizedProceedsCents: number;
}

export interface ContractState {
  ticker: string;
  gameId: string;
  signal: SignalState;
  position?: PositionState;
  lastBook?: { id: string; executedAtMs: number; yesBids: Level[]; noBids: Level[] };
}

export interface LedgerState {
  /** Frozen opening cash D for the day. Never changed by deposits, sales or fees. */
  openingCashCents: number;
  /** Frozen opening equity E0 for the day. */
  openingEquityCents: number;
  /** Actual cash C. Reservations encumber it but do not debit it. */
  cashCents: number;
  /** External net allocated flows F since the opening baseline. */
  externalFlowsCents: number;
  /** Latest fixture-supplied conservative liquidation value L, if any. */
  liquidationValueCents: number | null;
  /** False once positions change after the last mark; entries wait for a new mark. */
  valuationCurrent: boolean;
  filledBuysToday: number;
  grossBuySpendCents: number;
}

export interface EngineState {
  version: 1;
  day: string;
  mode: Mode;
  riskHalted: boolean;
  haltedAtMs?: number;
  /** Set on every load from durable state; cleared only by an operator RESUME. */
  awaitingResume: boolean;
  /** True when the operator paused LIVE; RESUME may return to LIVE only in that case. */
  pausedByOperator: boolean;
  ledger: LedgerState;
  contracts: Record<string, ContractState>;
  intents: Record<string, Intent>;
  streamSeq: Record<string, number>;
  seenEventIds: string[];
  seenFillIds: string[];
  nextIntentNo: number;
}
