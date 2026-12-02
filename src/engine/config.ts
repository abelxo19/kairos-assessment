// The authoritative mock profile from page 2 of the brief. Percentages are
// kept as basis points so every limit stays an exact integer.

export interface Profile {
  openingCashCents: number;
  openingEquityCents: number;
  maxBuyDebitBps: number; // of D, fee-inclusive
  lossHaltBps: number; // of E0, equality triggers
  totalExposureCapBps: number; // of E0
  perGameExposureCapBps: number; // of E0
  maxContractSlots: number;
  maxFilledBuysPerDay: number;
  armWindowMs: number;
  cooldownMs: number;
  maxTradeAgeMs: number;
  maxBookAgeMs: number;
  feeCentsPerContract: number;
  armMaxPriceCents: number; // a trade at or below this arms
  crossPriceCents: number; // crossing to at least this consumes the arm
  buyCapCents: number; // IOC buy limit
  sellRetryGapMs: number;
  depthBandCents: number; // best YES bid minus this is the depth / sell floor
  minPriceCents: number;
}

export const PROFILE: Profile = {
  openingCashCents: 50_000,
  openingEquityCents: 50_000,
  maxBuyDebitBps: 100,
  lossHaltBps: 500,
  totalExposureCapBps: 2_000,
  perGameExposureCapBps: 200,
  maxContractSlots: 20,
  maxFilledBuysPerDay: 100,
  armWindowMs: 60_000,
  cooldownMs: 60_000,
  maxTradeAgeMs: 2_000,
  maxBookAgeMs: 2_000,
  feeCentsPerContract: 1,
  armMaxPriceCents: 79,
  crossPriceCents: 80,
  buyCapCents: 80,
  sellRetryGapMs: 2_000,
  depthBandCents: 2,
  minPriceCents: 1,
};

/** floor(amount * bps / 10000). Floors so a limit is never rounded up. */
export function pct(amountCents: number, bps: number): number {
  return Math.floor((amountCents * bps) / 10_000);
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
