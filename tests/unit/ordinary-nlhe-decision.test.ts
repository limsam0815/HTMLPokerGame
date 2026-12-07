import { describe, expect, it, vi } from 'vitest';
import {
  evaluateWorldNetReturn, guardRawEvCandidates, meanWorldReturns, sampleGuardedAction, sampleJointWorld,
  type SimulatedTerminal,
} from '../../Src/domain/ai/ordinary-nlhe-decision';
import { Card, type Rank, type Suit } from '../../Src/domain/cards/Card';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const card = (rank: Rank, suit: Suit = 'clubs') => new Card(rank, suit);
const board = [card(2), card(5, 'diamonds'), card(7), card(9, 'spades'), card(11, 'hearts')];
const positions = createPositionSnapshot(SeatMap.create([
  { playerId: 'A', kind: 'human' },
  { playerId: 'B', kind: 'ai', rosterSlot: 1 },
  { playerId: 'C', kind: 'ai', rosterSlot: 2 },
]), 'A');
const terminal: SimulatedTerminal = {
  positionSnapshot: positions,
  board,
  players: [
    { playerId: 'A', status: 'active', handContribution_u: 90, holeCards: [card(13), card(12)] },
    { playerId: 'B', status: 'all-in', handContribution_u: 60, holeCards: [card(9), card(9, 'hearts')] },
    { playerId: 'C', status: 'all-in', handContribution_u: 20, holeCards: [card(11), card(11, 'spades')] },
  ],
};
const own = [card(14, 'spades'), card(14, 'hearts')] as const;
const zero = { nextInt: () => 0 };
const ability = { publicScale_u: 10, bigBlind_u: 2, delta: 1.2, rho_bb: 4 };

describe('D5-ENT-06 P07 ordinary non-coordinated decision mathematics', () => {
  it('values actual eligible layers and unmatched refunds against only the new contribution', () => {
    expect(evaluateWorldNetReturn(terminal, 'A', 1)).toEqual({
      payout_u: 0, refund_u: 30, newContribution_u: 89, netReturn_u: -59,
    });
    expect(evaluateWorldNetReturn(terminal, 'B', 2)).toEqual({
      payout_u: 80, refund_u: 0, newContribution_u: 58, netReturn_u: 22,
    });
    expect(evaluateWorldNetReturn(terminal, 'C', 0)).toEqual({
      payout_u: 60, refund_u: 0, newContribution_u: 20, netReturn_u: 40,
    });
    expect(() => evaluateWorldNetReturn(terminal, 'A', 91)).toThrow();
    expect(() => evaluateWorldNetReturn(terminal, 'D', 0)).toThrow();
  });

  it('preserves a free check’s winnings, folded money and the D01 tie remainder', () => {
    const tied = [
      card(14, 'hearts'), card(13, 'hearts'), card(12, 'hearts'), card(11, 'hearts'), card(10, 'hearts'),
    ];
    const check: SimulatedTerminal = { positionSnapshot: positions, board: tied, players: [
      { playerId: 'A', status: 'active', handContribution_u: 1, holeCards: [card(2), card(3)] },
      { playerId: 'B', status: 'active', handContribution_u: 1, holeCards: [card(4), card(5)] },
      { playerId: 'C', status: 'folded', handContribution_u: 1 },
    ] };
    expect(evaluateWorldNetReturn(check, 'A', 1).netReturn_u).toBe(1);
    expect(evaluateWorldNetReturn(check, 'B', 1).netReturn_u).toBe(2);
    expect(evaluateWorldNetReturn(check, 'C', 1).netReturn_u).toBe(0);
  });

  it('rejects physical card overlaps and partial contested boards, but can value an uncontested pot', () => {
    const overlapping = terminal.players.map((player) => ({ ...player, holeCards: own }));
    expect(() => evaluateWorldNetReturn({ ...terminal, players: overlapping }, 'A', 1)).toThrow('overlap');
    expect(() => evaluateWorldNetReturn({ ...terminal, board: board.slice(0, 3) }, 'A', 1)).toThrow();
    const folded = terminal.players.map((player) => player.playerId === 'A' ? player : {
      ...player, status: 'folded' as const, holeCards: undefined,
    });
    expect(evaluateWorldNetReturn({ ...terminal, board: [], players: folded }, 'A', 1)).toEqual({
      payout_u: 140, refund_u: 30, newContribution_u: 89, netReturn_u: 81,
    });
  });

  it('rejects complete conflicting tuples and counts the three equiprobable accepted tuples', () => {
    const rangeA = [[card(2), card(3)], [card(4), card(5)]] as const;
    const rangeB = [[card(2), card(6)], [card(7), card(8)]] as const;
    const outcomes = [];
    for (const handA of rangeA) {
      for (const handB of rangeB) {
        const world = sampleJointWorld(own, [], [() => handA, () => handB], zero, 1);
        if (world) outcomes.push(world.opponentHands.map(([first]) => first.rank));
      }
    }
    expect(outcomes).toEqual([[2, 7], [4, 2], [4, 7]]);
  });

  it('redraws all hands, respects observed cards, and draws the board without replacement', () => {
    const first = vi.fn<() => readonly [Card, Card]>()
      .mockReturnValueOnce([own[0], card(6)]).mockReturnValueOnce([card(4), card(8)]);
    const second = vi.fn<() => readonly [Card, Card]>()
      .mockReturnValueOnce([card(4), card(8)]).mockReturnValueOnce([card(12), card(13)]);
    const knownFlop = board.slice(0, 3);
    const random = { nextInt: vi.fn((bound: number) => bound - 1) };
    const world = sampleJointWorld(own, knownFlop, [first, second], random, 2)!;
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    expect(world.board.slice(0, 3)).toEqual(knownFlop);
    expect(random.nextInt.mock.calls).toEqual([[43], [42]]);
    const all = [...own, ...world.opponentHands.flat(), ...world.board].map(({ id }) => id);
    expect(new Set(all).size).toBe(11);
    expect(sampleJointWorld(own, [], [() => own], zero, 2)).toBeNull();
    expect(sampleJointWorld(own, [], [() => [card(2), card(2)]], zero, 2)).toBeNull();
    expect(() => sampleJointWorld(own, [own[0], ...knownFlop.slice(0, 2)], [first], zero, 1)).toThrow();
  });

  it('estimates each candidate on the same worlds and never turns zero samples into an estimate', () => {
    const worlds = [{ w: 4 }, { w: 9 }];
    const returns = vi.fn((action: string, world: {w: number}) => action === 'first' ? world.w : 2 - world.w);
    expect(meanWorldReturns(['first', 'second'], worlds, returns)).toEqual([
      { action: 'first', rawEv_u: 6.5 }, { action: 'second', rawEv_u: -4.5 },
    ]);
    expect(returns.mock.calls).toEqual([
      ['first', worlds[0]], ['second', worlds[0]], ['first', worlds[1]], ['second', worlds[1]],
    ]);
    expect(() => meanWorldReturns(['first'], [], returns)).toThrow();
    expect(() => meanWorldReturns(['first'], [{}], () => NaN)).toThrow();
  });

  it('uses pre-filter raw EVs throughout and honours loss exactly at the threshold', () => {
    const raw = [
      { action: 'best', rawEv_u: 1000 }, { action: 'edge', rawEv_u: 992 },
      { action: 'excluded', rawEv_u: 991.99 }, { action: 'large-loss', rawEv_u: 50 },
    ];
    const guarded = guardRawEvCandidates(raw, ability);
    expect(guarded).toEqual({ bestEv_u: 1000, lossCap_u: 8, normalization_u: 950, retained: [
      { action: 'best', rawEv_u: 1000, loss_u: 0, normalizedEv: 0 },
      { action: 'edge', rawEv_u: 992, loss_u: 8, normalizedEv: -8 / 950 },
    ] });
    const narrowed = guardRawEvCandidates(raw, { ...ability, publicScale_u: 2 });
    expect(narrowed.lossCap_u).toBe(2.4);
    expect(narrowed.retained).toHaveLength(1);
    expect(() => guardRawEvCandidates([], ability)).toThrow();
    expect(() => guardRawEvCandidates([{ action: 'x', rawEv_u: Infinity }], ability)).toThrow();
    expect(() => guardRawEvCandidates(raw, { ...ability, publicScale_u: 0 })).toThrow();
  });

  it('applies post-guard softmax and preserves the distribution under positive affine score scaling', () => {
    const guarded = guardRawEvCandidates([
      { action: 'a', rawEv_u: 2 }, { action: 'b', rawEv_u: 1 }, { action: 'excluded', rawEv_u: -12 },
    ], ability);
    const scored = vi.fn((candidate: { action: string }) => candidate.action === 'a' ? 0 : 0.5);
    const temperature = 0.42;
    const threshold = 1 / (1 + Math.exp((0.5 - 1 / 14) / temperature));
    for (const q of [0, threshold - 0.001, threshold + 0.001, 0.9, 1 - 2 ** -32]) {
      const random = { nextInt: (bound: number) => Math.floor(q * bound) };
      const expected = q < threshold ? 'a' : 'b';
      expect(sampleGuardedAction(guarded, scored, temperature, random)).toBe(expected);
      expect(sampleGuardedAction(guarded,
        (c) => 8 + 3 * (c.normalizedEv + scored(c)) - c.normalizedEv, 3 * temperature, random)).toBe(expected);
    }
    expect(scored.mock.calls.map(([candidate]) => candidate.action)).not.toContain('excluded');
    expect(() => sampleGuardedAction(guarded, () => NaN, temperature, zero)).toThrow();
    expect(() => sampleGuardedAction(guarded, () => 0, 0, zero)).toThrow();
  });
});
