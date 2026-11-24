import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Card, Deck, type RandomSource, type Suit } from '../../Src/domain/cards';
import { compareHandRanks, compareHands, evaluateHand, HandCategory } from '../../Src/domain/evaluator';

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
});
