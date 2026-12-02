// Read-only status panel. It only displays a replay-exported snapshot; there
// are no buttons and nothing here can send an order.
import type { PanelSnapshot } from "../../src/engine/panelSnapshot";

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Plain-language text for each block reason, so nobody has to remember the codes. */
export const REASON_TEXT: Record<string, string> = {
  MODE_EXIT_ONLY: "Exit-only mode: no new buys, exits continue.",
  MODE_OFF: "Off: no simulated writes at all.",
  MODE_DEMO: "Demo: separate ledger, no production management.",
  MODE_STOPPING: "Stopping: only cancelling existing orders.",
  RISK_HALTED: "Daily loss reached 5% of opening equity. Restart, deposits and price recovery do not clear it.",
  AWAITING_RESUME: "Recovered from saved state. An operator RESUME is needed before new entries.",
  DAY_BASELINE_MISSING: "New UTC day without a fresh opening baseline.",
  VALUATION_STALE: "Positions changed since the last liquidation mark.",
  DAILY_BUY_QUOTA_REACHED: "100 filled buy orders (including pending slots) reached for today.",
  CONTRACT_SLOTS_FULL: "All 20 contract slots are in use.",
};

const EXIT_TEXT: Record<string, string> = {
  NONE: "Not triggered",
  LATCHED: "Latched, waiting for a sellable book",
  SELL_PENDING: "Sell order pending",
  SELL_UNKNOWN: "Sell status unknown, no new sell until reconciled",
};

export function StatusPanel({ snapshot: s }: { snapshot: PanelSnapshot }) {
  const blocked = s.entryBlockReasons.length > 0;
  return (
    <main className="panel" aria-label="Simulated engine status">
      <p className="banner">Simulation only. Local fixtures, no exchange connection, no real orders.</p>

      <header className="head">
        <div>
          <span className="label">Simulated mode</span>
          <h1 className="mode" data-testid="mode">{s.mode.replace("_", "-")}</h1>
        </div>
        <span className={blocked ? "pill alert" : "pill"} data-testid="entry-state">
          {blocked ? "Entries blocked" : "Entries allowed"}
        </span>
      </header>

      <section aria-labelledby="blocks">
        <h2 id="blocks">Entry blocks</h2>
        {blocked ? (
          <ul className="reasons">
            {s.entryBlockReasons.map((r) => (
              <li key={r}>
                <code>{r}</code> {REASON_TEXT[r] ?? ""}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None. New entries still need a fresh signal and every guard to pass.</p>
        )}
      </section>

      <section aria-labelledby="money" className="grid">
        <h2 id="money" className="span">Cash and limits</h2>
        <Stat label="Cash" value={usd(s.cashCents)} testId="cash" />
        <Stat label="Reserved" value={usd(s.reservedCents)} testId="reserved" />
        <Stat label="Free cash" value={usd(s.freeCashCents)} />
        <Stat label="Filled buys today" value={`${s.filledBuysToday} / ${s.maxFilledBuysPerDay}`} testId="buys" />
        <Stat label="Pending entry slots" value={String(s.pendingEntrySlots)} />
        <Stat label="Exposure" value={usd(s.exposureCents)} />
        <Stat label="Opening cash D (frozen)" value={usd(s.openingCashCents)} />
        <Stat label="Per-buy limit (1% of D)" value={usd(s.perBuyBudgetCents)} />
        <Stat label="Daily loss" value={s.dailyLossCents === null ? "Not verifiable" : usd(s.dailyLossCents)} />
      </section>

      <section aria-labelledby="positions">
        <h2 id="positions">Positions and exits</h2>
        {s.contracts.length === 0 ? (
          <p className="muted">No held positions or open orders.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Contract</th>
                <th scope="col">Held</th>
                <th scope="col">Stop reference B_entry(q)</th>
                <th scope="col">Exit state</th>
              </tr>
            </thead>
            <tbody>
              {s.contracts.map((c) => (
                <tr key={c.ticker}>
                  <td>
                    {c.ticker}
                    <span className="sub">{c.gameId}</span>
                  </td>
                  <td>{c.heldQty}</td>
                  <td>
                    {c.stopReferenceCents === null
                      ? "n/a"
                      : `${usd(c.stopReferenceCents)} for ${c.heldQty} (${c.stopReferencePerContractCents}¢ each)`}
                    {c.entryBookId && <span className="sub">from book {c.entryBookId}</span>}
                  </td>
                  <td className={c.exitState === "NONE" ? "" : "alert-text"}>{EXIT_TEXT[c.exitState]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <footer className="muted">Snapshot exported at {new Date(s.exportedAtMs).toISOString()} (simulated clock).</footer>
    </main>
  );
}

function Stat({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span className="value" data-testid={testId}>
        {value}
      </span>
    </div>
  );
}
