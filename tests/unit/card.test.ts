import { describe, expect, it } from 'vitest';
import { Card, cardKey, createStandardCards, type Rank, type Suit } from '../../Src/domain/cards';

describe('Card', () => {
  it('creates exactly 52 unique standard entities with balanced ranks and suits', () => {
    const cards = createStandardCards();
    expect(cards).toHaveLength(52);
    expect(new Set(cards.map((card) => card.id)).size).toBe(52);

    for (const suit of ['clubs', 'diamonds', 'hearts', 'spades'] satisfies Suit[]) {
      expect(cards.filter((card) => card.suit === suit)).toHaveLength(13);
    }
    for (let rank = 2; rank <= 14; rank += 1) {
      expect(cards.filter((card) => card.rank === rank)).toHaveLength(4);
    }
  });

  it.each([1, 1.5, 15, Number.NaN, Number.POSITIVE_INFINITY, 'J'])('rejects invalid rank %s', (value) => {
    expect(() => new Card(value as Rank, 'spades')).toThrow(RangeError);
  });

  it.each(['joker', 'Clubs', '', null])('rejects invalid suit %s', (value) => {
    expect(() => new Card(14, value as Suit)).toThrow(RangeError);
  });

  it('recognizes the same entity across distinct objects by rank and suit', () => {
    const first = new Card(14, 'spades');
    const second = new Card(14, 'spades');
    expect(first).not.toBe(second);
    expect(first.equals(second)).toBe(true);
    expect(first.equals({ rank: 14, suit: 'spades' })).toBe(true);
    expect(cardKey(first)).toBe(cardKey(second));
    expect(first.equals(new Card(14, 'hearts'))).toBe(false);
  });

  it('exposes immutable card values and a frozen standard-card collection', () => {
    const card = new Card(2, 'clubs');
    expect(Object.isFrozen(card)).toBe(true);
    expect(Object.isFrozen(createStandardCards())).toBe(true);
  });
});
