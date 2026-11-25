import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBettingRound, type BettingPlayerStatus } from '../../Src/domain/betting';
import { Deck, type Card, type RandomSource } from '../../Src/domain/cards';
import { HandState, type HandErrorCode } from '../../Src/domain/hand';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import { calculatePotStructure } from '../../Src/domain/settlement';

const identityRandom: RandomSource = { nextInt: (maxExclusive) => maxExclusive - 1 };
const humanButtonDealOrder = [
  [2, ['ai-1', 'human']],
  [3, ['ai-1', 'ai-2', 'human']],
  [4, ['ai-3', 'ai-1', 'ai-2', 'human']],
  [5, ['ai-3', 'ai-1', 'ai-2', 'ai-4', 'human']],
  [6, ['ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-4', 'human']],
  [7, ['ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'human']],
  [8, ['ai-7', 'ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'human']],
  [9, ['ai-7', 'ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'ai-8', 'human']],
] as const;

function startInput(count = 3, button = 'human', randomSource = identityRandom) {
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: count - 1 }, (_, index) => ({ playerId: `ai-${index + 1}`, kind: 'ai' as const })),
  ]);
  return { handId: `hand-${count}-${button}`, seatMap, positionSnapshot: createPositionSnapshot(seatMap, button), randomSource };
}

function commandFor(state: HandState) {
  return { handId: state.handId, expectedRevision: state.revision };
}

function bettingSnapshot(state: HandState, statuses: readonly BettingPlayerStatus[] = []) {
  return {
    handId: state.handId,
    street: state.street,
    roundStatus: 'complete' as const,
    endReason: 'actions-complete' as const,
    positionSnapshot: state.positionSnapshot,
    players: state.participantIds.map((playerId, index) => ({ playerId, status: statuses[index] ?? 'active' })),
  };
}

function expectRejectedWithoutChange(state: HandState, attempt: () => unknown, code: HandErrorCode): void {
  const before = state.publicView();
  const playerBefore = state.playerViewFor('human');
  const remainingBefore = state.remainingCardCount;

  expect(attempt).toThrow(expect.objectContaining({ code }));
  expect(state.publicView()).toBe(before);
  expect(state.playerViewFor('human')).toEqual(playerBefore);
  expect(state.remainingCardCount).toBe(remainingBefore);
}

afterEach(() => vi.restoreAllMocks());

describe('hand state opening and hole cards', () => {
  it.each(humanButtonDealOrder)('deals two clockwise rounds at a %i-player table for each BTN', (count, order) => {
    const deck = Deck.standard().cards;
    for (const [buttonIndex, button] of order.entries()) {
      const input = startInput(count, button);
      const state = HandState.start(input);
      const expectedDealOrder = [...order.slice(buttonIndex + 1), ...order.slice(0, buttonIndex + 1)];

      expect(state.handId).toBe(input.handId);
      expect(state.positionSnapshot).toBe(input.positionSnapshot);
      expect(state.participantIds).toEqual([button, ...expectedDealOrder.slice(0, -1)]);
      expect(state.positionSnapshot.positionForPlayer(expectedDealOrder[0]).displayLabel).toBe(count === 2 ? 'BB' : 'SB');
      expect(state.positionSnapshot.positionForPlayer(button).displayLabel).toBe(count === 2 ? 'BTN/SB' : 'BTN');
      expect(state.street).toBe('preflop');
      expect(state.revision).toBe(0);
      expect(state.remainingCardCount).toBe(52 - count * 2);
      expect(state.publicView().communityCards).toEqual([]);

      for (const [recipientIndex, playerId] of expectedDealOrder.entries()) {
        const player = state.playerViewFor(playerId);
        expect(player.viewerId).toBe(playerId);
        expect(player.ownHoleCards).toEqual([deck[recipientIndex], deck[recipientIndex + count]]);
        expect(player.positionSnapshot.positionForPlayer(playerId).physicalSeatId)
          .toBe(input.seatMap.assignmentForPlayer(playerId).physicalSeatId);
      }
    }
  });

  it('rejects a PositionSnapshot built from a different roster or participant count before shuffling', () => {
    const nextInt = vi.fn(identityRandom.nextInt);
    const input = startInput(3, 'human', { nextInt });
    const differentRoster = SeatMap.create([
      { playerId: 'human', kind: 'human' },
      { playerId: 'ai-1', kind: 'ai' },
      { playerId: 'other-ai', kind: 'ai' },
    ]);

    expect(() => HandState.start({ ...input, positionSnapshot: createPositionSnapshot(differentRoster, 'human') })).toThrow();
    expect(() => HandState.start({ ...input, positionSnapshot: startInput(2).positionSnapshot })).toThrow();
    expect(nextInt).not.toHaveBeenCalled();
  });
});

describe('hand state board transitions', () => {
  it('draws one board from the same shuffled deck and accounts for all 52 cards at a nine-player table', () => {
    const ordered = Deck.standard().cards;
    const draw = vi.spyOn(Deck.prototype, 'draw');
    const nextInt = vi.fn(identityRandom.nextInt);
    const state = HandState.start(startInput(9, 'human', { nextInt }));
    const holeCards = state.participantIds.flatMap((playerId) => state.playerViewFor(playerId).ownHoleCards);
    const preflop = state.publicView();

    const burnCards: Card[] = [];
    const streets = [
      ['flop', state.dealFlop.bind(state), 18, 3, 30],
      ['turn', state.dealTurn.bind(state), 22, 4, 28],
      ['river', state.dealRiver.bind(state), 24, 5, 26],
    ] as const;

    for (const [index, [street, deal, burnIndex, boardLength, remaining]] of streets.entries()) {
      const previous = state.publicView();
      const drawCount = draw.mock.results.length;
      const result = deal(commandFor(state));
      const cards = draw.mock.results.slice(drawCount).flatMap(({ value }) => value.drawn);

      expect(cards).toEqual(ordered.slice(burnIndex, burnIndex + (street === 'flop' ? 4 : 2)));
      burnCards.push(cards[0]);
      expect(result).toMatchObject({ street, revision: index + 1 });
      expect(result.communityCards).toEqual([...previous.communityCards, ...cards.slice(1)]);
      expect(result.communityCards).toHaveLength(boardLength);
      expect(result.positionSnapshot).toBe(preflop.positionSnapshot);
      expect(state.remainingCardCount).toBe(remaining);
      expect(JSON.stringify(result)).not.toContain(`"id":"${cards[0].id}"`);
      expect(JSON.stringify(state.playerViewFor('human'))).not.toContain(`"id":"${cards[0].id}"`);
    }

    const boardCards = state.publicView().communityCards;
    const remainingCards = draw.mock.results.at(-1)?.value.deck.cards ?? [];
    expect(holeCards).toHaveLength(18);
    expect(burnCards).toHaveLength(3);
    expect(boardCards).toHaveLength(5);
    expect(remainingCards).toHaveLength(26);
    expect(new Set([...holeCards, ...burnCards, ...boardCards, ...remainingCards].map(({ id }) => id)).size).toBe(52);
    expect(nextInt.mock.calls.map(([upperBound]) => upperBound)).toEqual(Array.from({ length: 51 }, (_, index) => 52 - index));
    expect(preflop).toMatchObject({ street: 'preflop', revision: 0, communityCards: [] });
  });

  it('rejects cross-hand commands, stale revisions, repeated deals and skipped streets', () => {
    const state = HandState.start(startInput());
    const preflop = commandFor(state);

    expectRejectedWithoutChange(state, () => state.dealFlop({ ...preflop, handId: 'another-hand' }), 'HAND_MISMATCH');
    expectRejectedWithoutChange(state, () => state.dealTurn(preflop), 'INVALID_STREET');
    expectRejectedWithoutChange(state, () => state.dealRiver(preflop), 'INVALID_STREET');
    state.dealFlop(preflop);
    expectRejectedWithoutChange(state, () => state.dealTurn(preflop), 'STALE_STATE');
    expectRejectedWithoutChange(state, () => state.dealFlop(commandFor(state)), 'INVALID_STREET');
    expectRejectedWithoutChange(state, () => state.dealRiver(commandFor(state)), 'INVALID_STREET');
    state.dealTurn(commandFor(state));
    expectRejectedWithoutChange(state, () => state.dealTurn(commandFor(state)), 'INVALID_STREET');
    state.dealRiver(commandFor(state));
    expectRejectedWithoutChange(state, () => state.dealRiver(commandFor(state)), 'INVALID_STREET');
  });

  it('keeps the original street when too few cards remain for the burn and board', () => {
    const state = HandState.start(startInput());
    const remaining = vi.spyOn(Deck.prototype, 'remainingCount', 'get').mockReturnValue(3);

    expectRejectedWithoutChange(state, () => state.dealFlop(commandFor(state)), 'INSUFFICIENT_CARDS');
    remaining.mockRestore();
    state.dealFlop(commandFor(state));
    expect(state.publicView().communityCards).toEqual(Deck.standard().cards.slice(7, 10));
  });

  it('keeps the original deck and board after a draw returns an already revealed community card', () => {
    const state = HandState.start(startInput());
    const flop = state.dealFlop(commandFor(state));
    const expectedTurn = Deck.standard().cards[11];
    const drawCards = Deck.prototype.draw;
    const draw = vi.spyOn(Deck.prototype, 'draw').mockImplementation(function (this: Deck, count) {
      const result = drawCards.call(this, count);
      const drawn = result.drawn.map((card) => card.id === expectedTurn.id ? flop.communityCards[0] : card);
      return { ...result, drawn };
    });

    expectRejectedWithoutChange(state, () => state.dealTurn(commandFor(state)), 'DUPLICATE_CARD');
    draw.mockRestore();
    expect(state.dealTurn(commandFor(state)).communityCards).toEqual([...flop.communityCards, expectedTurn]);
  });
});

describe('hand state views and hole card disclosure', () => {
  it('gives each player only their own hidden cards and returns frozen public and personal views', () => {
    const state = HandState.start(startInput());
    const publicView = state.publicView();
    const ownView = state.playerViewFor('human');
    const opponentView = state.playerViewFor('ai-1');

    expect(publicView.revealedHoleCards).toEqual([]);
    expect(publicView.revealedPlayerIds).toEqual([]);
    expect(publicView).not.toHaveProperty('ownHoleCards');
    expect(ownView.ownHoleCards).toHaveLength(2);
    expect(ownView.revealedHoleCards).toEqual([]);
    for (const card of ownView.ownHoleCards) {
      expect(JSON.stringify(publicView)).not.toContain(`"id":"${card.id}"`);
      expect(JSON.stringify(opponentView)).not.toContain(`"id":"${card.id}"`);
    }
    for (const card of opponentView.ownHoleCards) {
      expect(JSON.stringify(publicView)).not.toContain(`"id":"${card.id}"`);
      expect(JSON.stringify(ownView)).not.toContain(`"id":"${card.id}"`);
    }
    for (const view of [publicView, ownView]) {
      expect(view).not.toHaveProperty('burnCards');
      expect(view).not.toHaveProperty('deck');
      expect(view).not.toHaveProperty('holeCards');
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.isFrozen(view.participantIds)).toBe(true);
      expect(Object.isFrozen(view.communityCards)).toBe(true);
    }
    expect(Reflect.set(ownView.ownHoleCards, '0', opponentView.ownHoleCards[0])).toBe(false);
    expect(Reflect.set(ownView.ownHoleCards[0], 'rank', 14)).toBe(false);
    expect(state).not.toHaveProperty('holeCards');
    expect(state).not.toHaveProperty('burnCards');
    expect(state).not.toHaveProperty('deck');
    expect(() => state.playerViewFor('unknown')).toThrow(expect.objectContaining({ code: 'UNKNOWN_PLAYER' }));
  });

  it('allows authorized disclosure before the runout for an all-in player eligible only for the main pot', () => {
    const state = HandState.start(startInput());
    const bettingState = createBettingRound({
      handId: state.handId,
      positionSnapshot: state.positionSnapshot,
      street: 'preflop',
      bigBlind_u: 2,
      currentBetTo_u: 300,
      ruleRevision: 'D01-V1.0',
      players: state.participantIds.map((playerId, index) => ({
        playerId,
        status: 'all-in' as const,
        remainingStack_u: 0,
        streetContribution_u: index === 0 ? 100 : 300,
      })),
    });
    const { pots } = calculatePotStructure({ players: bettingState.players, positionSnapshot: state.positionSnapshot });
    expect(pots[0].eligiblePlayerIds).toContain('human');
    expect(pots[1].eligiblePlayerIds).not.toContain('human');

    const before = state.publicView();
    const cards = state.playerViewFor('human').ownHoleCards;
    const reveal = {
      ...commandFor(state), playerIds: ['human'], eligiblePlayerIds: pots[0].eligiblePlayerIds, bettingState,
    };
    const revealed = state.revealHoleCards(reveal);

    expect(revealed).toEqual([{ playerId: 'human', cards }]);
    expect(Object.isFrozen(revealed)).toBe(true);
    expect(Object.isFrozen(revealed[0])).toBe(true);
    expect(Object.isFrozen(revealed[0].cards)).toBe(true);
    expect(state.publicView()).toMatchObject({ revision: 1, street: 'preflop', revealedPlayerIds: ['human'], revealedHoleCards: revealed });
    expect(state.playerViewFor('ai-1').revealedHoleCards).toEqual(revealed);
    expect(before.revealedHoleCards).toEqual([]);
    expectRejectedWithoutChange(state, () => state.revealHoleCards(reveal), 'STALE_STATE');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({ ...reveal, ...commandFor(state) }), 'ALREADY_REVEALED');
    expect(state.dealFlop(commandFor(state)).revealedHoleCards).toEqual(revealed);
  });

  it('keeps hole cards private after normal betting completes before the river', () => {
    const state = HandState.start(startInput());
    const bettingState = bettingSnapshot(state);

    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...commandFor(state),
      bettingState,
      playerIds: ['human'],
      eligiblePlayerIds: state.participantIds,
    }), 'INVALID_REVEAL');
  });

  it('rejects invalid disclosure requests atomically and keeps a folded player hidden', () => {
    const state = HandState.start(startInput());
    state.dealFlop(commandFor(state));
    state.dealTurn(commandFor(state));
    state.dealRiver(commandFor(state));
    const folded = state.playerViewFor('ai-2').ownHoleCards;
    const authorization = {
      ...commandFor(state),
      playerIds: ['human'],
      eligiblePlayerIds: ['human', 'ai-1'],
      bettingState: bettingSnapshot(state, ['active', 'all-in', 'folded']),
    };

    expectRejectedWithoutChange(state, () => state.revealHoleCards({ ...authorization, handId: 'other-hand' }), 'HAND_MISMATCH');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({ ...authorization, expectedRevision: 0 }), 'STALE_STATE');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...authorization, playerIds: ['human', 'unknown'], eligiblePlayerIds: ['human', 'unknown'],
    }), 'UNKNOWN_PLAYER');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({ ...authorization, playerIds: ['human', 'human'] }), 'INVALID_REVEAL');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...authorization, playerIds: ['ai-1'], eligiblePlayerIds: ['human'],
    }), 'INVALID_REVEAL');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...authorization, playerIds: ['human', 'ai-2'], eligiblePlayerIds: ['human', 'ai-2'],
    }), 'INVALID_REVEAL');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...authorization, bettingState: { ...authorization.bettingState, handId: 'other-hand' },
    }), 'INVALID_REVEAL');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...authorization, bettingState: { ...authorization.bettingState, roundStatus: 'open' },
    }), 'INVALID_REVEAL');
    expectRejectedWithoutChange(state, () => state.revealHoleCards({
      ...authorization, eligiblePlayerIds: ['human'], bettingState: bettingSnapshot(state, ['active', 'folded', 'folded']),
    }), 'INVALID_REVEAL');

    expect(state.revealHoleCards(authorization).map(({ playerId }) => playerId)).toEqual(['human']);
    for (const card of folded) expect(JSON.stringify(state.publicView())).not.toContain(`"id":"${card.id}"`);
  });
});
