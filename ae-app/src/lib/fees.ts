// What a payment costs and what arrives, in base units (lib/formatting.ts:
// one point is 100,000,000).
//
// The node takes the fee out of the amount a payment carries: the person paid
// gets the amount minus 0.5% (ae-node core/transaction.ts deriveSpendValue). So
// that the amount a person types is the amount that arrives, the wallet puts
// the fee on top: it sends the smallest amount whose share after the fee is
// exactly what was typed. Nothing about the chain changes; the node checks a
// payment the same way as before.
//
// Daily points spent by an account that is not yet fully proven human are
// worth only its percent human; the rest burns (white paper section 7). The
// same mirror of the node's arithmetic covers that, so "they get" is always
// what the node will deliver.

/** The node's fee: TRANSACTION_FEE_RATE / FEE_DENOMINATOR in ae-node core/constants.ts (0.5%). */
const FEE_RATE = 50n;
const FEE_DENOMINATOR = 10_000n;

export interface SpendValue {
  /** What the person paid receives. */
  net: bigint;
  /** The fee, to the miners. */
  fee: bigint;
  /** Lost because the payer is not yet fully proven human. */
  burned: bigint;
}

/** Whether the payer's percent human cuts what this payment is worth. */
function discounted(pointType: string, senderType: string): boolean {
  return pointType !== 'earned' && senderType === 'individual';
}

/**
 * What a payment of `amount` delivers: the same steps, in the same order, as
 * the node's deriveSpendValue (each division rounds down, exactly as there).
 */
export function spendValue(amount: bigint, pointType: string, senderType: string, percentHuman: number): SpendValue {
  const ph = BigInt(Math.max(0, Math.min(100, Math.floor(percentHuman))));
  const effective = discounted(pointType, senderType) ? (amount * ph) / 100n : amount;
  const fee = (effective * FEE_RATE) / FEE_DENOMINATOR;
  return { net: effective - fee, fee, burned: amount - effective };
}

/**
 * The amount to send so that exactly `arrive` reaches the person paid: the
 * smallest amount whose net is at least `arrive`. What arrives only ever grows
 * by one base unit at a time as the amount grows, so that net is exactly
 * `arrive`. Null when nothing can arrive (daily points from an account at 0%
 * human all burn).
 */
export function amountToSend(arrive: bigint, pointType: string, senderType: string, percentHuman: number): bigint | null {
  if (arrive <= 0n) return null;
  const ph = discounted(pointType, senderType) ? Math.max(0, Math.min(100, Math.floor(percentHuman))) : 100;
  if (ph === 0) return null;
  const net = (a: bigint) => spendValue(a, pointType, senderType, percentHuman).net;
  let lo = arrive;
  // Enough to cover the fee and the burn, with room for the rounding.
  let hi = (arrive * 100n * FEE_DENOMINATOR) / (BigInt(ph) * (FEE_DENOMINATOR - FEE_RATE)) + 1_000n;
  while (net(hi) < arrive) hi *= 2n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (net(mid) >= arrive) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}
