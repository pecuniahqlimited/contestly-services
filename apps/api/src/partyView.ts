import type { Party } from "@contestly/db";
import { cancellationOf, splitIdOf } from "@contestly/shared";

/**
 * A party row as anyone may see it. Never the person behind the host (only publicHost() names a host, ADR 0001),
 * the limits or prize rules it was created under, its fee, its "Something else" text (admins only), or the host's cancel note (`cancellation` says why instead); the questions go out as questionDisclosure().
 */
function publicParty(p: Party) {
  const {
    createdByUserId: _creator, liveAt: _live, endedAt: _ended, limits: _limits, hostRules: _rules, feeKobo: _fee,
    cancelledByUserId: _canceller, cancelReason: _note, cancelCode: _code, cancelCounts: _counts, laneOther: _other, ...view
  } = p;
  return { ...view, splitId: splitIdOf(p.split), cancellation: cancellationOf(p) };
}

/** publicParty() for a list. */
export async function publicParties(list: Party[]) {
  return list.map(publicParty);
}
