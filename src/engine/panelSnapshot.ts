// The read-only view the React panel loads. Built from a live engine so every
// number is the engine's own calculation, not a second copy of the rules.
import { grossProceeds } from "./book";
import { pct } from "./config";
import type { Engine } from "./engine";

export interface PanelContract {
  ticker: string;
  gameId: string;
  heldQty: number;
  /** B_entry(q) as total proceeds for the held q, from the persisted entry book. */
  stopReferenceCents: number | null;
  stopReferencePerContractCents: number | null;
  entryBookId: string | null;
  exitState: "NONE" | "LATCHED" | "SELL_PENDING" | "SELL_UNKNOWN";
  openOrders: Array<{ orderId: string; side: string; qty: number; filledQty: number; status: string }>;
}

export interface PanelSnapshot {
  exportedAtMs: number;
  mode: string;
  simulated: true;
  riskHalted: boolean;
  awaitingResume: boolean;
  entryBlockReasons: string[];
  cashCents: number;
  reservedCents: number;
  freeCashCents: number;
  openingCashCents: number;
  perBuyBudgetCents: number;
  filledBuysToday: number;
  maxFilledBuysPerDay: number;
  pendingEntrySlots: number;
  exposureCents: number;
  dailyLossCents: number | null;
  lossLimitCents: number;
  totalExposureCapCents: number;
  contracts: PanelContract[];
}

export function panelSnapshot(engine: Engine, exportedAtMs: number): PanelSnapshot {
  const s = engine.state;
  const open = engine.openIntents();
  const contracts = Object.values(s.contracts)
    .filter((c) => c.position || open.some((i) => i.ticker === c.ticker))
    .map((c): PanelContract => {
      const mine = open.filter((i) => i.ticker === c.ticker);
      const sell = mine.find((i) => i.side === "SELL");
      const pos = c.position;
      const ref = pos ? grossProceeds(pos.entryBook.yesBids, pos.qty) : null;
      return {
        ticker: c.ticker,
        gameId: c.gameId,
        heldQty: pos?.qty ?? 0,
        stopReferenceCents: ref,
        stopReferencePerContractCents: pos && pos.qty > 0 && ref !== null ? Math.round((ref / pos.qty) * 100) / 100 : null,
        entryBookId: pos?.entryBook.id ?? null,
        exitState: sell ? (sell.status === "UNKNOWN" ? "SELL_UNKNOWN" : "SELL_PENDING") : pos?.exitLatched ? "LATCHED" : "NONE",
        openOrders: mine.map((i) => ({ orderId: i.orderId, side: i.side, qty: i.qty, filledQty: i.filledQty, status: i.status })),
      };
    });
  return {
    exportedAtMs,
    mode: s.mode,
    simulated: true,
    riskHalted: s.riskHalted,
    awaitingResume: s.awaitingResume,
    entryBlockReasons: engine.entryBlockReasons(),
    cashCents: s.ledger.cashCents,
    reservedCents: engine.reservedCents(),
    freeCashCents: engine.freeCashCents(),
    openingCashCents: s.ledger.openingCashCents,
    perBuyBudgetCents: engine.perBuyBudgetCents(),
    filledBuysToday: s.ledger.filledBuysToday,
    maxFilledBuysPerDay: engine.profile.maxFilledBuysPerDay,
    pendingEntrySlots: engine.pendingEntrySlots(),
    exposureCents: engine.exposureCents(),
    dailyLossCents: engine.dailyLossCents(),
    lossLimitCents: pct(s.ledger.openingEquityCents, engine.profile.lossHaltBps),
    totalExposureCapCents: pct(s.ledger.openingEquityCents, engine.profile.totalExposureCapBps),
    contracts,
  };
}
