import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BettingActionType } from '../../Src/domain/betting';
import { Deck, type Card, type RandomSource } from '../../Src/domain/cards';
import * as core from '../../Src/domain/hand/HandState';
import {
  createHandSessionFactory, seatActionId, streetCommandId,
  type ActionFundingCheck, type ActionProposal, type CommandResult, type FundingAdapter, type OpeningFacts,
  type StreetCommandKind,
} from '../../Src/domain/hand/HandSession';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import * as settlement from '../../Src/domain/settlement';

const identityRandom: RandomSource = { nextInt: (maxExclusive) => maxExclusive - 1 };
const humanButtonDealOrder = [
  [2, ['ai-1', 'human']],
  [3, ['ai-1', 'ai-2', 'human']],
  [4, ['ai-3', 'ai-1', 'ai-2', 'human']],
  [5, ['ai-3', 'ai-1', 'ai-2', 'ai-4', 'human']],
  [6, ['ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-4', 'human']],
  [7, ['ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'human']],
  [8, ['ai-7', 'ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'human']],
  [9, ['ai-7', 'ai-3', 'ai-5', 'ai-1', 'ai-2', 'ai-6', 'ai-4', 'ai-8', 'human']],
] as const;

function startInput(count = 3, button = 'human', randomSource = identityRandom) {
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: count - 1 }, (_, index) => ({ playerId: `ai-${index + 1}`, kind: 'ai' as const })),
  ]);
  return { handId: `hand-${count}-${button}`, seatMap, positionSnapshot: createPositionSnapshot(seatMap, button), randomSource };
}

function requireSuccess<T extends { readonly ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function openFixture() {
  const { handId, seatMap, positionSnapshot: position } = startInput(2);
  const openingKey = 'unit-opening';
  const challengeId = 'unit-challenge';
  const opening = Object.freeze({});
  let facts: OpeningFacts;
  const proofs = new WeakMap<object, ActionFundingCheck>();
  const invalidFunding = { ok: false, code: 'INVALID_FUNDING_STATE' } as const;
  const funding: FundingAdapter = {
    readCommittedBlinds(grant, factoryScope) {
      return grant === opening && facts.factoryScope === factoryScope ? { ok: true, value: facts } : invalidFunding;
    },
    prepareActionCheck(input) {
      const proof = Object.freeze({});
      proofs.set(proof, input);
      return { ok: true, value: proof };
    },
    verifyActionCheck(proof, input) {
      const base = input.bettingBase.players.find(({ playerId }) => playerId === input.actorId);
      const next = input.bettingNext.players.find(({ playerId }) => playerId === input.actorId);
      return proofs.get(proof) === input && base && next && base.remainingStack_u - next.remainingStack_u === input.paid_u
        ? { ok: true, value: true }
        : invalidFunding;
    },
  };
  const session = createHandSessionFactory({ randomSource: identityRandom, challengeId, ruleRevision: 'D01-V1.0', funding });
  facts = Object.freeze({
    factoryScope: session.factoryScope, challengeId, openingKey, handId, seatMap, position,
    playersAfterBlinds: Object.freeze([
      Object.freeze({ playerId: 'human', streetContribution_u: 1, remainingStack_u: 199 }),
      Object.freeze({ playerId: 'ai-1', streetContribution_u: 2, remainingStack_u: 198 }),
    ]),
    committedFundingVersion: 'test-funding-version',
  });
  const endpoints = seatMap.assignments.map(({ physicalSeatId: seatId, playerId, kind }) => {
    const endpoint = Object.freeze({});
    return {
      endpoint, seatId, playerId, kind,
      endpointGrant: session.registerSeatTarget({ openingKey, seatId, playerId, kind, endpoint }),
    };
  });
  const openingPermit = session.execution.issue({ kind: 'opening', openingKey }).permit;
  const { flow, publicAccess } = requireSuccess(session.factory.open(opening, endpoints, openingPermit)).facade;
  const inspect = () => requireSuccess(flow.inspect()).value;
  const scope = { kind: 'hand' as const, sessionKey: inspect().version.sessionKey, handId };
  const { permit, epoch } = session.execution.issue(scope);
  let sequence = 0;
  function portFor(playerId: string) {
    const endpoint = endpoints.find((seat) => seat.playerId === playerId)?.endpoint;
    const port = endpoint && session.resolveActiveSeatPort(endpoint);
    if (!port) throw new Error(`No active test seat for ${playerId}`);
    return port;
  }
  function act(actionType: BettingActionType, targetTo_u?: number) {
    const actorId = inspect().betting.currentActorId;
    if (actorId === null) throw new Error('Missing test actor.');
    const port = portFor(actorId);
    return port.applyAction(proposal(actionType, targetTo_u), permit);
  }
  function proposal(actionType: BettingActionType, targetTo_u?: number): ActionProposal {
    const actorId = inspect().betting.currentActorId;
    if (actorId === null) throw new Error('Missing test actor.');
    const { envelope } = requireSuccess(portFor(actorId).inspectDecision(permit));
    return {
      actionId: seatActionId(scope.sessionKey, actorId, String(++sequence)),
      expected: envelope.expected, executionEpoch: envelope.executionEpoch,
      decisionToken: envelope.decisionToken, actionType, targetTo_u,
    };
  }
  function streetCommand(kind: StreetCommandKind) {
    return {
      kind, commandId: streetCommandId(scope.sessionKey, String(++sequence)),
      expected: inspect().version, executionEpoch: epoch,
    };
  }
  const advance = (kind: StreetCommandKind) => flow.advance(streetCommand(kind), permit);
  return {
    inspect, flow, funding, session, scope, permit, epoch, publicAccess, portFor, proposal, act, streetCommand, advance,
    capture() {
      return {
        flow: inspect(),
        public: requireSuccess(publicAccess.read()).value,
        log: requireSuccess(publicAccess.readEvents(null)).value,
        personal: endpoints.map(({ playerId }) => requireSuccess(portFor(playerId).view.read()).value),
      };
    },
  };
}

type Fixture = ReturnType<typeof openFixture>;

const origins = ['preflop', 'flop', 'turn', 'river'] as const;
type Origin = typeof origins[number];

function finishNormalPreflop(hand: Fixture): void {
  requireSuccess(hand.act('call'));
  requireSuccess(hand.act('check'));
}

function completedAllIn(origin: Origin): Fixture {
  const hand = openFixture();
  if (origin === 'preflop') {
    requireSuccess(hand.act('raise', 200));
  } else {
    finishNormalPreflop(hand);
    for (const street of origins.slice(1, origins.indexOf(origin) + 1)) {
      requireSuccess(hand.advance('DealNextStreet'));
      expect(hand.inspect().hand.street).toBe(street);
      if (street !== origin) {
        requireSuccess(hand.act('check'));
        requireSuccess(hand.act('check'));
      }
    }
    requireSuccess(hand.act('bet', 198));
  }
  requireSuccess(hand.act('call'));
  expect(hand.inspect().betting.endReason).toBe('no-further-betting-possible');
  return hand;
}

function expectDomainUnchanged(hand: Fixture, before: ReturnType<Fixture['capture']>): void {
  const after = hand.capture();
  expect(after.flow.hand).toBe(before.flow.hand);
  expect({ ...after.flow, health: before.flow.health }).toEqual(before.flow);
  expect(after.public.hand).toBe(before.public.hand);
  expect(after.log).toEqual(before.log);
  expect(after.personal).toEqual(before.personal);
}

function expectDeepFrozen(value: unknown, seen = new Set<object>()): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);
  expect(Object.isFrozen(value)).toBe(true);
  expect(value).not.toBeInstanceOf(Map);
  expect(value).not.toBeInstanceOf(Set);
  for (const nested of Object.values(value)) expectDeepFrozen(nested, seen);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function interceptFrozenCandidate(afterPrepare: (write: Record<string, unknown>) => void) {
  const freeze = Object.freeze;
  const spy = vi.spyOn(Object, 'freeze').mockImplementation((value) => {
    const frozen = freeze(value);
    if (isRecord(frozen) && Object.hasOwn(frozen, 'base') && Object.hasOwn(frozen, 'root') &&
        Object.hasOwn(frozen, 'success') && Object.hasOwn(frozen, 'permit')) {
      spy.mockRestore();
      afterPrepare(frozen);
    }
    return frozen;
  });
  return spy;
}

afterEach(() => vi.restoreAllMocks());

describe('internal hand opening and street conversions', () => {
  it.each(humanButtonDealOrder)('deals two clockwise rounds at a %i-player table for each BTN', (count, order) => {
    const deck = Deck.standard().cards;
    for (const [buttonIndex, button] of order.entries()) {
      const input = startInput(count, button);
      const state = core.prepareOpeningHand(input);
      const dealOrder = [...order.slice(buttonIndex + 1), ...order.slice(0, buttonIndex + 1)];
      expect(state.view).toMatchObject({
        handId: input.handId, street: 'preflop', revision: 0, communityCards: [],
        participantIds: [button, ...dealOrder.slice(0, -1)],
      });
      expect(state.view.positionSnapshot).toBe(input.positionSnapshot);
      expect(state.dealOrder).toEqual(dealOrder);
      expect(input.positionSnapshot.positionForPlayer(dealOrder[0]).displayLabel).toBe(count === 2 ? 'BB' : 'SB');
      expect(input.positionSnapshot.positionForPlayer(button).displayLabel).toBe(count === 2 ? 'BTN/SB' : 'BTN');
      expect(state.deck.remainingCount).toBe(52 - count * 2);
      for (const [index, playerId] of dealOrder.entries()) {
        const player = core.readPlayerHand(state, playerId);
        expect(player).toMatchObject({ viewerId: playerId, ownHoleCards: [deck[index], deck[index + count]] });
        expect(player.positionSnapshot.positionForPlayer(playerId).physicalSeatId)
          .toBe(input.seatMap.assignmentForPlayer(playerId).physicalSeatId);
      }
    }
  });

  it('rejects an opening position from another roster or another participant count before shuffling', () => {
    const nextInt = vi.fn(identityRandom.nextInt);
    const input = startInput(3, 'human', { nextInt });
    const differentRoster = SeatMap.create([
      { playerId: 'human', kind: 'human' },
      { playerId: 'ai-1', kind: 'ai' },
      { playerId: 'other-ai', kind: 'ai' },
    ]);
    for (const positionSnapshot of [createPositionSnapshot(differentRoster, 'human'), startInput(2).positionSnapshot]) {
      expect(() => core.prepareOpeningHand({ ...input, positionSnapshot }))
        .toThrow(expect.objectContaining({ code: 'POSITION_MISMATCH' }));
    }
    expect(nextInt).not.toHaveBeenCalled();
  });

  it('C07 accounts for all 52 cards and hides each of the three burns at a nine-player table', () => {
    const ordered = Deck.standard().cards;
    const nextInt = vi.fn(identityRandom.nextInt);
    const opening = core.prepareOpeningHand(startInput(9, 'human', { nextInt }));
    let hand = opening;
    const streets = [['flop', 18, 3, 30], ['turn', 22, 4, 28], ['river', 24, 5, 26]] as const;
    for (const [index, [street, burnIndex, boardLength, remaining]] of streets.entries()) {
      const before = hand;
      const prepared = core.prepareStreetDeal(before, street);
      hand = core.finalizeHandCandidate(before, prepared.hand);
      expect(hand.view).toMatchObject({ street, revision: index + 1 });
      expect(hand.view.communityCards).toEqual([...before.view.communityCards, ...ordered.slice(burnIndex + 1, burnIndex + (street === 'flop' ? 4 : 2))]);
      expect(hand.view.communityCards).toHaveLength(boardLength);
      expect(hand.deck.remainingCount).toBe(remaining);
      expect(hand.burnedCards.at(-1)).toEqual(ordered[burnIndex]);
      expect(JSON.stringify([hand.view, core.readPlayerHand(hand, 'human')])).not.toContain(`"${ordered[burnIndex].id}"`);
    }
    expect(hand.holeCards).toBe(opening.holeCards);
    const all = [...hand.holeCards.flatMap(({ cards }) => cards), ...hand.burnedCards, ...hand.view.communityCards, ...hand.deck.cards];
    expect(all).toHaveLength(52);
    expect(new Set(all.map(({ id }) => id))).toEqual(new Set(ordered.map(({ id }) => id)));
    expect(nextInt.mock.calls.map(([limit]) => limit)).toEqual(Array.from({ length: 51 }, (_, index) => 52 - index));
    expect(opening.view).toMatchObject({ street: 'preflop', revision: 0, communityCards: [] });
  });

  it('C08 freezes the candidate graph and preserves its complete immutable base', () => {
    const base = core.prepareOpeningHand(startInput());
    const revealed = core.prepareHoleReveal(base, base.view.participantIds);
    const flop = core.prepareStreetDeal(revealed.hand, 'flop');
    const final = core.finalizeHandCandidate(base, flop.hand);
    for (const value of [base, revealed, flop, final]) expectDeepFrozen(value);
    expect(Reflect.set(flop.hand.view.communityCards, '0', base.holeCards[0].cards[0])).toBe(false);
    expect(Reflect.set(flop.hand.holeCards[0].cards, '0', flop.hand.view.communityCards[0])).toBe(false);
    expect(Reflect.set(flop.hand.deck.cards, 'length', 0)).toBe(false);
    expect(base.view).toMatchObject({ street: 'preflop', revision: 0, communityCards: [], revealedHoleCards: [] });
    expect(base.burnedCards).toEqual([]);
    expect(base.deck.remainingCount).toBe(46);
  });
});

describe('atomic hand commands', () => {
  it.each([
    ['preflop', ['flop', 'turn', 'river'], 8], ['flop', ['turn', 'river'], 4], ['turn', ['river'], 2],
  ] as const)('C01–C03 commits a %s runout as one ordered publication', (origin, remainingStreets, drawnCount) => {
    const hand = completedAllIn(origin);
    const before = hand.capture();
    const draw = vi.spyOn(Deck.prototype, 'draw');
    const result = requireSuccess(hand.advance('AutoRunout'));
    const after = hand.capture();
    const batch = requireSuccess(hand.publicAccess.readEvents(before.public.cursor)).value.events;
    expect(draw.mock.calls.reduce((total, [count]) => total + count, 0)).toBe(drawnCount);
    expect(after.flow.hand.street).toBe('river');
    expect(after.flow.hand.communityCards).toHaveLength(5);
    expect(after.flow.hand.communityCards.slice(0, before.flow.hand.communityCards.length)).toEqual(before.flow.hand.communityCards);
    expect(after.flow.betting).toEqual(before.flow.betting);
    expect(after.flow.version).toEqual({ ...before.flow.version, handRevision: before.flow.version.handRevision + 1 });
    expect(batch).toEqual([
      expect.objectContaining({ type: 'HoleCardsRevealed' }),
      ...remainingStreets.map((street) => expect.objectContaining({ type: 'StreetDealt', street })),
    ]);
    expect(batch.map(({ batchId, offset, handRevision, bettingRevision }) => [batchId, offset, handRevision, bettingRevision]))
      .toEqual(batch.map((_, offset) => [result.receipt.batchId, offset, after.flow.version.handRevision, after.flow.version.bettingRevision]));
    expect(before.public.hand.revealedHoleCards).toEqual([]);
    expect(after.public.hand).toBe(after.flow.hand);
    expectDeepFrozen(batch);
    expectDeepFrozen(result.receipt);
    expect(Reflect.set(result.receipt.version, 'bettingRevision', -1)).toBe(false);
    expect(Reflect.set(batch[0], 'seq', -1)).toBe(false);
  });

  it.each(origins)('C05 leaves the %s base intact when reveal preparation fails', (origin) => {
    const hand = completedAllIn(origin);
    const before = hand.capture();
    const reveal = vi.spyOn(core, 'prepareHoleReveal').mockImplementationOnce(() => {
      throw new core.HandError('INVALID_ELIGIBILITY', 'Synthetic fault.');
    });
    expect(hand.advance(origin === 'river' ? 'Showdown' : 'AutoRunout')).toMatchObject({
      ok: false, phase: 'prepare', severity: 'fatal', code: 'INVALID_ELIGIBILITY',
    });
    expect(reveal).toHaveBeenCalledOnce();
    expectDomainUnchanged(hand, before);
  });

  it.each([
    ['preflop', 'flop'], ['preflop', 'turn'], ['preflop', 'river'],
    ['flop', 'turn'], ['flop', 'river'], ['turn', 'river'],
  ] as const)('C05 leaves the %s base intact on a %s draw fault', (origin, failedStreet) => {
    const hand = completedAllIn(origin);
    const before = hand.capture();
    const candidates: core.HandState[] = [];
    const realDeal = core.prepareStreetDeal;
    const deal = vi.spyOn(core, 'prepareStreetDeal').mockImplementation((candidate, street) => {
      candidates.push(candidate);
      if (street === failedStreet) {
        expectDomainUnchanged(hand, before);
        throw new core.HandError('INSUFFICIENT_CARDS', 'Synthetic fault.');
      }
      return realDeal(candidate, street);
    });
    expect(hand.advance('AutoRunout')).toMatchObject({
      ok: false, phase: 'prepare', severity: 'fatal', code: 'INSUFFICIENT_CARDS',
    });
    expect(deal.mock.calls.at(-1)?.[1]).toBe(failedStreet);
    expect(candidates.at(-1)?.view.revealedPlayerIds).toEqual(before.flow.hand.participantIds);
    expectDomainUnchanged(hand, before);
    expect(hand.inspect().health).toBe('FROZEN');
  });

  it.each([
    ['insufficient', 'INSUFFICIENT_CARDS'], ['duplicate', 'DUPLICATE_CARD'],
    ['invalid face', 'INVALID_CARD_STATE'], ['wrong draw count', 'INVALID_CARD_STATE'],
  ] as const)('C06 discards the prepared Flop and Turn after %s at the River', (fault, code) => {
    const hand = completedAllIn('preflop');
    const before = hand.capture();
    const realDraw = Deck.prototype.draw;
    let calls = 0;
    vi.spyOn(Deck.prototype, 'draw').mockImplementation(function (this: Deck, count) {
      calls += 1;
      if (calls !== 3) return realDraw.call(this, count);
      if (fault === 'insufficient') {
        throw new core.HandError('INSUFFICIENT_CARDS', 'Synthetic exhausted deck.');
      }
      const draw = realDraw.call(this, count);
      if (fault === 'wrong draw count') return { ...draw, drawn: draw.drawn.slice(1) };
      const substitute = fault === 'duplicate'
        ? before.personal[0].ownHoleCards[0]
        : { ...draw.drawn[1], rank: 99 } as unknown as Card;
      return { ...draw, drawn: [draw.drawn[0], substitute] };
    });
    expect(hand.advance('AutoRunout')).toMatchObject({ ok: false, phase: 'prepare', severity: 'fatal', code });
    expect(calls).toBe(3);
    expectDomainUnchanged(hand, before);
  });

  it('B04 freezes when an authoritative contested result produces no valid pot eligibility', () => {
    const hand = completedAllIn('preflop');
    const before = hand.capture();
    const calculate = settlement.calculatePotStructure;
    vi.spyOn(settlement, 'calculatePotStructure').mockImplementation((input) => ({ ...calculate(input), pots: [] }));
    const draw = vi.spyOn(Deck.prototype, 'draw');
    expect(hand.advance('AutoRunout')).toMatchObject({ ok: false, phase: 'prepare', severity: 'fatal', code: 'INVALID_ELIGIBILITY' });
    expect(draw).not.toHaveBeenCalled();
    expectDomainUnchanged(hand, before);
  });

  it.each(['event', 'receipt'])('C08 leaves the full base intact if %s construction fails', (fault) => {
    const hand = completedAllIn('preflop');
    const before = hand.capture();
    const freeze = Object.freeze;
    const command = hand.streetCommand('AutoRunout');
    const spy = vi.spyOn(Object, 'freeze').mockImplementation((value) => {
      if (isRecord(value) && (fault === 'event'
        ? value.type === 'StreetDealt' && value.street === 'river' && value.mode === 'AutoRunout'
        : value.commandId === command.commandId && Object.hasOwn(value, 'lastSeq'))) {
        spy.mockRestore();
        throw new Error('Synthetic publication construction fault.');
      }
      return freeze(value);
    });
    try {
      expect(hand.flow.advance(command, hand.permit)).toMatchObject({
        ok: false, phase: 'prepare', severity: 'fatal', code: 'INVARIANT_VIOLATION',
      });
    } finally {
      spy.mockRestore();
    }
    expectDomainUnchanged(hand, before);
  });

  it('D03 allows one prepared candidate to commit when both started at the same base', () => {
    const hand = openFixture();
    const before = hand.capture();
    const first = hand.proposal('call');
    const competing = hand.proposal('fold');
    const port = hand.portFor('human');
    let competingResult: CommandResult | undefined;
    let candidate: Record<string, unknown> | undefined;
    interceptFrozenCandidate((write) => {
      candidate = write;
      expectDomainUnchanged(hand, before);
      competingResult = port.applyAction(competing, hand.permit);
    });
    const rejected = port.applyAction(first, hand.permit);
    const result = requireSuccess(competingResult ?? { ok: false as const });
    expect(rejected).toMatchObject({ ok: false, phase: 'commit', code: 'COMMIT_CONFLICT' });
    expect(candidate).toBeDefined();
    expectDeepFrozen(candidate?.base);
    expectDeepFrozen(candidate?.root);
    expectDeepFrozen(candidate?.success);
    expect(hand.inspect().version).toEqual({
      ...before.flow.version, bettingRevision: before.flow.version.bettingRevision + 1,
    });
    expect(requireSuccess(hand.publicAccess.readEvents(before.public.cursor)).value.events).toEqual([
      expect.objectContaining({
        type: 'ActionCommitted', batchId: result.receipt.batchId,
        action: expect.objectContaining({ actionId: competing.actionId, actionType: 'fold', paid_u: 0 }),
      }),
    ]);
  });

  it.each(['Action', 'DealNextStreet', 'AutoRunout'] as const)(
    'D05 rejects a fully prepared %s candidate when its permit expires before the write', (kind) => {
      const hand = kind === 'AutoRunout' ? completedAllIn('preflop') : openFixture();
      if (kind === 'DealNextStreet') finishNormalPreflop(hand);
      const before = hand.capture();
      let observed = false;
      interceptFrozenCandidate((write) => {
        observed = true;
        expect(Object.isFrozen(write)).toBe(true);
        expectDeepFrozen(write.root);
        expectDomainUnchanged(hand, before);
        hand.session.execution.revoke(hand.scope);
      });
      const result = kind === 'Action' ? hand.act('call') : hand.advance(kind);
      expect(observed).toBe(true);
      expect(result).toMatchObject({ ok: false, phase: 'commit', severity: 'rejected' });
      if (!result.ok) expect(['MATCH_NOT_RUNNING', 'STALE_EXECUTION_PERMIT']).toContain(result.code);
      expectDomainUnchanged(hand, before);
    },
  );

  it('A13 discards a prepared Runout when its binding group is revoked before commit', () => {
    const hand = completedAllIn('preflop');
    const before = hand.capture();
    const command = hand.streetCommand('AutoRunout');
    const port = hand.portFor('human');
    let intercepted = false;
    interceptFrozenCandidate((write) => {
      expectDeepFrozen(write.root);
      expectDomainUnchanged(hand, before);
      expect(hand.session.factory.revoke(hand.flow)).toEqual({ ok: true, revoked: true });
      intercepted = true;
    });
    expect(hand.flow.advance(command, hand.permit)).toMatchObject({
      ok: false, phase: 'commit', code: 'SESSION_CLOSED',
    });
    expect(intercepted).toBe(true);
    expect(port.view.read()).toEqual({ ok: false, code: 'SESSION_CLOSED' });
    expect(hand.publicAccess.readEvents(before.public.cursor)).toEqual({ ok: false, code: 'SESSION_CLOSED' });
    expect(hand.flow.advance(command)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(before.public.hand.revealedHoleCards).toEqual([]);
    expect(before.public.hand.communityCards).toEqual([]);
  });
});
