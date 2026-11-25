import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { Deck, type DrawResult, type RandomSource } from '../../Src/domain/cards';
import { HandState } from '../../Src/domain/hand';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const PROPERTY_SEED = 20261125;
const PROPERTY_RUNS = 200;

interface Table {
  playerCount: number;
  buttonIndex: number;
  shuffleSeed: number;
}

const table: fc.Arbitrary<Table> = fc.record({
  playerCount: fc.integer({ min: 2, max: 9 }),
  buttonIndex: fc.integer({ min: 0, max: 8 }),
  shuffleSeed: fc.nat(),
});

const streets = [
  { street: 'flop', method: 'dealFlop', boardCount: 3, cardsConsumed: 4 },
  { street: 'turn', method: 'dealTurn', boardCount: 4, cardsConsumed: 6 },
  { street: 'river', method: 'dealRiver', boardCount: 5, cardsConsumed: 8 },
] as const;

function verifyRuns(property: fc.IProperty<unknown[]>): void {
  const details = fc.check(property, { numRuns: PROPERTY_RUNS, seed: PROPERTY_SEED });
  expect(details.failed, fc.defaultReportMessage(details)).toBe(false);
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

function startHand({ playerCount, buttonIndex, shuffleSeed }: Table): HandState {
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: playerCount - 1 }, (_, index) => ({
      playerId: `ai-${index + 1}`,
      kind: 'ai' as const,
      rosterSlot: index + 1,
    })),
  ]);
  const button = seatMap.assignments[buttonIndex % playerCount].playerId;
  const positionSnapshot = createPositionSnapshot(seatMap, button);
  return HandState.start({
    handId: 'property-hand',
    seatMap,
    positionSnapshot,
    randomSource: seededRandom(shuffleSeed),
  });
}

function command(hand: HandState) {
  return { handId: hand.handId, expectedRevision: hand.revision };
}

function observeHand(hand: HandState) {
  return {
    publicView: hand.publicView(),
    remainingCardCount: hand.remainingCardCount,
    playerViews: hand.participantIds.map((playerId) => hand.playerViewFor(playerId)),
  };
}

describe(`hand state fast-check properties (seed ${PROPERTY_SEED}, ${PROPERTY_RUNS} runs per property)`, () => {
  it('deals two clockwise rounds to every participant across generated 2-9 player tables', () => {
    const playerCounts = new Set<number>();
    verifyRuns(fc.property(table, (settings) => {
      const { playerCount, shuffleSeed } = settings;
      playerCounts.add(playerCount);
      const hand = startHand(settings);
      const clockwiseFromButton = hand.positionSnapshot.clockwisePlayerIds;
      const dealOrder = [...clockwiseFromButton.slice(1), clockwiseFromButton[0]];
      const firstSeat = hand.positionSnapshot.positionForPlayer(dealOrder[0]);
      const shuffled = Deck.standard().shuffle(seededRandom(shuffleSeed));

      expect(hand.street).toBe('preflop');
      expect(hand.revision).toBe(0);
      expect(hand.participantIds).toHaveLength(playerCount);
      expect(new Set(hand.participantIds)).toEqual(new Set(dealOrder));
      expect(firstSeat.displayLabel).toBe(playerCount === 2 ? 'BB' : 'SB');
      expect(hand.remainingCardCount).toBe(52 - playerCount * 2);
      for (const [index, playerId] of dealOrder.entries()) {
        expect(hand.playerViewFor(playerId).ownHoleCards).toEqual([
          shuffled.cards[index],
          shuffled.cards[index + playerCount],
        ]);
      }
    }));
    expect([...playerCounts].sort((first, second) => first - second)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('preserves a full unique deck across hole cards, burns, board and remaining cards', () => {
    verifyRuns(fc.property(table, (settings) => {
      const draw = vi.spyOn(Deck.prototype, 'draw');
      try {
        const hand = startHand(settings);
        for (const { street, method, boardCount, cardsConsumed } of streets) {
          const view = hand[method](command(hand));
          expect(view.street).toBe(street);
          expect(view.communityCards).toHaveLength(boardCount);
          expect(hand.remainingCardCount).toBe(52 - settings.playerCount * 2 - cardsConsumed);
        }

        const draws = draw.mock.results.map((result) => {
          if (result.type !== 'return') throw new Error('Expected the real deck draw to succeed.');
          return result.value as DrawResult;
        });
        const drawn = draws.flatMap((result) => result.drawn);
        const holeCardCount = settings.playerCount * 2;
        expect(drawn).toHaveLength(holeCardCount + 8);
        const remaining = draws[draws.length - 1].deck.cards;
        expect(remaining).toHaveLength(hand.remainingCardCount);

        const holes = hand.participantIds.flatMap((playerId) => hand.playerViewFor(playerId).ownHoleCards);
        const [flopBurn, flopFirst, flopSecond, flopThird, turnBurn, turn, riverBurn, river] = drawn.slice(holeCardCount);
        const board = hand.publicView().communityCards;
        expect(board).toEqual([flopFirst, flopSecond, flopThird, turn, river]);
        expect(holes.map((card) => card.id).sort()).toEqual(drawn.slice(0, holeCardCount).map((card) => card.id).sort());

        const allCards = [...holes, flopBurn, turnBurn, riverBurn, ...board, ...remaining];
        expect(allCards).toHaveLength(52);
        expect(new Set(allCards.map((card) => card.id))).toEqual(new Set(Deck.standard().cards.map((card) => card.id)));
      } finally {
        draw.mockRestore();
      }
    }));
  });

  it('rejects every illegal street, wrong hand and stale revision atomically before each valid transition', () => {
    verifyRuns(fc.property(table, (settings) => {
      const hand = startHand(settings);
      const reference = startHand(settings);
      for (let index = 0; index <= streets.length; index += 1) {
        const next = streets[index];
        const current = command(hand);
        for (const { method } of streets) {
          if (method !== next?.method) {
            expect(() => hand[method](current)).toThrow();
            expect(observeHand(hand)).toEqual(observeHand(reference));
          }
        }
        if (next) {
          expect(() => hand[next.method]({ ...current, expectedRevision: current.expectedRevision - 1 })).toThrow();
          expect(observeHand(hand)).toEqual(observeHand(reference));
          expect(() => hand[next.method]({ ...current, handId: 'different-hand' })).toThrow();
          expect(observeHand(hand)).toEqual(observeHand(reference));

          const view = hand[next.method](current);
          expect(view).toEqual(reference[next.method](command(reference)));
          expect(view.street).toBe(next.street);
          expect(view.revision).toBe(current.expectedRevision + 1);
          expect(observeHand(hand)).toEqual(observeHand(reference));
        }
      }
    }));
  });
});
