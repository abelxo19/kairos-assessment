// Read-only engine status for one snapshot. Nothing here can send an order.
// When `previous` is given, values that changed since that snapshot are marked.
import type { PanelContract, PanelSnapshot } from "../../src/engine/panelSnapshot";
import { REASON_TEXT, usd } from "./describe";

const MODE_TEXT: Record<string, string> = {
  LIVE: "Guarded buys and verified exits allowed.",
  EXIT_ONLY: "No new buys. Approved exits continue.",
  OFF: "No simulated writes at all.",
  DEMO: "Separate ledger. No production management.",
  STOPPING: "Only cancelling existing orders.",
};

const EXIT_TEXT: Record<PanelContract["exitState"], string> = {
  NONE: "Stop not triggered",
  LATCHED: "Stop latched, waiting for a sellable book",
  SELL_PENDING: "Exit sell working",
  SELL_UNKNOWN: "Exit sell UNKNOWN, no new sell until reconciled",
};

export function StatusPanel({ snapshot: s, previous }: { snapshot: PanelSnapshot; previous?: PanelSnapshot }) {
  const blocked = s.entryBlockReasons.length > 0;
  const changed = (key: keyof PanelSnapshot) => previous !== undefined && JSON.stringify(previous[key]) !== JSON.stringify(s[key]);
  const lossShare = s.dailyLossCents === null ? 0 : Math.min(1, s.dailyLossCents / s.lossLimitCents);

  return (
    <div className="status" aria-label="Simulated engine status">
      <div className="cards">
        <section className={`card${changed("mode") ? " changed" : ""}`} aria-labelledby="mode-h">
          <h2 id="mode-h">Simulated mode</h2>
          <p className={`mode${s.mode === "LIVE" ? "" : " alert-text"}`} data-testid="mode">
            {s.mode.replace("_", "-")}
          </p>
          <p className="muted small">{MODE_TEXT[s.mode]}</p>
        </section>

        <section className={`card${changed("entryBlockReasons") ? " changed" : ""}`} aria-labelledby="entry-h">
          <h2 id="entry-h">New entries</h2>
          <p className={blocked ? "big alert-text" : "big"} data-testid="entry-state">
            {blocked ? "Blocked" : "Allowed"}
          </p>
          {blocked ? (
            <ul className="reasons">
              {s.entryBlockReasons.map((r) => (
                <li key={r}>
                  <code>{r}</code>
                  <span>{REASON_TEXT[r] ?? ""}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">A fresh signal still has to pass every guard.</p>
          )}
        </section>

        <section className={`card${changed("dailyLossCents") || changed("riskHalted") ? " changed" : ""}`} aria-labelledby="loss-h">
          <h2 id="loss-h">Daily loss</h2>
          <p className={s.riskHalted ? "big alert-text" : "big"} data-testid="loss">
            {s.dailyLossCents === null ? "Not verifiable" : usd(s.dailyLossCents)}
            <span className="of"> of {usd(s.lossLimitCents)} limit</span>
          </p>
          <Meter share={lossShare} alert={s.riskHalted || lossShare >= 1} label="Daily loss against the 5% halt limit" />
          <p className="small">
            {s.riskHalted ? (
              <strong className="alert-text">RISK HALTED. Buys blocked until the owner clears it.</strong>
            ) : s.dailyLossCents === null ? (
              <span className="muted">Waiting for a valuation mark after the last fill.</span>
            ) : (
              <span className="muted">Halts at 5% of opening equity (equality triggers).</span>
            )}
          </p>
        </section>
      </div>

      <section aria-labelledby="money-h">
        <h2 id="money-h" className="section-h">Cash, reservations and limits</h2>
        <div className="stats">
          <Stat label="Cash" value={usd(s.cashCents)} testId="cash" changed={changed("cashCents")} />
          <Stat label="Reserved" value={usd(s.reservedCents)} testId="reserved" changed={changed("reservedCents")} />
          <Stat label="Free cash" value={usd(s.freeCashCents)} changed={changed("freeCashCents")} />
          <Stat label="Exposure" value={`${usd(s.exposureCents)}`} note={`cap ${usd(s.totalExposureCapCents)}`} changed={changed("exposureCents")} />
          <Stat label="Opening cash D" value={usd(s.openingCashCents)} note="frozen for the day" />
          <Stat label="Per-buy limit" value={usd(s.perBuyBudgetCents)} note="1% of D, fees included" />
        </div>
        <div className={`quota${changed("filledBuysToday") || changed("pendingEntrySlots") ? " changed" : ""}`}>
          <div className="quota-row">
            <span className="label">Filled buys today</span>
            <span className="value" data-testid="buys">
              {s.filledBuysToday} / {s.maxFilledBuysPerDay}
            </span>
            <span className="muted small">{s.pendingEntrySlots} pending slot(s)</span>
          </div>
          <Meter share={(s.filledBuysToday + s.pendingEntrySlots) / s.maxFilledBuysPerDay} alert={false} label="Filled buys out of 100" />
        </div>
      </section>

      <section aria-labelledby="pos-h">
        <h2 id="pos-h" className="section-h">Positions and exits</h2>
        {s.contracts.length === 0 ? (
          <p className="muted empty">No held positions or open orders.</p>
        ) : (
          <div className="positions">
            {s.contracts.map((c) => (
              <Position key={c.ticker} c={c} changed={previous !== undefined && JSON.stringify(previous.contracts.find((p) => p.ticker === c.ticker)) !== JSON.stringify(c)} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function Position({ c, changed }: { c: PanelContract; changed: boolean }) {
  const alert = c.exitState !== "NONE";
  return (
    <article className={`card position${changed ? " changed" : ""}`} aria-label={`Contract ${c.ticker}`}>
      <header>
        <strong>{c.ticker}</strong>
        <span className="muted small">{c.gameId}</span>
      </header>
      <dl>
        <div>
          <dt>Held</dt>
          <dd data-testid={`held-${c.ticker}`}>{c.heldQty}</dd>
        </div>
        <div>
          <dt>Stop reference B_entry(q)</dt>
          <dd>
            {c.stopReferenceCents === null ? "n/a" : `${usd(c.stopReferenceCents)} for ${c.heldQty} (${c.stopReferencePerContractCents}¢ each)`}
            {c.entryBookId && <span className="muted small block">from entry book {c.entryBookId}</span>}
          </dd>
        </div>
      </dl>
      <p className={`exit${alert ? " alert-text" : ""}`}>{EXIT_TEXT[c.exitState]}</p>
      {c.openOrders.length > 0 && (
        <ul className="orders small">
          {c.openOrders.map((o) => (
            <li key={o.orderId}>
              {o.side} {o.filledQty}/{o.qty} · <span className={o.status === "UNKNOWN" ? "alert-text" : ""}>{o.status}</span> · <code>{o.orderId}</code>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function Stat({ label, value, note, testId, changed }: { label: string; value: string; note?: string; testId?: string; changed?: boolean }) {
  return (
    <div className={`stat${changed ? " changed" : ""}`}>
      <span className="label">{label}</span>
      <span className="value" data-testid={testId}>
        {value}
      </span>
      {note && <span className="muted small">{note}</span>}
      {changed && <span className="sr-only">(changed this step)</span>}
    </div>
  );
}

function Meter({ share, alert, label }: { share: number; alert: boolean; label: string }) {
  const pct = Math.round(Math.max(0, Math.min(1, share)) * 100);
  return (
    <div className="meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div className={alert ? "fill alert-bg" : "fill"} style={{ width: `${pct}%` }} />
    </div>
  );
}
