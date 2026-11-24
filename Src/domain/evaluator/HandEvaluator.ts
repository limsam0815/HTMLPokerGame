import { cardKey, Card, SUITS, type CardFace } from '../cards/Card';
import { HandCategory } from './HandCategory';
import { compareHandRanks, type HandRank } from './HandRank';

function straightHigh(ranks: readonly number[], distinctCount: number): number | undefined {
  if (distinctCount !== 5) return undefined;
  const [high, second, , , low] = ranks;
  // With five distinct ranks, ace plus four ranks between 2 and 5 is the wheel.
  if (high === 14 && second === 5 && low === 2) return 5;
  return high - low === 4 ? high : undefined;
}

function evaluateFive(cards: readonly Card[]): HandRank {
  const counts = new Map<number, number>();
  for (const { rank } of cards) {
    counts.set(rank, (counts.get(rank) ?? 0) + 1);
  }
  // Multiplicity first, then descending rank, puts pairs and kickers in comparison order.
  const groups = [...counts.entries()].sort((left, right) => right[1] - left[1] || right[0] - left[0]);
  const groupedRanks = groups.map(([rank]) => rank);
  const ranks = cards.map((card) => card.rank);
  const flush = cards.every((card) => card.suit === cards[0].suit);
  const high = straightHigh(ranks, groups.length);
  const largestGroup = groups[0][1];
  const secondGroup = groups[1][1];
  const result = (category: HandCategory, tiebreakVector: readonly number[]): HandRank => ({
    category,
    tiebreakVector,
    bestFive: cards,
  });

  if (flush && high !== undefined) return result(HandCategory.StraightFlush, [high]);
  if (largestGroup === 4) return result(HandCategory.FourOfAKind, groupedRanks);
  if (largestGroup === 3 && secondGroup === 2) return result(HandCategory.FullHouse, groupedRanks);
  if (flush) return result(HandCategory.Flush, ranks);
  if (high !== undefined) return result(HandCategory.Straight, [high]);
  if (largestGroup === 3) return result(HandCategory.ThreeOfAKind, groupedRanks);
  if (largestGroup === 2 && secondGroup === 2) return result(HandCategory.TwoPair, groupedRanks);
  if (largestGroup === 2) return result(HandCategory.OnePair, groupedRanks);
  return result(HandCategory.HighCard, ranks);
}

function validateInput(cards: readonly CardFace[]): Card[] {
  if (!Array.isArray(cards)) throw new TypeError('Hand must be an array of cards.');
  if (cards.length < 5 || cards.length > 7) throw new RangeError('A hand must contain between 5 and 7 cards.');
  const keys = new Set<string>();
  const validated: Card[] = [];
  for (const card of cards) {
    if (card === null || typeof card !== 'object') throw new TypeError('Hand contains an invalid card.');
    const snapshot = new Card(card.rank, card.suit);
    const key = cardKey(snapshot);
    if (keys.has(key)) throw new RangeError(`Duplicate card in hand: ${key}`);
    keys.add(key);
    validated.push(snapshot);
  }
  return validated;
}

export function evaluateHand(input: readonly CardFace[]): HandRank {
  // Stable input order picks a reproducible bestFive when multiple combinations tie.
  const cards = validateInput(input).sort(
    (left, right) => right.rank - left.rank || SUITS.indexOf(left.suit) - SUITS.indexOf(right.suit),
  );
  let best: HandRank | undefined;
  // Enumerate every 5-card combination once. The indices preserve descending rank order.
  for (let a = 0; a < cards.length - 4; a += 1) {
    for (let b = a + 1; b < cards.length - 3; b += 1) {
      for (let c = b + 1; c < cards.length - 2; c += 1) {
        for (let d = c + 1; d < cards.length - 1; d += 1) {
          for (let e = d + 1; e < cards.length; e += 1) {
            const candidate = evaluateFive([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (best === undefined || compareHandRanks(candidate, best) > 0) {
              best = candidate;
            }
          }
        }
      }
    }
  }
  if (!best) throw new Error('Unable to evaluate hand.');
  Object.freeze(best.tiebreakVector);
  Object.freeze(best.bestFive);
  return Object.freeze(best);
}

export function compareHands(first: readonly CardFace[], second: readonly CardFace[]): -1 | 0 | 1 {
  return compareHandRanks(evaluateHand(first), evaluateHand(second));
}
