// A scripted local exchange. It never opens a socket; each order follows a
// script written in a fixture or test, and its fills and outcomes are queued as
// engine events with simulated receive times.
import type { Clock, ExchangeAdapter, PlaceOrder, SubmitAck } from "../engine/infra";
import type { EngineEvent, FillEvent, OrderOutcomeEvent } from "../engine/types";

export interface ScriptedFill {
  qty: number;
  priceCents: number;
  /** Defaults to 1 cent per contract, the mock fee rule. */
  feeCents?: number;
  executedAfterMs?: number;
  receivedAfterMs?: number;
}

export interface OrderScript {
  /** "reject" = venue refuses it (zero fill), "error" = submit call fails (outcome unknown). */
  submit?: "accept" | "reject" | "error";
  fills?: ScriptedFill[];
  /** Final status after the fills. Omit to leave the order without any outcome. */
  outcome?: { status: "TERMINAL" | "UNKNOWN"; filledQty?: number; receivedAfterMs?: number };
  /** What a later reconcile reports. */
  onReconcile?: { status: "TERMINAL"; filledQty: number; receivedAfterMs?: number };
}

const DEFAULT_SCRIPT: OrderScript = { submit: "accept", fills: [], outcome: { status: "TERMINAL", filledQty: 0 } };

export class ScriptedExchange implements ExchangeAdapter {
  readonly calls: Array<{ kind: "submit" | "cancel" | "reconcile"; orderId: string; atMs: number }> = [];
  private outbox: EngineEvent[] = [];
  /** Optional hook that holds a submit open, used to test concurrent admission. */
  beforeSubmitAck?: (order: PlaceOrder) => Promise<void>;

  constructor(
    private readonly clock: Clock,
    private readonly scripts: Record<string, OrderScript> = {},
  ) {}

  setScript(orderId: string, script: OrderScript) {
    this.scripts[orderId] = script;
  }

  async submit(order: PlaceOrder): Promise<SubmitAck> {
    const now = this.clock.now();
    this.calls.push({ kind: "submit", orderId: order.orderId, atMs: now });
    if (this.beforeSubmitAck) await this.beforeSubmitAck(order);
    const script = this.scripts[order.orderId] ?? DEFAULT_SCRIPT;
    if (script.submit === "error") throw new Error("simulated transport error");
    if (script.submit === "reject") return { accepted: false, orderId: order.orderId, reason: "SCRIPTED_REJECT" };

    let filled = 0;
    (script.fills ?? []).forEach((f, n) => {
      filled += f.qty;
      const fill: FillEvent = {
        type: "FILL",
        fillId: `${order.orderId}-f${n + 1}`,
        orderId: order.orderId,
        side: order.side,
        qty: f.qty,
        priceCents: f.priceCents,
        feeCents: f.feeCents ?? f.qty,
        executedAtMs: now + (f.executedAfterMs ?? 5),
        receivedAtMs: now + (f.receivedAfterMs ?? 10),
      };
      this.outbox.push(fill);
    });
    if (script.outcome) {
      const outcome: OrderOutcomeEvent = {
        type: "ORDER_OUTCOME",
        orderId: order.orderId,
        status: script.outcome.status,
        filledQty: script.outcome.status === "TERMINAL" ? (script.outcome.filledQty ?? filled) : undefined,
        receivedAtMs: now + (script.outcome.receivedAfterMs ?? 20),
      };
      this.outbox.push(outcome);
    }
    return { accepted: true, orderId: order.orderId };
  }

  async cancel(orderId: string) {
    this.calls.push({ kind: "cancel", orderId, atMs: this.clock.now() });
  }

  async reconcile(orderId: string) {
    const now = this.clock.now();
    this.calls.push({ kind: "reconcile", orderId, atMs: now });
    const r = this.scripts[orderId]?.onReconcile;
    if (r)
      this.outbox.push({
        type: "ORDER_OUTCOME",
        orderId,
        status: r.status,
        filledQty: r.filledQty,
        receivedAtMs: now + (r.receivedAfterMs ?? 10),
      });
  }

  /** Events produced since the last drain, for the runner to feed back in time order. */
  drain(): EngineEvent[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  submits() {
    return this.calls.filter((c) => c.kind === "submit");
  }
}
