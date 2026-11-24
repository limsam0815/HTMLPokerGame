import { describe, expect, it } from 'vitest';
import { applyBettingAction, createBettingRound, legalEnvelopeFor, startNextBettingStreet, type BettingActionCommand, type BettingActionType, type BettingState, type BettingStreet } from '../../Src/domain/betting';
import { actionOrder, createPositionSnapshot } from '../../Src/domain/positions';
import { potEligiblePlayerIds } from '../../Src/domain/positions/ActionOrder';
import { SeatMap } from '../../Src/domain/seat-map';

interface RoundOptions {
  readonly count?: number;
  readonly street?: BettingStreet;
  readonly bigBlind_u?: number;
  readonly lastFullRaiseIncrement_u?: number;
  readonly currentBetTo_u?: number;
  readonly contributions?: Readonly<Record<string, number>>;
  readonly handContributions?: Readonly<Record<string, number>>;
  readonly stacks?: Readonly<Record<string, number>>;
  readonly stacksInActionOrder?: readonly number[];
  readonly contributionsInActionOrder?: readonly number[];
  readonly statuses?: Readonly<Record<string, 'active' | 'folded' | 'all-in'>>;
}

function createRound(options: RoundOptions = {}): BettingState {
  const count = options.count ?? 3;
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: count - 1 }, (_, index) => ({
      playerId: `ai-${index + 1}`,
      kind: 'ai' as const,
      rosterSlot: index + 1,
    })),
  ]);
  const actionStreet = (options.street ?? 'flop') === 'preflop' ? 'preflop' : 'postflop';
  const positionSnapshot = seatMap.assignments
    .map((assignment) => createPositionSnapshot(seatMap, assignment.playerId))
    .find((snapshot) => actionOrder(snapshot, actionStreet)[0] === 'human');
  if (!positionSnapshot) throw new Error('Could not place the human at the first action position.');
  const firstPass = actionOrder(positionSnapshot, actionStreet);
  const players = positionSnapshot.clockwisePlayerIds.map((playerId) => ({
    playerId,
    streetContribution_u: options.contributions?.[playerId] ?? options.contributionsInActionOrder?.[firstPass.indexOf(playerId)] ?? 0,
    handContribution_u: options.handContributions?.[playerId],
    remainingStack_u: options.stacks?.[playerId] ?? options.stacksInActionOrder?.[firstPass.indexOf(playerId)] ?? 1000,
    status: options.statuses?.[playerId],
  }));
  return createBettingRound({
    handId: 'hand-1',
    street: options.street ?? 'flop',
    bigBlind_u: options.bigBlind_u ?? 2,
    lastFullRaiseIncrement_u: options.lastFullRaiseIncrement_u,
    currentBetTo_u: options.currentBetTo_u ?? 0,
    ruleRevision: 'D01-V1.0',
    positionSnapshot,
    players,
  });
}

function commandFor(state: BettingState, actionType: BettingActionType, targetTo_u?: number, actionId = `action-${state.revision}`): BettingActionCommand {
  if (state.currentActorId === null || state.decisionToken === null) throw new Error('The betting round has no actor.');
  return {
    actionId,
    handId: state.handId,
    actorId: state.currentActorId,
    decisionToken: state.decisionToken,
    expectedStateRevision: state.revision,
    ruleRevision: state.ruleRevision,
    actionType,
    ...(targetTo_u === undefined ? {} : { targetTo_u }),
  };
}

function act(state: BettingState, actionType: BettingActionType, targetTo_u?: number, actionId?: string): BettingState {
  const result = applyBettingAction(state, commandFor(state, actionType, targetTo_u, actionId));
  if (!result.ok) throw new Error(`Action failed: ${result.error.code}`);
  return result.state;
}

describe('betting rule engine', () => {
  it.each([2, 3, 4, 5, 6, 7, 8, 9])('follows both action orders with %i players', (count) => {
    for (const street of ['preflop', 'flop'] as const) {
      let state = createRound(street === 'preflop'
        ? { count, street, currentBetTo_u: 2, contributionsInActionOrder: count === 2 ? [1, 2] : [...Array(count - 2).fill(0), 1, 2] }
        : { count, street });
      const expected = actionOrder(state.positionSnapshot, street === 'preflop' ? 'preflop' : 'postflop');
      if (count === 2) {
        const firstActor = state.positionSnapshot.positionForPlayer(expected[0]);
        expect(street === 'preflop' ? firstActor.isButton : firstActor.isBigBlind).toBe(true);
      }
      for (const playerId of expected) {
        expect(state.currentActorId).toBe(playerId);
        state = act(state, legalEnvelopeFor(state)?.callAvailable ? 'call' : 'check');
      }
      expect(state.endReason).toBe('actions-complete');
    }
  });

  it('implements D01-09 with the big blind acting last and able to check or raise', () => {
    let state = createRound({
      street: 'preflop',
      bigBlind_u: 100,
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 50, 'ai-2': 100 },
    });
    state = act(state, 'call');
    state = act(state, 'call');
    expect(state.currentActorId).toBe('ai-2');
    const envelope = legalEnvelopeFor(state);
    expect(envelope?.callGap_u).toBe(0);
    expect(envelope?.checkAvailable).toBe(true);
    expect(envelope?.callAvailable).toBe(false);
    expect(envelope?.raiseAvailable).toBe(true);
    expect(envelope?.minimumFullRaiseTo_u).toBe(200);
    expect(act(state, 'check').endReason).toBe('actions-complete');
    expect(act(state, 'raise', 200).currentBetTo_u).toBe(200);
  });

  it('implements BET-01 through BET-05 full-raise sizing and payment semantics', () => {
    let state = createRound({ street: 'preflop', bigBlind_u: 100, currentBetTo_u: 100 });
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(200);

    state = createRound({
      street: 'flop',
      bigBlind_u: 100,
      currentBetTo_u: 100,
      contributions: { human: 100, 'ai-1': 100, 'ai-2': 100 },
    });
    const first = applyBettingAction(state, commandFor(state, 'raise', 280, 'raise-280'));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.outcome.paid_u).toBe(180);
    expect(first.state.lastFullRaiseIncrement_u).toBe(180);
    expect(legalEnvelopeFor(first.state)?.minimumFullRaiseTo_u).toBe(460);

    const second = applyBettingAction(first.state, commandFor(first.state, 'raise', 600, 'raise-600'));
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.outcome.paid_u).toBe(500);
    expect(second.state.lastFullRaiseIncrement_u).toBe(320);
    expect(legalEnvelopeFor(second.state)?.minimumFullRaiseTo_u).toBe(920);

    const paymentState = createRound({
      street: 'flop',
      currentBetTo_u: 100,
      contributions: { human: 50, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 600, 'ai-1': 1000, 'ai-2': 1000 },
    });
    const actorId = paymentState.currentActorId;
    expect(actorId).toBe('human');
    const call = applyBettingAction(paymentState, commandFor(paymentState, 'call', undefined, 'call-gap'));
    expect(call.ok && call.outcome.paid_u).toBe(50);
    const raise = applyBettingAction(paymentState, commandFor(paymentState, 'raise', 300, 'raise-to-300'));
    expect(raise.ok && raise.outcome.paid_u).toBe(250);
  });

  it('implements BET-06 through BET-09 all-in call and raise constraints', () => {
    const shortCall = createRound({
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 60, 'ai-1': 1000, 'ai-2': 1000 },
    });
    const callResult = applyBettingAction(shortCall, commandFor(shortCall, 'call', undefined, 'short-call'));
    expect(callResult.ok && callResult.outcome.paid_u).toBe(60);
    expect(callResult.ok && callResult.outcome.resultingPlayerStatus).toBe('all-in');

    const exactCall = createRound({
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 100, 'ai-1': 1000, 'ai-2': 1000 },
    });
    expect(legalEnvelopeFor(exactCall)?.raiseAvailable).toBe(false);
    const exactResult = applyBettingAction(exactCall, commandFor(exactCall, 'call', undefined, 'exact-call'));
    expect(exactResult.ok && exactResult.outcome.paid_u).toBe(100);
    expect(exactResult.ok && exactResult.outcome.resultingPlayerStatus).toBe('all-in');

    const shortRaise = createRound({
      bigBlind_u: 100,
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 150, 'ai-1': 1000, 'ai-2': 1000 },
    });
    expect(legalEnvelopeFor(shortRaise)?.shortAllInRaiseTo_u).toBe(150);
    expect(applyBettingAction(shortRaise, commandFor(shortRaise, 'raise', 120, 'partial-raise')).ok).toBe(false);
    const shortResult = applyBettingAction(shortRaise, commandFor(shortRaise, 'raise', 150, 'short-raise'));
    expect(shortResult.ok && shortResult.outcome.paid_u).toBe(150);
    expect(shortResult.ok && shortResult.outcome.resultingPlayerStatus).toBe('all-in');

    let state = createRound({ bigBlind_u: 100, stacksInActionOrder: [250, 160, 1000] });
    state = act(state, 'bet', 100);
    state = act(state, 'raise', 160);
    state = act(state, 'call');
    expect(legalEnvelopeFor(state)).toMatchObject({
      actorId: 'human', hasRaiseRights: false, raiseAvailable: false, callPayment_u: 60, maxTargetTo_u: 250,
    });
    expect(applyBettingAction(state, commandFor(state, 'raise', 250))).toMatchObject({
      ok: false, error: { code: 'RAISE_RIGHT_CLOSED' },
    });
    expect(act(state, 'call').endReason).toBe('actions-complete');
  });

  it('implements BET-10 with an unacted player raising over a short all-in bet', () => {
    const state = createRound({
      street: 'flop',
      bigBlind_u: 100,
      stacks: { human: 1000, 'ai-1': 60, 'ai-2': 1000 },
    });
    const checked = act(state, 'check');
    const bet = applyBettingAction(checked, commandFor(checked, 'bet', 60, 'short-opening-bet'));
    expect(bet.ok).toBe(true);
    if (!bet.ok) return;
    const envelope = legalEnvelopeFor(bet.state);
    expect(envelope?.raiseAvailable).toBe(true);
    expect(envelope?.minimumFullRaiseTo_u).toBe(160);
    const raised = applyBettingAction(bet.state, commandFor(bet.state, 'raise', 160, 'raise-over-short-bet'));
    expect(raised.ok && raised.state.currentBetTo_u).toBe(160);
  });

  it('does not reopen A after one short all-in and preserves first-action rights for C', () => {
    let state = createRound({
      count: 4,
      bigBlind_u: 100,
      stacksInActionOrder: [1000, 160, 1000, 1000],
    });
    state = act(state, 'bet', 100, 'a-bet-100');
    state = act(state, 'raise', 160, 'b-all-in-160');
    const unacted = legalEnvelopeFor(state);
    expect(unacted?.hasRaiseRights).toBe(true);
    expect(unacted?.minimumFullRaiseTo_u).toBe(260);
    state = act(state, 'call', undefined, 'c-call-160');
    state = act(state, 'call', undefined, 'd-call-160');
    const originalBettor = legalEnvelopeFor(state);
    expect(originalBettor?.hasRaiseRights).toBe(false);
    expect(originalBettor?.raiseAvailable).toBe(false);
  });

  it('reopens A after cumulative short all-ins and keeps C closed by C own prior action', () => {
    let state = createRound({
      count: 4,
      bigBlind_u: 100,
      stacksInActionOrder: [1000, 160, 200, 1000],
    });
    state = act(state, 'bet', 100, 'a-bet-100');
    state = act(state, 'raise', 160, 'b-all-in-160');
    expect(state.lastFullRaiseIncrement_u).toBe(100);
    state = act(state, 'raise', 200, 'c-all-in-200');
    expect(state.lastFullRaiseIncrement_u).toBe(100);
    state = act(state, 'call', undefined, 'd-call-200');
    expect(legalEnvelopeFor(state)?.hasRaiseRights).toBe(true);
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(300);

    let individual = createRound({
      count: 4,
      bigBlind_u: 100,
      stacksInActionOrder: [1000, 160, 1000, 200],
    });
    individual = act(individual, 'bet', 100, 'a-bet-100');
    individual = act(individual, 'raise', 160, 'b-all-in-160');
    individual = act(individual, 'call', undefined, 'c-call-160');
    individual = act(individual, 'raise', 200, 'd-all-in-200');
    individual = act(individual, 'call', undefined, 'a-call-200');
    expect(legalEnvelopeFor(individual)?.hasRaiseRights).toBe(false);
  });

  it('implements RAISE-05 and RAISE-06 after a short opening all-in bet', () => {
    let state = createRound({
      bigBlind_u: 100,
      stacks: { human: 1000, 'ai-1': 60, 'ai-2': 1000 },
    });
    state = act(state, 'check');
    state = act(state, 'bet', 60, 'short-bet-60');
    state = act(state, 'call', undefined, 'c-call-60');
    expect(legalEnvelopeFor(state)?.hasRaiseRights).toBe(false);
    expect(legalEnvelopeFor(state)?.callAvailable).toBe(true);

    let reopened = createRound({
      bigBlind_u: 100,
      stacks: { human: 1000, 'ai-1': 60, 'ai-2': 1000 },
    });
    reopened = act(reopened, 'check');
    reopened = act(reopened, 'bet', 60, 'short-bet-60');
    reopened = act(reopened, 'raise', 160, 'full-raise-160');
    expect(legalEnvelopeFor(reopened)?.hasRaiseRights).toBe(true);
    expect(legalEnvelopeFor(reopened)?.minimumFullRaiseTo_u).toBe(260);
  });

  it('keeps Folded and All-in players out of the action queue while preserving all-in eligibility', () => {
    const state = createRound({
      count: 4,
      statuses: { 'ai-1': 'all-in', 'ai-2': 'folded' },
      stacks: { human: 100, 'ai-1': 0, 'ai-2': 100, 'ai-3': 100 },
    });
    expect(state.pendingPlayerIds).toContain('human');
    expect(state.pendingPlayerIds).toContain('ai-3');
    expect(state.pendingPlayerIds).toHaveLength(2);
    expect(state.currentActorId).toBe('human');
    expect(state.players.find((player) => player.playerId === 'ai-1')?.status).toBe('all-in');
    expect(state.players.find((player) => player.playerId === 'ai-2')?.status).toBe('folded');
    expect(potEligiblePlayerIds(state.positionSnapshot, state.players)).toEqual(
      expect.arrayContaining(['human', 'ai-1', 'ai-3']),
    );
    expect(potEligiblePlayerIds(state.positionSnapshot, state.players)).not.toContain('ai-2');
    expect(act(state, 'check').currentActorId).toBe('ai-3');
  });

  it('completes only after an outstanding call is answered when no further betting is possible', () => {
    const state = createRound({
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 100, 'ai-2': 0 },
      statuses: { human: 'active', 'ai-1': 'all-in', 'ai-2': 'folded' },
      stacks: { human: 100, 'ai-1': 0, 'ai-2': 100 },
    });
    expect(state.roundStatus).toBe('open');
    const result = applyBettingAction(state, commandFor(state, 'call', undefined, 'necessary-call'));
    expect(result.ok && result.state.endReason).toBe('no-further-betting-possible');
  });

  it('ends when a fold leaves only a matched active player and an all-in opponent', () => {
    const state = createRound({
      street: 'preflop',
      currentBetTo_u: 2,
      contributions: { 'ai-1': 1, 'ai-2': 2 },
      stacks: { human: 100, 'ai-1': 99, 'ai-2': 0 },
    });
    const matchedBigBlind = createRound({
      street: 'preflop',
      currentBetTo_u: 2,
      contributions: { 'ai-1': 1, 'ai-2': 2 },
      stacks: { human: 100, 'ai-1': 0, 'ai-2': 98 },
    });
    expect(act(state, 'fold').currentActorId).toBe('ai-1');
    const folded = act(matchedBigBlind, 'fold');
    expect(folded).toMatchObject({
      endReason: 'no-further-betting-possible', currentActorId: null, pendingPlayerIds: [],
    });
  });

  it('keeps the nominal BB for multiple active players and accepts an explicit actual target against a short blind', () => {
    const multiway = createRound({
      street: 'preflop', currentBetTo_u: 2,
      contributions: { 'ai-1': 1, 'ai-2': 1 },
      stacks: { 'ai-2': 0 },
    });
    expect(legalEnvelopeFor(multiway)).toMatchObject({
      callPayment_u: 2, currentBetTo_u: 2, minimumFullRaiseTo_u: 4,
    });
    const headsUp = createRound({
      count: 2, street: 'preflop', currentBetTo_u: 1,
      contributions: { human: 1, 'ai-1': 1 },
      stacks: { 'ai-1': 0 },
    });
    expect(headsUp).toMatchObject({ bigBlind_u: 2, currentBetTo_u: 1, endReason: 'no-further-betting-possible' });
  });

  it('requires only the posted short blind when a fold leaves one funded player', () => {
    const state = createRound({
      count: 4, street: 'preflop', currentBetTo_u: 2,
      contributionsInActionOrder: [0, 0, 1, 1],
      stacksInActionOrder: [100, 100, 0, 0],
    });
    expect(legalEnvelopeFor(state)?.callPayment_u).toBe(2);
    const loneResponder = act(state, 'fold');
    expect(loneResponder).toMatchObject({ currentBetTo_u: 1, lastFullRaiseIncrement_u: 2, roundStatus: 'open' });
    expect(legalEnvelopeFor(loneResponder)).toMatchObject({ callPayment_u: 1, callAvailable: true, raiseAvailable: false });
    expect(applyBettingAction(loneResponder, commandFor(loneResponder, 'call'))).toMatchObject({
      ok: true, outcome: { paid_u: 1, endReason: 'no-further-betting-possible' },
    });
  });

  it('marks WonByFold immediately and does not allow another player action', () => {
    const state = createRound({ count: 2 });
    const folded = act(state, 'fold', undefined, 'last-fold');
    expect(folded.endReason).toBe('won-by-fold');
    expect(folded.currentActorId).toBeNull();
  });

  it('resets street contributions and action records for the next street', () => {
    let state = createRound({ count: 2, bigBlind_u: 2 });
    state = act(state, 'check');
    state = act(state, 'check');
    expect(state.endReason).toBe('actions-complete');
    const next = startNextBettingStreet(state, 'turn');
    expect(next.street).toBe('turn');
    expect(next.currentBetTo_u).toBe(0);
    expect(next.lastFullRaiseIncrement_u).toBe(2);
    expect(next.players.every((player) => player.streetContribution_u === 0 && !player.hasActed)).toBe(true);
  });

  it('rejects stale revisions and tokens and applies action receipts idempotently', () => {
    const state = createRound();
    const command = commandFor(state, 'check', undefined, 'same-id');
    const accepted = applyBettingAction(state, command);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const repeated = applyBettingAction(accepted.state, command);
    expect(repeated.ok && repeated.duplicate).toBe(true);
    expect(repeated.state.revision).toBe(accepted.state.revision);

    const conflicting = applyBettingAction(accepted.state, { ...command, actionType: 'fold' });
    expect(conflicting.ok ? null : conflicting.error.code).toBe('DUPLICATE_CONFLICT');

    const nextCommand = commandFor(accepted.state, 'check', undefined, 'stale-token');
    const stale = applyBettingAction(accepted.state, { ...nextCommand, expectedStateRevision: state.revision });
    expect(stale.ok ? null : stale.error.code).toBe('STALE_STATE');
    const wrongToken = applyBettingAction(accepted.state, { ...nextCommand, decisionToken: 'old-token' });
    expect(wrongToken.ok ? null : wrongToken.error.code).toBe('STALE_STATE');
  });

  it('rejects malformed, negative, and overflowing monetary values', () => {
    const state = createRound({ bigBlind_u: 2 });
    expect(applyBettingAction(state, commandFor(state, 'bet', 1.5, 'fraction'))).toMatchObject({ ok: false, error: { code: 'NON_INTEGER_U' } });
    expect(applyBettingAction(state, commandFor(state, 'bet', Number.NaN, 'nan'))).toMatchObject({ ok: false, error: { code: 'NON_INTEGER_U' } });
    expect(applyBettingAction(state, commandFor(state, 'bet', Number.POSITIVE_INFINITY, 'infinity'))).toMatchObject({ ok: false, error: { code: 'NON_INTEGER_U' } });
    expect(applyBettingAction(state, commandFor(state, 'bet', -1, 'negative'))).toMatchObject({ ok: false, error: { code: 'INVALID_TARGET' } });
    expect(() => createRound({ stacks: { human: Number.MAX_SAFE_INTEGER, 'ai-1': Number.MAX_SAFE_INTEGER, 'ai-2': 1000 } })).toThrow(/safe integer/);
  });

  it('handles Number.MAX_SAFE_INTEGER without creating unsafe balances', () => {
    const state = createRound({
      bigBlind_u: Number.MAX_SAFE_INTEGER,
      currentBetTo_u: Number.MAX_SAFE_INTEGER,
      contributions: { human: 0, 'ai-1': 0, 'ai-2': 0 },
      stacks: { human: 1, 'ai-1': 10, 'ai-2': 10 },
    });
    const result = applyBettingAction(state, commandFor(state, 'call', undefined, 'max-safe-call'));
    expect(result.ok && result.outcome.paid_u).toBe(1);
    expect(result.ok && result.state.players.every((player) =>
      Number.isSafeInteger(player.remainingStack_u) && player.remainingStack_u >= 0 &&
      Number.isSafeInteger(player.streetContribution_u) && player.streetContribution_u >= 0,
    )).toBe(true);
  });

  it('accepts a safe short all-in raise when the full raise minimum overflows', () => {
    const opened = act(createRound({
      bigBlind_u: Number.MAX_SAFE_INTEGER,
      stacksInActionOrder: [2, 4, 1000],
    }), 'bet', 2);
    expect(legalEnvelopeFor(opened)).toMatchObject({
      minimumFullRaiseTo_u: null, raiseTargetRange: null, shortAllInRaiseTo_u: 4, raiseAvailable: true,
    });
    expect(applyBettingAction(opened, commandFor(opened, 'raise', 3))).toMatchObject({
      ok: false, error: { code: 'INVALID_TARGET' },
    });
    expect(act(opened, 'raise', 4)).toMatchObject({
      currentBetTo_u: 4, lastFullRaiseIncrement_u: Number.MAX_SAFE_INTEGER,
    });
  });

  it('uses BB to classify a complete opening bet', () => {
    const state = createRound({ bigBlind_u: 100, lastFullRaiseIncrement_u: 200 });
    expect(state.lastFullRaiseIncrement_u).toBe(100);
    expect(legalEnvelopeFor(state)?.minimumFullBetTo_u).toBe(100);
    const opened = act(state, 'bet', 100);
    expect(opened.lastFullRaiseIncrement_u).toBe(100);
    expect(legalEnvelopeFor(opened)?.minimumFullRaiseTo_u).toBe(200);
    const short = createRound({ bigBlind_u: 100, lastFullRaiseIncrement_u: 200, stacksInActionOrder: [60, 1000, 1000] });
    expect(act(short, 'bet', 60).lastFullRaiseIncrement_u).toBe(100);
  });

  it('keeps one BB as the full raise increment over an imported short opening bet', () => {
    const state = createRound({
      bigBlind_u: 100, currentBetTo_u: 60, lastFullRaiseIncrement_u: 60,
      contributions: { 'ai-2': 60 }, stacks: { 'ai-2': 0 },
    });
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(160);
    expect(applyBettingAction(state, commandFor(state, 'raise', 159))).toMatchObject({
      ok: false, error: { code: 'INVALID_TARGET' },
    });
    expect(act(state, 'raise', 160).lastFullRaiseIncrement_u).toBe(100);
  });

  it.each([179, 180])('checks personal reopening at the full 180u threshold after short raises (increase %i)', (increase) => {
    let state = createRound({ count: 4, bigBlind_u: 100, stacksInActionOrder: [1000, 280, 1000, 180 + increase] });
    state = act(state, 'bet', 180);
    state = act(state, 'raise', 280);
    const caller = state.currentActorId;
    state = act(state, 'call');
    state = act(state, 'raise', 180 + increase);
    expect(state.lastFullRaiseIncrement_u).toBe(180);
    expect(legalEnvelopeFor(state)).toMatchObject({
      actorId: 'human', hasRaiseRights: increase === 180, minimumFullRaiseTo_u: 360 + increase,
    });
    state = act(state, 'call');
    expect(legalEnvelopeFor(state)).toMatchObject({
      actorId: caller, hasRaiseRights: false, raiseAvailable: false, callGap_u: increase - 100,
    });
  });

  it('uses the nominal short BB in a multiway round and carries paid contributions to the next street', () => {
    let state = createRound({
      street: 'preflop', currentBetTo_u: 1,
      contributions: { 'ai-1': 1, 'ai-2': 1 },
      stacks: { human: 10, 'ai-1': 9, 'ai-2': 0 },
    });
    expect(legalEnvelopeFor(state)).toMatchObject({
      callPayment_u: 2, minimumFullRaiseTo_u: 4,
    });
    state = act(state, 'call');
    expect(legalEnvelopeFor(state)).toMatchObject({
      actorId: 'ai-1', playerContribution_u: 1, remainingStack_u: 9, callPayment_u: 1,
    });
    state = act(state, 'call');
    const flop = startNextBettingStreet(state, 'flop');
    expect(flop.players).toEqual(expect.arrayContaining([
      expect.objectContaining({ playerId: 'human', streetContribution_u: 0, handContribution_u: 2, remainingStack_u: 8 }),
      expect.objectContaining({ playerId: 'ai-1', streetContribution_u: 0, handContribution_u: 2, remainingStack_u: 8 }),
      expect.objectContaining({ playerId: 'ai-2', streetContribution_u: 0, handContribution_u: 1, status: 'all-in' }),
    ]));
    const bettor = flop.currentActorId;
    expect(act(flop, 'bet', 2).players.find(({ playerId }) => playerId === bettor)).toMatchObject({
      streetContribution_u: 2, handContribution_u: 4, remainingStack_u: 6,
    });
  });

  it('adds only chips actually paid by a short all-in caller to imported hand contributions', () => {
    const state = createRound({
      currentBetTo_u: 10, contributions: { human: 2, 'ai-1': 10 },
      handContributions: { human: 7 }, stacks: { human: 3 },
    });
    const result = applyBettingAction(state, commandFor(state, 'call'));
    expect(result.ok && result.outcome.paid_u).toBe(3);
    expect(result.state.players.find(({ playerId }) => playerId === 'human')).toMatchObject({
      streetContribution_u: 5, handContribution_u: 10, remainingStack_u: 0, status: 'all-in',
    });
    expect(() => createRound({ contributions: { human: 2 }, handContributions: { human: 1 }, currentBetTo_u: 2 }))
      .toThrow(/hand contribution/);
    expect(() => createRound({ handContributions: { human: Number.MAX_SAFE_INTEGER }, stacks: { human: 1 } }))
      .toThrow(/safe integer/);
  });

  it('uses the envelope version tuple and leaves no transition or success outcome on stale submissions', () => {
    const state = createRound();
    const envelope = legalEnvelopeFor(state)!;
    expect(envelope).toMatchObject({
      ruleRevision: state.ruleRevision, stateRevision: state.revision, decisionToken: state.decisionToken,
    });
    const command = {
      ...commandFor(state, 'bet', 2),
      ruleRevision: envelope.ruleRevision,
      expectedStateRevision: envelope.stateRevision,
      decisionToken: envelope.decisionToken,
    };
    for (const stale of [
      { ...command, ruleRevision: 'D01-V0.9' },
      { ...command, expectedStateRevision: command.expectedStateRevision + 1 },
      { ...command, decisionToken: 'obsolete-token' },
    ]) {
      const rejected = applyBettingAction(state, stale);
      expect(rejected).toEqual({ ok: false, state, error: { code: 'STALE_STATE', actionId: command.actionId } });
      expect(rejected.state).toBe(state);
      expect(rejected.state.actionReceipts).toHaveLength(0);
    }
    const accepted = applyBettingAction(state, command);
    expect(accepted).toMatchObject({ ok: true, duplicate: false, outcome: { paid_u: 2 } });
    expect(applyBettingAction(accepted.state, { ...command, actionId: 'old-decision' })).toMatchObject({
      ok: false, error: { code: 'STALE_STATE' },
    });
  });

  it('does not issue a LegalEnvelope to an out-of-turn player or when no one can respond to a bet', () => {
    const state = createRound({ count: 3 });
    const otherPlayer = state.players.find((player) => player.playerId !== state.currentActorId)?.playerId;
    expect(legalEnvelopeFor(state, otherPlayer)).toBeUndefined();

    const noResponder = createRound({
      count: 3,
      statuses: { human: 'active', 'ai-1': 'all-in', 'ai-2': 'folded' },
      stacks: { human: 100, 'ai-1': 0, 'ai-2': 100 },
    });
    expect(noResponder.roundStatus).toBe('complete');
    expect(noResponder.endReason).toBe('no-further-betting-possible');
  });
});
