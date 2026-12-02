// Turns engine codes into short sentences for the panel, so a viewer never
// has to remember what a code means.
import type { AuditEntry, Command } from "../../src/engine/types";

export const usd = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
export const utcTime = (ms: number) => new Date(ms).toISOString().slice(11, 23) + " UTC";

export const REASON_TEXT: Record<string, string> = {
  MODE_LIVE: "Live mode.",
  MODE_EXIT_ONLY: "Exit-only mode: no new buys, exits continue.",
  MODE_OFF: "Off: no simulated writes at all.",
  MODE_DEMO: "Demo: separate ledger, no production management.",
  MODE_STOPPING: "Stopping: only cancelling existing orders.",
  RISK_HALTED: "Daily loss reached 5% of opening equity. Restart, deposits and price recovery do not clear it.",
  AWAITING_RESUME: "Recovered from saved state. An operator RESUME is needed before new entries.",
  DAY_BASELINE_MISSING: "New UTC day without a fresh opening baseline.",
  VALUATION_STALE: "Positions changed since the last valuation mark.",
  DAILY_BUY_QUOTA_REACHED: "100 filled buy orders (counting pending slots) reached today.",
  CONTRACT_SLOTS_FULL: "All 20 contract slots are in use.",
  ASK_ABOVE_CAP: "The YES ask was above the 80¢ cap.",
  NO_ASK: "No YES ask in the book.",
  BOOK_MISSING: "No order book for this contract yet.",
  BOOK_STALE: "The order book was older than 2 seconds.",
  POSITION_HELD: "A position is already held here. Never top up.",
  ORDER_UNRESOLVED: "An order on this contract is still unresolved.",
  COOLDOWN: "Inside the 60-second cooldown.",
  SELL_DEPTH_INSUFFICIENT: "Not enough YES bid depth within 2¢ of the best bid to exit the planned size.",
  INSUFFICIENT_PER_BUY_BUDGET: "The 1% per-buy budget cannot fit one contract.",
  INSUFFICIENT_FREE_CASH: "Not enough free cash for one contract.",
  INSUFFICIENT_DAILY_SPEND: "Daily gross spending room cannot fit one contract.",
  INSUFFICIENT_TOTAL_EXPOSURE: "The 20% total exposure cap cannot fit one contract.",
  INSUFFICIENT_GAME_EXPOSURE: "The 2% per-game exposure cap cannot fit one contract.",
  NO_BIDS: "No YES bids, so nothing can be sold.",
  RETRY_GAP: "Less than 2 seconds since the last sell finished.",
  SELL_PENDING: "A sell order is already working.",
  SELL_UNKNOWN: "The last sell's status is unknown. No new sell until it is reconciled.",
  DUPLICATE_ID: "This event ID was already seen.",
  OUT_OF_ORDER: "Sequence number is not newer than the last one on this stream.",
  FUTURE_TIMESTAMP: "Execution time is in the future.",
  STALE: "Older than 2 seconds.",
  STARTUP_HIGH: "First price seen was already 80¢ or higher.",
  NOT_ARMED: "No qualifying low (79¢ or less) armed this contract.",
  ARM_EXPIRED: "The 60-second arm window had passed.",
};

const reason = (r?: string) => (r ? (REASON_TEXT[r] ?? r) : "");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const d = (a: AuditEntry) => (a.detail ?? {}) as Record<string, any>;

export interface Line {
  text: string;
  tone: "alert" | "normal";
}

/** One sentence per audit entry. "alert" marks skips, blocks, rejections and halts. */
export function describeAudit(a: AuditEntry): Line {
  const t = a.ticker ? `${a.ticker}: ` : "";
  const x = d(a);
  const n = (text: string): Line => ({ text: t + text, tone: "normal" });
  const al = (text: string): Line => ({ text: t + text, tone: "alert" });
  switch (a.kind) {
    case "ARMED":
      return n(`armed by a ${x.priceCents}¢ trade until ${utcTime(x.armedUntilMs)}.`);
    case "ARM_RENEWED":
      return n(`arm renewed by a newer ${x.priceCents}¢ low.`);
    case "ARM_IGNORED":
      return al(`low ignored. ${reason(a.reason)}`);
    case "ARM_CONSUMED":
      return n(`crossed to ${x.priceCents}¢. The arm is used up.`);
    case "CROSS_IGNORED":
      return al(`no entry. ${reason(a.reason)}`);
    case "EVENT_REJECTED":
      return al(`event ${x.id} rejected. ${reason(a.reason)}`);
    case "ENTRY_SKIPPED": {
      const all = (x.allReasons as string[] | undefined) ?? [];
      const extra = all.length > 1 ? ` Also: ${all.slice(1).join(", ")}.` : "";
      return al(`entry skipped. ${reason(a.reason)}${extra} Cooldown runs to ${utcTime(x.cooldownUntilMs)}.`);
    }
    case "ENTRY_ADMITTED":
      return n(`buy admitted: ${x.qty} contracts, ${usd(x.reservedCents)} reserved (ask ${x.askCents}¢).`);
    case "ORDER_ACKED":
      return n(`order ${a.orderId} acknowledged. Not a fill.`);
    case "ORDER_REJECTED":
      return al(`order ${a.orderId} rejected by the exchange.`);
    case "ORDER_UNKNOWN":
      return al(`order ${a.orderId} status UNKNOWN. Its reservation and slot stay held.`);
    case "ORDER_TERMINAL":
      return n(`order ${a.orderId} finished: ${x.reportedFilledQty} filled.`);
    case "RESERVATION_RELEASED":
      return n(`${usd(x.releasedCents)} of unused reservation released.`);
    case "ENTRY_SLOT_RELEASED":
      return n(`pending entry slot released.`);
    case "ENTRY_UNSUCCESSFUL":
      return al(`nothing filled. Cooldown runs to ${utcTime(x.cooldownUntilMs)}.`);
    case "FILL_APPLIED":
      return n(`${String(x.side).toLowerCase()} fill ${x.qty} @ ${x.priceCents}¢ (fee ${x.feeCents}¢).`);
    case "FILL_DUPLICATE":
      return al(`duplicate fill ${x.fillId} ignored.`);
    case "FILL_UNATTRIBUTED":
      return al(`fill for an unknown order ignored.`);
    case "FILL_REJECTED":
      return al(`fill refused (${a.reason}). The order is now UNKNOWN.`);
    case "POSITION_CLOSED":
      return n(`position closed. Cooldown runs to ${utcTime(x.cooldownUntilMs)}.`);
    case "STOP_HELD":
      return n(`stop holds: ${usd(x.proceedsNowCents)} available vs ${usd(x.proceedsEntryCents)} reference for ${x.qty}.`);
    case "EXIT_LATCHED":
      return al(`stop triggered: ${usd(x.proceedsNowCents)} < ${usd(x.proceedsEntryCents)} for ${x.qty}. Exit latched.`);
    case "EXIT_SUBMITTED":
      return n(`sell ${x.qty} submitted, floor ${x.floorCents}¢.`);
    case "EXIT_BLOCKED":
      return al(`exit waiting. ${reason(a.reason)}`);
    case "OUTCOME_DUPLICATE":
      return al(`duplicate outcome for ${a.orderId} ignored.`);
    case "OUTCOME_UNATTRIBUTED":
      return al(`outcome for an unknown order ignored.`);
    case "MODE_CHANGED":
      return x.to === "LIVE" ? n(`Mode ${x.from} → ${x.to}.`) : al(`Mode ${x.from} → ${x.to} (${a.reason}).`);
    case "PAUSE_NO_CHANGE":
      return n(`Pause changes nothing in ${String(a.reason).replace("MODE_", "")}.`);
    case "STOP_NO_CHANGE":
      return n(`Stop changes nothing in ${String(a.reason).replace("MODE_", "")}.`);
    case "RESUMED":
      return n(x.clearedRecoveryGate ? "Resume cleared the recovery gate." : "Resume received.");
    case "RESUME_LIMITED":
      return al("Resume cannot clear a risk halt.");
    case "MARK_APPLIED":
      return n(`Valuation L set to ${usd(x.liquidationValueCents)}.`);
    case "ALLOCATION_APPLIED":
      return n(`External flow ${usd(x.amountCents)}. Cash and F move together, D stays frozen.`);
    case "RISK_HALTED":
      return al(`RISK HALT: daily loss ${usd(x.lossCents)} reached the ${usd(x.limitCents)} limit.`);
    case "RECOVERED":
      return al(`Recovered from saved state with ${x.openIntents} open order(s). New entries wait for RESUME.`);
    case "WRITE_SUPPRESSED":
      return al(`${x.command} suppressed in ${String(a.reason).replace("MODE_", "")}.`);
    default:
      return n(`${a.kind}${a.reason ? ` (${a.reason})` : ""}`);
  }
}

export function describeCommand(c: Command): string {
  switch (c.kind) {
    case "PLACE_ORDER":
      return `${c.side} ${c.qty} ${c.ticker} IOC ${c.side === "BUY" ? "at most" : "at least"} ${c.limitPriceCents}¢ (${c.orderId})`;
    case "CANCEL_ORDER":
      return `Cancel ${c.orderId}`;
    case "RECONCILE_ORDER":
      return `Reconcile ${c.orderId} (read only)`;
  }
}
