/**
 * The linked-winner hold (ADR 0020 §9), pure: host-funded cash prizes are the only way money moves between people in
 * a party, and the host knows every answer, so a winner linked to the host whose cash prize is above the threshold
 * has it held for an admin. Everyone else is paid as normal. Also the reject rule's arithmetic: who a rejected
 * prize passes to, and an even refund.
 */

/** Whether a cash prize is held: the winner is linked to the host in any way, and the prize is above the threshold. */
export const holdsPrize = (links: readonly string[], amountKobo: number, thresholdKobo: number) => links.length > 0 && amountKobo > thresholdKobo;

/** A seat at settlement: its final rank (null if unranked) and whether it can be paid a prize at all. */
export interface PlacedSeat {
  userId: string;
  rank: number | null;
  eligible: boolean;
}

/**
 * Who a rejected prize passes to: the best-ranked eligible seat that hasn't been paid a prize in this party and
 * isn't excluded (the rejected winner, anyone whose prize was rejected before). Null when there's nobody.
 */
export function nextPlaced(seats: PlacedSeat[], paid: ReadonlySet<string>, excluded: ReadonlySet<string>): string | null {
  const next = seats
    .filter((s) => s.rank !== null && s.eligible && !paid.has(s.userId) && !excluded.has(s.userId))
    .sort((a, b) => a.rank! - b.rank!)[0];
  return next?.userId ?? null;
}

/** `amount` split evenly across `n` shares, floored, the remainder to the first: always sums to `amount`. */
export function evenShares(amount: number, n: number): number[] {
  if (n <= 0) return [];
  const each = Math.floor(amount / n);
  const shares = Array.from({ length: n }, () => each);
  shares[0] += amount - each * n;
  return shares;
}
