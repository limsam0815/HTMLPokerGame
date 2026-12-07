import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeD0Decision, d0Offset, publicScaleForActor, selectD0Action, type D0SeatModel,
} from '../../Src/domain/ai/d0-policy';
import { INVALID_D0_CARD_MODEL } from '../../Src/domain/ai/d0-card-contract';
import * as ordinary from '../../Src/domain/ai/ordinary-nlhe-decision';
import { createBettingRound, legalEnvelopeFor, type BettingStreet } from '../../Src/domain/betting';
import { Card, isValidRank, type Suit } from '../../Src/domain/cards/Card';
import type { WorkerDecisionRequest } from '../../Src/domain/hand/HandWorkerBridge';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const params = JSON.parse(readFileSync('Docs/2.正式开发直接看的策划资料/04_AI与难度正式参数/数据/24种人格智商正式参数_V1.0.json', 'utf8'));
const ai = 'D00_N1_AI01';
const seat: D0SeatModel = { playerId: ai, seatId: 'P4', bigBlind_u: 2,
  profile: params.profiles.find((p: { key: string }) => p.key === '娱乐×菜鸟'), ability: params.abilities['菜鸟'] };
const seats = [{ playerId: 'human', kind: 'human' }, { playerId: ai, kind: 'ai', rosterSlot: 1 }] as const;
const seatMap = SeatMap.create(seats);
const suits: Record<string, Suit> = { c: 'clubs', d: 'diamonds', h: 'hearts', s: 'spades' };
function cards(description: string): Card[] {
  return description ? description.split(' ').map(([r, s]) => {
    const rank = '23456789TJQKA'.indexOf(r) + 2;
    if (!isValidRank(rank)) throw new Error('Unknown test rank');
    return new Card(rank, suits[s]);
  }) : [];
}

function request({ own = 'As Ah', board = '', street = 'preflop' as BettingStreet, prior = 0,
  s = 1, t = 2, stack = 199, otherStack = 198, button = ai } = {}): WorkerDecisionRequest {
  const positionSnapshot = createPositionSnapshot(seatMap, button);
  const betting = createBettingRound({ handId: 'w02', street, ruleRevision: 'w02-test', bigBlind_u: 2,
    positionSnapshot, currentBetTo_u: Math.max(s, t), players: [
      { playerId: ai, streetContribution_u: s, handContribution_u: prior + s, remainingStack_u: stack },
      { playerId: 'human', streetContribution_u: t, handContribution_u: prior + t, remainingStack_u: otherStack },
    ] });
  // Includes positions where the opponent has just checked, giving this seat the turn.
  const turn = { ...betting, currentActorId: ai };
  const legal = legalEnvelopeFor(turn, ai);
  if (!legal) throw new Error('Bad test envelope');
  const view = { requestId: 'decision-1', hand: { handId: 'w02', revision: 1, viewerId: ai, street,
    positionSnapshot, participantIds: positionSnapshot.clockwisePlayerIds, revealedPlayerIds: [], revealedHoleCards: [],
    ownHoleCards: cards(own) as [Card, Card], communityCards: cards(board) }, betting: turn, legal, history: [] };
  return view;
}

function estimate(r: WorkerDecisionRequest) {
  const d = analyzeD0Decision(seat, r);
  if (d.kind !== 'prior-only-heuristic') throw new Error('Expected a valid heuristic estimate');
  return d;
}

describe('W02 D0 zero-sample model, raw EV guard and guarded style', () => {
  it('uses matched eligible D01 layers and the big blind floor, excluding unmatched tops and ineligible sides', () => {
    const extra = 'second-AI';
    const positionSnapshot = createPositionSnapshot(SeatMap.create([...seats, { playerId: extra, kind: 'ai', rosterSlot: 2 }]), ai);
    const players = [ai, 'human', extra].map((playerId, i) => ({ playerId, status: 'active' as const, handContribution_u: 5 * (i + 1) }));
    const input = { players, positionSnapshot };
    expect(publicScaleForActor(input, ai, 2)).toBe(15);
    expect(publicScaleForActor(input, 'human', 2)).toBe(25);
    expect(publicScaleForActor({ ...input, players: players.map((p) => ({ ...p, handContribution_u: 0 })) }, ai, 2)).toBe(2);
    expect(publicScaleForActor({ ...input, players: players.map((p) => p.playerId === extra ? { ...p, status: 'folded' } : p) }, ai, 2)).toBe(15);
    for (const invalid of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER]) {
      expect(() => publicScaleForActor({ ...input, players: [{ ...players[0], handContribution_u: invalid }, ...players.slice(1)] },
        ai, 2)).toThrow();
    }
    expect(() => publicScaleForActor(input, ai, 0)).toThrow();
    expect(() => publicScaleForActor(input, 'missing', 2)).toThrow();
  });

  it('reproduces the AA blind vector, uses one common pre-action scale and samples only the two surviving actions', () => {
    const r = request();
    const d = estimate(r);
    expect(d.publicScale_u).toBe(2);
    expect(d.equity).toBe(.70);
    expect(d.foldPrior).toBe(.25);
    expect(d.raw.map(({ action }) => action.selection)).toEqual([{ actionType: 'fold' }, { actionType: 'call' },
      { actionType: 'raise', targetTo_u: 4 }]);
    [0, 1.8, 2.7].forEach((q, i) => expect(d.raw[i].rawEv_u).toBeCloseTo(q, 12));
    expect(d.guarded.lossCap_u).toBe(2.4);
    expect(d.guarded.normalization_u).toBeCloseTo(2.7);
    expect(d.guarded.retained).toHaveLength(2);
    const [call, raise] = d.guarded.retained;
    expect(call.normalizedEv).toBeCloseTo(-1 / 3);
    expect(d.preference(call.action)).toBeCloseTo(.1 * (3 - 1 / 199) + .1);
    expect(d.preference(raise.action)).toBeCloseTo(-.1 * 3 / 199);
    for (const [q, expected] of [[.25, 'call'], [.540, 'call'], [.541, 'raise'], [.75, 'raise']] as const) {
      const random = { nextInt: vi.fn((max: number) => Math.floor(max * q)) };
      expect(selectD0Action(seat, r, random).actionType).toBe(expected);
      expect(random.nextInt.mock.calls).toEqual([[2 ** 32]]);
    }
  });

  it.each([[4, true], [4.01, true], [3.99, false]])('applies the raw loss boundary before any style score (%d)', (edge, keep) => {
    const r = request({ s: 5, t: 5 });
    const { publicScale_u } = estimate(r);
    expect(publicScale_u).toBe(10);
    const g = ordinary.guardRawEvCandidates([12, edge, 0].map((rawEv_u, action) => ({ action, rawEv_u })),
      { publicScale_u, bigBlind_u: 2, delta: 1.2, rho_bb: 4 });
    expect(g.lossCap_u).toBe(8);
    expect(g.normalization_u).toBe(12);
    expect(g.retained.map((row) => row.action)).toEqual(keep ? [0, 1] : [0]);
  });

  it.each([['Tc Ts', .70], ['9c 9s', .60], ['Ac Tc', .60], ['Ac Kd', .55], ['Kc Jc', .55], ['Ac 9c', .40]])(
    'looks up the approved preflop bucket for %s', (own, equity) => {
      expect(estimate(request({ own })).equity).toBe(equity);
    });

  it.each([
    ['Ac Jc', '2d 8d 4h', .25], ['As 7d', 'Ah 9c 2d', .45], ['As 9d', 'Ah 9c 2d', .64],
    ['As Ad', 'Ah 9c 2d', .75], ['3s 4d', 'Ah 2c 5d', .84], ['As 8s', 'Ts 3s 5s', .89],
    ['As Ad', 'Ah 9c 9d', .94], ['As Ad', 'Ah Ac 9d', .98], ['3s 4s', 'As 2s 5s', .99],
  ])('uses only known cards to classify %s on %s', (own, board, equity) => {
    expect(estimate(request({ street: 'flop', own, board, s: 0, t: 0, prior: 4 })).equity).toBe(equity);
  });

  it('prices a free check and minimum bet, accounts for position and ties on a public royal flush', () => {
    const situation = { street: 'flop' as const, own: 'As 7d', board: 'Ah 9c 2d', s: 0, t: 0, prior: 4 };
    const d = estimate(request(situation));
    expect(d.publicScale_u).toBe(8);
    expect(d.raw.map(({ action }) => action.selection)).toEqual([{ actionType: 'check' }, { actionType: 'bet', targetTo_u: 2 }]);
    expect(d.raw[0].rawEv_u).toBeCloseTo(3.6);
    expect(d.raw[1].rawEv_u).toBeCloseTo(4.55);
    expect(d.preference(d.guarded.retained[0].action)).toBeCloseTo(.30);
    const otherPosition = estimate(request({ ...situation, button: 'human' }));
    expect(otherPosition.foldPrior).toBe(.20);
    expect(otherPosition.raw[1].rawEv_u).toBeCloseTo(4.32);
    expect(estimate(request({ ...situation, street: 'river', board: 'Ah Kh Qh Jh Th' })).equity).toBe(.50);
  });

  it('keeps exact short all-in sizes and caps a short call at the actual payable amount', () => {
    const shortCall = estimate(request({ own: 'As 7d', board: 'Ah 9c 2d', street: 'flop', prior: 10, s: 0, t: 20, stack: 4 }));
    expect(shortCall.raw.map(({ action }) => action.selection.actionType)).toEqual(['fold', 'call']);
    const call = shortCall.raw[1];
    expect(call.action).toMatchObject({ payment_u: 4, matched_u: 28 });
    expect(call.rawEv_u).toBeCloseTo(8.6);
    expect(shortCall.preference(call.action)).toBeCloseTo(.3);
    const shortRaise = estimate(request({ stack: 2 }));
    expect(shortRaise.raw[2].action.selection).toEqual({ actionType: 'raise', targetTo_u: 3 });
    const shortBet = estimate(request({ street: 'flop', board: 'Ac 3h 7d', s: 0, t: 0, prior: 2, stack: 1 }));
    expect(shortBet.raw[1].action.selection).toEqual({ actionType: 'bet', targetTo_u: 1 });
    expect(estimate(request({ otherStack: 0 })).raw.map(({ action }) => action.selection.actionType)).toEqual(['fold', 'call']);
  });

  it.each([[6, .1], [5, .1], [4, 0]])('uses inclusive four-times-price gating with own commitment %i', (s, bonus) => {
    const d = estimate(request({ s, t: 10, stack: 100 }));
    const call = d.guarded.retained.find(({ action }) => action.selection.actionType === 'call')!;
    expect(call.action.matched_u).toBe(20);
    expect(d.preference(call.action)).toBeCloseTo(.1 * (3 - (10 - s) / 100) + bonus);
  });

  it('clips each component and final coordinate independently, retaining the original action-to-action span', () => {
    expect(d0Offset(1, 1, 1, seat.profile)).toBeCloseTo(.72);
    expect(d0Offset(-1, -1, -1, seat.profile)).toBeCloseTo(-.72);
    expect(() => d0Offset(NaN, 0, 0, seat.profile)).toThrow();
  });

  it('projects the seven unit basis vectors onto each action with the official coordinate order', () => {
    const board = '2c 5d 7h Qc 9s';
    const paid = request({ street: 'river', own: 'As Ad', board, stack: 10 });
    const free = request({ street: 'river', own: 'As Ad', board, s: 0, t: 0, stack: 10 });
    const expected = {
      fold: [0, 0, 0, 0, 0, 0, 0], call: [1, 0, 0, 1, 0, 0, .1], raise: [1, 1, .3, 0, 0, 1, .3],
      check: [1, 0, 0, 0, 1, 0, 0], bet: [1, 1, .2, 0, 0, 1, .2],
    };
    for (let index = 0; index < 7; index++) {
      // Unit vectors isolate the mathematical coordinates. Production uses the signed official roster vector.
      const vector = expected.check.map((_, j) => Number(j === index));
      for (const r of [paid, free]) {
        const model = analyzeD0Decision({ ...seat, profile: { ...seat.profile, vector } }, r);
        if (model.kind !== 'prior-only-heuristic') throw new Error('Unexpected model fallback');
        expect(model.guarded.retained.length).toBe(model.raw.length);
        for (const { action } of model.guarded.retained) {
          const tag = action.selection.actionType;
          const cheapBonus = tag === 'call' || tag === 'check' ? .1 : 0;
          expect(model.preference(action)).toBeCloseTo(.1 * expected[tag][index] + cheapBonus);
        }
      }
    }
    const preflop = request({ own: '2s 7d' });
    const riverOnly = analyzeD0Decision({ ...seat, profile: { ...seat.profile, vector: [0, 0, 0, 0, 0, 1, 0] } }, preflop);
    if (riverOnly.kind !== 'prior-only-heuristic') throw new Error('Unexpected model fallback');
    const raise = riverOnly.guarded.retained.find(({ action }) => action.selection.actionType === 'raise')!;
    expect(riverOnly.preference(raise.action)).toBe(0);
  });

  it('never draws a world, board or strategy sample after a failed guard', () => {
    const random = { nextInt: vi.fn(() => { throw new Error('Unexpected sample'); }) };
    expect(() => selectD0Action({ ...seat, ability: { ...seat.ability, delta: NaN } }, request(), random))
      .toThrow('Invalid raw EV');
    expect(random.nextInt).not.toHaveBeenCalled();
  });

  it('can decide without constructing a sampled world or estimating a mean over worlds', () => {
    const unexpected = () => { throw new Error('A zero-sample ability invoked a world estimator'); };
    const draw = vi.spyOn(ordinary, 'sampleJointWorld').mockImplementation(unexpected);
    const mean = vi.spyOn(ordinary, 'meanWorldReturns').mockImplementation(unexpected);
    try {
      const quantile = { nextInt: vi.fn(() => 0) };
      expect(selectD0Action(seat, request(), quantile)).toEqual({ actionType: 'call' });
      expect(quantile.nextInt).toHaveBeenCalledTimes(1);
      expect(draw).not.toHaveBeenCalled();
      expect(mean).not.toHaveBeenCalled();
    } finally {
      draw.mockRestore();
      mean.mockRestore();
    }
  });

  it.each([
    { problem: 'missing own card on a paid turn', ownHoleCards: cards('Ad') },
    { problem: 'duplicated own card', ownHoleCards: cards('Ad Ad') },
    { problem: 'own and community card overlap', ownHoleCards: cards('2d Qs') },
    { problem: 'duplicated community card', communityCards: cards('2d 2d 6c') },
    { problem: 'invalid rank', ownHoleCards: [cards('Ad')[0], { rank: 15, suit: 'clubs', id: '15:clubs' }] },
    { problem: 'invalid suit', communityCards: [...cards('2d 3s'), { rank: 4, suit: 'blue', id: '4:blue' }] },
    { problem: 'conflicting face id', ownHoleCards: [cards('Ac')[0], { rank: 13, suit: 'clubs', id: '14:clubs' }] },
    { problem: 'missing id', communityCards: [...cards('2d 3s'), { rank: 4, suit: 'clubs' }] },
    { problem: 'unknown card field', ownHoleCards: [cards('Ad')[0], { ...cards('Ac')[0], extra: true }] },
    { problem: 'null card', ownHoleCards: [cards('Ad')[0], null] },
    { problem: 'non-array hand', ownHoleCards: 'Ad Ac' },
    { problem: 'absent board', communityCards: undefined },
    { problem: 'sparse hand', ownHoleCards: new Array(2) },
    { problem: 'sparse board', communityCards: new Array(3) },
    { problem: 'short flop', communityCards: cards('2d 3s') },
    { problem: 'extra turn card on flop', communityCards: cards('2d 3s 6c 9d') },
  ])('rejects $problem without a selection or a strategy draw', ({ problem, ...cardFields }) => {
    const nextInt = vi.fn(() => { throw new Error('Unexpected strategy draw'); });
    for (const s of [0, 2]) { // One turn faces a bet, the other allows a free check.
      const r = request({ street: 'flop', board: '2d 3s 6c', s, t: 2 });
      const corrupted = { ...r, hand: { ...r.hand, ...cardFields } } as unknown as WorkerDecisionRequest;
      expect(() => analyzeD0Decision(seat, corrupted)).toThrow(new RangeError(INVALID_D0_CARD_MODEL));
      expect(() => selectD0Action(seat, corrupted, { nextInt })).toThrow(new RangeError(INVALID_D0_CARD_MODEL));
    }
    expect(nextInt).not.toHaveBeenCalled();
  });

  it('rejects invalid actor, pot or legal envelope before sampling', () => {
    const random = { nextInt: vi.fn(() => { throw new Error('Unexpected sample'); }) };
    const r = request();
    const [a, b] = r.betting.players;
    for (const corrupt of [
      { ...r, hand: { ...r.hand, viewerId: 'human' } },
      { ...r, hand: { ...r.hand, positionSnapshot: { ...r.hand.positionSnapshot, buttonSeatId: 'P8' as const } } },
      { ...r, hand: { ...r.hand, positionSnapshot: { ...r.hand.positionSnapshot, assignments:
        r.hand.positionSnapshot.assignments.map((p) => ({ ...p, positions: ['BB' as const] })) } } },
      { ...r, betting: { ...r.betting, players: [a, b, { ...a, playerId: 'third' }] } },
      { ...r, betting: { ...r.betting, players: [{ ...a, handContribution_u: undefined! }, b] } },
      { ...r, betting: { ...r.betting, players: [{ ...a, handContribution_u: 17 }, b] } },
      { ...r, betting: { ...r.betting, players: [{ ...a, remainingStack_u: -1 }, b] } },
      { ...r, legal: { ...r.legal, raiseTargetRange: { minTo_u: 2, maxTo_u: 200 } } },
      { ...r, legal: { ...r.legal, callPayment_u: 2 } },
      { ...r, legal: { ...r.legal, callAvailable: false } },
    ]) expect(() => selectD0Action(seat, corrupt, random)).toThrow();
    expect(random.nextInt).not.toHaveBeenCalled();
  });
});
