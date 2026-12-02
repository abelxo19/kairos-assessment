// Order book helpers. Books hold YES bids and NO bids only. A YES buying ask
// is 100 minus a NO bid; selling uses YES bids.
import type { Level } from "./types";

const positive = (levels: Level[]) => levels.filter(([p, q]) => p > 0 && q > 0);

/** YES bids, best (highest) first. */
export function sortedYesBids(yesBids: Level[]): Level[] {
  return positive(yesBids).sort((a, b) => b[0] - a[0]);
}

export function bestYesBid(yesBids: Level[]): number | undefined {
  return sortedYesBids(yesBids)[0]?.[0];
}

/** YES asks derived from NO bids, best (lowest) first. */
export function yesAsks(noBids: Level[]): Level[] {
  return positive(noBids)
    .map(([p, q]): Level => [100 - p, q])
    .sort((a, b) => a[0] - b[0]);
}

export function bestYesAsk(noBids: Level[]): number | undefined {
  return yesAsks(noBids)[0]?.[0];
}

/** Buying depth at or below the cap, from eligible NO levels. */
export function buyDepthAtOrBelow(noBids: Level[], capCents: number): number {
  return yesAsks(noBids)
    .filter(([p]) => p <= capCents)
    .reduce((sum, [, q]) => sum + q, 0);
}

/** Lowest acceptable sell price: max(min price, best YES bid - band). */
export function sellFloor(yesBids: Level[], bandCents: number, minPriceCents: number): number | undefined {
  const best = bestYesBid(yesBids);
  return best === undefined ? undefined : Math.max(minPriceCents, best - bandCents);
}

/** Positive YES depth at or above the sell floor. */
export function qualifyingSellDepth(yesBids: Level[], bandCents: number, minPriceCents: number): number {
  const floor = sellFloor(yesBids, bandCents, minPriceCents);
  if (floor === undefined) return 0;
  return sortedYesBids(yesBids)
    .filter(([p]) => p >= floor)
    .reduce((sum, [, q]) => sum + q, 0);
}

/**
 * Gross proceeds from selling qty into the YES bids, best first. Quantity the
 * book cannot absorb contributes zero. Dividing by qty gives B(q); the engine
 * compares totals for the same q so it never needs fractions.
 */
export function grossProceeds(yesBids: Level[], qty: number): number {
  let left = qty;
  let total = 0;
  for (const [price, size] of sortedYesBids(yesBids)) {
    if (left <= 0) break;
    const take = Math.min(left, size);
    total += take * price;
    left -= take;
  }
  return total;
}
