import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { calculatePotStructure, calculateSettlement, SettlementError } from '../../Src/domain/settlement';
import { type CardFace } from '../../Src/domain/cards';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const PROPERTY_SEED = 20261125;
const PROPERTY_RUNS = 200;
const propertyHand: readonly CardFace[] = [
  { rank: 14, suit: 'spades' },
  { rank: 13, suit: 'hearts' },
  { rank: 11, suit: 'clubs' },
  { rank: 8, suit: 'diamonds' },
  { rank: 3, suit: 'clubs' },
];

function verifyRuns(property: fc.IProperty<unknown[]>): void {
  const details = fc.check(property, { numRuns: PROPERTY_RUNS, seed: PROPERTY_SEED });
  if (details.failed) {
    const error = 'error' in details ? details.error : 'Property execution was interrupted.';
    throw new Error(`${JSON.stringify(details.counterexample)} :: ${error}`);
  }
  expect(details.numRuns).toBe(PROPERTY_RUNS);
}

function makeSettlement(
  contributions: readonly number[],
  foldedFlags: readonly boolean[],
  allInFlags: readonly boolean[],
) {
  const playerIds = contributions.map((_, index) => `p${index}`);
  const seatMap = SeatMap.create([
    { playerId: playerIds[0], kind: 'human' },
    ...playerIds.slice(1).map((playerId, index) => ({ playerId, kind: 'ai' as const, rosterSlot: index + 1 })),
  ]);
  const positionSnapshot = createPositionSnapshot(seatMap, playerIds[0]);
  const maximum = Math.max(...contributions);
  const firstMaximum = contributions.indexOf(maximum);
  return {
    positionSnapshot,
    players: playerIds.map((playerId, index) => ({
      playerId,
      handContribution_u: contributions[index],
      status: index === firstMaximum ? 'active' as const : foldedFlags[index] ? 'folded' as const : allInFlags[index] ? 'all-in' as const : 'active' as const,
      hand: propertyHand,
    })),
  };
}

function validCaseArbitrary() {
  return fc.integer({ min: 2, max: 9 }).chain((count) =>
    fc.tuple(
      fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: count, maxLength: count }),
      fc.array(fc.boolean(), { minLength: count, maxLength: count }),
      fc.array(fc.boolean(), { minLength: count, maxLength: count }),
    ).map(([contributions, foldedFlags, allInFlags]) => ({ contributions, foldedFlags, allInFlags })),
  );
}

describe(`settlement fast-check properties (seed=${PROPERTY_SEED}, runs=${PROPERTY_RUNS})`, () => {
  it('INV-01 conserves contributions, retains folded contributions, and creates no single-contributor pot', () => {
    verifyRuns(fc.property(validCaseArbitrary(), ({ contributions, foldedFlags, allInFlags }) => {
      const input = makeSettlement(contributions, foldedFlags, allInFlags);
      const result = calculateSettlement(input);
      expect(result.totalContributions_u).toBe(result.totalRefunds_u + result.totalPots_u);
      expect(result.audit.noSingleContributorPot).toBe(true);
      for (const pot of result.pots) {
        const playerById = new Map(input.players.map((player) => [player.playerId, player] as const));
        const expectedContributors = input.positionSnapshot.clockwisePlayerIds
          .filter((playerId) => (playerById.get(playerId)?.handContribution_u ?? 0) >= pot.throughThreshold_u);
        expect(pot.contributorIds).toEqual(expectedContributors);
        expect(pot.eligiblePlayerIds.every((playerId) => playerById.get(playerId)?.status !== 'folded')).toBe(true);
        expect(pot.eligiblePlayerIds.every((playerId) => expectedContributors.includes(playerId))).toBe(true);
      }
    }));
  });

  it('INV-02 conserves payouts globally and for every pot', () => {
    verifyRuns(fc.property(validCaseArbitrary(), ({ contributions, foldedFlags, allInFlags }) => {
      const input = makeSettlement(contributions, foldedFlags, allInFlags);
      const result = calculateSettlement(input);
      expect(result.totalPayouts_u).toBe(result.totalPots_u);
      for (const pot of result.pots) {
        expect(pot.payouts.reduce((total, payout) => total + payout.amount_u, 0)).toBe(pot.amount_u);
        expect(pot.payouts.every((payout) => pot.eligiblePlayerIds.includes(payout.playerId))).toBe(true);
      }
    }));
  });

  it('INV-03 keeps each payout within one unit and assigns each remainder in BTN order', () => {
    verifyRuns(fc.property(validCaseArbitrary(), ({ contributions, foldedFlags, allInFlags }) => {
      const input = makeSettlement(contributions, foldedFlags, allInFlags);
      const result = calculateSettlement(input);
      for (const pot of result.pots) {
        const amounts = pot.payouts.map((payout) => payout.amount_u);
        expect(Math.max(...amounts) - Math.min(...amounts)).toBeLessThanOrEqual(1);
        const base = Math.floor(pot.amount_u / pot.winnerIds.length);
        const remainder = pot.amount_u % pot.winnerIds.length;
        const clockwiseAfterButton = [
          ...input.positionSnapshot.clockwisePlayerIds.slice(1),
          input.positionSnapshot.buttonPlayerId,
        ];
        const expectedExtraRecipients = clockwiseAfterButton
          .filter((playerId) => pot.winnerIds.includes(playerId))
          .slice(0, remainder);
        expect(pot.payouts.filter((payout) => payout.amount_u > base).map((payout) => payout.playerId))
          .toEqual(expectedExtraRecipients);
      }
    }));
  });

  it('INV-04 returns the same frozen plan without changing the input', () => {
    verifyRuns(fc.property(validCaseArbitrary(), ({ contributions, foldedFlags, allInFlags }) => {
      const input = makeSettlement(contributions, foldedFlags, allInFlags);
      const before = JSON.stringify(input);
      const result = calculateSettlement(input);
      expect(calculateSettlement(input)).toEqual(result);
      expect(JSON.stringify(input)).toBe(before);
      expect(Object.isFrozen(input.positionSnapshot)).toBe(true);
    }));
  });

  it('rejects generated negative, fractional, and over-safe-integer contributions explicitly', () => {
    const invalidAmountArbitrary = fc.oneof(
      fc.integer({ min: -1000, max: -1 }),
      fc.integer({ min: -100, max: 100 }).map((value) => value + 0.5),
      fc.constant(Number.MAX_SAFE_INTEGER + 1),
    );
    verifyRuns(fc.property(invalidAmountArbitrary, (invalidAmount) => {
      const seatMap = SeatMap.create([
        { playerId: 'p0', kind: 'human' },
        { playerId: 'p1', kind: 'ai', rosterSlot: 1 },
      ]);
      try {
        calculateSettlement({
          positionSnapshot: createPositionSnapshot(seatMap, 'p0'),
          players: [
            { playerId: 'p0', handContribution_u: invalidAmount, status: 'active' },
            { playerId: 'p1', handContribution_u: 1, status: 'active' },
          ],
        });
        throw new Error('Expected invalid monetary input to be rejected.');
      } catch (error) {
        expect(error).toBeInstanceOf(SettlementError);
        expect((error as SettlementError).code).toBe('INVALID_AMOUNT');
      }
    }));
  });
});

const potStructureCaseArbitrary = validCaseArbitrary().map(({ contributions, foldedFlags, allInFlags }) => {
  const settlementInput = makeSettlement(contributions, foldedFlags, allInFlags);
  const players = settlementInput.players.map(({ playerId, handContribution_u, status }) => ({
    playerId,
    handContribution_u,
    status,
  }));
  return { settlementInput, structureInput: { players, positionSnapshot: settlementInput.positionSnapshot } };
});

describe(`pot structure fast-check properties (seed=${PROPERTY_SEED}, runs=${PROPERTY_RUNS})`, () => {
  it('keeps the same structure when the input players are permuted', () => {
    const permutedCaseArbitrary = potStructureCaseArbitrary.chain(({ structureInput }) => {
      const playerCount = structureInput.players.length;
      return fc.shuffledSubarray(structureInput.players, { minLength: playerCount, maxLength: playerCount })
        .map((permutedPlayers) => ({ structureInput, permutedPlayers }));
    });
    verifyRuns(fc.property(permutedCaseArbitrary, ({ structureInput, permutedPlayers }) => {
      const permutedInput = { ...structureInput, players: permutedPlayers };
      const before = JSON.stringify(permutedInput);
      expect(calculatePotStructure(permutedInput)).toEqual(calculatePotStructure(structureInput));
      expect(JSON.stringify(permutedInput)).toBe(before);
    }));
  });

  it('conserves contributions and includes only distinct non-folded contributors in each pot', () => {
    verifyRuns(fc.property(potStructureCaseArbitrary, ({ structureInput }) => {
      const result = calculatePotStructure(structureInput);
      const inputTotal = structureInput.players.reduce((total, player) => total + player.handContribution_u, 0);
      const refundTotal = result.refunds.reduce((total, refund) => total + refund.amount_u, 0);
      const potTotal = result.pots.reduce((total, pot) => total + pot.amount_u, 0);
      expect(result.totalContributions_u).toBe(inputTotal);
      expect(result.totalRefunds_u).toBe(refundTotal);
      expect(result.totalPots_u).toBe(potTotal);
      expect(refundTotal + potTotal).toBe(inputTotal);

      const playerById = new Map(structureInput.players.map((player) => [player.playerId, player] as const));
      for (const pot of result.pots) {
        const expectedEligibility = structureInput.positionSnapshot.clockwisePlayerIds.filter((playerId) => {
          const player = playerById.get(playerId);
          return player !== undefined && player.status !== 'folded' && player.handContribution_u >= pot.throughThreshold_u;
        });
        expect(pot.eligiblePlayerIds.length).toBeGreaterThan(0);
        expect(new Set(pot.eligiblePlayerIds).size).toBe(pot.eligiblePlayerIds.length);
        expect(pot.eligiblePlayerIds.every((playerId) => pot.contributorIds.includes(playerId))).toBe(true);
        expect(pot.eligiblePlayerIds).toEqual(expectedEligibility);
      }
    }));
  });

  it('matches the pot and refund structure used by full settlement', () => {
    verifyRuns(fc.property(potStructureCaseArbitrary, ({ structureInput, settlementInput }) => {
      const structure = calculatePotStructure(structureInput);
      const settlement = calculateSettlement(settlementInput);
      expect(structure).toEqual({
        totalContributions_u: settlement.totalContributions_u,
        totalRefunds_u: settlement.totalRefunds_u,
        totalPots_u: settlement.totalPots_u,
        refunds: settlement.refunds,
        pots: settlement.pots.map(({ winnerIds, winnerReason, payouts, ...pot }) => pot),
      });
    }));
  });
});
