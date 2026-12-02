// Small pieces the engine depends on: an injected clock, the serial admission
// queue, the adapter contract and durable JSON storage.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AuditEntry, Command, EngineState } from "./types";

export interface Clock {
  now(): number;
}

/** Test and replay clock. Nothing in the engine sleeps; time only moves when set. */
export class ManualClock implements Clock {
  constructor(private ms: number) {}
  now() {
    return this.ms;
  }
  set(ms: number) {
    this.ms = ms;
  }
  advance(deltaMs: number) {
    this.ms += deltaMs;
  }
}

/**
 * Runs async jobs one at a time in arrival order. Every engine event goes
 * through it, so the check -> reserve -> persist -> dispatch sequence for an
 * entry cannot interleave with another request, even across awaits.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export type PlaceOrder = Extract<Command, { kind: "PLACE_ORDER" }>;

export interface SubmitAck {
  /** false = the venue rejected the order outright (a confirmed zero fill). */
  accepted: boolean;
  orderId: string;
  reason?: string;
}

/** The local exchange boundary. Fills and outcomes come back as engine events. */
export interface ExchangeAdapter {
  submit(order: PlaceOrder): Promise<SubmitAck>;
  cancel(orderId: string): Promise<void>;
  reconcile(orderId: string): Promise<void>;
}

export interface StateStore {
  save(state: EngineState): Promise<void>;
}

export class MemoryStore implements StateStore {
  saved: string | null = null;
  saves = 0;
  async save(state: EngineState) {
    this.saved = JSON.stringify(state);
    this.saves += 1;
  }
  load(): EngineState {
    if (!this.saved) throw new Error("nothing saved");
    return JSON.parse(this.saved) as EngineState;
  }
}

/** JSON file store. Writes a temp file then renames it so a crash never leaves half a file. */
export class JsonFileStore implements StateStore {
  constructor(private path: string) {}
  async save(state: EngineState) {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.path);
  }
  load(): EngineState {
    return JSON.parse(readFileSync(this.path, "utf8")) as EngineState;
  }
}

export interface Trace {
  commands: Command[];
  audit: AuditEntry[];
}

export const newTrace = (): Trace => ({ commands: [], audit: [] });
