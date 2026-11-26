import { describe, expect, it } from 'vitest';
import { createBettingRound, type BettingActionType } from '../../Src/domain/betting';
import { createStandardCards } from '../../Src/domain/cards';
import {
  createHandSessionFactory, seatActionId, streetCommandId,
  type ActionFundingCheck, type FundingAdapter, type OpeningFacts,
  type StreetCommandKind,
} from '../../Src/domain/hand/HandSession';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import { calculatePotStructure } from '../../Src/domain/settlement';

const handId = 'd01-contract-hand';
const openingKey = 'd01-opening';
const challengeId = 'd01-challenge';
const ruleRevision = 'D01-V1.0';

function requireSuccess<T extends { readonly ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function startHand(playerCount: number, button = 'human', stacks: Readonly<Record<string, number>> = {}) {
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: playerCount - 1 }, (_, index) => ({
      playerId: `ai-${index + 1}`, kind: 'ai' as const, rosterSlot: index + 1,
    })),
  ]);
  const position = createPositionSnapshot(seatMap, button);
  const openings = new WeakMap<object, OpeningFacts>();
  const actions = new WeakMap<object, ActionFundingCheck>();
  const fundingFailure = { ok: false, code: 'INVALID_FUNDING_STATE' } as const;
  const funding: FundingAdapter = {
    readCommittedBlinds(grant, scope) {
      const facts = openings.get(grant);
      return facts?.factoryScope === scope ? { ok: true, value: facts } : fundingFailure;
    },
    prepareActionCheck(check) {
      const before = check.bettingBase.players.find((player) => player.playerId === check.actorId);
      const after = check.bettingNext.players.find((player) => player.playerId === check.actorId);
      if (!before || !after || before.remainingStack_u - after.remainingStack_u !== check.paid_u ||
          after.handContribution_u - before.handContribution_u !== check.paid_u) return fundingFailure;
      const proof = Object.freeze({});
      actions.set(proof, check);
      return { ok: true, value: proof };
    },
    verifyActionCheck(proof, check) {
      return actions.get(proof) === check ? { ok: true, value: true } : fundingFailure;
    },
  };
  const session = createHandSessionFactory({
    challengeId, ruleRevision, funding,
    randomSource: { nextInt: (maxExclusive) => maxExclusive - 1 },
  });
  const playersAfterBlinds = Object.freeze(position.assignments.map((seat) => {
    const stack = stacks[seat.playerId] ?? 200;
    const blind = seat.isBigBlind ? 2 : seat.isSmallBlind ? 1 : 0;
    const paid = Math.min(stack, blind);
    return Object.freeze({ playerId: seat.playerId, streetContribution_u: paid, remainingStack_u: stack - paid });
  }));
  const opening = Object.freeze({});
  openings.set(opening, Object.freeze({
    factoryScope: session.factoryScope, challengeId, openingKey, handId,
    seatMap, position, playersAfterBlinds, committedFundingVersion: 'D01-funding-fixture',
  }));
  const endpoints = seatMap.assignments.map(({ kind, physicalSeatId: seatId, playerId }) => {
    const endpoint = Object.freeze({});
    const endpointGrant = session.registerSeatTarget({ openingKey, seatId, playerId, kind, endpoint });
    return { endpoint, binding: { seatId, playerId, kind, endpointGrant } };
  });
  const openingPermit = session.execution.issue({ kind: 'opening', openingKey });
  const { flow, publicAccess } = requireSuccess(session.factory.open(
    opening, endpoints.map(({ binding }) => binding), openingPermit.permit,
  )).facade;
  const inspect = () => requireSuccess(flow.inspect()).value;
  const scope = { kind: 'hand' as const, sessionKey: inspect().version.sessionKey, handId };
  const execution = session.execution.issue(scope);
  let sequence = 0;

  function seatPort(playerId: string) {
    const endpoint = endpoints.find(({ binding }) => binding.playerId === playerId)?.endpoint;
    const port = endpoint && session.resolveActiveSeatPort(endpoint);
    if (!port) throw new Error(`Missing test seat for ${playerId}`);
    return port;
  }

  return {
    inspect, publicAccess, position, playersAfterBlinds, seatPort, execution, flow,
    readSeat: (playerId: string) => requireSuccess(seatPort(playerId).view.read()).value,
    act(actorId: string, actionType: BettingActionType, targetTo_u?: number) {
      expect(inspect().betting.currentActorId).toBe(actorId);
      const port = seatPort(actorId);
      const { envelope } = requireSuccess(port.inspectDecision(execution.permit));
      return requireSuccess(port.applyAction({
        actionId: seatActionId(scope.sessionKey, actorId, String(++sequence)),
        expected: envelope.expected, executionEpoch: envelope.executionEpoch,
        decisionToken: envelope.decisionToken, actionType, targetTo_u,
      }, execution.permit));
    },
    advance(kind: StreetCommandKind) {
      return flow.advance({
        kind, commandId: streetCommandId(scope.sessionKey, String(++sequence)),
        expected: inspect().version, executionEpoch: execution.epoch,
      }, execution.permit);
    },
  };
}

type TestHand = ReturnType<typeof startHand>;

function expectTwoRounds(hand: TestHand, receptionOrder: readonly string[]): void {
  const deckOrder = createStandardCards();
  const holes = receptionOrder.map((playerId) => hand.readSeat(playerId).ownHoleCards);
  expect(holes.map((cards) => cards[0])).toEqual(deckOrder.slice(0, receptionOrder.length));
  expect(holes.map((cards) => cards[1])).toEqual(deckOrder.slice(receptionOrder.length, receptionOrder.length * 2));
  const opened = hand.inspect();
  expect(opened.hand).toMatchObject({ street: 'preflop', communityCards: [], revealedHoleCards: [] });
  expect(opened.hand.positionSnapshot).toBe(hand.position);
  expect(opened.version).toMatchObject({ handRevision: 0, bettingRevision: 0, ruleRevision });
  expect(requireSuccess(hand.publicAccess.readEvents(null)).value.events).toEqual([
    expect.objectContaining({ type: 'HoleCardsDealt', dealOrder: receptionOrder }),
  ]);
}

function expectUnchangedAfter(hand: TestHand, runnable: () => unknown): void {
  const before = hand.inspect();
  const events = requireSuccess(hand.publicAccess.readEvents(null)).value;
  expect(runnable()).toMatchObject({ ok: false });
  expect(hand.inspect()).toEqual(before);
  expect(requireSuccess(hand.publicAccess.readEvents(null)).value).toEqual(events);
}

function advanceNormally(hand: TestHand, expectedStreet: 'flop' | 'turn' | 'river') {
  const before = hand.inspect();
  expect(before.next).toBe('DealNextStreet');
  const result = requireSuccess(hand.advance('DealNextStreet'));
  const after = hand.inspect();
  expect(after.hand.street).toBe(expectedStreet);
  expect(after.betting.street).toBe(expectedStreet);
  expect(after.hand.positionSnapshot).toBe(hand.position);
  expect(after.version).toEqual({
    ...before.version,
    handRevision: before.version.handRevision + 1,
    bettingRevision: before.version.bettingRevision + 1,
  });
  expect(result.receipt.version).toEqual(after.version);
  expect(requireSuccess(hand.publicAccess.readEvents(before.cursor)).value.events).toEqual([
    expect.objectContaining({ type: 'StreetDealt', street: expectedStreet, mode: 'DealNextStreet' }),
  ]);
  return after;
}

describe('D01 approved dealing and reveal contracts', () => {
  it.each([
    { button: 'human', bigBlind: 'ai-1' },
    { button: 'ai-1', bigBlind: 'human' },
  ])('covers POS-05 with BTN/SB $button receiving each round after BB', ({ button, bigBlind }) => {
    const hand = startHand(2, button);
    expect(hand.position.positionForPlayer(button).displayLabel).toBe('BTN/SB');
    expect(hand.position.positionForPlayer(bigBlind).isBigBlind).toBe(true);
    expectTwoRounds(hand, [bigBlind, button]);
  });

  it.each([
    { count: 3, order: ['ai-1', 'ai-2', 'human'] },
    { count: 4, order: ['ai-3', 'ai-1', 'ai-2', 'human'] },
    { count: 5, order: ['ai-3', 'ai-1', 'ai-2', 'ai-4', 'human'] },
    { count: 6, order: ['ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-4', 'human'] },
    { count: 7, order: ['ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'human'] },
    { count: 8, order: ['ai-7', 'ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'human'] },
    { count: 9, order: ['ai-7', 'ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'ai-8', 'human'] },
  ])('covers POS-06 with $count players receiving both rounds clockwise from SB', ({ count, order }) => {
    const hand = startHand(count);
    expect(hand.position.positionForPlayer(order[0]).isSmallBlind).toBe(true);
    expect(hand.position.positionForPlayer(order[1]).isBigBlind).toBe(true);
    expectTwoRounds(hand, order);
  });

  it('covers POS-06 with empty seats and a physical wrap past P8', () => {
    expectTwoRounds(startHand(5, 'ai-2'), ['ai-4', 'human', 'ai-3', 'ai-1', 'ai-2']);
  });

  it('covers B04 and SD-01 when only the fold winner remains', () => {
    const hand = startHand(2);
    hand.act('human', 'fold');
    expect(hand.inspect()).toMatchObject({
      next: 'UncontestedWin', betting: { endReason: 'won-by-fold' },
      hand: { communityCards: [], revealedPlayerIds: [], revealedHoleCards: [] },
    });
    for (const kind of ['DealNextStreet', 'Showdown', 'AutoRunout'] as const) {
      expectUnchangedAfter(hand, () => hand.advance(kind));
    }
  });

  it('covers B04, C01 and SD-02/07 with one board and a main-pot-only short stack', () => {
    const hand = startHand(5, 'human', { human: 1, 'ai-3': 3, 'ai-1': 6, 'ai-2': 10, 'ai-4': 10 });
    hand.act('ai-2', 'raise', 10);
    for (const actor of ['ai-4', 'human', 'ai-3', 'ai-1']) hand.act(actor, 'call');
    const before = hand.inspect();
    expect(before.betting.endReason).toBe('no-further-betting-possible');
    const { pots } = calculatePotStructure({ players: before.betting.players, positionSnapshot: hand.position });
    expect(pots.map((pot) => pot.eligiblePlayerIds)).toEqual([
      ['human', 'ai-3', 'ai-1', 'ai-2', 'ai-4'], ['ai-3', 'ai-1', 'ai-2', 'ai-4'],
      ['ai-1', 'ai-2', 'ai-4'], ['ai-2', 'ai-4'],
    ]);
    const eligibility = pots[0].eligiblePlayerIds;
    const reveals = eligibility.map((playerId) => ({ playerId, cards: hand.readSeat(playerId).ownHoleCards }));
    const deck = createStandardCards();
    const outcome = requireSuccess(hand.advance('AutoRunout'));
    const after = hand.inspect();
    expect(after.hand).toMatchObject({
      street: 'river', revealedPlayerIds: eligibility, revealedHoleCards: reveals,
      communityCards: [...deck.slice(11, 14), deck[15], deck[17]],
    });
    expect(after.betting).toEqual(before.betting);
    expect(after.version).toEqual({ ...before.version, handRevision: before.version.handRevision + 1 });
    expect(after.next).toBe('ReadyToSettle');
    const { events } = requireSuccess(hand.publicAccess.readEvents(before.cursor)).value;
    expect(events).toEqual([
      expect.objectContaining({ type: 'HoleCardsRevealed', reveals }),
      expect.objectContaining({ type: 'StreetDealt', street: 'flop', cards: deck.slice(11, 14) }),
      expect.objectContaining({ type: 'StreetDealt', street: 'turn', cards: [deck[15]] }),
      expect.objectContaining({ type: 'StreetDealt', street: 'river', cards: [deck[17]] }),
    ]);
    expect(events.map(({ batchId, mode, offset }) => [batchId, mode, offset])).toEqual(
      [0, 1, 2, 3].map((offset) => [outcome.receipt.batchId, 'AutoRunout', offset]),
    );
    expectUnchangedAfter(hand, () => hand.advance('AutoRunout'));
  });

  it('covers B02 and SD-03 when two funded players can still bet', () => {
    const hand = startHand(3, 'human', { human: 4 });
    hand.act('human', 'raise', 4);
    expectUnchangedAfter(hand, () => hand.advance('AutoRunout'));
    hand.act('ai-1', 'call');
    hand.act('ai-2', 'call');
    expect(hand.inspect().betting.endReason).toBe('actions-complete');
    expectUnchangedAfter(hand, () => hand.advance('AutoRunout'));
    expectUnchangedAfter(hand, () => hand.advance('Showdown'));
    const flop = advanceNormally(hand, 'flop');
    expect(flop.betting.currentActorId).toBe('ai-1');
    expect(flop.hand.revealedHoleCards).toEqual([]);
  });

  it('covers B02 and SD-04/05 when the lone funded player must respond then matches', () => {
    const hand = startHand(3, 'human', { human: 8, 'ai-1': 8 });
    hand.act('human', 'raise', 8);
    hand.act('ai-1', 'call');
    const open = hand.inspect();
    expect(open.next).toBe('AwaitAction');
    expect(open.betting).toMatchObject({ roundStatus: 'open', currentActorId: 'ai-2' });
    expect(requireSuccess(hand.seatPort('ai-2').inspectDecision(hand.execution.permit)).envelope)
      .toMatchObject({ callAvailable: true, foldAvailable: true, callPayment_u: 6 });
    for (const kind of ['DealNextStreet', 'Showdown', 'AutoRunout'] as const) {
      expectUnchangedAfter(hand, () => hand.advance(kind));
    }
    hand.act('ai-2', 'call');
    expect(hand.inspect()).toMatchObject({ next: 'AutoRunout', betting: { endReason: 'no-further-betting-possible' } });
    requireSuccess(hand.advance('AutoRunout'));
    expect(hand.inspect().hand.revealedPlayerIds).toEqual(['human', 'ai-1', 'ai-2']);
  });

  it.each(['human', 'ai-1'])('covers A05 and SD-06 for folded %s', (foldedId) => {
    const hand = startHand(3, 'human', foldedId === 'human'
      ? { 'ai-1': 8, 'ai-2': 8 }
      : { human: 8, 'ai-2': 8 });
    const history = hand.readSeat(foldedId);
    if (foldedId === 'human') {
      hand.act('human', 'fold');
      hand.act('ai-1', 'raise', 8);
    } else {
      hand.act('human', 'raise', 8);
      hand.act('ai-1', 'fold');
    }
    hand.act('ai-2', 'call');
    const before = hand.inspect();
    const { pots } = calculatePotStructure({ players: before.betting.players, positionSnapshot: hand.position });
    const expectedIds = hand.position.clockwisePlayerIds.filter((id) => id !== foldedId);
    expect(pots.map(({ amount_u, eligiblePlayerIds }) => ({ amount_u, eligiblePlayerIds }))).toEqual(
      (foldedId === 'human' ? [16] : [3, 14]).map((amount_u) => ({ amount_u, eligiblePlayerIds: expectedIds })),
    );
    requireSuccess(hand.advance('AutoRunout'));
    expect(hand.inspect().hand.revealedPlayerIds).toEqual(expectedIds);
    expect(hand.readSeat(foldedId)).toMatchObject({
      viewerId: foldedId, ownHoleCards: history.ownHoleCards, revision: 1, street: 'river',
    });
    expect(history).toMatchObject({ revision: 0, street: 'preflop', communityCards: [] });
    expect(Object.isFrozen(history.ownHoleCards)).toBe(true);
    const publicValues = [
      hand.inspect(), requireSuccess(hand.publicAccess.readEvents(null)).value,
      ...expectedIds.map((playerId) => hand.readSeat(playerId)),
    ];
    for (const card of history.ownHoleCards) expect(JSON.stringify(publicValues)).not.toContain(`"${card.id}"`);
    expect(hand.seatPort(foldedId).inspectDecision(hand.execution.permit)).toMatchObject({ ok: false, code: 'FOLDED' });
    expectUnchangedAfter(hand, () => hand.seatPort(foldedId).applyAction({
      actionId: seatActionId(before.version.sessionKey, foldedId, 'post-fold'),
      expected: hand.inspect().version, executionEpoch: hand.execution.epoch,
      decisionToken: 'forged', actionType: 'check',
    }, hand.execution.permit));
  });

  it.each(['actions-complete', 'no-further-betting-possible'] as const)(
    'covers B01, B05 and C04 with a River %s showdown', (endReason) => {
      const hand = startHand(2);
      hand.act('human', 'call');
      hand.act('ai-1', 'check');
      for (const street of ['flop', 'turn', 'river'] as const) {
        advanceNormally(hand, street);
        if (street === 'river' && endReason === 'no-further-betting-possible') {
          hand.act('ai-1', 'bet', 198);
          hand.act('human', 'call');
        } else {
          hand.act('ai-1', 'check');
          hand.act('human', 'check');
        }
      }
      const before = hand.inspect();
      expect(before.next).toBe('Showdown');
      expect(before.betting.endReason).toBe(endReason);
      expectUnchangedAfter(hand, () => hand.advance('AutoRunout'));
      requireSuccess(hand.advance('Showdown'));
      const after = hand.inspect();
      expect(after.hand.communityCards).toBe(before.hand.communityCards);
      expect(after.hand.revealedPlayerIds).toEqual(['human', 'ai-1']);
      expect(after.version).toEqual({ ...before.version, handRevision: before.version.handRevision + 1 });
      expect(after.betting).toEqual(before.betting);
      expect(requireSuccess(hand.publicAccess.readEvents(before.cursor)).value.events).toEqual([
        expect.objectContaining({ type: 'HoleCardsRevealed', mode: 'Showdown' }),
      ]);
    },
  );

  it('covers B03 by rejecting external betting states and stale dual versions', () => {
    const hand = startHand(2);
    const { version } = hand.inspect();
    const bettingState = createBettingRound({
      handId, street: 'preflop', positionSnapshot: hand.position,
      bigBlind_u: 2, currentBetTo_u: 2, ruleRevision, players: hand.playersAfterBlinds,
    });
    const command = {
      kind: 'AutoRunout' as const, commandId: streetCommandId(version.sessionKey, 'external'),
      expected: version, executionEpoch: hand.execution.epoch,
    };
    expectUnchangedAfter(hand, () => hand.flow.advance({
      ...command, ...{ bettingState, playerIds: ['human'], eligiblePlayerIds: ['human'] },
    }, hand.execution.permit));
    hand.act('human', 'call');
    hand.act('ai-1', 'check');
    const live = hand.inspect().version;
    expect(live.handRevision).toBe(version.handRevision);
    expect(live.bettingRevision).toBeGreaterThan(version.bettingRevision);
    for (const expected of [
      version, { ...live, handRevision: live.handRevision + 1 }, { ...live, handId: 'another-hand' },
      { ...live, ruleRevision: 'other' }, { ...live, sessionKey: 'other-session' },
    ]) {
      expectUnchangedAfter(hand, () => hand.flow.advance({
        ...command, kind: 'DealNextStreet', expected,
      }, hand.execution.permit));
    }
    advanceNormally(hand, 'flop');
  });
});
