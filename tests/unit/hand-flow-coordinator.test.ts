import { describe, expect, it, vi } from 'vitest';
import { Deck } from '../../Src/domain/cards';
import { createHandFlowFixture } from '../fixtures/hand-flow-fixture';

type Fixture = ReturnType<typeof createHandFlowFixture>;

function humanAction(
  fixture: ReturnType<typeof createHandFlowFixture>,
  actionType: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'all-in',
  targetTo_u?: number,
) {
  const request = fixture.requestHumanDecision();
  return fixture.coordinator.submitHuman(fixture.endpoints[0].endpoint, request.requestId, {
    actionType,
    ...(targetTo_u === undefined ? {} : { targetTo_u }),
  });
}

function reachFlop(fixture: ReturnType<typeof createHandFlowFixture>) {
  expect(humanAction(fixture, 'call')).toMatchObject({ ok: true });
  fixture.acknowledgePresentation();
  fixture.decideWithWorker('ai-1', { actionType: 'check' });
  fixture.acknowledgePresentation();
  expect(fixture.coordinator.advance()).toMatchObject({ ok: true });
  fixture.acknowledgePresentation();
  expect(fixture.coordinator.getStatus().hand.street).toBe('flop');
}

function checkThroughStreet(fixture: Fixture) {
  fixture.decideWithWorker('ai-1', { actionType: 'check' });
  expect(fixture.acknowledgePresentation()).toBe(true);
  expect(humanAction(fixture, 'check')).toMatchObject({ ok: true });
  expect(fixture.acknowledgePresentation()).toBe(true);
}

function completeHeadsUpAllIn(fixture: Fixture) {
  expect(humanAction(fixture, 'all-in')).toMatchObject({ ok: true });
  expect(fixture.acknowledgePresentation()).toBe(true);
  fixture.decideWithWorker('ai-1', { actionType: 'call' });
  expect(fixture.acknowledgePresentation()).toBe(true);
  expect(fixture.coordinator.getStatus().next).toBe('AutoRunout');
}

describe('trusted hand-flow coordinator', () => {
  it.each([2, 3, 4, 5, 6, 7, 8, 9])('opens %i fixed seats in D03 clockwise deal order', (playerCount) => {
    const fixture = createHandFlowFixture(playerCount);
    const { participantIds, positionSnapshot } = fixture.coordinator.readPublic();
    const physicalSeats = ['P0', 'P4', 'P5', 'P2', 'P7', 'P3', 'P6', 'P1', 'P8'];
    expect(fixture.endpoints.map(({ seatId }) => seatId)).toEqual(physicalSeats.slice(0, playerCount));
    expect(positionSnapshot.assignments.map(({ physicalSeatId }) => physicalSeatId))
      .toEqual(physicalSeats.slice(0, playerCount).sort());
    expect(fixture.coordinator.readEvents(null)).toMatchObject({ events: [{
      type: 'HoleCardsDealt', dealOrder: [...participantIds.slice(1), participantIds[0]],
    }] });
  });

  it('rejects wrong seats and repeated endpoint objects before registration', () => {
    expect(() => createHandFlowFixture(2, {}, 'human', {
      transformEndpoints: ([human, worker]) => [human, { ...worker, seatId: human.seatId }],
    })).toThrow(TypeError);
    expect(() => createHandFlowFixture(2, {}, 'human', {
      transformEndpoints: ([human, worker]) => [human, { ...worker, endpoint: human.endpoint }],
    })).toThrow(TypeError);
  });

  it('limits UI capabilities to the public hand and the bound human hand', () => {
    const fixture = createHandFlowFixture();
    const access = fixture.coordinator.uiAccess(fixture.endpoints[0].endpoint);

    expect(access && Object.keys(access).sort()).toEqual(['ownHand', 'publicAccess']);
    expect(access?.ownHand.read()).toMatchObject({ ok: true, value: { viewerId: 'human' } });
    expect(fixture.coordinator.uiAccess({})).toBeUndefined();
    expect(fixture.coordinator.markPresentationReady({ sessionKey: 'other', seq: 1 })).toBe(false);
  });

  it('opens an AI button hand with the blind amounts bound to each position', () => {
    const fixture = createHandFlowFixture(2, {}, 'ai-1');
    expect(fixture.coordinator.readPublic().positionSnapshot.buttonPlayerId).toBe('ai-1');
    expect(Object.keys(fixture.coordinator.getStatus())).not.toContain('betting');
  });

  it('routes a human Call through its real endpoint, preserves command receipts, and deduplicates event reads', () => {
    const fixture = createHandFlowFixture();
    const reader = fixture.coordinator.createEventReader();
    expect(reader?.read()?.events.map((event) => event.type)).toEqual(['HoleCardsDealt']);
    expect(reader?.read()?.events).toEqual([]);

    fixture.coordinator.requestDecision('ai-1');
    expect(fixture.humanDecision).not.toHaveBeenCalled();
    const request = fixture.requestHumanDecision();
    expect(request).toHaveProperty('actions');
    expect(request).not.toHaveProperty('decision');
    expect(request).not.toHaveProperty('playerId');
    const result = fixture.coordinator.submitHuman(fixture.endpoints[0].endpoint, request.requestId,
      { actionType: 'call' });

    expect(result).toMatchObject({ ok: true, duplicate: false });
    expect(fixture.coordinator.submitHuman(fixture.endpoints[1].endpoint, request.requestId, { actionType: 'call' }))
      .toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(fixture.coordinator.getStatus().version.bettingRevision)
      .toBe(fixture.opened.status.version.bettingRevision + 1);
    expect(fixture.coordinator.submitHuman(fixture.endpoints[0].endpoint, request.requestId, { actionType: 'call' }))
      .toMatchObject({ ok: true, duplicate: true });
    expect(fixture.coordinator.submitHuman(fixture.endpoints[0].endpoint, request.requestId, { actionType: 'fold' }))
      .toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(reader?.read()?.events.map((event) => event.type)).toEqual(['ActionCommitted']);
  });

  it('rejects a matching Worker request ID on the wrong endpoint and resumes public events from a saved cursor', () => {
    const fixture = createHandFlowFixture(3);
    const { coordinator, workerChannels, workerRequests } = fixture;
    expect(humanAction(fixture, 'call')).toMatchObject({ ok: true });
    expect(fixture.acknowledgePresentation()).toBe(true);
    const before = coordinator.getStatus();
    const reader = coordinator.createEventReader(before.cursor);
    expect(coordinator.createEventReader({ sessionKey: 'foreign', seq: 1 })).toBeUndefined();
    coordinator.requestDecision('ai-1');
    const request = workerRequests.get('ai-1');
    if (!request) throw new Error('The first Worker did not receive its decision.');
    const reply = { requestId: request.requestId, selection: { actionType: 'call' } };
    workerChannels.get('ai-2')?.dispatchEvent(new MessageEvent('message', { data: reply }));
    expect(coordinator.getStatus()).toEqual(before);
    expect(reader?.read()?.events).toEqual([]);

    workerChannels.get('ai-1')?.dispatchEvent(new MessageEvent('message', { data: reply }));
    const consumed = reader?.read();
    expect(consumed?.events).toMatchObject([{ type: 'ActionCommitted', action: { actorId: 'ai-1', actionType: 'call' } }]);
    expect(consumed?.nextCursor).toEqual(coordinator.getStatus().cursor);
    workerChannels.get('ai-1')?.dispatchEvent(new MessageEvent('message', { data: reply }));
    expect(reader?.read()).toEqual({ events: [], nextCursor: consumed?.nextCursor });
    expect(coordinator.readEvents(before.cursor)).toMatchObject({ events: consumed?.events });
  });

  it('returns the original opening status on replay after a successful action', () => {
    const fixture = createHandFlowFixture();
    const { coordinator, opened, grant } = fixture;
    expect(humanAction(fixture, 'call')).toMatchObject({ ok: true });
    const after = coordinator.getStatus();
    expect(coordinator.open(grant)).toEqual(opened);
    expect(coordinator.getStatus()).toEqual(after);
    expect(coordinator.readEvents(opened.status.cursor)).toMatchObject({ events: [{ type: 'ActionCommitted' }] });
  });

  it('routes Fold and suppresses showdown and hole-card exposure for the uncontested winner', () => {
    const fixture = createHandFlowFixture();
    const cursor = fixture.coordinator.getStatus().cursor;

    expect(humanAction(fixture, 'fold')).toMatchObject({ ok: true });
    expect(fixture.terminalHandoff).toHaveBeenCalledTimes(1);
    expect(fixture.coordinator.getTerminalHandoff()).toMatchObject({
      kind: 'UncontestedWin',
      winnerId: 'ai-1',
      hand: { revealedHoleCards: [], communityCards: [] },
    });
    expect(fixture.coordinator.readEvents(cursor)).toMatchObject({
      ok: true,
      events: [{ type: 'ActionCommitted', action: { actionType: 'fold', endReason: 'won-by-fold' } }],
    });
  });

  it('routes Check, Bet, and Raise through the current fixed endpoint', () => {
    const checking = createHandFlowFixture();
    reachFlop(checking);
    checking.decideWithWorker('ai-1', { actionType: 'check' });
    checking.acknowledgePresentation();
    expect(humanAction(checking, 'check')).toMatchObject({ ok: true });
    const checkEvents = checking.coordinator.readEvents(null);
    expect(checkEvents.ok && checkEvents.events.at(-1)).toMatchObject({
      type: 'ActionCommitted', action: { actionType: 'check' },
    });

    const betting = createHandFlowFixture();
    reachFlop(betting);
    betting.decideWithWorker('ai-1', { actionType: 'check' });
    betting.acknowledgePresentation();
    expect(humanAction(betting, 'bet', 6)).toMatchObject({ ok: true });
    const betEvents = betting.coordinator.readEvents(null);
    expect(betEvents.ok && betEvents.events.at(-1)).toMatchObject({
      type: 'ActionCommitted', action: { actionType: 'bet' },
    });

    const raising = createHandFlowFixture();
    reachFlop(raising);
    raising.decideWithWorker('ai-1', { actionType: 'bet', targetTo_u: 2 });
    raising.acknowledgePresentation();
    expect(humanAction(raising, 'raise', 6)).toMatchObject({ ok: true });
    const raiseEvents = raising.coordinator.readEvents(null);
    expect(raiseEvents.ok && raiseEvents.events.at(-1)).toMatchObject({
      type: 'ActionCommitted', action: { actionType: 'raise', resultingContribution_u: 6 },
    });
  });

  it('maps a legal All-in to the maximum Raise and rejects an All-in when raise rights are closed', () => {
    const openRaise = createHandFlowFixture(2, { human: 8, 'ai-1': 8 });
    expect(humanAction(openRaise, 'all-in')).toMatchObject({ ok: true });
    expect(openRaise.coordinator.readEvents(null)).toMatchObject({
      events: [{ type: 'HoleCardsDealt' }, { type: 'ActionCommitted', action: {
        actionType: 'raise', resultingContribution_u: 8,
      } }],
    });

    const shortRaise = createHandFlowFixture(2, { human: 100, 'ai-1': 3 });
    expect(humanAction(shortRaise, 'call')).toMatchObject({ ok: true });
    shortRaise.acknowledgePresentation();
    shortRaise.decideWithWorker('ai-1', { actionType: 'all-in' });
    shortRaise.acknowledgePresentation();
    const request = shortRaise.requestHumanDecision();
    expect(request.actions.raiseAvailable).toBe(false);
    const before = shortRaise.coordinator.getStatus();
    expect(shortRaise.coordinator.submitHuman(shortRaise.endpoints[0].endpoint, request.requestId,
      { actionType: 'all-in' })).toMatchObject({ ok: false, code: 'ACTION_NOT_AVAILABLE' });
    expect(shortRaise.coordinator.getStatus()).toEqual(before);
    expect(shortRaise.coordinator.submitHuman(shortRaise.endpoints[0].endpoint, request.requestId,
      { actionType: 'call' })).toMatchObject({ ok: true });
    const shortRaiseEvents = shortRaise.coordinator.readEvents(null);
    expect(shortRaiseEvents.ok && shortRaiseEvents.events.at(-1)).toMatchObject({
      type: 'ActionCommitted', action: { actionType: 'call', resultingContribution_u: 3 },
    });
  });

  it('refuses a stale execution permit for new decisions and commands', () => {
    const fixture = createHandFlowFixture();
    const request = fixture.requestHumanDecision();
    const before = fixture.coordinator.getStatus();
    fixture.coordinator.lifecycle.revokeHand();
    expect(fixture.coordinator.lifecycle.requestHandPermit()).toBeUndefined();
    fixture.coordinator.lifecycle.beginHand();
    expect(fixture.coordinator.submitHuman(fixture.endpoints[0].endpoint, request.requestId, { actionType: 'call' }))
      .toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    expect(fixture.coordinator.getStatus()).toEqual(before);
    expect(fixture.coordinator.readEvents(before.cursor)).toMatchObject({ ok: true, events: [] });
    expect(humanAction(fixture, 'call')).toMatchObject({ ok: true });
    expect(fixture.acknowledgePresentation()).toBe(true);
    fixture.decideWithWorker('ai-1', { actionType: 'check' });
    expect(fixture.acknowledgePresentation()).toBe(true);
    fixture.coordinator.lifecycle.revokeHand();
    expect(fixture.coordinator.advance()).toMatchObject({ ok: false, code: 'MATCH_NOT_RUNNING' });
    expect(fixture.coordinator.readPublic().street).toBe('preflop');
  });

  it('advances Flop, Turn and River with one card-and-betting commit per street and reveals at River Showdown', () => {
    const fixture = createHandFlowFixture();
    const { coordinator } = fixture;
    expect(humanAction(fixture, 'call')).toMatchObject({ ok: true });
    fixture.acknowledgePresentation();
    fixture.decideWithWorker('ai-1', { actionType: 'check' });
    fixture.acknowledgePresentation();

    for (const [street, boardSize] of [['flop', 3], ['turn', 4], ['river', 5]] as const) {
      const before = coordinator.getStatus();
      expect(before.next).toBe('DealNextStreet');
      expect(coordinator.advance({ ...before.cursor, seq: before.cursor.seq - 1 }))
        .toMatchObject({ ok: false, code: 'STALE_STATE' });
      const deal = coordinator.advance(before.cursor);
      if (!deal?.ok) throw new Error(`${street} did not commit: ${JSON.stringify(deal)}`);
      const after = coordinator.getStatus();
      expect(deal).toMatchObject({ ok: true, receipt: { firstSeq: before.cursor.seq + 1, lastSeq: after.cursor.seq } });
      expect(coordinator.advance(before.cursor)).toEqual({ ...deal, duplicate: true });
      expect(coordinator.readEvents(after.cursor)).toMatchObject({ events: [], nextCursor: after.cursor });
      expect(after.hand).toMatchObject({ street, revealedHoleCards: [] });
      expect(after.hand.communityCards).toHaveLength(boardSize);
      expect(after.version).toMatchObject({
        handRevision: before.version.handRevision + 1, bettingRevision: before.version.bettingRevision + 1,
      });
      expect(coordinator.readEvents(before.cursor)).toMatchObject({ events: [{
        type: 'StreetDealt', street, handRevision: after.version.handRevision, bettingRevision: after.version.bettingRevision,
      }] });
      fixture.acknowledgePresentation();
      checkThroughStreet(fixture);
    }

    const beforeShowdown = coordinator.getStatus();
    expect(beforeShowdown.next).toBe('Showdown');
    expect(coordinator.getTerminalHandoff()).toBeUndefined();
    expect(coordinator.advance()).toMatchObject({ ok: true });
    expect(coordinator.readEvents(beforeShowdown.cursor)).toMatchObject({ events: [{
      type: 'HoleCardsRevealed', mode: 'Showdown', bettingRevision: beforeShowdown.version.bettingRevision,
    }] });
    expect(coordinator.getTerminalHandoff()).toMatchObject({
      kind: 'ShowdownReady', hand: { revealedPlayerIds: ['human', 'ai-1'] },
      potStructure: { totalContributions_u: 4, totalPots_u: 4, pots: [{ potType: 'main', amount_u: 4 }] },
    });
    expect(coordinator.readPublic().communityCards).toEqual(beforeShowdown.hand.communityCards);
    expect(fixture.terminalHandoff).toHaveBeenCalledOnce();
  });

  it('runs out one composite batch and hands off main and side pots without exposing a folded hand', () => {
    const fixture = createHandFlowFixture(4, { human: 4, 'ai-1': 8, 'ai-3': 8 });
    const { coordinator } = fixture;
    fixture.decideWithWorker('ai-2', { actionType: 'fold' });
    fixture.acknowledgePresentation();
    expect(humanAction(fixture, 'all-in')).toMatchObject({ ok: true });
    fixture.acknowledgePresentation();
    fixture.decideWithWorker('ai-3', { actionType: 'all-in' });
    fixture.acknowledgePresentation();
    fixture.decideWithWorker('ai-1', { actionType: 'call' });
    fixture.acknowledgePresentation();
    const before = coordinator.getStatus();
    expect(before.next).toBe('AutoRunout');

    const runout = coordinator.advance();
    if (!runout?.ok) throw new Error(`AutoRunout did not commit: ${JSON.stringify(runout)}`);
    const after = coordinator.getStatus();
    const events = coordinator.readEvents(before.cursor);
    expect(events).toMatchObject({ ok: true, events: [
      { type: 'HoleCardsRevealed', mode: 'AutoRunout', reveals: [
        { playerId: 'human' }, { playerId: 'ai-3' }, { playerId: 'ai-1' },
      ] },
      { type: 'StreetDealt', street: 'flop' }, { type: 'StreetDealt', street: 'turn' }, { type: 'StreetDealt', street: 'river' },
    ] });
    expect(events.ok && events.events.map(({ batchId }) => batchId)).toEqual(Array(4).fill(runout.receipt.batchId));
    expect(after.version).toEqual({ ...before.version, handRevision: before.version.handRevision + 1 });
    expect(after.hand.communityCards).toHaveLength(5);
    expect(coordinator.getTerminalHandoff()).toMatchObject({
      kind: 'ShowdownReady', hand: { revealedPlayerIds: ['human', 'ai-3', 'ai-1'] },
      betting: { endReason: 'no-further-betting-possible' },
      potStructure: { totalContributions_u: 20, totalPots_u: 20, pots: [
        { potType: 'main', amount_u: 12, eligiblePlayerIds: ['human', 'ai-3', 'ai-1'] },
        { potType: 'side', amount_u: 8, eligiblePlayerIds: ['ai-3', 'ai-1'] },
      ] },
    });
    expect(coordinator.advance()).toBeUndefined();
    expect(fixture.terminalHandoff).toHaveBeenCalledOnce();
  });

  it('reveals once and keeps the full River board after a final all-in call', () => {
    const fixture = createHandFlowFixture(2, { human: 6, 'ai-1': 6 });
    const { coordinator } = fixture;
    reachFlop(fixture);
    for (const street of ['turn', 'river'] as const) {
      checkThroughStreet(fixture);
      expect(coordinator.advance()).toMatchObject({ ok: true });
      expect(coordinator.getStatus().hand.street).toBe(street);
      fixture.acknowledgePresentation();
    }
    fixture.decideWithWorker('ai-1', { actionType: 'all-in' });
    fixture.acknowledgePresentation();
    expect(humanAction(fixture, 'call')).toMatchObject({ ok: true });
    fixture.acknowledgePresentation();
    const before = coordinator.getStatus();
    expect(before.next).toBe('Showdown');
    expect(coordinator.advance()).toMatchObject({ ok: true });
    expect(coordinator.readEvents(before.cursor)).toMatchObject({ events: [{ type: 'HoleCardsRevealed' }] });
    expect(coordinator.readPublic().communityCards).toEqual(before.hand.communityCards);
    expect(coordinator.getTerminalHandoff()).toMatchObject({ kind: 'ShowdownReady',
      betting: { endReason: 'no-further-betting-possible' },
    });
  });

  it('publishes no partial board or reveal when the final runout draw is invalid', () => {
    const fixture = createHandFlowFixture(2, { human: 8, 'ai-1': 8 });
    const { coordinator } = fixture;
    completeHeadsUpAllIn(fixture);
    const before = coordinator.getStatus();
    const draw = Deck.prototype.draw;
    const forcedInvalidDraw = vi.spyOn(Deck.prototype, 'draw').mockImplementation(function (this: Deck, count) {
      const result = draw.call(this, count);
      return this.remainingCount === 42 ? { ...result, drawn: result.drawn.slice(1) } : result;
    });
    try {
      expect(coordinator.advance()).toMatchObject({ ok: false, code: 'INVALID_CARD_STATE', severity: 'fatal' });
      expect(forcedInvalidDraw).toHaveBeenCalledTimes(3);
      expect(coordinator.getStatus()).toEqual({ ...before, health: 'FROZEN' });
      expect(coordinator.readEvents(before.cursor)).toMatchObject({ ok: true, events: [], nextCursor: before.cursor });
      expect(coordinator.advance()).toBeUndefined();
      expect(coordinator.getTerminalHandoff()).toBeUndefined();
      expect(fixture.terminalHandoff).not.toHaveBeenCalled();
      expect(fixture.failure).toHaveBeenCalledWith({ kind: 'command', code: 'INVALID_CARD_STATE' });
    } finally {
      forcedInvalidDraw.mockRestore();
    }
  });

  it('publishes no action or decision transition if the trusted funding check fails', () => {
    const fixture = createHandFlowFixture(2, {}, 'human', { verifyFunding: () => false });
    const { coordinator } = fixture;
    const before = coordinator.getStatus();
    expect(humanAction(fixture, 'call')).toMatchObject({ ok: false, code: 'INVALID_FUNDING_STATE', severity: 'fatal' });
    expect(coordinator.getStatus()).toEqual({ ...before, health: 'FROZEN' });
    expect(coordinator.readEvents(before.cursor)).toMatchObject({ ok: true, events: [], nextCursor: before.cursor });
    expect(coordinator.getTerminalHandoff()).toBeUndefined();
  });

  it('serializes a funding callback that attempts to reenter the same decision', () => {
    const reenter = vi.fn<() => ReturnType<Fixture['coordinator']['submitHuman']>>();
    const fixture = createHandFlowFixture(2, {}, 'human', { verifyFunding: () => {
      reenter();
      return true;
    } });
    const { coordinator, endpoints } = fixture;
    const before = coordinator.getStatus();
    const request = fixture.requestHumanDecision();
    const submit = () => coordinator.submitHuman(endpoints[0].endpoint, request.requestId, { actionType: 'call' });
    reenter.mockImplementation(submit);
    expect(submit()).toMatchObject({ ok: true, duplicate: false });
    expect(reenter).toHaveBeenCalledOnce();
    expect(reenter.mock.results[0]?.value).toMatchObject({ ok: false, code: 'COMMIT_CONFLICT' });
    expect(coordinator.readEvents(before.cursor)).toMatchObject({ events: [{
      type: 'ActionCommitted', bettingRevision: before.version.bettingRevision + 1,
    }] });
  });

  it('revokes issued human capabilities and listeners together with the active hand', () => {
    const detachWorker = vi.fn();
    const fixture = createHandFlowFixture(2, {}, 'human', {
      transformEndpoints: ([human, worker]) => [human, { ...worker, removeMessageListener: detachWorker }],
    });
    const { coordinator, endpoints } = fixture;
    const ui = coordinator.uiAccess(endpoints[0].endpoint);
    const request = fixture.requestHumanDecision();
    expect(coordinator.revoke()).toBe(true);
    expect(detachWorker).toHaveBeenCalledOnce();
    expect(ui?.ownHand.read()).toMatchObject({ ok: false, code: 'SESSION_CLOSED' });
    expect(ui?.publicAccess.read()).toMatchObject({ ok: false, code: 'SESSION_CLOSED' });
    expect(coordinator.uiAccess(endpoints[0].endpoint)).toBeUndefined();
    expect(coordinator.submitHuman(endpoints[0].endpoint, request.requestId, { actionType: 'call' }))
      .toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
  });
});
