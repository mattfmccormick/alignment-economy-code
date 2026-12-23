// Life-fingerprint reports (src/insights/, proof-of-human plan package 1):
// a normal account, a funnel ring and a same-person pair, plus what must not
// count (standing-order payments as timing, seen apart at one place) and the
// routes' refusals. Reports are read-only and computed from the chain as of the
// newest block, never the computer's clock.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { initializeSchema } from '../src/db/schema.js';
import { seedParams } from '../src/config/params.js';
import { createGenesisBlock } from '../src/core/block.js';
import { createAccount } from '../src/core/account.js';
import { createApp } from '../src/api/server.js';
import { accountReport } from '../src/insights/account-report.js';
import { pairReport } from '../src/insights/pair-report.js';
import { ringReport } from '../src/insights/ring-report.js';
import { leads, HUB_MIN_SENDERS } from '../src/insights/leads.js';

const P = 100_000_000n;
const DAILY = 1_440n * P;
/**
 * Day 1 starts at 09:00 UTC (4:00 AM EST, when daily points arrive) on
 * January 6, 2025, a Monday. Far in the past on purpose: a report that read
 * the computer's clock in place of the newest block would see nothing.
 */
const D0 = Date.UTC(2025, 0, 6, 9, 0) / 1000;
const at = (day: number, hour: number, minute = 0, second = 0) => D0 + (day - 1) * 86_400 + hour * 3600 + minute * 60 + second;
const hex = (s: string) => createHash('sha256').update(s).digest('hex');

function chain() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  initializeSchema(db);
  seedParams(db);
  createGenesisBlock(db);
  db.prepare('UPDATE blocks SET timestamp = ?, day = 0 WHERE number = 0').run(D0 - 86_400);
  const id: Record<string, string> = {};
  let n = 0;

  const block = (ts: number): number => {
    const height = (db.prepare('SELECT MAX(number) AS h FROM blocks').get() as { h: number }).h + 1;
    const day = Math.floor((ts - D0) / 86_400) + 1;
    db.prepare(
      'INSERT INTO blocks (number, day, timestamp, previous_hash, hash, merkle_root, transaction_count) VALUES (?, ?, ?, ?, ?, ?, 0)',
    ).run(height, day, ts, hex(`b${height - 1}`), hex(`b${height}`), hex('m'));
    return height;
  };

  const person = (name: string, createdAt: number, type: 'individual' | 'company' = 'individual') => {
    id[name] = createAccount(db, type, 1, 100, hex(`key:${name}`)).account.id;
    db.prepare('UPDATE accounts SET created_at = ? WHERE id = ?').run(createdAt, id[name]);
    return id[name];
  };

  /** A signed payment, signed `signedEarly` seconds before the block that carries it. */
  const pay = (
    from: string,
    to: string,
    amount: bigint,
    ts: number,
    o: { pointType?: string; inPerson?: boolean; memo?: string; signedEarly?: number; human?: boolean } = {},
  ) => {
    const height = block(ts);
    const txId = hex(`tx${n++}`);
    db.prepare(
      `INSERT INTO transactions (id, "from", "to", amount, fee, net_amount, point_type, is_in_person, recipient_is_human, memo, signature, timestamp, block_number, applied)
       VALUES (?, ?, ?, ?, '0', ?, ?, ?, ?, ?, 'sig', ?, ?, 1)`,
    ).run(txId, id[from], id[to], amount.toString(), amount.toString(), o.pointType ?? 'active', o.inPerson ? 1 : 0, o.human ? 1 : 0, o.memo ?? '', ts - (o.signedEarly ?? 3), height);
    if (o.human) {
      db.prepare('INSERT INTO human_tags (id, recipient_id, tagger_id, tagger_percent_human, credit, transaction_id, created_at) VALUES (?, ?, ?, 100, 2.5, ?, ?)').run(
        hex(`tag${n}`), id[to], id[from], txId, ts,
      );
    }
    return txId;
  };

  /** A standing order from `from` to `to`, and what it paid on each of `days`, all in the block at 09:00:07. */
  const standing = (from: string, to: string, amount: bigint, days: number[]) => {
    const order = hex(`order:${from}:${to}`);
    db.prepare(
      `INSERT INTO standing_orders (id, from_id, to_id, kind, point_type, amount, schedule, created_at, updated_at)
       VALUES (?, ?, ?, 'amount', 'active', ?, '{"every":"day"}', ?, ?)`,
    ).run(order, id[from], id[to], amount.toString(), at(1, 0), at(1, 0));
    for (const d of days) {
      const ts = at(d, 0, 0, 7);
      const height = (db.prepare('SELECT number FROM blocks WHERE timestamp = ?').get(ts) as { number: number } | undefined)?.number ?? block(ts);
      db.prepare(
        `INSERT INTO standing_payments (id, order_id, day, from_id, to_id, amount, fee, net_amount, point_type, block_number, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, '0', ?, 'active', ?, ?)`,
      ).run(hex(`sp${n++}`), order, d, id[from], id[to], amount.toString(), amount.toString(), height, ts);
    }
  };

  const mint = (name: string, days: number[]) => {
    for (const d of days) {
      db.prepare(
        `INSERT INTO transaction_log (id, account_id, change_type, point_type, amount, balance_before, balance_after, reference_id, timestamp)
         VALUES (?, ?, 'mint', 'active', ?, '0', ?, ?, ?)`,
      ).run(hex(`mint${n++}`), id[name], DAILY.toString(), DAILY.toString(), `mint-day-${d}`, at(d, 0));
    }
  };

  const expire = (name: string, day: number, amount: bigint) => {
    db.prepare(
      `INSERT INTO transaction_log (id, account_id, change_type, point_type, amount, balance_before, balance_after, reference_id, timestamp)
       VALUES (?, ?, 'burn_expire', 'active', ?, ?, '0', ?, ?)`,
    ).run(hex(`exp${n++}`), id[name], amount.toString(), amount.toString(), `expire-day-${day}`, at(day + 1, 0) - 60);
  };

  const miner = (name: string) => {
    db.prepare('INSERT INTO miners (id, account_id, tier, is_active, registered_at) VALUES (?, ?, 1, 1, ?)').run(`miner-${name}`, id[name], at(1, 0));
  };

  /** A completed review of `subject` by miner `by`, committing to `files`. */
  const review = (subject: string, by: string, score: number, ts: number, files: string[] = []) => {
    const panel = hex(`panel:${subject}:${by}:${n++}`);
    db.prepare(
      `INSERT INTO verification_panels (id, account_id, status, created_at, completed_at, median_score, evidence_hashes)
       VALUES (?, ?, 'complete', ?, ?, ?, ?)`,
    ).run(panel, id[subject], ts, ts, score, JSON.stringify(files));
    db.prepare('INSERT INTO panel_reviews (id, panel_id, miner_id, score, evidence_hash_of_review, submitted_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      hex(`rev${n++}`), panel, `miner-${by}`, score, hex('r'), ts,
    );
  };

  const vouch = (by: string, forName: string) => {
    db.prepare("INSERT INTO vouches (id, voucher_id, vouched_id, stake_amount, staked_percentage, is_active, created_at) VALUES (?, ?, ?, '0', 5, 1, ?)").run(
      hex(`v${n++}`), id[by], id[forName], at(1, 0),
    );
  };

  const space = (name: string, type: string, owner: string | null, parent: string | null = null) => {
    db.prepare("INSERT INTO spaces (id, name, type, parent_id, entity_id, collection_rate, is_active, created_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?)").run(
      `space-${name}`, name, type, parent ? `space-${parent}` : null, owner ? id[owner] : null, at(1, 0),
    );
    return `space-${name}`;
  };

  const ambient = (name: string, spaceName: string, day: number, minutes: number) => {
    db.prepare('INSERT INTO ambient_tags (id, account_id, day, space_id, minutes_occupied) VALUES (?, ?, ?, ?, ?)').run(
      hex(`amb${n++}`), id[name], day, `space-${spaceName}`, minutes,
    );
  };

  return { db, id, block, person, pay, standing, mint, expire, miner, review, vouch, space, ambient };
}

/** Sixty days of chain, the newest block late on day 60, after every payment. */
const LAST = at(60, 23);

describe('account report: a normal account', () => {
  function normal() {
    const c = chain();
    for (const n of ['alice', 'bob', 'carol', 'dave']) c.person(n, at(1, 1));
    for (const s of ['bakery', 'grocer', 'garage', 'pharmacy']) c.person(s, at(1, 1), 'company');
    c.mint('alice', Array.from({ length: 40 }, (_, i) => 21 + i));
    // Forty days of ordinary life: a few payments a day, at the hours people keep.
    const shops = ['bakery', 'grocer', 'garage', 'pharmacy'];
    for (let d = 21; d <= 60; d++) {
      c.pay('alice', shops[d % 4], 300n * P, at(d, 2 + (d % 5), (d * 7) % 60));
      c.pay('alice', shops[(d + 1) % 4], 200n * P, at(d, 9 + (d % 3), (d * 13) % 60));
      if (d % 3 === 0) c.pay('alice', 'bob', 100n * P, at(d, 11, 15));
      if (d % 5 === 0) c.pay('bob', 'alice', 50n * P, at(d, 12, 40), { pointType: 'earned' });
      if (d % 7 === 0) c.pay('carol', 'alice', 20n * P, at(d, 1, 5), { human: true });
    }
    c.expire('alice', 30, 940n * P);
    c.pay('alice', 'dave', 10n * P, at(40, 8), { inPerson: true });
    // A recurring transfer: money, not timing. It pays when the day starts.
    c.standing('alice', 'carol', 100n * P, Array.from({ length: 40 }, (_, i) => 21 + i));
    // Home most of the day, the bakery now and then, both in one town.
    c.space('town', 'city', null);
    c.space('home', 'room', null, 'town');
    c.space('bakery-shop', 'room', 'bakery', 'town');
    for (let d = 21; d <= 60; d++) {
      c.ambient('alice', 'home', d, 600);
      if (d % 4 === 0) c.ambient('alice', 'bakery-shop', d, 60);
    }
    c.miner('dave');
    c.review('alice', 'dave', 100, at(2, 1));
    c.vouch('bob', 'alice');
    c.vouch('alice', 'carol');
    c.block(LAST);
    return c;
  }

  it('describes ordinary spending in plain numbers', () => {
    const c = normal();
    const r = accountReport(c.db, c.id.alice, 90)!;
    assert.equal(r.asOf.timestamp, LAST, 'now is the newest block');
    assert.equal(r.ageDays, 59);
    assert.equal(r.activeDays, 40);
    assert.equal(r.uniqueRecipients, 7, 'four shops, bob, dave, and carol through the standing order');
    assert.equal(r.uniqueSenders, 2);
    assert.ok(r.top1RecipientShare! < 0.35, `no one recipient dominates (${r.top1RecipientShare})`);
    assert.equal(r.daysAllDailyToOne, 0);
    assert.equal(r.reciprocalShare, round(2 / 7), 'bob and carol paid back');
    assert.equal(r.inPersonCount, 1);
    assert.equal(r.inPersonCounterparties, 1);
    assert.equal(r.humanTagsReceived, 6, 'carol marked her human on every seventh day');
    assert.equal(r.uniqueTaggers, 1);
    assert.equal(r.standingOrders.paying, 1);
    assert.equal(r.standingPayments.sent, 40);
    assert.equal(r.unusedDailyShare, round(940 / (40 * 1440)));
    assert.ok(r.sendTimeSpreadMinutes! > 120, `a person sends at many times of day (${r.sendTimeSpreadMinutes})`);
    assert.equal(r.shareWithin10MinOfMint, 0);
    assert.equal(r.distinctSpaces, 2);
    assert.equal(r.cities, 1);
    assert.equal(r.topSpaceShare, round((40 * 600) / (40 * 600 + 10 * 60)));
    assert.equal(r.panels, 1);
    assert.deepEqual(r.reviewers.map((x) => [x.accountId, x.score]), [[c.id.dave, 100]]);
    assert.equal(r.vouchesReceived, 1);
    assert.equal(r.vouchesGiven, 1);
    assert.deepEqual(r.flags, []);
  });

  it('lists the court cases that name it, the flags of today', () => {
    const c = normal();
    c.db.prepare(
      `INSERT INTO court_cases (id, type, challenger_id, defendant_id, challenger_stake, challenger_stake_percent, status, filed_at, filed_height, arbitration_deadline)
       VALUES ('case-1', 'not_human', ?, ?, '0', 5, 'arbitration', ?, 1, ?)`,
    ).run(c.id.bob, c.id.alice, at(50, 1), at(57, 1));
    const flags = accountReport(c.db, c.id.alice, 90)!.flags;
    assert.deepEqual(flags.map((f) => [f.kind, f.id, f.caseType, f.role, f.open]), [['court_case', 'case-1', 'not_human', 'defendant', true]]);
  });

  it('leaves standing-order payments out of every timing field but keeps them as money', () => {
    const c = normal();
    const r = accountReport(c.db, c.id.alice, 90)!;
    const signed = 40 * 2 + 14 + 1; // shop payments, bob on every third day, dave
    assert.equal(r.timedSends, signed);
    assert.equal(r.hourOfWeek.reduce((s, v) => s + v, 0), signed);
    assert.equal(r.hourOfWeek.length, 168);
    // All forty standing payments went out at 09:00:07 UTC, the minute daily points arrived.
    // Counted as timing they would put every one of them "within 10 minutes of the mint".
    assert.equal(r.shareWithin10MinOfMint, 0);
    assert.equal(r.sent.count, signed + 40);
  });

  it('keeps to the window, counted back from the newest block', () => {
    const c = normal();
    const r30 = accountReport(c.db, c.id.alice, 30)!;
    assert.equal(r30.asOf.from, LAST - 30 * 86_400);
    assert.equal(r30.activeDays, 30, 'days 31 to 60');
    assert.equal(r30.humanTagsReceived, 4);
  });

  it('is null for an account the chain does not have', () => {
    const c = normal();
    assert.equal(accountReport(c.db, 'f'.repeat(40), 90), null);
  });
});

describe('ring report: a funnel', () => {
  function funnel() {
    const c = chain();
    c.person('reviewer', at(1, 0));
    c.miner('reviewer');
    c.person('collector', at(1, 0));
    c.person('alice', at(1, 0));
    c.person('market', at(1, 0), 'company');
    const feeders = ['feeder1', 'feeder2', 'feeder3', 'feeder4', 'feeder5', 'feeder6'];
    feeders.forEach((f, i) => {
      c.person(f, at(5, 1, i * 20));
      c.review(f, 'reviewer', 100, at(6, 2));
      c.mint(f, Array.from({ length: 20 }, (_, d) => 41 + d));
    });
    for (let d = 41; d <= 60; d++) {
      feeders.forEach((f, i) => {
        // Two minutes after the daily points arrive, every day: a script.
        c.pay(f, 'collector', 1_400n * P, at(d, 0, 2, i));
        c.pay(f, 'market', 40n * P, at(d, 5, 30, i));
      });
    }
    // An ordinary person who pays the collector now and then is not a feeder.
    for (let d = 41; d <= 60; d += 4) {
      c.pay('alice', 'collector', 100n * P, at(d, 3));
      c.pay('alice', 'market', 300n * P, at(d, 6));
    }
    c.block(LAST);
    return { c, feeders };
  }

  it('finds every feeder, what they sent, and what they have in common', () => {
    const { c, feeders } = funnel();
    const r = ringReport(c.db, c.id.collector, 30)!;
    assert.equal(r.feederCount, 6);
    assert.deepEqual(r.feeders.map((f) => f.accountId).sort(), feeders.map((f) => c.id[f]).sort());
    const fromFeeders = 6n * 20n * 1_400n * P;
    assert.equal(r.inflow.amount, (fromFeeders + 5n * 100n * P).toString());
    assert.equal(r.feederShareOfInflow, round(Number(fromFeeders) / Number(fromFeeders + 500n * P)));
    assert.deepEqual(r.feedersShareReviewer, [{ accountId: c.id.reviewer, feeders: 6 }]);
    assert.equal(r.feedersCreatedWithinHours, round1(100 / 60), 'made 20 minutes apart');
    assert.equal(r.feeders[0].shareToCollector, round(1400 / 1440));
    assert.equal(r.feeders[0].recipients, 2);
  });

  it("shows each feeder's own report as all its daily points going to one account, by script", () => {
    const { c } = funnel();
    const r = accountReport(c.db, c.id.feeder1, 30)!;
    assert.equal(r.daysAllDailyToOne, 20);
    assert.equal(r.daysAllDailyToOneRecipientId, c.id.collector);
    assert.equal(r.topRecipientId, c.id.collector);
    assert.equal(r.top1RecipientShare, round(1400 / 1440));
    assert.equal(r.shareWithin10MinOfMint, 0.5, 'one of its two daily sends a day goes out two minutes after the mint');
    assert.ok(r.sendTimeSpreadMinutes! < 200);
  });

  it('lists the collector as a ring lead, and nobody with fewer feeders', () => {
    const { c } = funnel();
    const l = leads(c.db, 30);
    assert.deepEqual(l.rings.map((x) => [x.collectorId, x.feederCount]), [[c.id.collector, 6]]);
  });

  it('a little from many is not feeding; most of one account\'s daily points is', () => {
    const { c } = funnel();
    const market = ringReport(c.db, c.id.market, 30)!;
    // Each feeder sends the market 40 of its 1,440; alice sends it 300 of her 400.
    assert.deepEqual(market.feeders.map((f) => f.accountId), [c.id.alice]);
    assert.equal(market.feedersCreatedWithinHours, null);
    const none = ringReport(c.db, c.id.reviewer, 30)!;
    assert.equal(none.feederCount, 0);
    assert.equal(none.feederShareOfInflow, null);
  });
});

describe('pair report: one person behind two accounts', () => {
  function twins() {
    const c = chain();
    c.person('reviewer', at(1, 0));
    c.miner('reviewer');
    c.person('erin', at(2, 3));
    c.person('frank', at(2, 5)); // two hours later
    c.person('gina', at(2, 3));
    const shops = ['shop1', 'shop2', 'shop3', 'shop4', 'shop5', 'shop6'];
    for (const s of shops) c.person(s, at(1, 0), 'company');
    c.review('erin', 'reviewer', 90, at(3, 2), [hex('photo-1')]);
    c.review('frank', 'reviewer', 90, at(3, 4), [hex('photo-1'), hex('photo-2')]);
    c.space('home', 'room', null);
    for (let d = 31; d <= 60; d++) {
      const s = shops[d % 6];
      // The same person on two phones: one payment, then the other, seconds apart.
      c.pay('erin', s, 500n * P, at(d, 14, d % 50));
      c.pay('frank', s, 500n * P, at(d, 14, d % 50, 25));
      c.ambient('erin', 'home', d, 600);
      c.ambient('frank', 'home', d, 600);
    }
    c.pay('erin', 'frank', 200n * P, at(45, 2));
    // gina shops at the same places at her own times: shared recipients, not one person.
    for (let d = 31; d <= 60; d++) c.pay('gina', shops[d % 6], 100n * P, at(d, 2 + (d % 9), (d * 11) % 60));
    c.block(LAST);
    return c;
  }

  it('shows the money, the shared shops, the reviewer, the files and the timing', () => {
    const c = twins();
    const r = pairReport(c.db, c.id.erin, c.id.frank, 30)!;
    assert.deepEqual(r.aToB, { count: 1, amount: (200n * P).toString() });
    assert.deepEqual(r.bToA, { count: 0, amount: '0' });
    assert.equal(r.sharedRecipients.count, 6);
    assert.equal(r.sharedRecipients.overlapRatio, 1);
    assert.equal(r.sharedRecipients.top.length, 6);
    assert.deepEqual(r.sharedReviewers, [c.id.reviewer]);
    assert.equal(r.sharedEvidenceFile, 1);
    assert.equal(r.sharedSpaces, 1);
    assert.equal(r.sameSpaceSameDay, 30);
    assert.equal(r.createdGapSeconds, 7200);
    assert.equal(r.nearSimultaneous, 30);
    assert.ok(r.expectedNearSimultaneous < 1, `chance would give under one (${r.expectedNearSimultaneous})`);
    assert.ok(r.hourOfWeekCorrelation! > 0.9);
    assert.equal(r.seenApart, 0);
  });

  it('ranks the pair first among the leads, each signal named with its number', () => {
    const c = twins();
    const l = leads(c.db, 30);
    const top = l.pairs[0];
    assert.deepEqual([top.a, top.b].sort(), [c.id.erin, c.id.frank].sort());
    const names = top.signals.map((s) => s.signal).sort();
    for (const s of ['directTransfer', 'sharedRecipients', 'sharedReviewers', 'createdClose', 'sharedEvidenceFile', 'sameSpaceSameDay', 'nearSimultaneous', 'sameWeeklyPattern']) {
      assert.ok(names.includes(s as never), `${s} in ${names.join(', ')}`);
    }
    assert.equal(top.signalCount, top.signals.length);
    const near = top.signals.find((s) => s.signal === 'nearSimultaneous')!;
    assert.equal(near.value, 30);
    assert.ok(near.expected! < 1);
  });

  it('a pair that only shops at the same places is a lead on that alone, with fewer signals', () => {
    const c = twins();
    const l = leads(c.db, 30);
    const gina = l.pairs.find((p) => [p.a, p.b].includes(c.id.gina) && [p.a, p.b].includes(c.id.erin));
    assert.ok(gina, 'six shared shops at a ratio of 1');
    assert.ok(gina.signalCount < l.pairs[0].signalCount);
    assert.ok(!gina.signals.some((s) => s.signal === 'nearSimultaneous'));
  });

  it('is null when either account is not on the chain', () => {
    const c = twins();
    assert.equal(pairReport(c.db, c.id.erin, 'e'.repeat(40), 30), null);
  });
});

describe('what must not count', () => {
  it('standing-order payments in the same block are never near-simultaneous sends', () => {
    const c = chain();
    c.person('alice', at(1, 0));
    c.person('bob', at(20, 0));
    c.person('carol', at(1, 0));
    const days = Array.from({ length: 30 }, (_, i) => 31 + i);
    // Both pay carol by standing order: every payment in the 09:00:07 block of the day.
    c.standing('alice', 'carol', 720n * P, days);
    c.standing('bob', 'carol', 720n * P, days);
    c.standing('alice', 'bob', 720n * P, days);
    c.block(LAST);
    const r = pairReport(c.db, c.id.alice, c.id.bob, 30)!;
    assert.equal(r.nearSimultaneous, 0);
    assert.deepEqual(r.timedSends, { a: 0, b: 0 });
    assert.equal(r.hourOfWeekCorrelation, null);
    assert.equal(r.aToB.count, 30, 'still money between them');
    assert.equal(r.sharedRecipients.count, 1);
    const lead = leads(c.db, 30).pairs.find((p) => [p.a, p.b].sort().join() === [c.id.alice, c.id.bob].sort().join());
    assert.ok(!lead?.signals.some((s) => s.signal === 'nearSimultaneous' || s.signal === 'sameWeeklyPattern'));
  });

  it('a signed payment is timing evidence whatever its memo says', () => {
    const c = chain();
    c.person('alice', at(1, 0));
    c.person('bob', at(1, 0));
    c.person('carol', at(1, 0));
    for (let d = 51; d <= 60; d++) {
      c.pay('alice', 'carol', 10n * P, at(d, 5), { memo: 'Recurring transfer' });
      c.pay('bob', 'carol', 10n * P, at(d, 5, 0, 20), { memo: 'Recurring transfer' });
    }
    c.block(LAST);
    assert.equal(pairReport(c.db, c.id.alice, c.id.bob, 30)!.nearSimultaneous, 10);
  });

  it('seen apart needs two known places that are not the same place', () => {
    const c = chain();
    for (const n of ['alice', 'bob']) c.person(n, at(1, 0));
    for (const s of ['cafe', 'florist', 'stall', 'kiosk', 'nowhere']) c.person(s, at(1, 0), 'company');
    c.space('town', 'city', null);
    c.space('mall', 'building', null, 'town');
    c.space('cafe-room', 'room', 'cafe', 'town');
    c.space('florist-room', 'room', 'florist', 'town');
    c.space('mall-hall', 'building', 'stall', 'town');
    c.space('kiosk-corner', 'room', 'kiosk', 'mall-hall');
    const apart = (a: string, b: string, day: number) => {
      c.pay('alice', a, 5n * P, at(day, 3), { inPerson: true });
      c.pay('bob', b, 5n * P, at(day, 3, 4), { inPerson: true });
    };
    apart('cafe', 'florist', 51); // two shops: counts
    apart('cafe', 'cafe', 52); // the same shop: seen together, not apart
    apart('cafe', 'nowhere', 53); // a receiver with no registered place: nothing
    apart('stall', 'kiosk', 54); // a corner inside the hall: one place
    c.pay('alice', 'cafe', 5n * P, at(55, 3), { inPerson: true });
    c.pay('bob', 'florist', 5n * P, at(55, 3, 11), { inPerson: true }); // 11 minutes later: nothing
    c.pay('alice', 'cafe', 5n * P, at(56, 3)); // not in person: nothing
    c.pay('bob', 'florist', 5n * P, at(56, 3, 1));
    c.block(LAST);
    const r = pairReport(c.db, c.id.alice, c.id.bob, 30)!;
    assert.equal(r.seenApart, 1);
    assert.equal(r.seenTogether, 1);
    assert.equal(pairReport(c.db, c.id.bob, c.id.alice, 30)!.seenApart, 1, 'the same either way round');
  });

  it('a popular recipient does not make its customers a pair', () => {
    const c = chain();
    c.person('shop', at(1, 0), 'company');
    const customers = Array.from({ length: HUB_MIN_SENDERS + 1 }, (_, i) => `customer${i}`);
    customers.forEach((n, i) => {
      c.person(n, at(1, 0) + i * 100_000);
      c.pay(n, 'shop', 10n * P, at(55, 1 + (i % 12), i % 60));
    });
    c.block(LAST);
    const l = leads(c.db, 30);
    assert.equal(l.looked.popularRecipients, 1);
    assert.equal(l.looked.candidatePairs, 0);
    assert.deepEqual(l.pairs, []);
  });

  it('reports write nothing', () => {
    const c = chain();
    c.person('alice', at(1, 0));
    c.person('bob', at(1, 0));
    c.pay('alice', 'bob', 10n * P, at(59, 1));
    c.block(LAST);
    const before = (c.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    accountReport(c.db, c.id.alice, 30);
    pairReport(c.db, c.id.alice, c.id.bob, 30);
    ringReport(c.db, c.id.bob, 30);
    leads(c.db, 180);
    assert.equal((c.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n, before);
  });
});

describe('insights routes', () => {
  async function serve(db: DatabaseSync) {
    const server = createServer(createApp(db));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const get = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`);
      return { status: res.status, body: (await res.json()) as any };
    };
    return { get, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  it('answers each report in the usual envelope, and adds the two indexes', async () => {
    const c = chain();
    c.person('alice', at(1, 0));
    c.person('bob', at(1, 0));
    c.pay('alice', 'bob', 10n * P, at(59, 1));
    c.block(LAST);
    const api = await serve(c.db);
    try {
      const account = await api.get(`/insights/accounts/${c.id.alice}?days=30`);
      assert.equal(account.status, 200);
      assert.equal(account.body.success, true);
      assert.equal(account.body.data.account.id, c.id.alice);
      assert.equal(account.body.data.asOf.days, 30);
      assert.equal(account.body.data.sent.amount, (10n * P).toString());
      const upper = await api.get(`/insights/accounts/${c.id.alice.toUpperCase()}`);
      assert.equal(upper.body.data.account.id, c.id.alice, 'a pasted number in capitals still works');
      assert.equal(upper.body.data.asOf.days, 90, 'ninety days unless asked');
      const pair = await api.get(`/insights/pairs/${c.id.alice}/${c.id.bob}`);
      assert.equal(pair.body.data.aToB.count, 1);
      const ring = await api.get(`/insights/rings/${c.id.bob}?days=180`);
      assert.equal(ring.body.data.feederCount, 1);
      const l = await api.get('/insights/leads');
      assert.equal(l.status, 200);
      assert.ok(Array.isArray(l.body.data.pairs) && Array.isArray(l.body.data.rings));
      const indexes = (c.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'transactions'").all() as Array<{ name: string }>).map((r) => r.name);
      assert.ok(indexes.includes('idx_transactions_from_time') && indexes.includes('idx_transactions_to_time'));
    } finally {
      await api.close();
    }
  });

  it('refuses a bad account number, the same account twice and a window it does not have; an unknown account is 404', async () => {
    const c = chain();
    c.person('alice', at(1, 0));
    c.block(LAST);
    const api = await serve(c.db);
    try {
      const bad = await api.get('/insights/accounts/not-an-account');
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error.code, 'INVALID_ACCOUNT_ID');
      assert.equal((await api.get(`/insights/accounts/${'a'.repeat(39)}`)).status, 400);
      const unknown = await api.get(`/insights/accounts/${'a'.repeat(40)}`);
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.error.code, 'NOT_FOUND');
      assert.equal((await api.get(`/insights/rings/${'a'.repeat(40)}`)).status, 404);
      const pairUnknown = await api.get(`/insights/pairs/${c.id.alice}/${'b'.repeat(40)}`);
      assert.equal(pairUnknown.status, 404);
      assert.match(pairUnknown.body.error.message, /b{40}/);
      const same = await api.get(`/insights/pairs/${c.id.alice}/${c.id.alice}`);
      assert.equal(same.status, 400);
      assert.equal(same.body.error.code, 'SAME_ACCOUNT');
      const days = await api.get(`/insights/accounts/${c.id.alice}?days=7`);
      assert.equal(days.status, 400);
      assert.equal(days.body.error.code, 'INVALID_QUERY');
      assert.equal((await api.get('/insights/leads?days=abc')).status, 400);
    } finally {
      await api.close();
    }
  });
});

function round(n: number) {
  return Math.round(n * 10_000) / 10_000;
}
function round1(n: number) {
  return Math.round(n * 10) / 10;
}
