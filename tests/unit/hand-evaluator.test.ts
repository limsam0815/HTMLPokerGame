import { describe, expect, it } from 'vitest';
import { Card, type CardFace, type Rank, type Suit } from '../../Src/domain/cards';
import { compareHandRanks, compareHands, evaluateHand, HandCategory } from '../../Src/domain/evaluator';

function card(rank: number, suit: Suit): Card {
  return new Card(rank as Rank, suit);
}

function hand(...cards: CardFace[]): CardFace[] {
  return cards;
}

describe('HandEvaluator', () => {
  it('recognizes all nine categories in the D01 order', () => {
    const examples: readonly [HandCategory, readonly CardFace[]][] = [
      [HandCategory.HighCard, hand(card(14, 'spades'), card(11, 'hearts'), card(9, 'clubs'), card(6, 'diamonds'), card(2, 'spades'))],
      [HandCategory.OnePair, hand(card(14, 'spades'), card(14, 'hearts'), card(9, 'clubs'), card(6, 'diamonds'), card(2, 'spades'))],
      [HandCategory.TwoPair, hand(card(14, 'spades'), card(14, 'hearts'), card(9, 'clubs'), card(9, 'diamonds'), card(2, 'spades'))],
      [HandCategory.ThreeOfAKind, hand(card(14, 'spades'), card(14, 'hearts'), card(14, 'clubs'), card(9, 'diamonds'), card(2, 'spades'))],
      [HandCategory.Straight, hand(card(14, 'spades'), card(13, 'hearts'), card(12, 'clubs'), card(11, 'diamonds'), card(10, 'spades'))],
      [HandCategory.Flush, hand(card(14, 'spades'), card(12, 'spades'), card(9, 'spades'), card(6, 'spades'), card(2, 'spades'))],
      [HandCategory.FullHouse, hand(card(14, 'spades'), card(14, 'hearts'), card(14, 'clubs'), card(9, 'diamonds'), card(9, 'spades'))],
      [HandCategory.FourOfAKind, hand(card(14, 'spades'), card(14, 'hearts'), card(14, 'clubs'), card(14, 'diamonds'), card(9, 'spades'))],
      [HandCategory.StraightFlush, hand(card(14, 'spades'), card(13, 'spades'), card(12, 'spades'), card(11, 'spades'), card(10, 'spades'))],
    ];

    for (const [category, cards] of examples) expect(evaluateHand(cards).category).toBe(category);
    for (let index = 1; index < examples.length; index += 1) {
      expect(compareHands(examples[index][1], examples[index - 1][1])).toBe(1);
    }
  });

  it('compares every D01 tiebreak-vector position from left to right', () => {
    const cases: readonly [HandCategory, readonly (readonly number[])[]][] = [
      [HandCategory.StraightFlush, [[9], [8]]],
      [HandCategory.FourOfAKind, [[10, 14], [9, 14], [10, 13]]],
      [HandCategory.FullHouse, [[10, 14], [9, 14], [10, 13]]],
      [HandCategory.Flush, [[14, 13, 11, 8, 5], [13, 12, 11, 8, 5], [14, 12, 11, 8, 5], [14, 13, 10, 8, 5], [14, 13, 11, 7, 5], [14, 13, 11, 8, 4]]],
      [HandCategory.Straight, [[9], [8]]],
      [HandCategory.ThreeOfAKind, [[10, 14, 13], [9, 14, 13], [10, 13, 12], [10, 14, 12]]],
      [HandCategory.TwoPair, [[10, 9, 14], [9, 8, 14], [10, 8, 14], [10, 9, 13]]],
      [HandCategory.OnePair, [[10, 14, 13, 12], [9, 14, 13, 12], [10, 13, 12, 11], [10, 14, 12, 11], [10, 14, 13, 11]]],
      [HandCategory.HighCard, [[14, 13, 11, 8, 5], [13, 12, 11, 8, 5], [14, 12, 11, 8, 5], [14, 13, 10, 8, 5], [14, 13, 11, 7, 5], [14, 13, 11, 8, 4]]],
    ];

    for (const [category, vectors] of cases) {
      const strongest = { category, tiebreakVector: vectors[0] };
      for (const vector of vectors.slice(1)) {
        expect(compareHandRanks(strongest, { category, tiebreakVector: vector })).toBe(1);
      }
    }
  });

  it('treats a royal flush as an ace-high straight flush', () => {
    const result = evaluateHand(hand(card(14, 'spades'), card(13, 'spades'), card(12, 'spades'), card(11, 'spades'), card(10, 'spades'), card(2, 'diamonds'), card(3, 'clubs')));
    expect(result.category).toBe(HandCategory.StraightFlush);
    expect(result.tiebreakVector).toEqual([14]);
  });

  it('ranks A-2-3-4-5 as a five-high straight and loses to six-high', () => {
    const wheel = hand(card(14, 'spades'), card(2, 'diamonds'), card(3, 'clubs'), card(4, 'hearts'), card(5, 'spades'));
    const sixHigh = hand(card(2, 'spades'), card(3, 'diamonds'), card(4, 'clubs'), card(5, 'hearts'), card(6, 'spades'));
    expect(evaluateHand(wheel).tiebreakVector).toEqual([5]);
    expect(compareHands(sixHigh, wheel)).toBe(1);
  });

  it('does not connect king, ace, two, three, and four into a straight', () => {
    const cards = hand(card(13, 'spades'), card(14, 'diamonds'), card(2, 'clubs'), card(3, 'hearts'), card(4, 'spades'), card(9, 'diamonds'), card(8, 'clubs'));
    expect(evaluateHand(cards).category).toBe(HandCategory.HighCard);
  });

  it('selects the higher trip rank as the full-house body when two trips appear', () => {
    const cards = hand(card(14, 'spades'), card(14, 'hearts'), card(14, 'diamonds'), card(13, 'spades'), card(13, 'hearts'), card(13, 'diamonds'), card(2, 'clubs'));
    expect(evaluateHand(cards).category).toBe(HandCategory.FullHouse);
    expect(evaluateHand(cards).tiebreakVector).toEqual([14, 13]);
  });

  it('selects the top two pairs and best kicker from three pairs', () => {
    const cards = hand(card(14, 'spades'), card(14, 'hearts'), card(13, 'spades'), card(13, 'hearts'), card(12, 'diamonds'), card(12, 'clubs'), card(11, 'clubs'));
    expect(evaluateHand(cards).category).toBe(HandCategory.TwoPair);
    expect(evaluateHand(cards).tiebreakVector).toEqual([14, 13, 12]);
  });

  it('compares each flush card from highest to lowest', () => {
    const first = hand(card(14, 'spades'), card(13, 'spades'), card(11, 'spades'), card(8, 'spades'), card(3, 'spades'));
    const second = hand(card(14, 'hearts'), card(13, 'hearts'), card(11, 'hearts'), card(8, 'hearts'), card(2, 'hearts'));
    expect(evaluateHand(first).tiebreakVector).toEqual([14, 13, 11, 8, 3]);
    expect(compareHands(first, second)).toBe(1);
  });

  it('compares quads by rank and then by the fifth card', () => {
    const aceQuads = hand(card(14, 'spades'), card(14, 'hearts'), card(14, 'diamonds'), card(14, 'clubs'), card(2, 'spades'));
    const kingQuads = hand(card(13, 'spades'), card(13, 'hearts'), card(13, 'diamonds'), card(13, 'clubs'), card(14, 'hearts'));
    const aceQuadsWithThree = hand(card(14, 'spades'), card(14, 'hearts'), card(14, 'diamonds'), card(14, 'clubs'), card(3, 'spades'));
    expect(compareHands(aceQuads, kingQuads)).toBe(1);
    expect(compareHands(aceQuadsWithThree, aceQuads)).toBe(1);
  });

  it('compares trips, two pair, and one pair by every kicker position', () => {
    const trips = hand(card(9, 'spades'), card(9, 'hearts'), card(9, 'clubs'), card(14, 'diamonds'), card(13, 'spades'));
    const tripsLowerKicker = hand(card(9, 'diamonds'), card(9, 'clubs'), card(9, 'hearts'), card(14, 'clubs'), card(12, 'spades'));
    expect(compareHands(trips, tripsLowerKicker)).toBe(1);

    const twoPair = hand(card(14, 'spades'), card(14, 'hearts'), card(13, 'spades'), card(13, 'hearts'), card(9, 'clubs'));
    const lowerSecondPair = hand(card(14, 'diamonds'), card(14, 'clubs'), card(12, 'spades'), card(12, 'hearts'), card(2, 'spades'));
    expect(compareHands(twoPair, lowerSecondPair)).toBe(1);

    const pair = hand(card(8, 'spades'), card(8, 'hearts'), card(14, 'clubs'), card(13, 'diamonds'), card(12, 'spades'));
    const lowerThirdKicker = hand(card(8, 'diamonds'), card(8, 'clubs'), card(14, 'hearts'), card(13, 'clubs'), card(11, 'spades'));
    expect(compareHands(pair, lowerThirdKicker)).toBe(1);
  });

  it('chooses the best five from six or seven cards without a hole-card quota', () => {
    const seven = hand(card(14, 'spades'), card(2, 'hearts'), card(3, 'clubs'), card(4, 'diamonds'), card(5, 'spades'), card(6, 'hearts'), card(9, 'clubs'));
    const six = seven.slice(0, 6);
    expect(evaluateHand(seven).category).toBe(HandCategory.Straight);
    expect(evaluateHand(seven).tiebreakVector).toEqual([6]);
    expect(evaluateHand(seven).bestFive).toHaveLength(5);
    expect(evaluateHand(six).tiebreakVector).toEqual([6]);
  });

  it('allows the shared public royal flush to be the best five for both players', () => {
    const board = [card(14, 'spades'), card(13, 'spades'), card(12, 'spades'), card(11, 'spades'), card(10, 'spades')];
    const first = [...board, card(2, 'diamonds'), card(3, 'clubs')];
    const second = [...board, card(4, 'diamonds'), card(5, 'clubs')];
    expect(compareHands(first, second)).toBe(0);
    expect(evaluateHand(first).bestFive.map((item) => item.id)).toEqual(board.map((item) => item.id));
  });

  it('does not use suits or input order to break equal-strength hands', () => {
    const clubs = hand(card(14, 'clubs'), card(13, 'clubs'), card(11, 'clubs'), card(8, 'clubs'), card(3, 'clubs'));
    const spades = hand(card(14, 'spades'), card(13, 'spades'), card(11, 'spades'), card(8, 'spades'), card(3, 'spades'));
    expect(compareHands(clubs, spades)).toBe(0);
    expect(evaluateHand(clubs).tiebreakVector).toEqual(evaluateHand(spades).tiebreakVector);
    expect(evaluateHand([...clubs].reverse()).bestFive.map((item) => item.id)).toEqual(evaluateHand(clubs).bestFive.map((item) => item.id));
  });

  it('rejects duplicate entities even when the duplicate is a different object', () => {
    const cards = hand(card(14, 'spades'), new Card(14, 'spades'), card(12, 'clubs'), card(9, 'hearts'), card(4, 'diamonds'));
    expect(() => evaluateHand(cards)).toThrow(RangeError);
  });

  it.each([0, 4, 8])('rejects a hand containing %i cards', (count) => {
    const deck = [card(2, 'clubs'), card(3, 'diamonds'), card(4, 'hearts'), card(5, 'spades'), card(6, 'clubs'), card(7, 'diamonds'), card(8, 'hearts'), card(9, 'spades')];
    expect(() => evaluateHand(deck.slice(0, count))).toThrow(RangeError);
  });

  it('rejects illegal card faces at runtime', () => {
    const valid = [card(2, 'clubs'), card(3, 'diamonds'), card(4, 'hearts'), card(5, 'spades')];
    expect(() => evaluateHand([...valid, { rank: 1 as Rank, suit: 'clubs' as Suit }])).toThrow(RangeError);
    expect(() => evaluateHand([...valid, { rank: 14, suit: 'joker' as Suit }])).toThrow(RangeError);
  });
});
