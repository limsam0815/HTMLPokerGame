import { expect, test } from '@playwright/test';
import type { ProductionChallenge } from '../../Src/app/production-challenge';
import { matchWorkerActions, observeNativeWorker, readArchive, selectOpening } from './fixtures/w02-worker-observer';

declare global {
  interface Window { w02Challenge: ProductionChallenge }
}

test.use({ launchOptions: { channel: 'msedge' } });

test('real D0 Worker and test-controlled human reach river showdown through B2, B1 and the persistent ledger', async ({
  page, browser,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await selectOpening(page, 'human-button');
  await observeNativeWorker(page, true);
  await page.goto('/');
  const opening = await page.evaluate(async () => {
    const { createProductionChallengeStarter } = await import('../../Src/app/production-challenge');
    window.w02Challenge = await createProductionChallengeStarter().start({ playerCount: 2, difficultyLevel: 0 });
    return window.w02Challenge.read();
  });
  expect(opening).toMatchObject({ phase: 'WAITING', currentActorId: 'human', buttonPlayerId: 'human', held_u: 3 });
  expect(page.workers()).toHaveLength(1);
  const worker = page.workers()[0];
  const isolation = await worker.evaluate(() => ({
    realm: globalThis.constructor.name, database: typeof globalThis.indexedDB, document: typeof document,
  }));
  expect(isolation).toEqual({ realm: 'DedicatedWorkerGlobalScope', database: 'undefined', document: 'undefined' });

  const played = await page.evaluate(async () => {
    const hand = window.w02Challenge;
    const first = hand.read().humanDecision;
    if (!first) throw new Error('The button did not receive its human turn.');
    const invalid = hand.act(first.requestId, { actionType: 'raise', targetTo_u: 0 });
    const afterInvalid = hand.read();
    const humans = [];
    const deadline = performance.now() + 8_000;
    while (performance.now() < deadline) {
      const view = hand.read();
      if (view.phase === 'SETTLED') {
        const stale = hand.act(first.requestId, { actionType: 'call' });
        return { invalid, afterInvalid, humans, final: view, stale, afterStale: hand.read() };
      }
      if (view.phase !== 'READY' && view.phase !== 'WAITING') throw new Error('Hand stopped with ' + view.phase);
      const next = view.humanDecision;
      if (next) {
        if (view.currentActorId !== 'human') throw new Error('Human input was published on the AI turn.');
        const actionType = next.actions.checkAvailable ? 'check' : 'call';
        const result = hand.act(next.requestId, { actionType });
        if (!result.ok) throw new Error('Human decision rejected: ' + result.code);
        humans.push({ street: view.street, requestId: next.requestId, actionType });
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for archived showdown: ' + JSON.stringify(hand.read()));
  });

  expect(played.invalid.ok).toBe(false);
  expect(played.afterInvalid).toEqual(opening);
  expect(played.stale.ok).toBe(false);
  expect(played.afterStale).toEqual(played.final);
  expect(played.final.communityCards).toHaveLength(5);
  expect(played.final.held_u).toBe(0);
  expect(played.final.seats.reduce((sum, seat) => sum + (seat.player?.available_u ?? 0), 0)).toBe(400);
  expect(new Set(played.humans.map(({ street }) => street))).toEqual(new Set(['preflop', 'flop', 'turn', 'river']));
  const wire = await page.evaluate(() => window.w02Wire);
  const archive = await readArchive(page);
  const actions = matchWorkerActions(wire, archive);
  expect(wire.repeated).toEqual([wire.requests[0].requestId]);
  expect(archive.evidence.actionReceipts.length).toBe(played.humans.length + actions.length);
  const { totals, audit } = archive.evidence.plan;
  expect(totals.totalContributions_u).toBe(totals.totalPayouts_u + totals.totalRefunds_u);
  expect(totals.totalPots_u).toBe(totals.totalPayouts_u);
  expect(Object.values(audit)).not.toContain(false);
  const boardLength = { preflop: 0, flop: 3, turn: 4, river: 5 };
  for (const request of wire.requests) {
    const { hand, betting, legal } = request;
    expect(Object.keys(request).filter((key) => key !== 'history').sort()).toEqual(['betting', 'hand', 'legal', 'requestId']);
    expect(Object.keys(hand).sort()).toEqual(['handId', 'revision', 'street', 'positionSnapshot', 'participantIds',
      'communityCards', 'revealedPlayerIds', 'revealedHoleCards', 'viewerId', 'ownHoleCards'].sort());
    expect(hand.viewerId).toBe('D00_N1_AI01');
    expect(betting.currentActorId).toBe(hand.viewerId);
    expect(hand.revealedHoleCards).toEqual([]);
    expect(hand.revealedPlayerIds).toEqual([]);
    expect(hand.ownHoleCards).toHaveLength(2);
    expect(hand.ownHoleCards).toEqual(wire.requests[0].hand.ownHoleCards);
    expect(hand.communityCards).toEqual(played.final.communityCards.slice(0, boardLength[hand.street]));
    const humanCards = opening.ownHoleCards.map(({ id }) => id);
    expect(hand.ownHoleCards.every(({ id }) => !humanCards.includes(id))).toBe(true);
    for (const card of [...hand.ownHoleCards, ...hand.communityCards]) expect(Object.keys(card).sort()).toEqual(['id', 'rank', 'suit']);
    expect(Object.keys(betting).sort()).toEqual(['currentActorId', 'currentBetTo_u', 'players', 'street']);
    for (const player of betting.players) {
      expect(Object.keys(player).sort()).toEqual(
        ['playerId', 'status', 'remainingStack_u', 'streetContribution_u', 'handContribution_u'].sort());
    }
    expect(Object.keys(hand.positionSnapshot).sort()).toEqual(['seatMapVersion', 'participantCount', 'buttonPlayerId',
      'buttonSeatId', 'assignments', 'clockwisePlayerIds', 'preflopFirstActor', 'postflopFirstActor'].sort());
    for (const position of hand.positionSnapshot.assignments) {
      expect(Object.keys(position).sort()).toEqual(['playerId', 'physicalSeatId', 'positions', 'displayLabel',
        'isButton', 'isSmallBlind', 'isBigBlind'].sort());
    }
    expect(Object.keys(legal).sort()).toEqual(['playerContribution_u', 'currentBetTo_u', 'remainingStack_u',
      'callGap_u', 'maxTargetTo_u', 'callPayment_u', 'hasRaiseRights', 'foldAvailable', 'checkAvailable', 'callAvailable',
      'betAvailable', 'raiseAvailable', 'minimumFullBetTo_u', 'minimumFullRaiseTo_u', 'shortAllInBetTo_u',
      'shortAllInRaiseTo_u', 'betTargetRange', 'raiseTargetRange'].sort());
    for (const range of [legal.betTargetRange, legal.raiseTargetRange]) {
      if (range) expect(Object.keys(range).sort()).toEqual(['maxTo_u', 'minTo_u']);
    }
    if ('history' in request && Array.isArray(request.history)) {
      for (const event of request.history) {
        expect(Object.keys(event).sort()).toEqual(event.type === 'StreetDealt' ? ['street', 'type']
          : ['type', 'street', 'actorId', 'actionType', 'paid_u', 'resultingContribution_u', 'resultingPlayerStatus'].sort());
      }
    }
  }
  expect(errors).toEqual([]);
  await page.evaluate(() => window.w02Challenge.close());
  const evidence = { browser: browser.version(), workerUrl: worker.url(), isolation, ready: wire.ready, opening,
    requests: wire.requests, replies: wire.replies, repeated: wire.repeated, actions, humanActions: played.humans,
    invalid: played.invalid, stale: played.stale, counts: archive.counts, totals, final: played.final };
  await info.attach('D0-native-worker-showdown', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  console.log('W02 showdown', JSON.stringify(evidence));
});

test('a stale native reply cannot change funds and a closed Worker times out on its next turn', async ({ page }) => {
  await selectOpening(page, 'human-button');
  await observeNativeWorker(page);
  await page.goto('/');
  await page.evaluate(async () => {
    const { createProductionChallengeStarter } = await import('../../Src/app/production-challenge');
    const hand = await createProductionChallengeStarter().start({ playerCount: 2, difficultyLevel: 0 });
    window.w02Challenge = hand;
    if (!hand.act(hand.read().humanDecision!.requestId, { actionType: 'call' }).ok) throw new Error('Opening call failed.');
  });
  await expect.poll(() => page.evaluate(() => Boolean(window.w02Challenge.read().humanDecision))).toBe(true);
  const before = await page.evaluate(() => ({ view: window.w02Challenge.read(), replies: window.w02Wire.replies }));
  expect(before.replies.length).toBeGreaterThan(0);
  const worker = page.workers()[0];
  // Re-deliver the exact original response on the native transport after B2 handed the turn to the human.
  await worker.evaluate((stale) => globalThis.postMessage(stale), before.replies[0]);
  await expect.poll(() => page.evaluate(() => window.w02Wire.replies.length)).toBe(before.replies.length + 1);
  expect(await page.evaluate(() => window.w02Challenge.read())).toEqual(before.view);
  await worker.evaluate(() => globalThis.close());
  const afterHuman = await page.evaluate(() => {
    const hand = window.w02Challenge;
    const next = hand.read().humanDecision!;
    const result = hand.act(next.requestId, { actionType: next.actions.checkAvailable ? 'check' : 'call' });
    if (!result.ok) throw new Error('Human action rejected before the timeout: ' + result.code);
    return hand.read();
  });
  await expect.poll(() => page.evaluate(() => window.w02Challenge.read().workerFailure), { timeout: 9_000 })
    .toBe('WORKER_TIMEOUT');
  const failed = await page.evaluate(() => window.w02Challenge.read());
  expect(failed.phase).toBe('FROZEN');
  expect(failed.held_u).toBe(afterHuman.held_u);
  expect(failed.seats).toEqual(afterHuman.seats);
  expect(failed.humanDecision).toBeUndefined();
  await page.evaluate(() => window.w02Challenge.close());
  console.log('W02 stale/timeout', JSON.stringify({ staleRequestId: before.replies[0].requestId,
    beforeStale_u: before.view.held_u, beforeTimeout_u: afterHuman.held_u, afterTimeout_u: failed.held_u,
    failure: failed.workerFailure, phase: failed.phase }));
});
