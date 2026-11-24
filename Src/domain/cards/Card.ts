export const SUITS = Object.freeze(['clubs', 'diamonds', 'hearts', 'spades'] as const);
export type Suit = (typeof SUITS)[number];

export const STANDARD_RANKS = Object.freeze([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] as const);
export type Rank = (typeof STANDARD_RANKS)[number];

export interface CardFace {
  readonly rank: Rank;
  readonly suit: Suit;
}

export function isValidSuit(value: unknown): value is Suit {
  return typeof value === 'string' && (SUITS as readonly string[]).includes(value);
}

export function isValidRank(value: unknown): value is Rank {
  return typeof value === 'number' && (STANDARD_RANKS as readonly number[]).includes(value);
}

export function cardKey(card: CardFace): string {
  return `${card.rank}:${card.suit}`;
}

export class Card implements CardFace {
  public readonly rank: Rank;
  public readonly suit: Suit;
  public readonly id: string;

  public constructor(rank: Rank, suit: Suit) {
    if (!isValidRank(rank)) {
      throw new RangeError(`Invalid card rank: ${String(rank)}`);
    }
    if (!isValidSuit(suit)) {
      throw new RangeError(`Invalid card suit: ${String(suit)}`);
    }

    this.rank = rank;
    this.suit = suit;
    this.id = cardKey(this);
    Object.freeze(this);
  }

  public equals(other: unknown): boolean {
    if (!other || typeof other !== 'object') return false;
    return 'rank' in other && 'suit' in other && other.rank === this.rank && other.suit === this.suit;
  }
}
