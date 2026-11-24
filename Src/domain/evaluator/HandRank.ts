import type { Card } from '../cards/Card';
import type { HandCategory } from './HandCategory';

export interface HandRank {
  readonly category: HandCategory;
  readonly tiebreakVector: readonly number[];
  readonly bestFive: readonly Card[];
}

export type HandStrength = Pick<HandRank, 'category' | 'tiebreakVector'>;

export function compareHandRanks(first: HandStrength, second: HandStrength): -1 | 0 | 1 {
  if (first.category !== second.category) {
    return first.category > second.category ? 1 : -1;
  }
  // Evaluated hands of the same category always have the same vector length.
  for (let index = 0; index < first.tiebreakVector.length; index += 1) {
    const left = first.tiebreakVector[index];
    const right = second.tiebreakVector[index];
    if (left !== right) {
      return left > right ? 1 : -1;
    }
  }
  return 0;
}
