import { describe, expect, it } from 'vitest';
import { Deck, type RandomSource } from '../../Src/domain/cards';

function seededSource(seed: number): RandomSource {
  let state = seed >>> 0;
  return {
    nextInt(maxExclusive: number): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % maxExclusive;
    },
  };
}

function constantSource(value: number): RandomSource {
  return { nextInt: (maxExclusive) => Math.min(value, maxExclusive - 1) };
}

describe('Deck', () => {
  it('creates a protected standard 52-card deck', () => {
    const deck = Deck.standard();
    expect(deck.remainingCount).toBe(52);
    expect(deck.cards).toHaveLength(52);
    expect(new Set(deck.cards.map((card) => card.id)).size).toBe(52);
    expect(Object.isFrozen(deck.cards)).toBe(true);
  });

  it('shuffles the full deck without adding, losing, or duplicating entities', () => {
    const original = Deck.standard();
    const shuffled = original.shuffle(seededSource(51));
    expect(shuffled.cards).toHaveLength(52);
    expect(new Set(shuffled.cards.map((card) => card.id)).size).toBe(52);
    expect([...shuffled.cards.map((card) => card.id)].sort()).toEqual(
      [...original.cards.map((card) => card.id)].sort(),
    );
  });

  it('repeats the same shuffle for equivalent deterministic random inputs', () => {
    const first = Deck.standard().shuffle(seededSource(12345));
    const second = Deck.standard().shuffle(seededSource(12345));
    expect(first.cards.map((card) => card.id)).toEqual(second.cards.map((card) => card.id));
  });

  it('can produce different permutations from different random inputs', () => {
    const first = Deck.standard().shuffle(constantSource(0));
    const second = Deck.standard().shuffle(constantSource(1));
    expect(first.cards.map((card) => card.id)).not.toEqual(second.cards.map((card) => card.id));
  });

  it('draws requested cards into a new deck without mutating the original', () => {
    const original = Deck.standard();
    const result = original.draw(5);
    expect(result.drawn).toHaveLength(5);
    expect(result.deck.remainingCount).toBe(47);
    expect(original.remainingCount).toBe(52);
    expect(new Set([...result.drawn, ...result.deck.cards].map((card) => card.id)).size).toBe(52);
  });

  it('supports zero-card draws and rejects negative, non-integer, NaN, and excessive counts', () => {
    expect(Deck.standard().draw(0).deck.remainingCount).toBe(52);
    for (const count of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 53]) {
      expect(() => Deck.standard().draw(count)).toThrow(RangeError);
    }
  });

  it('consumes 26 unique cards across nine two-card hands, three burns, and five board cards', () => {
    let deck = Deck.standard().shuffle(seededSource(2026));
    const dealt: string[] = [];
    const drawAndStore = (count: number): void => {
      const result = deck.draw(count);
      dealt.push(...result.drawn.map((card) => card.id));
      deck = result.deck;
    };

    for (let participant = 0; participant < 9; participant += 1) drawAndStore(2);
    drawAndStore(3);
    drawAndStore(5);

    expect(dealt).toHaveLength(26);
    expect(new Set(dealt).size).toBe(26);
    expect(deck.remainingCount).toBe(26);
    expect(() => deck.shuffle(seededSource(1))).toThrow(/after cards have been drawn/);
  });

  it.each([
    ['negative', { nextInt: () => -1 }],
    ['upper bound', { nextInt: (maxExclusive: number) => maxExclusive }],
    ['fractional', { nextInt: () => 0.5 }],
    ['NaN', { nextInt: () => Number.NaN }],
  ])('rejects a random source returning %s', (_label, source) => {
    expect(() => Deck.standard().shuffle(source)).toThrow(RangeError);
  });

  it('rejects a missing random source', () => {
    expect(() => Deck.standard().shuffle(null as unknown as RandomSource)).toThrow(TypeError);
  });
});
