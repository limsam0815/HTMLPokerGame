import { describe, expect, it } from 'vitest';
import {
  allocatePotPayouts,
  calculateSettlement,
  SettlementError,
  type SettlementInput,
  type SettlementPlayerInput,
} from '../../Src/domain/settlement';
import { type CardFace } from '../../Src/domain/cards';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const pairHand: readonly CardFace[] = [
  { rank: 14, suit: 'spades' },
  { rank: 14, suit: 'hearts' },
  { rank: 9, suit: 'clubs' },
  { rank: 7, suit: 'diamonds' },
  { rank: 3, suit: 'clubs' },
];

const straightHand: readonly CardFace[] = [
  { rank: 10, suit: 'spades' },
  { rank: 9, suit: 'hearts' },
  { rank: 8, suit: 'clubs' },
  { rank: 7, suit: 'diamonds' },
  { rank: 6, suit: 'clubs' },
];

const tripsHand: readonly CardFace[] = [
  { rank: 13, suit: 'spades' },
  { rank: 13, suit: 'hearts' },
  { rank: 13, suit: 'clubs' },
  { rank: 8, suit: 'diamonds' },
  { rank: 2, suit: 'clubs' },
];

const quadsHand: readonly CardFace[] = [
  { rank: 12, suit: 'spades' },
  { rank: 12, suit: 'hearts' },
  { rank: 12, suit: 'clubs' },
  { rank: 12, suit: 'diamonds' },
  { rank: 2, suit: 'clubs' },
];

const straightFlushHand: readonly CardFace[] = [
  { rank: 14, suit: 'spades' },
  { rank: 13, suit: 'spades' },
  { rank: 12, suit: 'spades' },
  { rank: 11, suit: 'spades' },
  { rank: 10, suit: 'spades' },
];

const fullHouseHand: readonly CardFace[] = [
  { rank: 11, suit: 'spades' },
  { rank: 11, suit: 'hearts' },
  { rank: 11, suit: 'clubs' },
  { rank: 10, suit: 'diamonds' },
  { rank: 10, suit: 'clubs' },
];

function snapshotFor(playerIds: readonly string[], buttonPlayerId = playerIds[0]) {
  const seatMap = SeatMap.create([
    { playerId: playerIds[0], kind: 'human' },
    ...playerIds.slice(1).map((playerId, index) => ({ playerId, kind: 'ai' as const, rosterSlot: index + 1 })),
  ]);
  return createPositionSnapshot(seatMap, buttonPlayerId);
}

function settlement(
  contributions: readonly number[],
  statuses: readonly SettlementPlayerInput['status'][] = contributions.map(() => 'active'),
  hands: readonly (readonly CardFace[] | undefined)[] = contributions.map(() => pairHand),
  playerIds = contributions.map((_, index) => String.fromCharCode(65 + index)),
): SettlementInput {
  const positionSnapshot = snapshotFor(playerIds);
  return {
    positionSnapshot,
    players: playerIds.map((playerId, index) => ({
      playerId,
      handContribution_u: contributions[index],
      status: statuses[index],
      ...(hands[index] === undefined ? {} : { hand: hands[index] }),
    })),
  };
}

function expectSettlementError(action: () => unknown, code: SettlementError['code']): void {
  try {
    action();
    throw new Error('Expected settlement to fail.');
  } catch (error) {
    expect(error).toBeInstanceOf(SettlementError);
    expect((error as SettlementError).code).toBe(code);
  }
}

describe('S2-05 pure settlement calculator', () => {
  it('POT-01 builds a main pot and side pot from an all-in contribution', () => {
    const result = calculateSettlement(settlement([100, 300, 300], ['all-in', 'active', 'active']));
    expect(result.pots.map((pot) => pot.amount_u)).toEqual([300, 400]);
    expect(result.pots[0].eligiblePlayerIds).toEqual(['A', 'B', 'C']);
    expect(result.pots[1].eligiblePlayerIds).toEqual(['B', 'C']);
  });

  it('POT-02 returns the unmatched highest contribution and conserves all chips', () => {
    const result = calculateSettlement(settlement([80, 200, 500, 800]));
    expect(result.pots.map((pot) => pot.amount_u)).toEqual([320, 360, 600]);
    expect(result.refunds).toEqual([{
      playerId: 'D',
      amount_u: 300,
      fromThreshold_u: 500,
      throughThreshold_u: 800,
    }]);
    expect(result.totalContributions_u).toBe(1580);
    expect(result.totalRefunds_u + result.totalPots_u).toBe(1580);
  });

  it('POT-03 retains folded contribution while excluding it from eligibility', () => {
    const result = calculateSettlement(settlement([100, 300, 300], ['all-in', 'active', 'folded']));
    expect(result.pots[0].contributorIds).toEqual(['A', 'B', 'C']);
    expect(result.pots[0].eligiblePlayerIds).toEqual(['A', 'B']);
    expect(result.pots[1].contributorIds).toEqual(['B', 'C']);
    expect(result.pots[1].eligiblePlayerIds).toEqual(['B']);
  });

  it('POT-04 refunds the unpaired top layer without creating a single-player pot', () => {
    const result = calculateSettlement(settlement([500, 300, 0], ['active', 'all-in', 'folded']));
    expect(result.refunds).toEqual([{
      playerId: 'A',
      amount_u: 200,
      fromThreshold_u: 300,
      throughThreshold_u: 500,
    }]);
    expect(result.pots).toHaveLength(1);
    expect(result.pots[0].amount_u).toBe(600);
    expect(result.audit.noSingleContributorPot).toBe(true);
  });

  it('POT-05 separates folded contributors from eligible players', () => {
    const result = calculateSettlement(settlement([100, 100, 100], ['active', 'folded', 'all-in']));
    expect(result.pots[0].contributorIds).toEqual(['A', 'B', 'C']);
    expect(result.pots[0].eligiblePlayerIds).toEqual(['A', 'C']);
    expect(result.pots[0].winnerIds).not.toContain('B');
  });

  it('POT-06 resolves each pool independently', () => {
    const result = calculateSettlement(settlement(
      [100, 200, 300, 300],
      ['active', 'active', 'active', 'active'],
      [straightFlushHand, quadsHand, tripsHand, fullHouseHand],
    ));
    expect(result.pots.map((pot) => pot.winnerIds)).toEqual([['A'], ['B'], ['D']]);
  });

  it('WIN-01 awards a pool to its sole eligible player without requiring a hand', () => {
    const result = calculateSettlement(settlement([100, 300, 0], ['active', 'folded', 'folded'], [undefined, undefined, undefined]));
    expect(result.pots).toHaveLength(1);
    expect(result.pots[0].winnerIds).toEqual(['A']);
    expect(result.pots[0].winnerReason).toBe('sole-eligible');
  });

  it('WIN-02 reuses the evaluator to select the stronger hand', () => {
    const result = calculateSettlement(settlement([100, 100], ['active', 'active'], [straightHand, pairHand]));
    expect(result.pots[0].winnerIds).toEqual(['A']);
    expect(result.pots[0].winnerReason).toBe('hand-comparison');
  });

  it('WIN-03 keeps same-strength hands tied regardless of suit', () => {
    const spades = straightHand;
    const hearts = spades.map((card, index) => ({ ...card, suit: (['hearts', 'spades', 'diamonds', 'clubs', 'hearts'] as const)[index] }));
    const result = calculateSettlement(settlement([100, 100], ['active', 'active'], [spades, hearts]));
    expect(result.pots[0].winnerIds).toEqual(['A', 'B']);
    expect(result.pots[0].payouts.map((payout) => payout.amount_u)).toEqual([100, 100]);
  });

  it('TIE-01 allocates a two-way 101u remainder from BTN left', () => {
    const snapshot = snapshotFor(['A', 'B', 'C']);
    expect(allocatePotPayouts(101, ['A', 'B'], snapshot)).toEqual([
      { playerId: 'A', amount_u: 50 },
      { playerId: 'B', amount_u: 51 },
    ]);
  });

  it('TIE-02 allocates a three-way remainder one chip at a time', () => {
    const snapshot = snapshotFor(['A', 'B', 'C']);
    expect(allocatePotPayouts(101, ['A', 'B', 'C'], snapshot)).toEqual([
      { playerId: 'A', amount_u: 33 },
      { playerId: 'B', amount_u: 34 },
      { playerId: 'C', amount_u: 34 },
    ]);
  });

  it('TIE-03 calculates odd chips independently for each pool', () => {
    const result = calculateSettlement(settlement(
      [1, 2, 3, 4, 5],
      ['active', 'active', 'active', 'active', 'folded'],
    ));
    expect(result.pots.map((pot) => pot.amount_u)).toEqual([5, 4, 3, 2]);
    expect(result.pots[0].payouts.map((payout) => payout.amount_u)).toEqual([1, 2, 1, 1]);
    expect(result.pots[2].payouts.map((payout) => payout.amount_u)).toEqual([2, 1]);
  });

  it('TIE-04 skips non-winners while scanning the BTN ring', () => {
    const snapshot = snapshotFor(['A', 'B', 'C', 'D']);
    expect(allocatePotPayouts(3, ['A', 'C'], snapshot)).toEqual([
      { playerId: 'A', amount_u: 1 },
      { playerId: 'C', amount_u: 2 },
    ]);
  });

  it('ERR-01 rejects every invalid monetary amount', () => {
    for (const amount of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expectSettlementError(() => calculateSettlement(settlement([amount, 1])), 'INVALID_AMOUNT');
    }
  });

  it('ERR-02 rejects duplicate players and conflicting position assignments', () => {
    const duplicateBase = settlement([10, 10]);
    const duplicate = {
      ...duplicateBase,
      players: [
        { ...duplicateBase.players[0], playerId: 'A' },
        { ...duplicateBase.players[1], playerId: 'A' },
      ],
    } satisfies SettlementInput;
    expectSettlementError(() => calculateSettlement(duplicate), 'DUPLICATE_PLAYER');

    const conflicting = settlement([10, 10]);
    const assignments = conflicting.positionSnapshot.assignments.map((assignment, index) =>
      index === 1 ? { ...assignment, playerId: 'unknown' } : assignment,
    );
    const invalidSnapshot = Object.create(Object.getPrototypeOf(conflicting.positionSnapshot));
    Object.assign(invalidSnapshot, conflicting.positionSnapshot, { assignments });
    expectSettlementError(() => calculateSettlement({ ...conflicting, positionSnapshot: invalidSnapshot }), 'POSITION_MISMATCH');

    const invalidOrderSnapshot = Object.create(Object.getPrototypeOf(conflicting.positionSnapshot));
    Object.assign(invalidOrderSnapshot, conflicting.positionSnapshot, {
      clockwisePlayerIds: ['A', 'B'],
      assignments: [conflicting.positionSnapshot.assignments[1], conflicting.positionSnapshot.assignments[0]],
    });
    expectSettlementError(() => calculateSettlement({ ...conflicting, positionSnapshot: invalidOrderSnapshot }), 'POSITION_MISMATCH');
    expectSettlementError(
      () => allocatePotPayouts(5, null as unknown as readonly string[], conflicting.positionSnapshot),
      'INVALID_INPUT',
    );
    expectSettlementError(
      () => allocatePotPayouts(5, ['A'], invalidOrderSnapshot),
      'POSITION_MISMATCH',
    );
  });

  it('ERR-03 rejects a pool with no eligible player', () => {
    expectSettlementError(() => calculateSettlement(settlement([10, 10], ['folded', 'folded'])), 'NO_ELIGIBLE_PLAYER');
  });

  it('ERR-04 rejects missing or malformed hands for a multi-player pool', () => {
    expectSettlementError(() => calculateSettlement(settlement([10, 10], ['active', 'active'], [undefined, undefined])), 'MISSING_HAND');
    expectSettlementError(() => calculateSettlement(settlement([10, 10], ['active', 'active'], [[{ rank: 1 as CardFace['rank'], suit: 'clubs' }], pairHand])), 'INVALID_HAND');
  });

  it('INV-04 is deterministic, input preserving, and deeply freezes its result', () => {
    const input = settlement([100, 200, 300]);
    const before = JSON.stringify(input);
    const first = calculateSettlement(input);
    const second = calculateSettlement(input);
    expect(second).toEqual(first);
    expect(JSON.stringify(input)).toBe(before);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.pots)).toBe(true);
    expect(Object.isFrozen(first.pots[0])).toBe(true);
    expect(Object.isFrozen(first.pots[0].payouts)).toBe(true);
  });
});
