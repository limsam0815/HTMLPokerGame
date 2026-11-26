import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { Deck, type DrawResult, type RandomSource } from '../../Src/domain/cards';
import {
  finalizeHandCandidate, prepareHoleReveal, prepareOpeningHand, prepareStreetDeal, readPlayerHand, type HandState,
} from '../../Src/domain/hand/HandState';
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
  { street: 'flop', boardCount: 3, cardsConsumed: 4 },
  { street: 'turn', boardCount: 4, cardsConsumed: 6 },
  { street: 'river', boardCount: 5, cardsConsumed: 8 },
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
  return prepareOpeningHand({
    handId: 'property-hand',
    seatMap,
    positionSnapshot,
    randomSource: seededRandom(shuffleSeed),
  });
}

function observeHand(hand: HandState) {
  return {
    publicView: hand.view,
    remaining: hand.deck.cards,
    burned: hand.burnedCards,
    playerViews: hand.view.participantIds.map((playerId) => readPlayerHand(hand, playerId)),
  };
}

describe(`hand state fast-check properties (seed ${PROPERTY_SEED}, ${PROPERTY_RUNS} runs per property)`, () => {
  it('deals two clockwise rounds to every participant across generated 2-9 player tables', () => {
    const playerCounts = new Set<number>();
    verifyRuns(fc.property(table, (settings) => {
      const { playerCount, shuffleSeed } = settings;
      playerCounts.add(playerCount);
      const hand = startHand(settings);
      const clockwiseFromButton = hand.view.positionSnapshot.clockwisePlayerIds;
      const dealOrder = [...clockwiseFromButton.slice(1), clockwiseFromButton[0]];
      const firstSeat = hand.view.positionSnapshot.positionForPlayer(dealOrder[0]);
      const shuffled = Deck.standard().shuffle(seededRandom(shuffleSeed));

      expect(hand.view.street).toBe('preflop');
      expect(hand.view.revision).toBe(0);
      expect(hand.view.participantIds).toHaveLength(playerCount);
      expect(new Set(hand.view.participantIds)).toEqual(new Set(dealOrder));
      expect(firstSeat.displayLabel).toBe(playerCount === 2 ? 'BB' : 'SB');
      expect(hand.deck.remainingCount).toBe(52 - playerCount * 2);
      for (const [index, playerId] of dealOrder.entries()) {
        expect(readPlayerHand(hand, playerId).ownHoleCards).toEqual([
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
        let hand = startHand(settings);
        for (const { street, boardCount, cardsConsumed } of streets) {
          hand = finalizeHandCandidate(hand, prepareStreetDeal(hand, street).hand);
          expect(hand.view.street).toBe(street);
          expect(hand.view.communityCards).toHaveLength(boardCount);
          expect(hand.deck.remainingCount).toBe(52 - settings.playerCount * 2 - cardsConsumed);
        }

        const draws = draw.mock.results.map((result) => {
          if (result.type !== 'return') throw new Error('Expected the real deck draw to succeed.');
          return result.value as DrawResult;
        });
        const drawn = draws.flatMap((result) => result.drawn);
        const holeCardCount = settings.playerCount * 2;
        expect(drawn).toHaveLength(holeCardCount + 8);
        const remaining = draws[draws.length - 1].deck.cards;
        expect(remaining).toBe(hand.deck.cards);

        const holes = hand.view.participantIds.flatMap((playerId) => readPlayerHand(hand, playerId).ownHoleCards);
        const [flopBurn, flopFirst, flopSecond, flopThird, turnBurn, turn, riverBurn, river] = drawn.slice(holeCardCount);
        const board = hand.view.communityCards;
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

  it('rejects every illegal street without changing the baseline before each valid transition', () => {
    verifyRuns(fc.property(table, (settings) => {
      let hand = startHand(settings);
      let reference = startHand(settings);
      for (let index = 0; index <= streets.length; index += 1) {
        const next = streets[index];
        for (const { street } of streets) {
          if (street !== next?.street) {
            expect(() => prepareStreetDeal(hand, street)).toThrow(expect.objectContaining({ code: 'INVALID_STREET' }));
            expect(observeHand(hand)).toEqual(observeHand(reference));
          }
        }
        if (next) {
          const base = hand;
          hand = finalizeHandCandidate(base, prepareStreetDeal(base, next.street).hand);
          expect(observeHand(base)).toEqual(observeHand(reference));
          reference = finalizeHandCandidate(reference, prepareStreetDeal(reference, next.street).hand);
          expect(hand.view.street).toBe(next.street);
          expect(hand.view.revision).toBe(base.view.revision + 1);
          expect(observeHand(hand)).toEqual(observeHand(reference));
        }
      }
    }));
  });

  it('C07: composes runouts across every starting street without mutating a failed candidate base', () => {
    const scenario = fc.record({
      settings: table,
      startingIndex: fc.integer({ min: 0, max: 2 }),
      failureOffset: fc.integer({ min: 0, max: 2 }),
    });
    const covered = new Set<string>();
    verifyRuns(fc.property(scenario, ({ settings, startingIndex, failureOffset }) => {
      const plan = streets.slice(startingIndex);
      const failureIndex = failureOffset % plan.length;
      covered.add(`${startingIndex}:${failureIndex}`);
      let base = startHand(settings);
      for (const { street } of streets.slice(0, startingIndex)) {
        base = finalizeHandCandidate(base, prepareStreetDeal(base, street).hand);
      }
      const original = observeHand(base);
      const openingOrder = Deck.standard().shuffle(seededRandom(settings.shuffleSeed)).cards;
      const dealOffset = settings.playerCount * 2;
      const eligible = base.view.participantIds;
      const revealed = prepareHoleReveal(base, eligible);
      let candidate = revealed.hand;

      for (const { street } of plan.slice(0, failureIndex)) {
        candidate = prepareStreetDeal(candidate, street).hand;
      }
      const draw = vi.spyOn(Deck.prototype, 'draw').mockImplementationOnce(() => { throw new Error('draw fault'); });
      try {
        expect(() => prepareStreetDeal(candidate, plan[failureIndex].street)).toThrow();
      } finally {
        draw.mockRestore();
      }
      expect(observeHand(base)).toEqual(original);
      expect(base.deck.cards).toEqual(openingOrder.slice(dealOffset + (startingIndex ? streets[startingIndex - 1].cardsConsumed : 0)));

      candidate = revealed.hand;
      for (const { street } of plan) candidate = prepareStreetDeal(candidate, street).hand;
      const result = finalizeHandCandidate(base, candidate);
      expect(result.view.communityCards).toEqual([
        ...openingOrder.slice(dealOffset + 1, dealOffset + 4),
        openingOrder[dealOffset + 5],
        openingOrder[dealOffset + 7],
      ]);
      expect(result.burnedCards).toEqual([openingOrder[dealOffset], openingOrder[dealOffset + 4], openingOrder[dealOffset + 6]]);
      expect(result.deck.cards).toEqual(openingOrder.slice(dealOffset + 8));
      expect(result.view.revision).toBe(base.view.revision + 1);
      expect(result.view.revealedPlayerIds).toEqual(eligible);
      expect(observeHand(base)).toEqual(original);
    }));
    expect([...covered].sort()).toEqual(['0:0', '0:1', '0:2', '1:0', '1:1', '2:0']);
  });
});
