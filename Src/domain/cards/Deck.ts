import { STANDARD_RANKS, SUITS, type Card } from './Card';
import { createStandardCards } from './CardFactory';
import { readRandomIndex, type RandomSource } from './RandomSource';

export interface DrawResult {
  readonly drawn: readonly Card[];
  readonly deck: Deck;
}

const STANDARD_SIZE = STANDARD_RANKS.length * SUITS.length;
const deckConstructorKey = Symbol('Deck constructor');

export class Deck {
  public readonly cards: readonly Card[];

  private constructor(cards: Card[], key: typeof deckConstructorKey) {
    if (key !== deckConstructorKey) {
      throw new TypeError('Use Deck.standard() to create a deck.');
    }
    this.cards = Object.freeze(cards);
    Object.freeze(this);
  }

  public static standard(): Deck {
    return new Deck([...createStandardCards()], deckConstructorKey);
  }

  public get remainingCount(): number {
    return this.cards.length;
  }

  public shuffle(randomSource: RandomSource): Deck {
    if (this.remainingCount !== STANDARD_SIZE) {
      throw new Error('A deck cannot be shuffled after cards have been drawn.');
    }

    const shuffled = [...this.cards];
    // Fisher-Yates fixes each position using a uniform index from the unshuffled prefix.
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swapIndex = readRandomIndex(randomSource, index + 1);
      [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
    }
    return new Deck(shuffled, deckConstructorKey);
  }

  public draw(count: number): DrawResult {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`Draw count must be a non-negative integer: ${String(count)}`);
    }
    if (count > this.cards.length) {
      throw new RangeError(`Cannot draw ${count} cards from ${this.cards.length}.`);
    }

    const drawn = Object.freeze(this.cards.slice(0, count));
    const deck = new Deck(this.cards.slice(count), deckConstructorKey);
    return Object.freeze({ drawn, deck });
  }
}
