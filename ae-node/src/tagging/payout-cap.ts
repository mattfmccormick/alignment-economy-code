// How much each tag may actually spend when it pays out at the day boundary.
//
// A tag row records the share of the DAILY allocation it claims (for example
// 96 of the 144 supportive points), fixed when the tags were submitted. By the
// time the day boundary pays it out, the tagger may hold less than that:
// supportive and ambient points can be sent in an ordinary transaction during
// the day, and an account that was never minted holds none at all. Paying the
// claim regardless created the missing points out of nothing (STATE-OF-THE-CODE
// 2026-10, section 3 item 4).
//
// The rule: a tagger's tags together can never spend more than the tagger holds
// of that point type at finalization. Supportive and ambient are capped
// separately, each against its own balance.
//
// When the tagger holds less than the tags claim, every tag is scaled down by
// the same fraction (held / claimed). We chose proportional scaling over
// "pay tags in id order until the money runs out" because tag ids are hashes:
// id order is effectively random, so paying in that order would decide which
// maker gets paid by coin flip. Scaling keeps the split the tagger actually
// reported (2 hours on the desk, 1 on the lamp stays 2:1).
//
// Math is bigint only, so every node gets the same answer:
//   spend_i = claim_i * held / claimed      (rounded down)
// Rounding remainder: the base units lost to rounding (fewer than the number
// of tags) are not paid to anyone. They stay in the tagger's balance and burn
// with the rest of the unspent balance when finalization ends. That is the
// conservative choice: rounding can only ever pay out less, never more.

/**
 * Cap a tagger's claims at what they hold.
 *
 * @param claims what each tag claims, in the caller's canonical (id) order
 * @param held   the tagger's balance of this point type right now
 * @returns what each tag may spend, same order; the sum never exceeds `held`
 */
export function capTagSpends(claims: readonly bigint[], held: bigint): bigint[] {
  // Claims are always positive in practice (they come from positive minutes).
  // Treat anything else as zero rather than let it offset a real claim.
  const safe = claims.map((c) => (c > 0n ? c : 0n));
  const claimed = safe.reduce((sum, c) => sum + c, 0n);
  const available = held > 0n ? held : 0n;
  if (claimed <= available) return safe;
  // claimed > available >= 0, so claimed is positive and the division is safe.
  return safe.map((c) => (c * available) / claimed);
}
