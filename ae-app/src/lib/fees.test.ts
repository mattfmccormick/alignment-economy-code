import { describe, it, expect } from 'vitest';
import { amountToSend, spendValue } from './fees';

const P = 100_000_000n; // one point

// The node's arithmetic, written out separately (ae-node core/transaction.ts
// deriveSpendValue), so a slip in fees.ts can't hide behind itself.
function nodeNet(amount: bigint, pointType: string, senderType: string, ph: number): bigint {
  const effective = pointType !== 'earned' && senderType === 'individual' ? (amount * BigInt(ph)) / 100n : amount;
  return effective - (effective * 50n) / 10_000n;
}

describe('fee on top', () => {
  it('sends enough that exactly the typed amount arrives, the fee added on top', () => {
    const send = amountToSend(24n * P, 'earned', 'individual', 100)!;
    expect(nodeNet(send, 'earned', 'individual', 100)).toBe(24n * P);
    // The smallest such amount: one base unit less falls short.
    expect(nodeNet(send - 1n, 'earned', 'individual', 100)).toBeLessThan(24n * P);
    const v = spendValue(send, 'earned', 'individual', 100);
    expect(v.net).toBe(24n * P);
    expect(v.fee).toBe(send - 24n * P);
    expect(v.burned).toBe(0n);
    // 24 plus about 0.12.
    expect(Number(send) / 1e8).toBeCloseTo(24.12, 2);
  });

  it('covers the burn too when daily points come from an account part-way proven human', () => {
    const send = amountToSend(24n * P, 'active', 'individual', 40)!;
    expect(nodeNet(send, 'active', 'individual', 40)).toBe(24n * P);
    expect(nodeNet(send - 1n, 'active', 'individual', 40)).toBeLessThan(24n * P);
    expect(spendValue(send, 'active', 'individual', 40).burned).toBeGreaterThan(0n);
    // Earned points are never cut by percent human.
    expect(amountToSend(24n * P, 'earned', 'individual', 40)).toBe(amountToSend(24n * P, 'earned', 'individual', 100));
  });

  it('matches the node for awkward amounts', () => {
    for (const arrive of [1n, 199n, 200n, 201n, 12_345_678n, 99_999_999_999n, 1_440n * P]) {
      for (const [type, ph] of [['earned', 100], ['active', 100], ['active', 7], ['active', 99]] as const) {
        const send = amountToSend(arrive, type, 'individual', ph)!;
        expect(nodeNet(send, type, 'individual', ph)).toBe(arrive);
        expect(nodeNet(send - 1n, type, 'individual', ph)).toBeLessThan(arrive);
      }
    }
  });

  it('a business pays at full value whatever its percent human', () => {
    const send = amountToSend(10n * P, 'earned', 'company', 0)!;
    expect(nodeNet(send, 'earned', 'company', 0)).toBe(10n * P);
  });

  it('has no amount when nothing could arrive', () => {
    // Daily points from an account at 0% human all burn.
    expect(amountToSend(24n * P, 'active', 'individual', 0)).toBeNull();
    expect(amountToSend(0n, 'earned', 'individual', 100)).toBeNull();
    expect(amountToSend(-5n, 'earned', 'individual', 100)).toBeNull();
  });
});
