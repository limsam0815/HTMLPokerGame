import { describe, expect, it } from 'vitest';
import { createBettingRound, type BettingRoundPlayerInput } from '../../Src/domain/betting';
import { createStandardCards } from '../../Src/domain/cards';
import { HandState } from '../../Src/domain/hand';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import { calculatePotStructure } from '../../Src/domain/settlement';

function startHand(playerCount: number, buttonPlayerId = 'human'): HandState {
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: playerCount - 1 }, (_, index) => ({
      playerId: `ai-${index + 1}`,
      kind: 'ai' as const,
      rosterSlot: index + 1,
    })),
  ]);
  return HandState.start({
    handId: 'd01-contract-hand',
    seatMap,
    positionSnapshot: createPositionSnapshot(seatMap, buttonPlayerId),
    randomSource: { nextInt: (maxExclusive) => maxExclusive - 1 },
  });
}

function atRevision(hand: HandState) {
  return { handId: hand.handId, expectedRevision: hand.revision };
}

function expectTwoRounds(hand: HandState, receptionOrder: readonly string[]): void {
  // Selecting each shuffle position itself preserves the standard deck order.
  const deckOrder = createStandardCards();
  const holes = receptionOrder.map((playerId) => hand.playerViewFor(playerId).ownHoleCards);
  expect(holes.map((cards) => cards[0])).toEqual(deckOrder.slice(0, receptionOrder.length));
  expect(holes.map((cards) => cards[1])).toEqual(deckOrder.slice(receptionOrder.length, receptionOrder.length * 2));
  expect(hand.publicView()).toMatchObject({ street: 'preflop', communityCards: [], revealedHoleCards: [] });
}

function preflopBetting(hand: HandState, players: readonly BettingRoundPlayerInput[]) {
  return createBettingRound({
    handId: hand.handId,
    positionSnapshot: hand.positionSnapshot,
    ruleRevision: 'D01-V1.0',
    street: 'preflop',
    bigBlind_u: 2,
    currentBetTo_u: Math.max(...players.map((player) => player.streetContribution_u)),
    players,
  });
}

function eligibleForAnyPot(bettingState: ReturnType<typeof preflopBetting>): readonly string[] {
  const { pots } = calculatePotStructure(bettingState);
  return [...new Set(pots.flatMap((pot) => pot.eligiblePlayerIds))];
}

describe('D01 approved dealing and reveal contracts', () => {
  it.each([
    { button: 'human', bigBlind: 'ai-1' },
    { button: 'ai-1', bigBlind: 'human' },
  ])('covers POS-05 with BTN/SB $button receiving each round after BB', ({ button, bigBlind }) => {
    const hand = startHand(2, button);

    expect(hand.positionSnapshot.positionForPlayer(button).displayLabel).toBe('BTN/SB');
    expect(hand.positionSnapshot.positionForPlayer(bigBlind).isBigBlind).toBe(true);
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

    expect(hand.positionSnapshot.positionForPlayer(order[0]).isSmallBlind).toBe(true);
    expect(hand.positionSnapshot.positionForPlayer(order[1]).isBigBlind).toBe(true);
    expectTwoRounds(hand, order);
  });

  it('covers POS-06 while skipping empty physical seats and wrapping past P8', () => {
    const hand = startHand(5, 'ai-2'); // BTN occupies P5 and the next occupied seat is P7.

    expectTwoRounds(hand, ['ai-4', 'human', 'ai-3', 'ai-1', 'ai-2']);
  });

  it('covers the SD-01 reveal boundary when only the fold winner remains', () => {
    const hand = startHand(2);
    const bettingState = preflopBetting(hand, [
      { playerId: 'human', streetContribution_u: 2, remainingStack_u: 198 },
      { playerId: 'ai-1', streetContribution_u: 2, remainingStack_u: 198, status: 'folded' },
    ]);
    const eligiblePlayerIds = eligibleForAnyPot(bettingState);
    const before = hand.publicView();

    expect(bettingState.endReason).toBe('won-by-fold');
    expect(eligiblePlayerIds).toEqual(['human']);
    expect(() => hand.revealHoleCards({
      ...atRevision(hand), bettingState, playerIds: ['human'], eligiblePlayerIds,
    })).toThrow();
    expect(hand.publicView()).toEqual(before);
    expect(before).toMatchObject({ communityCards: [], revealedPlayerIds: [], revealedHoleCards: [] });
  });

  it('covers SD-02, SD-06 and SD-07 with main-pot all-in reveal, folded privacy and one board', () => {
    const hand = startHand(4);
    const bettingState = preflopBetting(hand, [
      { playerId: 'human', streetContribution_u: 1, remainingStack_u: 0 },
      { playerId: 'ai-1', streetContribution_u: 3, remainingStack_u: 0 },
      { playerId: 'ai-2', streetContribution_u: 3, remainingStack_u: 0 },
      { playerId: 'ai-3', streetContribution_u: 3, remainingStack_u: 197, status: 'folded' },
    ]);
    const { pots } = calculatePotStructure(bettingState);
    const eligiblePlayerIds = eligibleForAnyPot(bettingState);
    const before = hand.publicView();

    expect(bettingState.endReason).toBe('no-further-betting-possible');
    expect(pots.map((pot) => pot.eligiblePlayerIds)).toEqual([['human', 'ai-1', 'ai-2'], ['ai-1', 'ai-2']]);
    expect(() => hand.revealHoleCards({
      ...atRevision(hand), bettingState, playerIds: ['human'], eligiblePlayerIds: pots[1].eligiblePlayerIds,
    })).toThrow();
    expect(() => hand.revealHoleCards({
      ...atRevision(hand), bettingState, playerIds: ['ai-3'], eligiblePlayerIds: [...eligiblePlayerIds, 'ai-3'],
    })).toThrow();
    expect(hand.publicView()).toEqual(before);
    const revealedHoleCards = eligiblePlayerIds.map((playerId) => ({
      playerId, cards: hand.playerViewFor(playerId).ownHoleCards,
    }));
    expect(hand.revealHoleCards({ ...atRevision(hand), bettingState, playerIds: eligiblePlayerIds, eligiblePlayerIds }))
      .toEqual(revealedHoleCards);
    expect(hand.publicView()).toMatchObject({ communityCards: [], revealedPlayerIds: eligiblePlayerIds, revealedHoleCards });

    const deckOrder = createStandardCards();
    const flop = hand.dealFlop(atRevision(hand));
    expect(flop.communityCards).toEqual(deckOrder.slice(9, 12));
    const turn = hand.dealTurn(atRevision(hand));
    expect(turn.communityCards).toEqual([...flop.communityCards, deckOrder[13]]);
    const river = hand.dealRiver(atRevision(hand));
    expect(river.communityCards).toEqual([...turn.communityCards, deckOrder[15]]);
    expect(river.revealedPlayerIds).toEqual(eligiblePlayerIds);
    expect(() => hand.dealRiver(atRevision(hand))).toThrow();
    expect(hand.publicView()).toEqual(river);
  });
});
