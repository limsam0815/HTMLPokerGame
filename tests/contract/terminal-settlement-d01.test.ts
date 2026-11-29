import { describe, expect, it, vi } from 'vitest';
import { createStandardCards, Deck } from '../../Src/domain/cards';
import type { TableActionSelection } from '../../Src/domain/hand/HandFlowCoordinator';
import { buildTerminalSettlement } from '../../Src/domain/hand/TerminalSettlement';
import type { WorkerDecisionRequest } from '../../Src/domain/hand/HandWorkerBridge';
import { createHandFlowFixture, createHandFlowTestRuntime } from '../fixtures/hand-flow-fixture';

type Fixture = ReturnType<typeof createHandFlowFixture>;

function act(fixture: Fixture, playerId: string, actionType: TableActionSelection['actionType'], targetTo_u?: number) {
  const selection = targetTo_u === undefined ? { actionType } : { actionType, targetTo_u };
  if (playerId === 'human') {
    const endpoint = fixture.endpoints.find(({ kind }) => kind === 'human')!.endpoint;
    const result = fixture.coordinator.submitHuman(endpoint, fixture.requestHumanDecision().requestId, selection);
    if (!result.ok) throw new Error(`${playerId} could not ${actionType}: ${result.code}`);
  } else {
    const before = fixture.coordinator.getStatus().version.bettingRevision;
    fixture.decideWithWorker(playerId, selection);
    expect(fixture.coordinator.getStatus().version.bettingRevision).toBe(before + 1);
  }
  expect(fixture.acknowledgePresentation()).toBe(true);
}

function advance(fixture: Fixture) {
  const before = fixture.coordinator.getStatus().cursor;
  const result = fixture.coordinator.advance(before);
  if (!result?.ok) throw new Error(`Street command did not commit: ${JSON.stringify(result)}`);
  expect(fixture.acknowledgePresentation()).toBe(true);
  const read = fixture.coordinator.readEvents(before);
  if (!read.ok) throw new Error(read.code);
  expect(read.nextCursor).toEqual(fixture.coordinator.getStatus().cursor);
  expect(read.events.every(({ batchId }) => batchId === result.receipt.batchId)).toBe(true);
  return read.events;
}

function planOf(fixture: Fixture) {
  const handoff = fixture.coordinator.getTerminalHandoff();
  if (!handoff) throw new Error('B2 has not committed a terminal handoff.');
  const outcome = buildTerminalSettlement(fixture.options.challengeId, handoff);
  if (!outcome.ok) throw new Error(outcome.code);
  expect(outcome.plan.source).toEqual({ ...handoff.version, challengeId: fixture.options.challengeId,
    cursor: handoff.cursor, handoffId: handoff.handoffId, seatMapVersion: handoff.hand.positionSnapshot.seatMapVersion });
  return { handoff, plan: outcome.plan };
}

function finishStreetByChecking(fixture: Fixture) {
  const active = fixture.coordinator.readPublic().participantIds;
  const afterButton = [...active.slice(1), active[0]];
  for (const playerId of afterButton) act(fixture, playerId, 'check');
}

function startHeadsUpPostflop(fixture: Fixture) {
  act(fixture, 'human', 'call');
  act(fixture, 'ai-1', 'check');
  expect(fixture.coordinator.getTerminalHandoff()).toBeUndefined();
  expect(advance(fixture)).toMatchObject([{ type: 'StreetDealt', street: 'flop', mode: 'DealNextStreet' }]);
}

function seedWithPrefix(runtime: ReturnType<typeof createHandFlowTestRuntime>, faces: readonly string[]) {
  const standard = createStandardCards();
  const labels = (card: (typeof standard)[number]) => `${'23456789TJQKA'[card.rank - 2]}${card.suit[0]}`;
  const prefix = faces.map((face) => standard.find((card) => labels(card) === face)!);
  const shuffled = [...prefix, ...standard.filter((card) => !prefix.includes(card))];
  const current = [...standard];
  runtime.randomSource.nextInt.mockImplementation((maxExclusive) => {
    const end = maxExclusive - 1;
    const index = current.indexOf(shuffled[end]);
    if (index < 0 || index > end) throw new Error('Invalid deterministic shuffle vector.');
    [current[index], current[end]] = [current[end], current[index]];
    return index;
  });
}

describe('D01 approved B2 to C terminal settlement contract', () => {
  it.each([2, 3, 4, 5, 6, 7, 8, 9])('SD-01 settles one B2 fold finish with %i seats', (count) => {
    const fixture = createHandFlowFixture(count);
    const { coordinator } = fixture;
    const position = coordinator.readPublic().positionSnapshot;
    const ring = position.clockwisePlayerIds;
    const blind = position.assignments.find(({ isBigBlind }) => isBigBlind)!;
    const first = ring.indexOf(position.preflopFirstActor);
    for (const playerId of [...ring.slice(first), ...ring.slice(0, first)]) {
      if (playerId !== blind.playerId) act(fixture, playerId, 'fold');
    }
    const { handoff, plan } = planOf(fixture);
    if (count === 2) expect(position.positionForPlayer('human').displayLabel).toBe('BTN/SB');
    if (count === 5) expect(ring).toEqual(['human', 'ai-3', 'ai-1', 'ai-2', 'ai-4']);
    expect(position.assignments).toHaveLength(count);
    expect(handoff).toMatchObject({ kind: 'UncontestedWin', winnerId: blind.playerId,
      hand: { communityCards: [], revealedHoleCards: [] } });
    expect(plan.pots).toEqual([{ potIndex: 0, amount_u: 2, eligiblePlayerIds: [blind.playerId],
      winnerIds: [blind.playerId], payouts: [{ playerId: blind.playerId, amount_u: 2 }] }]);
    expect(plan.refunds).toEqual([{ playerId: blind.playerId, amount_u: 1, fromThreshold_u: 1, throughThreshold_u: 2 }]);
    expect(plan.contributions.map(({ playerId }) => playerId)).toEqual(ring);
    expect(coordinator.readEvents(null)).toMatchObject({ ok: true, events: [
      { type: 'HoleCardsDealt' }, ...Array.from({ length: count - 1 }, () => ({ type: 'ActionCommitted', mode: 'Action' })),
    ] });
  });

  it('keeps the existing Flop when the final live opponent folds', () => {
    const fixture = createHandFlowFixture();
    startHeadsUpPostflop(fixture);
    const before = fixture.coordinator.getStatus();
    act(fixture, 'ai-1', 'fold');
    const { handoff, plan } = planOf(fixture);
    expect(handoff.hand.communityCards).toBe(before.hand.communityCards);
    expect(fixture.coordinator.readEvents(before.cursor)).toMatchObject({ ok: true, events: [{ type: 'ActionCommitted' }] });
    expect(plan.pots[0].payouts).toEqual([{ playerId: 'human', amount_u: 4 }]);
  });

  it('settles a regular River Showdown using the prior board and zero extra draws', () => {
    const fixture = createHandFlowFixture();
    startHeadsUpPostflop(fixture);
    for (const street of ['turn', 'river'] as const) {
      finishStreetByChecking(fixture);
      expect(fixture.coordinator.getTerminalHandoff()).toBeUndefined();
      expect(advance(fixture)).toMatchObject([{ type: 'StreetDealt', street, mode: 'DealNextStreet' }]);
    }
    finishStreetByChecking(fixture);
    const before = fixture.coordinator.getStatus();
    expect(before.next).toBe('Showdown');
    const draws = vi.spyOn(Deck.prototype, 'draw');
    try {
      expect(advance(fixture)).toMatchObject([{ type: 'HoleCardsRevealed', mode: 'Showdown' }]);
      const { handoff, plan } = planOf(fixture);
      expect(draws).not.toHaveBeenCalled();
      expect(handoff.hand.communityCards).toBe(before.hand.communityCards);
      expect(handoff.betting.endReason).toBe('actions-complete');
      expect(plan.pots[0].payouts).toEqual([{ playerId: 'human', amount_u: 2 }, { playerId: 'ai-1', amount_u: 2 }]);
    } finally {
      draws.mockRestore();
    }
  });

  it.each([
    ['preflop', [4, 2, 2], ['flop', 'turn', 'river']],
    ['flop', [2, 2], ['turn', 'river']],
    ['turn', [2], ['river']],
    ['river', [], []],
  ] as const)('SD-05 and SD-07 finish an all-in call on %s with exact burn-and-deal counts', (street, counts, streets) => {
    const fixture = createHandFlowFixture(2, { human: 8, 'ai-1': 8 });
    if (street === 'preflop') {
      act(fixture, 'human', 'all-in');
      act(fixture, 'ai-1', 'call');
    } else {
      startHeadsUpPostflop(fixture);
      for (const next of ['flop', 'turn'] as const) {
        if (next === street) break;
        finishStreetByChecking(fixture);
        advance(fixture);
      }
      act(fixture, 'ai-1', 'all-in');
      act(fixture, 'human', 'call');
    }
    const before = fixture.coordinator.getStatus();
    const draws = vi.spyOn(Deck.prototype, 'draw');
    try {
      const events = advance(fixture);
      expect(draws.mock.calls.map(([count]) => count)).toEqual(counts);
      const { handoff, plan } = planOf(fixture);
      expect(handoff.betting).toMatchObject({ street, endReason: 'no-further-betting-possible' });
      expect(plan.source.bettingRevision).toBe(before.version.bettingRevision);
      expect(plan.source.handRevision).toBe(before.version.handRevision + 1);
      expect(events).toMatchObject([{ type: 'HoleCardsRevealed', mode: street === 'river' ? 'Showdown' : 'AutoRunout' },
        ...streets.map((dealt) => ({ type: 'StreetDealt', street: dealt }))]);
      expect(handoff.hand.communityCards).toHaveLength(5);
      const deck = createStandardCards();
      expect(handoff.hand.communityCards).toEqual([...deck.slice(5, 8), deck[9], deck[11]]);
      expect(fixture.coordinator.advance(before.cursor)).toMatchObject({ ok: true, duplicate: true });
      expect(planOf(fixture).plan).toEqual(plan);
      expect(fixture.terminalHandoff).toHaveBeenCalledOnce();
      expect(draws.mock.calls.map(([count]) => count)).toEqual(counts);
    } finally {
      draws.mockRestore();
    }
  });

  it('SD-07 publishes no partial terminal batch or C plan when the final draw fails', () => {
    const fixture = createHandFlowFixture(2, { human: 8, 'ai-1': 8 });
    act(fixture, 'human', 'all-in');
    act(fixture, 'ai-1', 'call');
    const { coordinator } = fixture;
    const before = coordinator.getStatus();
    const draw = Deck.prototype.draw;
    const failedDraw = vi.spyOn(Deck.prototype, 'draw').mockImplementation(function (this: Deck, count: number) {
      const result = draw.call(this, count);
      return this.remainingCount === 42 ? { ...result, drawn: result.drawn.slice(1) } : result;
    });
    try {
      expect(coordinator.advance()).toMatchObject({ ok: false, code: 'INVALID_CARD_STATE', severity: 'fatal' });
      expect(failedDraw).toHaveBeenCalledTimes(3);
      expect(coordinator.getStatus()).toEqual({ ...before, health: 'FROZEN' });
      expect(coordinator.readEvents(before.cursor)).toMatchObject({ ok: true, events: [], nextCursor: before.cursor });
      expect(coordinator.getTerminalHandoff()).toBeUndefined();
      expect(fixture.terminalHandoff).not.toHaveBeenCalled();
    } finally {
      failedDraw.mockRestore();
    }
  });

  it('SD-02 verifies the 170u plan against real B2 contributions with a deterministic deck', () => {
    const runtime = createHandFlowTestRuntime();
    seedWithPrefix(runtime, ['Jd', 'Qh', '9h', 'Js', 'Qs', '9d', '2d', '2c', '7d', '9s', '3d', 'Jh', '4d', 'Qc']);
    const prepareFunding = vi.spyOn(runtime.funding, 'prepareActionCheck');
    const fixture = createHandFlowFixture(3, { human: 100, 'ai-1': 60, 'ai-2': 20 }, 'human', { runtime });
    act(fixture, 'human', 'raise', 90);
    act(fixture, 'ai-1', 'call');
    act(fixture, 'ai-2', 'call');
    expect(prepareFunding.mock.calls.map(([input]) => input.paid_u)).toEqual([90, 59, 18]);
    advance(fixture);
    const { handoff, plan } = planOf(fixture);
    const deck = createStandardCards();
    const cardById = (rank: number, suit: string) => deck.find((card) => card.rank === rank && card.suit === suit);
    expect(handoff.hand.communityCards).toEqual([
      cardById(2, 'clubs'), cardById(7, 'diamonds'), cardById(9, 'spades'),
      cardById(11, 'hearts'), cardById(12, 'clubs'),
    ]);
    expect(handoff.hand.revealedPlayerIds).toEqual(['human', 'ai-1', 'ai-2']);
    expect(plan.contributions).toEqual([
      { playerId: 'human', handContribution_u: 90 }, { playerId: 'ai-1', handContribution_u: 60 },
      { playerId: 'ai-2', handContribution_u: 20 },
    ]);
    expect(plan.pots).toEqual([
      { potIndex: 0, amount_u: 60, eligiblePlayerIds: ['human', 'ai-1', 'ai-2'], winnerIds: ['ai-2'],
        payouts: [{ playerId: 'ai-2', amount_u: 60 }] },
      { potIndex: 1, amount_u: 80, eligiblePlayerIds: ['human', 'ai-1'], winnerIds: ['ai-1'],
        payouts: [{ playerId: 'ai-1', amount_u: 80 }] },
    ]);
    expect(plan.refunds).toEqual([{ playerId: 'human', amount_u: 30, fromThreshold_u: 60, throughThreshold_u: 90 }]);
    expect(plan.totals).toEqual({ totalContributions_u: 170, totalPots_u: 140, totalRefunds_u: 30, totalPayouts_u: 140 });
    expect(planOf(fixture).plan).toEqual(plan);
    expect(runtime.readCommittedBlinds).toHaveBeenCalledOnce();
    expect(prepareFunding).toHaveBeenCalledTimes(3);
  });

  it('SD-03 continues betting when two funded players still have legal action', () => {
    const fixture = createHandFlowFixture(3, { human: 4 });
    act(fixture, 'human', 'raise', 4);
    act(fixture, 'ai-1', 'call');
    act(fixture, 'ai-2', 'call');
    expect(fixture.coordinator.getStatus().next).toBe('DealNextStreet');
    expect(fixture.coordinator.getTerminalHandoff()).toBeUndefined();
    expect(advance(fixture)).toMatchObject([{ type: 'StreetDealt', street: 'flop' }]);
    expect(fixture.coordinator.getStatus().next).toBe('AwaitAction');
    expect(fixture.terminalHandoff).not.toHaveBeenCalled();
    act(fixture, 'ai-1', 'fold');
    expect(fixture.coordinator.getStatus().next).toBe('AutoRunout');
    advance(fixture);
    expect(planOf(fixture).plan.pots[0]).toMatchObject({ amount_u: 12, eligiblePlayerIds: ['human', 'ai-2'] });
  });

  it.each(['call', 'fold'] as const)('SD-04 waits for the last funded player to %s', (response) => {
    const fixture = createHandFlowFixture(3, { human: 8, 'ai-1': 8 });
    act(fixture, 'human', 'raise', 8);
    act(fixture, 'ai-1', 'call');
    const awaiting = fixture.coordinator.getStatus();
    expect(awaiting.next).toBe('AwaitAction');
    expect(awaiting.hand.communityCards).toEqual([]);
    expect(fixture.coordinator.advance()).toBeUndefined();
    expect(fixture.coordinator.getTerminalHandoff()).toBeUndefined();
    act(fixture, 'ai-2', response);
    const beforeRunout = fixture.coordinator.getStatus();
    expect(beforeRunout.next).toBe('AutoRunout');
    expect(fixture.coordinator.advance(awaiting.cursor)).toMatchObject({ ok: false, code: 'STALE_STATE' });
    expect(advance(fixture)).toMatchObject([
      { type: 'HoleCardsRevealed' }, { type: 'StreetDealt' }, { type: 'StreetDealt' }, { type: 'StreetDealt' },
    ]);
    const { handoff, plan } = planOf(fixture);
    expect(plan.source.bettingRevision).toBe(awaiting.version.bettingRevision + 1);
    expect(handoff.hand.revealedPlayerIds).toEqual(response === 'fold' ? ['human', 'ai-1'] : ['human', 'ai-1', 'ai-2']);
    expect(plan.totals.totalContributions_u).toBe(response === 'fold' ? 18 : 24);
  });

  it.each(['actions-complete', 'no-further-betting-possible'] as const)(
    'SD-06 carries the folded blind without exposing the folded hand at %s', (reason) => {
      const stacks: Record<string, number> = reason === 'actions-complete' ? {} : { human: 8, 'ai-2': 8 };
      const fixture = createHandFlowFixture(3, stacks);
      act(fixture, 'human', reason === 'actions-complete' ? 'call' : 'raise',
        reason === 'actions-complete' ? undefined : 8);
      act(fixture, 'ai-1', 'fold');
      const request = fixture.workerRequests.get('ai-1')?.payload as WorkerDecisionRequest | undefined;
      if (!request) throw new Error('Missing folded test hand.');
      act(fixture, 'ai-2', reason === 'actions-complete' ? 'check' : 'call');
      if (reason === 'actions-complete') {
        for (const street of ['flop', 'turn', 'river'] as const) {
          expect(advance(fixture)).toMatchObject([{ type: 'StreetDealt', street }]);
          act(fixture, 'ai-2', 'check');
          act(fixture, 'human', 'check');
        }
      }
      advance(fixture);
      const { handoff, plan } = planOf(fixture);
      expect(handoff.betting.endReason).toBe(reason);
      expect(handoff.hand.revealedPlayerIds).toEqual(['human', 'ai-2']);
      expect(plan.contributions).toContainEqual({ playerId: 'ai-1', handContribution_u: 1 });
      expect(plan.pots.every(({ eligiblePlayerIds, winnerIds, payouts }) => !eligiblePlayerIds.includes('ai-1') &&
        !winnerIds.includes('ai-1') && !payouts.some(({ playerId }) => playerId === 'ai-1'))).toBe(true);
      for (const card of request.hand.ownHoleCards) {
        expect(JSON.stringify(fixture.coordinator.readEvents(null))).not.toContain(`\"${card.id}\"`);
      }
    },
  );
});
