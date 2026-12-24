// Proof of human, part 1: the switch, and reviewers the chain draws
// (human/seats.ts, verification/panel-operation.ts, rules 2026-12-23.1).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceHuman,
  buildHumanPayload,
  commitHuman,
  evidence,
  humanPayloadProblem,
  makeHumanNetwork,
  openHumanNode,
  panelIdOf,
  percentHuman,
  seatedNames,
  switchToHumanRules,
  waitForDraw,
} from './helpers/human-chain.js';
import { getDraw, SEAT_GRACE_SEC, seatsOf } from '../src/human/seats.js';
import { humanRulesActive, humanRulesSince } from '../src/human/rules.js';
import type { FlagOpen } from '../src/human/operations.js';
import { getLatestBlock } from '../src/core/block.js';
import { chainDomain } from '../src/core/chain-domain.js';
import { signPanelWithdraw } from '../src/verification/panel-operation.js';

describe('proof of human: the switch', () => {
  it('before the switch a block carrying a proof-of-human operation is refused; after it the same kind of block applies', () => {
    const net = makeHumanNetwork({ miners: 3, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net), openHumanNode(net)];
    const early = net.sign<FlagOpen>(nodes[0], 'miner-1', { type: 'flag_open', targetId: net.id('newcomer'), otherId: null, evidenceHash: evidence('a') });
    const refused = buildHumanPayload(nodes[0], { human: [early] });
    assert.match(humanPayloadProblem(nodes[0], refused) ?? '', /proof-of-human/i);
    assert.equal(humanRulesActive(nodes[0]), false);

    switchToHumanRules(nodes);
    assert.equal(humanRulesActive(nodes[0]), true);
    assert.equal(humanRulesSince(nodes[0]), getLatestBlock(nodes[0])!.timestamp, 'the first block under the rules marks their start');
    const flag = net.sign<FlagOpen>(nodes[0], 'miner-1', { type: 'flag_open', targetId: net.id('newcomer'), otherId: null, evidenceHash: evidence('a') });
    commitHuman(nodes, { human: [flag] });
    const row = nodes[1].prepare('SELECT status FROM flags').get() as { status: string };
    assert.equal(row.status, 'open');
  });

  it('a block whose proof-of-human operation carries a bad signature is refused', () => {
    const net = makeHumanNetwork({ miners: 3, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    const flag = net.sign<FlagOpen>(nodes[0], 'miner-1', { type: 'flag_open', targetId: net.id('newcomer'), otherId: null, evidenceHash: evidence('a') });
    const forged = { ...flag, evidenceHash: evidence('b') };
    assert.match(humanPayloadProblem(nodes[0], buildHumanPayload(nodes[0], { human: [forged] })) ?? '', /signature/i);
  });
});

describe('proof of human: drawn reviewers', () => {
  it('a review opened after the switch draws its reviewers 16 blocks later, the same on every node; only they can score, and the median sets the score', () => {
    const net = makeHumanNetwork({ miners: 6, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net), openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    const panelId = panelIdOf(nodes[0], net.id('newcomer'));
    assert.equal(getDraw(nodes[0], panelId)?.status, 'drawing');
    assert.equal(seatsOf(nodes[0], panelId).length, 0, 'nobody knows the reviewers when the review opens');

    waitForDraw(nodes);
    const draw = getDraw(nodes[0], panelId)!;
    assert.equal(draw.status, 'open');
    assert.equal(draw.size, 3);
    const seated = seatedNames(net, nodes[0], panelId);
    assert.deepEqual(seated, seatedNames(net, nodes[1], panelId), 'every node draws the same reviewers');
    assert.equal(seated.length, 3);
    assert.equal(seatsOf(nodes[0], panelId).filter((s) => s.status === 'waiting').length, 2, 'two alternates wait');

    // A miner who was not drawn cannot score.
    const outsider = net.miners.find((m) => !seated.includes(m))!;
    commitHuman(nodes, { panel: [net.score(nodes[0], outsider, panelId, 90)] });
    assert.equal(nodes[0].prepare('SELECT COUNT(*) AS c FROM panel_reviews WHERE panel_id = ?').get(panelId)!.c, 0);

    commitHuman(nodes, { panel: seated.map((m, i) => net.score(nodes[0], m, panelId, [80, 90, 70][i])) });
    assert.equal(percentHuman(nodes[1], net.id('newcomer')), 80);
    assert.equal(getDraw(nodes[0], panelId)?.status, 'closed');
  });

  it('a seated reviewer who lets the deadline pass misses, sits out a week, and the next alternate takes the seat', () => {
    const net = makeHumanNetwork({ miners: 6, people: { newcomer: { percentHuman: 0 } }, protocolParams: { 'mining.verification_deadline_hours': 1 } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    const panelId = panelIdOf(nodes[0], net.id('newcomer'));
    waitForDraw(nodes);
    const before = seatedNames(net, nodes[0], panelId);
    // Two seated reviewers score; the third does nothing for over an hour (and the seat's grace after it).
    commitHuman(nodes, { panel: before.slice(0, 2).map((m) => net.score(nodes[0], m, panelId, 85)) });
    advanceHuman(nodes, 1, 3600 + SEAT_GRACE_SEC + 100);
    const seats = seatsOf(nodes[0], panelId);
    const missed = seats.filter((s) => s.status === 'missed');
    assert.equal(missed.length, 1);
    assert.equal(missed[0].accountId, net.id(before[2]));
    const now = seatedNames(net, nodes[0], panelId);
    assert.equal(now.length, 1, 'an alternate sits');
    assert.notEqual(now[0], before[2]);
    commitHuman(nodes, { panel: [net.score(nodes[0], now[0], panelId, 75)] });
    assert.equal(percentHuman(nodes[0], net.id('newcomer')), 85);
  });

  it('with fewer eligible miners than the panel size, everyone eligible sits and the review completes with them', () => {
    const net = makeHumanNetwork({ miners: 2, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    const panelId = panelIdOf(nodes[0], net.id('newcomer'));
    waitForDraw(nodes);
    assert.equal(getDraw(nodes[0], panelId)?.size, 2);
    commitHuman(nodes, { panel: ['miner-1', 'miner-2'].map((m) => net.score(nodes[0], m, panelId, 60)) });
    assert.equal(percentHuman(nodes[0], net.id('newcomer')), 60);
  });

  it('a new review must wait a week after the last one finished', () => {
    const net = makeHumanNetwork({ miners: 3, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    const first = panelIdOf(nodes[0], net.id('newcomer'));
    waitForDraw(nodes);
    commitHuman(nodes, { panel: seatedNames(net, nodes[0], first).map((m) => net.score(nodes[0], m, first, 40)) });
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    assert.equal(panelIdOf(nodes[0], net.id('newcomer')), first, 'the second request was skipped');
    advanceHuman(nodes, 1, 7 * 86_400);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    assert.notEqual(panelIdOf(nodes[0], net.id('newcomer')), first);
  });

  it('the applicant cannot take a review back once its reviewers are drawn', () => {
    const net = makeHumanNetwork({ miners: 3, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    const panelId = panelIdOf(nodes[0], net.id('newcomer'));
    waitForDraw(nodes);
    const withdraw = (db: typeof nodes[0]) =>
      signPanelWithdraw({
        accountId: net.id('newcomer'),
        panelId,
        timestamp: getLatestBlock(db)!.timestamp + 10,
        accountPrivateKey: net.person('newcomer').privateKey,
        domain: chainDomain(db),
      });
    commitHuman(nodes, { panel: [withdraw(nodes[0])] });
    const status = (nodes[0].prepare('SELECT status FROM verification_panels WHERE id = ?').get(panelId) as { status: string }).status;
    assert.equal(status, 'pending');
  });

  it('before the reviewers are drawn the applicant can still take a review back', () => {
    const net = makeHumanNetwork({ miners: 3, people: { newcomer: { percentHuman: 0 } } });
    const nodes = [openHumanNode(net)];
    switchToHumanRules(nodes);
    commitHuman(nodes, { panel: [net.requestReview(nodes[0], 'newcomer')] });
    const panelId = panelIdOf(nodes[0], net.id('newcomer'));
    const op = signPanelWithdraw({
      accountId: net.id('newcomer'),
      panelId,
      timestamp: getLatestBlock(nodes[0])!.timestamp + 10,
      accountPrivateKey: net.person('newcomer').privateKey,
      domain: chainDomain(nodes[0]),
    });
    commitHuman(nodes, { panel: [op] });
    assert.equal((nodes[0].prepare('SELECT status FROM verification_panels WHERE id = ?').get(panelId) as { status: string }).status, 'withdrawn');
    assert.equal(getDraw(nodes[0], panelId)?.status, 'closed');
  });
});
