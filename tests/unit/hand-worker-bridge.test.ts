import { describe, expect, it } from 'vitest';
import { Card } from '../../Src/domain/cards';
import type { LegalEnvelope } from '../../Src/domain/betting';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import type { HandEvent, PlayerHandView } from '../../Src/domain/hand/HandTypes';
import {
  createWorkerDecisionRequest,
  parseWorkerActionReply,
  type WorkerBettingProjection,
} from '../../Src/domain/hand/HandWorkerBridge';

const handId = 'worker-bridge-hand';
const seatMap = SeatMap.create([
  { playerId: 'human', kind: 'human' },
  { playerId: 'ai-1', kind: 'ai' },
  { playerId: 'ai-2', kind: 'ai' },
]);
const positionSnapshot = createPositionSnapshot(seatMap, 'human');
const ownCards = Object.freeze([new Card(14, 'spades'), new Card(13, 'spades')]) as PlayerHandView['ownHoleCards'];
const publicCards = Object.freeze([new Card(2, 'clubs'), new Card(3, 'clubs'), new Card(4, 'clubs')]);
const flopEvent: HandEvent = {
  type: 'StreetDealt', street: 'flop', cards: publicCards, handId, id: 'public-event-2', seq: 2,
  batchId: 'private-batch-id', offset: 0, mode: 'DealNextStreet', handRevision: 2, bettingRevision: 2,
};
const history: readonly HandEvent[] = [{
  ...flopEvent, type: 'ActionCommitted', id: 'public-event-1', seq: 1, mode: 'Action',
  action: { actorId: 'human', actionId: 'internal-command-id', actionType: 'call', paid_u: 1,
    resultingContribution_u: 2, resultingPlayerStatus: 'active', revision: 1,
    roundStatus: 'open', endReason: null },
}, flopEvent];
const view: PlayerHandView = Object.freeze({
  handId,
  revision: 1,
  street: 'flop',
  positionSnapshot,
  participantIds: Object.freeze(['human', 'ai-1', 'ai-2']),
  communityCards: publicCards,
  revealedPlayerIds: Object.freeze([]),
  revealedHoleCards: Object.freeze([]),
  viewerId: 'ai-1',
  ownHoleCards: ownCards,
});
const legal: LegalEnvelope = Object.freeze({
  actorId: 'ai-1',
  street: 'flop',
  ruleRevision: 'D01-V1.0',
  stateRevision: 4,
  decisionToken: 'private-decision-token',
  playerContribution_u: 0,
  currentBetTo_u: 0,
  remainingStack_u: 200,
  callGap_u: 0,
  maxTargetTo_u: 200,
  effectiveCallTarget_u: 0,
  minimumFullBetTo_u: 2,
  minimumFullRaiseTo_u: null,
  hasRaiseRights: true,
  foldAvailable: true,
  checkAvailable: true,
  callAvailable: false,
  betAvailable: true,
  raiseAvailable: false,
  callPayment_u: 0,
  betTargetRange: Object.freeze({ minTo_u: 2, maxTo_u: 200 }),
  raiseTargetRange: null,
  shortAllInBetTo_u: null,
  shortAllInRaiseTo_u: null,
  bettingRoundComplete: false,
});
const betting: WorkerBettingProjection = Object.freeze({
  street: 'flop',
  currentBetTo_u: 0,
  currentActorId: 'ai-1',
  players: Object.freeze([
    Object.freeze({ playerId: 'human', status: 'active', remainingStack_u: 200,
      streetContribution_u: 0, handContribution_u: 2 }),
    Object.freeze({ playerId: 'ai-1', status: 'active', remainingStack_u: 200,
      streetContribution_u: 0, handContribution_u: 2 }),
    Object.freeze({ playerId: 'ai-2', status: 'all-in', remainingStack_u: 0,
      streetContribution_u: 0, handContribution_u: 2 }),
  ]),
});

describe('authority-free Worker bridge', () => {
  it('projects only public table facts, the routed player hand, and legal action options', () => {
    const request = createWorkerDecisionRequest('request-1', view, legal, betting, history);
    const serialized = JSON.stringify(request);

    expect(request.hand.viewerId).toBe('ai-1');
    expect(request.hand.ownHoleCards).toEqual(structuredClone(ownCards));
    expect(request.betting.players).toHaveLength(3);
    expect(request.legal).toMatchObject({ checkAvailable: true, betTargetRange: { minTo_u: 2, maxTo_u: 200 } });
    for (const property of ['decisionToken', 'ruleRevision', 'stateRevision', 'sessionKey', 'executionEpoch',
      'permit', 'endpointGrant', 'publicAccess', 'flow', 'factory', 'owner', 'deck', 'burnCards', 'randomSource']) {
      expect(serialized).not.toContain(`"${property}"`);
    }
    for (const otherId of ['human', 'ai-2']) {
      for (const card of [new Card(10, 'hearts'), new Card(9, 'hearts')]) {
        expect(serialized).not.toContain(JSON.stringify(card));
      }
      expect(request.hand.revealedPlayerIds).not.toContain(otherId);
    }
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.hand)).toBe(true);
    expect(Object.isFrozen(request.betting.players[0])).toBe(true);
    expect(Object.isFrozen(request.legal.betTargetRange)).toBe(true);
    expect(() => createWorkerDecisionRequest('request-2', { ...view, viewerId: 'ai-2' }, legal, betting, history))
      .toThrow('Worker decision inputs do not identify the routed player.');
  });

  it('projects structural card and position data before crossing the Worker boundary', () => {
    const revealedCards = [new Card(11, 'hearts'), new Card(12, 'diamonds')] as const;
    const viewWithReveals = {
      ...view,
      revealedPlayerIds: ['human'],
      revealedHoleCards: [{ playerId: 'human', cards: revealedCards }],
    };
    const request = createWorkerDecisionRequest('request-2', viewWithReveals, legal, betting, history);
    const { positionSnapshot: position, revealedHoleCards } = request.hand;

    expect(request).toStrictEqual(structuredClone(request));
    expect(request.hand).toStrictEqual(structuredClone(viewWithReveals));
    expect(Object.getPrototypeOf(position)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(position.assignments[0])).toBe(Object.prototype);
    expect(Object.isFrozen(position.assignments[0].positions)).toBe(true);
    expect(Object.isFrozen(position.clockwisePlayerIds)).toBe(true);
    for (const card of [...request.hand.ownHoleCards, ...request.hand.communityCards, ...revealedHoleCards[0].cards]) {
      expect(Object.getPrototypeOf(card)).toBe(Object.prototype);
      expect(Object.keys(card).sort()).toEqual(['id', 'rank', 'suit']);
      expect(Object.isFrozen(card)).toBe(true);
    }
  });

  it('D5-ENT-06 projects only public action and street fields in order from the current hand', () => {
    const events: readonly HandEvent[] = [
      { ...flopEvent, type: 'HoleCardsDealt', dealOrder: ['human', 'ai-1', 'ai-2'] },
      ...history,
      { ...flopEvent, type: 'HoleCardsRevealed', reveals: [{ playerId: 'ai-2', cards: ownCards }] },
    ];
    const request = createWorkerDecisionRequest('history', view, legal, betting, events);
    expect(request.history).toStrictEqual([
      { type: 'ActionCommitted', street: 'preflop', actorId: 'human', actionType: 'call',
        paid_u: 1, resultingContribution_u: 2, resultingPlayerStatus: 'active' },
      { type: 'StreetDealt', street: 'flop' },
    ]);
    expect(Object.isFrozen(request.history) && request.history.every(Object.isFrozen)).toBe(true);
    expect(() => createWorkerDecisionRequest('history', view, legal, betting, []))
      .toThrow('current street');
    expect(() => createWorkerDecisionRequest('history', view, legal, betting, [{ ...flopEvent, handId: 'another' }]))
      .toThrow('different hand');
  });

  it('accepts a matching identity-free action selection, including All-in intent', () => {
    expect(parseWorkerActionReply('request-3', {
      requestId: 'request-3', selection: { actionType: 'bet', targetTo_u: 25 },
    })).toEqual({ ok: true, value: {
      requestId: 'request-3', selection: { actionType: 'bet', targetTo_u: 25 },
    } });
    expect(parseWorkerActionReply('request-3', {
      requestId: 'request-3', selection: { actionType: 'all-in' },
    })).toEqual({ ok: true, value: { requestId: 'request-3', selection: { actionType: 'all-in' } } });
  });

  it.each([
    { requestId: 'request-3', selection: { actionType: 'call' }, actorId: 'ai-2' },
    { requestId: 'request-3', selection: { actionType: 'call', playerId: 'ai-2' } },
    { requestId: 'request-3', selection: { actionType: 'call', viewerId: 'ai-2' } },
    { requestId: 'request-3', selection: { actionType: 'call', seatId: 'seat-5' } },
    { requestId: 'other-request', selection: { actionType: 'call' } },
    { requestId: 'request-3', selection: { actionType: 'call', targetTo_u: 10 } },
    { requestId: 'request-3', selection: { actionType: 'raise', targetTo_u: '10' } },
    { requestId: 'request-3', selection: { actionType: 'raise', targetTo_u: 10, actorId: 'ai-2' } },
    { requestId: 'request-3', selection: { actionType: 'raise', targetTo_u: 10 }, sessionKey: 'forged' },
  ])('rejects malformed or identity-bearing Worker replies %#', (input) => {
    expect(parseWorkerActionReply('request-3', input)).toEqual({
      ok: false,
      code: 'INVALID_WORKER_REPLY',
    });
  });
});
