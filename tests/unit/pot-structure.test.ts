import { describe, expect, it } from 'vitest';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import { calculatePotStructure, calculateSettlement, type PotStructureInput } from '../../Src/domain/settlement';

type PlayerStatus = PotStructureInput['players'][number]['status'];

function potInput(contributions: readonly number[], statuses: readonly PlayerStatus[] = []): PotStructureInput {
  const playerIds = contributions.map((_, index) => String.fromCharCode(65 + index));
  const seatMap = SeatMap.create([
    { playerId: playerIds[0], kind: 'human' },
    ...playerIds.slice(1).map((playerId, index) => ({ playerId, kind: 'ai' as const, rosterSlot: index + 1 })),
  ]);
  return {
    positionSnapshot: createPositionSnapshot(seatMap, playerIds[0]),
    players: playerIds.map((playerId, index) => ({
      playerId,
      handContribution_u: contributions[index],
      status: statuses[index] ?? 'active',
    })),
  };
}

describe('S2-06A pot structure', () => {
  it('builds a single main pot from equal contributions without any card data', () => {
    const result = calculatePotStructure(potInput([100, 100, 100]));

    expect(result).toMatchObject({ totalContributions_u: 300, totalRefunds_u: 0, totalPots_u: 300 });
    expect(result.refunds).toEqual([]);
    expect(result.pots).toEqual([{
      potIndex: 0,
      potType: 'main',
      fromThreshold_u: 0,
      throughThreshold_u: 100,
      layerWidth_u: 100,
      amount_u: 300,
      contributorIds: ['A', 'B', 'C'],
      eligiblePlayerIds: ['A', 'B', 'C'],
    }]);
  });

  it('includes an all-in player only in the layers reached by their contribution', () => {
    const { pots, refunds } = calculatePotStructure(potInput([100, 300, 300], ['all-in', 'active', 'active']));

    expect(pots.map(({ amount_u }) => amount_u)).toEqual([300, 400]);
    expect(pots.map(({ eligiblePlayerIds }) => eligiblePlayerIds)).toEqual([['A', 'B', 'C'], ['B', 'C']]);
    expect(pots.map(({ potType }) => potType)).toEqual(['main', 'side']);
    expect(refunds).toEqual([]);
  });

  it('builds separate side pots for different contributions with no unmatched layer', () => {
    const { pots, refunds } = calculatePotStructure(potInput([100, 200, 300, 300]));

    expect(pots.map(({ potIndex }) => potIndex)).toEqual([0, 1, 2]);
    expect(pots.map(({ amount_u }) => amount_u)).toEqual([400, 300, 200]);
    expect(pots.map(({ throughThreshold_u }) => throughThreshold_u)).toEqual([100, 200, 300]);
    expect(pots.map(({ eligiblePlayerIds }) => eligiblePlayerIds)).toEqual([
      ['A', 'D', 'B', 'C'], ['D', 'B', 'C'], ['D', 'C'],
    ]);
    expect(refunds).toEqual([]);
  });

  it('retains folded contributions and excludes folded players from eligibility', () => {
    const { pots } = calculatePotStructure(potInput([100, 300, 300], ['all-in', 'active', 'folded']));

    expect(pots.map(({ amount_u, contributorIds, eligiblePlayerIds }) => ({ amount_u, contributorIds, eligiblePlayerIds })))
      .toEqual([
        { amount_u: 300, contributorIds: ['A', 'B', 'C'], eligiblePlayerIds: ['A', 'B'] },
        { amount_u: 400, contributorIds: ['B', 'C'], eligiblePlayerIds: ['B'] },
      ]);
  });

  it('returns the unmatched top layer to its contributor and skips zero contributions', () => {
    const result = calculatePotStructure(potInput([500, 300, 0], ['active', 'all-in', 'active']));

    expect(result.refunds).toEqual([{ playerId: 'A', amount_u: 200, fromThreshold_u: 300, throughThreshold_u: 500 }]);
    expect(result.pots).toHaveLength(1);
    expect(result.pots[0]).toMatchObject({ amount_u: 600, contributorIds: ['A', 'B'], eligiblePlayerIds: ['A', 'B'] });
  });

  it('conserves chips across multiple pools and the unmatched refund', () => {
    const result = calculatePotStructure(potInput([80, 200, 500, 800]));

    expect(result.refunds).toEqual([{ playerId: 'D', amount_u: 300, fromThreshold_u: 500, throughThreshold_u: 800 }]);
    expect(result.pots.map(({ amount_u }) => amount_u)).toEqual([320, 360, 600]);
    expect(result.totalContributions_u).toBe(1580);
    expect(result.totalRefunds_u).toBe(300);
    expect(result.totalPots_u).toBe(1280);
    expect(result.totalRefunds_u + result.totalPots_u).toBe(result.totalContributions_u);
  });

  it('returns empty pools and refunds when every contribution is zero', () => {
    const result = calculatePotStructure(potInput([0, 0, 0]));

    expect(result).toMatchObject({ totalContributions_u: 0, totalRefunds_u: 0, totalPots_u: 0, refunds: [], pots: [] });
  });

  it('rejects an unsupported player status', () => {
    expect(() => calculatePotStructure(potInput([10, 10], ['waiting' as PlayerStatus, 'active'])))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('rejects a contribution layer whose contributors are all folded', () => {
    expect(() => calculatePotStructure(potInput([10, 10, 0], ['folded', 'folded', 'active'])))
      .toThrow(expect.objectContaining({ code: 'NO_ELIGIBLE_PLAYER' }));
  });

  it('preserves settlement errors for the first pot when a later pot has no eligible players', () => {
    const input = potInput([10, 10, 20, 20], ['active', 'active', 'folded', 'folded']);
    const playersWithInvalidHand = input.players.map((player) => player.playerId === 'A'
      ? { ...player, hand: [] }
      : player);

    expect(() => calculatePotStructure(input)).toThrow(expect.objectContaining({ code: 'NO_ELIGIBLE_PLAYER' }));
    expect(() => calculateSettlement(input)).toThrow(expect.objectContaining({ code: 'MISSING_HAND' }));
    expect(() => calculateSettlement({ ...input, players: playersWithInvalidHand }))
      .toThrow(expect.objectContaining({ code: 'INVALID_HAND' }));
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid contribution %s',
    (amount_u) => {
      expect(() => calculatePotStructure(potInput([amount_u, 1])))
        .toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
    },
  );

  it('handles the safe integer limit and rejects overflow of individually valid contributions', () => {
    const half = Math.floor(Number.MAX_SAFE_INTEGER / 2);
    const result = calculatePotStructure(potInput([half, half + 1]));

    expect(result.totalContributions_u).toBe(Number.MAX_SAFE_INTEGER);
    expect(result.totalPots_u).toBe(Number.MAX_SAFE_INTEGER - 1);
    expect(result.totalRefunds_u).toBe(1);
    expect(() => calculatePotStructure(potInput([Number.MAX_SAFE_INTEGER, 1])))
      .toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
  });

  it('rejects duplicate player IDs and missing participants', () => {
    const input = potInput([10, 10, 10]);
    const [first, second, third] = input.players;

    expect(() => calculatePotStructure({ ...input, players: [first, second, { ...third, playerId: second.playerId }] }))
      .toThrow(expect.objectContaining({ code: 'DUPLICATE_PLAYER' }));
    expect(() => calculatePotStructure({ ...input, players: [first, second] }))
      .toThrow(expect.objectContaining({ code: 'POSITION_MISMATCH' }));
  });

  it('keeps pot indexes and unique eligibility stable when the input player order changes', () => {
    const input = potInput([100, 200, 300, 400], ['all-in', 'active', 'folded', 'active']);
    const reversed = { ...input, players: [...input.players].reverse() };
    const result = calculatePotStructure(input);

    expect(calculatePotStructure(reversed)).toEqual(result);
    expect(result.pots.map(({ eligiblePlayerIds }) => eligiblePlayerIds)).toEqual([
      ['A', 'D', 'B'], ['D', 'B'], ['D'],
    ]);
    for (const pot of result.pots) {
      expect(new Set(pot.eligiblePlayerIds).size).toBe(pot.eligiblePlayerIds.length);
    }
  });

  it('preserves input data and deeply freezes the pot structure', () => {
    const input = potInput([100, 200, 300]);
    const before = JSON.stringify(input);
    const result = calculatePotStructure(input);

    expect(JSON.stringify(input)).toBe(before);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.refunds)).toBe(true);
    expect(Object.isFrozen(result.refunds[0])).toBe(true);
    expect(Object.isFrozen(result.pots)).toBe(true);
    for (const pot of result.pots) {
      expect(Object.isFrozen(pot)).toBe(true);
      expect(Object.isFrozen(pot.contributorIds)).toBe(true);
      expect(Object.isFrozen(pot.eligiblePlayerIds)).toBe(true);
    }
  });
});
