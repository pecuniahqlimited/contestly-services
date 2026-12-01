import type { Party } from "@contestly/db";
import { splitIdOf } from "@contestly/shared";

/**
 * A party row as anyone may see it. Never the person behind the host (only publicHost() names a host, ADR 0001),
 * the limits or prize rules it was created under, or its fee; the questions go out as questionDisclosure().
 */
function publicParty(p: Party) {
  const { createdByUserId: _creator, liveAt: _live, endedAt: _ended, limits: _limits, hostRules: _rules, feeKobo: _fee, ...view } = p;
  return { ...view, splitId: splitIdOf(p.split) };
}

/** publicParty() for a list. */
export async function publicParties(list: Party[]) {
  return list.map(publicParty);
}
