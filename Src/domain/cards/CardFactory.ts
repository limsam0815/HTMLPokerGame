import { Card, STANDARD_RANKS, SUITS } from './Card';

export function createStandardCards(): readonly Card[] {
  return Object.freeze(
    SUITS.flatMap((suit) => STANDARD_RANKS.map((rank) => new Card(rank, suit))),
  );
}
