import { describe, expect, it, vi } from 'vitest';
import { Card, type Rank, type Suit } from '../../Src/domain/cards';
import * as evaluator from '../../Src/domain/evaluator';
import type { TerminalHandOff } from '../../Src/domain/hand/HandFlowCoordinator';
import { buildTerminalSettlement, type FinancialSettlementPlan } from '../../Src/domain/hand/TerminalSettlement';
import type { HoleCards } from '../../Src/domain/hand/HandTypes';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import * as settlement from '../../Src/domain/settlement';
import type { SettlementPlayerStatus, SettlementResult } from '../../Src/domain/settlement';

const suits: Readonly<Record<string, Suit>> = { c: 'clubs', d: 'diamonds', h: 'hearts', s: 'spades' };

function card(face: string): Card {
  return new Card(('23456789TJQKA'.indexOf(face[0]) + 2) as Rank, suits[face[1]]);
}

function cards(faces: string): Card[] {
  return faces.split(' ').map(card);
}

type PlayerVector = readonly [playerId: string, contribution: number, status: SettlementPlayerStatus, hole?: string];

function showdown(roster: readonly PlayerVector[], board: string, button = roster[0][0]): TerminalHandOff {
  const positionSnapshot = createPositionSnapshot(SeatMap.create(roster.map(([playerId], index) => ({
    playerId, kind: index === 0 ? 'human' : 'ai',
  }))), button);
  const players = roster.map(([playerId, handContribution_u, status]) => ({
    playerId, handContribution_u, status, streetContribution_u: 0, remainingStack_u: status === 'all-in' ? 0 : 1,
  }));
  const potStructure = settlement.calculatePotStructure({ positionSnapshot, players });
  const eligible = new Set(potStructure.pots.flatMap(({ eligiblePlayerIds }) => eligiblePlayerIds));
  const revealedPlayerIds = positionSnapshot.clockwisePlayerIds.filter((id) => eligible.has(id));
  const revealedHoleCards = revealedPlayerIds.map((playerId) => {
    const hole = cards(roster.find(([id]) => id === playerId)![3]!);
    return { playerId, cards: [hole[0], hole[1]] as HoleCards };
  });
  const version = { sessionKey: 'session', handId: 'hand', handRevision: 4, bettingRevision: 21, ruleRevision: 'D01-V1.0' };
  return {
    handoffId: 'session:terminal:28', version, cursor: { sessionKey: 'session', seq: 28 }, kind: 'ShowdownReady',
    hand: { handId: 'hand', revision: 4, street: 'river', positionSnapshot,
      participantIds: positionSnapshot.clockwisePlayerIds, communityCards: cards(board), revealedPlayerIds, revealedHoleCards },
    betting: { street: 'river', roundStatus: 'complete', currentActorId: null, currentBetTo_u: 0,
      endReason: players.filter(({ status }) => status === 'active').length >= 2 ? 'actions-complete' : 'no-further-betting-possible',
      players },
    potStructure,
  };
}

function requirePlan(handoff: TerminalHandOff): FinancialSettlementPlan {
  const result = buildTerminalSettlement('challenge', handoff);
  if (!result.ok) throw new Error(result.code);
  return result.plan;
}

const threeWayTie = () => showdown([
  ['A', 4, 'active', 'As 3s'], ['B', 4, 'active', 'Ah 4h'], ['C', 4, 'active', 'Ad 5d'],
], 'Ac Kd 9h 6s 2c');

describe('S2-06C pure terminal financial projection', () => {
  it('pays the three pools to distinct winners and keeps the unmatched layer separate', () => {
    const handoff = showdown([
      ['A', 80, 'active', 'Ah Ad'], ['B', 200, 'active', 'Kh Kd'], ['C', 500, 'active', 'Qh Qd'],
      ['D', 800, 'active', '8c 7c'],
    ], 'As Kc 9h 5s 2d');
    const plan = requirePlan(handoff);
    expect(plan.pots).toEqual([
      { potIndex: 0, amount_u: 320, eligiblePlayerIds: ['A', 'D', 'B', 'C'], winnerIds: ['A'], payouts: [{ playerId: 'A', amount_u: 320 }] },
      { potIndex: 1, amount_u: 360, eligiblePlayerIds: ['D', 'B', 'C'], winnerIds: ['B'], payouts: [{ playerId: 'B', amount_u: 360 }] },
      { potIndex: 2, amount_u: 600, eligiblePlayerIds: ['D', 'C'], winnerIds: ['C'], payouts: [{ playerId: 'C', amount_u: 600 }] },
    ]);
    expect(plan.refunds).toEqual([{ playerId: 'D', amount_u: 300, fromThreshold_u: 500, throughThreshold_u: 800 }]);
    expect(plan.totals).toEqual({ totalContributions_u: 1580, totalRefunds_u: 300, totalPots_u: 1280, totalPayouts_u: 1280 });
  });

  it('allocates two independent odd-chip remainders on a shared royal flush', () => {
    const roster = [
      ['C', 6, 'active', '6c 7d'], ['D', 6, 'active', '8c 9d'], ['B', 3, 'all-in', '4c 5d'],
      ['A', 3, 'all-in', '2c 3d'], ['E', 6, 'folded', '2h 3h'],
    ] as const;
    const handoff = showdown(roster, 'As Ks Qs Js Ts');
    expect(handoff.hand.positionSnapshot.clockwisePlayerIds).toEqual(['C', 'A', 'D', 'B', 'E']);
    const plan = requirePlan(handoff);
    expect(plan.pots.map(({ amount_u, payouts }) => [amount_u, Object.fromEntries(payouts.map((payout) =>
      [payout.playerId, payout.amount_u]))])).toEqual([[15, { C: 3, A: 4, D: 4, B: 4 }], [9, { C: 4, D: 5 }]]);
    expect(plan.refunds).toEqual([]);
    const reversed = { ...handoff, betting: { ...handoff.betting, players: [...handoff.betting.players].reverse() } };
    expect(requirePlan(reversed)).toEqual(plan);
    const rotated = requirePlan(showdown(roster, 'As Ks Qs Js Ts', 'A'));
    expect(rotated.pots.map(({ payouts }) => Object.fromEntries(payouts.map(({ playerId, amount_u }) =>
      [playerId, amount_u])))).toEqual([{ C: 4, A: 3, D: 4, B: 4 }, { C: 4, D: 5 }]);
  });

  it('ties on the same five best cards despite distinct kickers outside the best five', () => {
    const handoff = threeWayTie();
    const plan = requirePlan(handoff);
    expect(plan.pots).toHaveLength(1);
    expect(plan.pots[0].payouts).toEqual(['A', 'B', 'C'].map((playerId) => ({ playerId, amount_u: 4 })));
    expect(requirePlan(handoff).planId).toBe(plan.planId);
    expect(plan.source).toEqual({ ...handoff.version, challengeId: 'challenge', handoffId: handoff.handoffId,
      cursor: handoff.cursor, seatMapVersion: handoff.hand.positionSnapshot.seatMapVersion });
  });

  it('preserves folded contributions and pays only eligible players in each pool', () => {
    const plan = requirePlan(showdown([
      ['A', 100, 'all-in', 'Ah Ad'], ['B', 300, 'active', 'Kh Kd'], ['C', 300, 'folded'],
    ], 'As Kc 9h 5s 2d'));
    expect(plan.contributions).toContainEqual({ playerId: 'C', handContribution_u: 300 });
    expect(plan.pots.map(({ amount_u, eligiblePlayerIds, winnerIds }) => [amount_u, eligiblePlayerIds, winnerIds]))
      .toEqual([[300, ['A', 'B'], ['A']], [400, ['B'], ['B']]]);
    const refundOnly = requirePlan(showdown([
      ['A', 10, 'active', 'Ah Ad'], ['B', 10, 'active', 'Kh Kd'], ['C', 20, 'folded'],
    ], 'As Kc 9h 5s 2d'));
    expect(refundOnly.refunds).toEqual([{ playerId: 'C', amount_u: 10, fromThreshold_u: 10, throughThreshold_u: 20 }]);
    expect(refundOnly.pots[0]).toMatchObject({ eligiblePlayerIds: ['A', 'B'], winnerIds: ['A'] });
  });

  it('settles a fold without evaluating cards and retains independent refund and payout rows', () => {
    const handoff = showdown([['A', 2, 'active', 'Ah Ad'], ['B', 1, 'folded']], 'As Kc 9h 5s 2d');
    const evaluatorCalls = vi.spyOn(evaluator, 'evaluateHand');
    try {
      const plan = requirePlan({
        ...handoff, kind: 'UncontestedWin', winnerId: 'A',
        betting: { ...handoff.betting, street: 'preflop', endReason: 'won-by-fold' },
        hand: { ...handoff.hand, street: 'preflop', communityCards: [], revealedHoleCards: [], revealedPlayerIds: [] },
      });
      expect(plan.pots[0].payouts).toEqual([{ playerId: 'A', amount_u: 2 }]);
      expect(plan.refunds).toEqual([{ playerId: 'A', amount_u: 1, fromThreshold_u: 1, throughThreshold_u: 2 }]);
      expect(evaluatorCalls).not.toHaveBeenCalled();
    } finally {
      evaluatorCalls.mockRestore();
    }
  });

  it('exposes only the financial schema and freezes every reachable object', () => {
    const plan = requirePlan(showdown([
      ['A', 8, 'active', 'Ah Ad'], ['B', 4, 'active', 'Kh Kd'],
    ], 'As Kc 9h 5s 2d'));
    function assertFrozen(value: unknown) {
      if (value === null || typeof value !== 'object') return;
      expect(Object.isFrozen(value)).toBe(true);
      for (const child of Object.values(value)) assertFrozen(child);
    }
    assertFrozen(plan);
    expect(Object.keys(plan).sort()).toEqual(['audit', 'contributions', 'planId', 'pots', 'refunds', 'schemaVersion', 'source', 'totals']);
    expect(Object.keys(plan.pots[0]).sort()).toEqual(['amount_u', 'eligiblePlayerIds', 'payouts', 'potIndex', 'winnerIds']);
    expect(Object.keys(plan.contributions[0]).sort()).toEqual(['handContribution_u', 'playerId']);
    expect(Reflect.set(plan.source.cursor, 'seq', 99)).toBe(false);
    expect(Reflect.set(plan.pots[0].winnerIds, '0', 'B')).toBe(false);
    expect(Reflect.set(plan.pots[0].payouts[0], 'amount_u', 99)).toBe(false);
    expect(Reflect.set(plan.refunds[0], 'amount_u', 99)).toBe(false);
    expect(JSON.stringify(plan)).not.toMatch(/communityCards|revealed|bestFive|remainingStack|holeCards|deck/i);
  });

  it.each(['board', 'holes', 'board and holes'] as const)('rejects repeated cards within %s', (where) => {
    const handoff = threeWayTie();
    const [first, second, ...rest] = handoff.hand.revealedHoleCards;
    const hand = where === 'board'
      ? { ...handoff.hand, communityCards: [handoff.hand.communityCards[1], ...handoff.hand.communityCards.slice(1)] }
      : { ...handoff.hand, revealedHoleCards: [first, { ...second, cards: [second.cards[0],
        where === 'holes' ? first.cards[1] : handoff.hand.communityCards[0]] as HoleCards }, ...rest] };
    expect(buildTerminalSettlement('challenge', { ...handoff, hand })).toEqual({ ok: false, code: 'TERMINAL_INVALID_CARD' });
  });

  it.each([-1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER])('rejects invalid or overflowing contribution %s', (amount) => {
    const handoff = threeWayTie();
    const [player, ...otherPlayers] = handoff.betting.players;
    const players = [{ ...player, handContribution_u: amount }, ...otherPlayers];
    expect(buildTerminalSettlement('challenge', { ...handoff, betting: { ...handoff.betting, players } }))
      .toEqual({ ok: false, code: 'TERMINAL_CONSERVATION_FAILED' });
  });

  it('rejects a zero pool, an unknown participant, an empty positive pool, and inconsistent source amounts', () => {
    const handoff = threeWayTie();
    const [first, second, third] = handoff.betting.players;
    const buildWith = (players: typeof handoff.betting.players) => buildTerminalSettlement('challenge', {
      ...handoff, betting: { ...handoff.betting, players },
    });
    expect(buildWith(handoff.betting.players.map((player) => ({ ...player, handContribution_u: 0 }))))
      .toEqual({ ok: false, code: 'TERMINAL_CONSERVATION_FAILED' });
    expect(buildWith([{ ...first, playerId: 'outsider' }, second, third]))
      .toEqual({ ok: false, code: 'TERMINAL_INVALID_ELIGIBILITY' });
    const fourPlayers = showdown([
      ['A', 4, 'active', 'Ah Ad'], ['B', 4, 'active', 'Kh Kd'], ['C', 4, 'folded'], ['D', 4, 'folded'],
    ], 'As Kc 9h 5s 2d');
    const emptyPot = fourPlayers.betting.players.map((player) => player.status === 'folded'
      ? { ...player, handContribution_u: 10 }
      : player);
    expect(buildTerminalSettlement('challenge', { ...fourPlayers, betting: { ...fourPlayers.betting, players: emptyPot } }))
      .toEqual({ ok: false, code: 'TERMINAL_INVALID_ELIGIBILITY' });
    expect(buildTerminalSettlement('challenge', { ...handoff,
      potStructure: { ...handoff.potStructure, totalPots_u: 13 } }))
      .toEqual({ ok: false, code: 'TERMINAL_SOURCE_CONFLICT' });
  });

  it('rejects open rounds, missing or duplicated reveals, and contradictory hand, version or cursor identities', () => {
    const handoff = threeWayTie();
    const [first, second] = handoff.hand.revealedHoleCards;
    const expectCode = (candidate: TerminalHandOff, code: string) => {
      expect(buildTerminalSettlement('challenge', candidate)).toEqual({ ok: false, code });
    };
    expectCode({ ...handoff, betting: { ...handoff.betting, roundStatus: 'open' } }, 'TERMINAL_RULE_MISMATCH');
    expectCode({ ...handoff, hand: { ...handoff.hand, revealedHoleCards: [first, second] } }, 'TERMINAL_INVALID_ELIGIBILITY');
    expectCode({ ...handoff, hand: { ...handoff.hand, revealedHoleCards: [first, second, second] } }, 'TERMINAL_INVALID_ELIGIBILITY');
    expectCode({ ...handoff, version: { ...handoff.version, handId: 'other' } }, 'TERMINAL_SOURCE_CONFLICT');
    expectCode({ ...handoff, version: { ...handoff.version, handRevision: 0 } }, 'TERMINAL_SOURCE_CONFLICT');
    expectCode({ ...handoff, cursor: { ...handoff.cursor, seq: 27 } }, 'TERMINAL_SOURCE_CONFLICT');
  });

  it.each([0, 1])('rejects a claimed showdown with %i survivors', (survivors) => {
    const handoff = threeWayTie();
    const players = handoff.betting.players.map((player, index) =>
      index < survivors ? player : { ...player, status: 'folded' as const });
    expect(buildTerminalSettlement('challenge', { ...handoff, betting: { ...handoff.betting, players } }))
      .toEqual({ ok: false, code: 'TERMINAL_RULE_MISMATCH' });
  });

  it.each([
    ['a 1u payout shortfall', (result: SettlementResult) => ({ ...result.pots[0], payouts: result.pots[0].payouts.map(
      (payout, index) => index === 0 ? { ...payout, amount_u: payout.amount_u - 1 } : payout) })],
    ['an ineligible winner', (result: SettlementResult) => ({ ...result.pots[0], winnerIds: ['outsider'],
      payouts: [{ playerId: 'outsider', amount_u: result.pots[0].amount_u }] })],
    ['duplicate winners', (result: SettlementResult) => {
      const pot = result.pots[0];
      const winner = pot.winnerIds[0];
      return { ...pot, winnerIds: [winner, winner], payouts: [
        { playerId: winner, amount_u: 1 }, { playerId: winner, amount_u: pot.amount_u - 1 },
      ] };
    }],
  ] as const)('rejects %s injected into the S2-05 result even with an intact audit and source pot', (_, corruptPot) => {
    const calculate = settlement.calculateSettlement;
    const calculated = vi.spyOn(settlement, 'calculateSettlement').mockImplementationOnce((input) => {
      const result = calculate(input);
      return { ...result, pots: [corruptPot(result)] };
    });
    try {
      expect(buildTerminalSettlement('challenge', threeWayTie()))
        .toEqual({ ok: false, code: 'TERMINAL_CONSERVATION_FAILED' });
      expect(calculated).toHaveBeenCalledOnce();
    } finally {
      calculated.mockRestore();
    }
  });
});
