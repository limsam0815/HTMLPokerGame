import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Card, Deck, type RandomSource, type Suit } from '../../Src/domain/cards';
import { compareHandRanks, compareHands, evaluateHand, HandCategory } from '../../Src/domain/evaluator';
import { PHYSICAL_SEAT_IDS, SeatMap } from '../../Src/domain/seat-map';
import { actionOrder, createPositionSnapshot, type ActionStreet } from '../../Src/domain/positions';

const PROPERTY_RUNS = 200;

function verifyRuns(property: fc.IProperty<unknown[]>): void {
  const details = fc.check(property, { numRuns: PROPERTY_RUNS, seed: 20261124 });
  expect(details.failed).toBe(false);
  expect(details.numRuns).toBe(PROPERTY_RUNS);
}

function seededRandom(seed: number): RandomSource {
  let state = seed >>> 0;
  return {
    nextInt(maxExclusive: number): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % maxExclusive;
    },
  };
}

function cardsFromIndices(indices: readonly number[]): Card[] {
  const suits: readonly Suit[] = ['clubs', 'diamonds', 'hearts', 'spades'];
  return indices.map((index) => new Card(((index % 13) + 2) as 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14, suits[Math.floor(index / 13)]));
}

describe('domain fast-check properties', () => {
  it('standard decks contain 52 unique cards on every run', () => {
    verifyRuns(
      fc.property(fc.constant(null), () => {
        const cards = Deck.standard().cards;
        expect(cards).toHaveLength(52);
        expect(new Set(cards.map((card) => card.id)).size).toBe(52);
      }),
    );
  });

  it('shuffles are complete permutations for every generated seed', () => {
    verifyRuns(
      fc.property(fc.nat(), (seed) => {
        const original = Deck.standard().cards.map((card) => card.id).sort();
        const shuffled = Deck.standard().shuffle(seededRandom(seed)).cards.map((card) => card.id).sort();
        expect(shuffled).toEqual(original);
      }),
    );
  });

  it('draws preserve uniqueness and the expected remaining count', () => {
    verifyRuns(
      fc.property(fc.integer({ min: 0, max: 52 }), (firstCount) => {
        const first = Deck.standard().draw(firstCount);
        const secondCount = Math.min(52 - firstCount, 9);
        const second = first.deck.draw(secondCount);
        const allCards = [...first.drawn, ...second.drawn, ...second.deck.cards];
        expect(new Set(allCards.map((card) => card.id)).size).toBe(52);
        expect(second.deck.remainingCount).toBe(52 - firstCount - secondCount);
      }),
    );
  });

  it('hand comparison is antisymmetric for generated valid hands', () => {
    const hand = fc.uniqueArray(fc.integer({ min: 0, max: 51 }), { minLength: 5, maxLength: 7 });
    verifyRuns(
      fc.property(hand, hand, (firstIndices, secondIndices) => {
        const forward = compareHands(cardsFromIndices(firstIndices), cardsFromIndices(secondIndices));
        const reverse = compareHands(cardsFromIndices(secondIndices), cardsFromIndices(firstIndices));
        expect(forward).toBe(-reverse);
      }),
    );
  });

  it('permuting a hand does not change its evaluation or display selection', () => {
    verifyRuns(
      fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 51 }), { minLength: 5, maxLength: 7 }), (indices) => {
        const cards = cardsFromIndices(indices);
        const originalOrder = cards.map((card) => card.id);
        const original = evaluateHand(cards);
        const reversed = evaluateHand([...cards].reverse());
        expect(reversed.category).toBe(original.category);
        expect(reversed.tiebreakVector).toEqual(original.tiebreakVector);
        expect(reversed.bestFive.map((card) => card.id)).toEqual(original.bestFive.map((card) => card.id));
        expect(compareHands(cards, [...cards].reverse())).toBe(0);
        expect(cards.map((card) => card.id)).toEqual(originalOrder);
      }),
    );
  });

  it('same-strength hands remain tied when their suits change', () => {
    const suitOrder: readonly Suit[] = ['clubs', 'diamonds', 'hearts', 'spades'];
    verifyRuns(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 51 }), { minLength: 5, maxLength: 7 }),
        fc.integer({ min: 1, max: 3 }),
        (indices, suitOffset) => {
          const original = cardsFromIndices(indices);
          const suitChanged = original.map(
            (card) => new Card(card.rank, suitOrder[(suitOrder.indexOf(card.suit) + suitOffset) % suitOrder.length]),
          );
          expect(compareHands(original, suitChanged)).toBe(0);
        },
      ),
    );
  });

  it('same-category tiebreak comparison is transitive', () => {
    const rankVector = fc.array(fc.integer({ min: 2, max: 14 }), { minLength: 5, maxLength: 5 });
    verifyRuns(
      fc.property(
        fc.integer({ min: HandCategory.HighCard, max: HandCategory.StraightFlush }),
        rankVector,
        rankVector,
        rankVector,
        (category, first, second, third) => {
          const hands = [first, second, third].map((tiebreakVector) => ({ category, tiebreakVector }));
          if (compareHandRanks(hands[0], hands[1]) <= 0 && compareHandRanks(hands[1], hands[2]) <= 0) {
            expect(compareHandRanks(hands[0], hands[2])).toBeLessThanOrEqual(0);
          }
        },
      ),
    );
  });

  it('seat assignments are unique and use the approved stable fill order', () => {
    verifyRuns(
      fc.property(fc.integer({ min: 2, max: 9 }), (count) => {
        const seatMap = SeatMap.create([
          { playerId: 'human', kind: 'human' },
          ...Array.from({ length: count - 1 }, (_, index) => ({
            playerId: `ai-${index + 1}`,
            kind: 'ai' as const,
            rosterSlot: index + 1,
          })),
        ]);
        expect(seatMap.assignments).toHaveLength(count);
        expect(new Set(seatMap.assignments.map((assignment) => assignment.playerId)).size).toBe(count);
        expect(new Set(seatMap.assignments.map((assignment) => assignment.physicalSeatId)).size).toBe(count);
        expect(seatMap.assignmentForPlayer('human').physicalSeatId).toBe('P0');
      }),
    );
  });

  it('position snapshots remain stable while random action statuses are filtered', () => {
    const preflopLabelsByCount: Readonly<Record<number, readonly string[]>> = {
      2: ['BTN/SB', 'BB'],
      3: ['BTN', 'SB', 'BB'],
      4: ['CO', 'BTN', 'SB', 'BB'],
      5: ['UTG', 'CO', 'BTN', 'SB', 'BB'],
      6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
      7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
      8: ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
      9: ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
    };
    verifyRuns(
      fc.property(
        fc.integer({ min: 2, max: 9 }),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 8 }),
        fc.array(fc.constantFrom<'active' | 'folded' | 'all-in'>('active', 'folded', 'all-in'), { minLength: 9, maxLength: 9 }),
        fc.constantFrom<ActionStreet>('preflop', 'postflop'),
        (count, buttonIndex, startSeatIndex, statuses, street) => {
          const seatMap = SeatMap.create([
            { playerId: 'human', kind: 'human' },
            ...Array.from({ length: count - 1 }, (_, index) => ({
              playerId: `ai-${index + 1}`,
              kind: 'ai' as const,
              rosterSlot: index + 1,
            })),
          ]);
          const button = seatMap.assignments[buttonIndex % count].playerId;
          const snapshot = createPositionSnapshot(seatMap, button);
          const buttonSeat = seatMap.assignmentForPlayer(button).physicalSeatId;
          const before = snapshot.assignments.map((assignment) => [
            assignment.playerId,
            assignment.physicalSeatId,
            ...assignment.positions,
          ]);
          const states = snapshot.assignments.map((assignment, index) => ({
            playerId: assignment.playerId,
            status: statuses[index] ?? 'active',
          }));
          const order = actionOrder(snapshot, street, states);
          const seatRing = seatMap.clockwiseAssignments(PHYSICAL_SEAT_IDS[startSeatIndex]);
          const buttonRing = seatMap.clockwiseAssignments(buttonSeat).map((assignment) => assignment.playerId);
          const preflopStart = count === 2 ? 0 : 3 % count;
          const firstActorIndex = street === 'preflop' ? preflopStart : 1;
          const actionRing = [...buttonRing.slice(firstActorIndex), ...buttonRing.slice(0, firstActorIndex)];
          const expectedOrder = actionRing.filter((playerId) => states.find((state) => state.playerId === playerId)?.status === 'active');
          const preflopRing = [...buttonRing.slice(preflopStart), ...buttonRing.slice(0, preflopStart)];

          expect(seatMap.assignments).toHaveLength(count);
          expect(new Set(seatMap.assignments.map((assignment) => assignment.physicalSeatId)).size).toBe(count);
          expect(snapshot.assignments).toHaveLength(count);
          expect(new Set(snapshot.assignments.map((assignment) => assignment.playerId))).toEqual(
            new Set(seatMap.assignments.map((assignment) => assignment.playerId)),
          );
          expect(snapshot.assignments.every((assignment) =>
            snapshot.assignments.filter((candidate) => candidate.playerId === assignment.playerId).length === 1,
          )).toBe(true);
          expect(snapshot.clockwisePlayerIds).toEqual(buttonRing);
          expect(new Set(snapshot.clockwisePlayerIds).size).toBe(count);
          expect(preflopRing.map((playerId) => snapshot.positionForPlayer(playerId).displayLabel))
            .toEqual(preflopLabelsByCount[count]);
          expect(snapshot.preflopFirstActor).toBe(preflopRing[0]);
          expect(snapshot.postflopFirstActor).toBe(buttonRing[1]);
          expect(seatRing.map((assignment) => assignment.playerId)).toEqual(
            PHYSICAL_SEAT_IDS.slice(startSeatIndex).concat(PHYSICAL_SEAT_IDS.slice(0, startSeatIndex))
              .flatMap((seatId) => {
                const assignment = seatMap.assignmentAt(seatId);
                return assignment ? [assignment.playerId] : [];
              }),
          );
          expect(order).toEqual(expectedOrder);
          expect(new Set(order).size).toBe(order.length);
          expect(snapshot.assignments.map((assignment) => [
            assignment.playerId,
            assignment.physicalSeatId,
            ...assignment.positions,
          ])).toEqual(before);
        },
      ),
    );
  });
});
