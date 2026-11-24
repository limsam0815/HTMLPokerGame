import { describe, expect, it } from 'vitest';
import { applyBettingAction, createBettingRound, legalEnvelopeFor, type BettingActionType, type BettingState, type BettingStreet } from '../../Src/domain/betting';
import { actionOrder, createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

function round(options: {
  readonly count?: number;
  readonly street?: BettingStreet;
  readonly bigBlind_u?: number;
  readonly currentBetTo_u?: number;
  readonly contributions?: Readonly<Record<string, number>>;
  readonly stacks?: Readonly<Record<string, number>>;
  readonly stacksInActionOrder?: readonly number[];
  readonly statuses?: Readonly<Record<string, 'active' | 'folded' | 'all-in'>>;
} = {}): BettingState {
  const count = options.count ?? 4;
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: count - 1 }, (_, index) => ({ playerId: `ai-${index + 1}`, kind: 'ai' as const, rosterSlot: index + 1 })),
  ]);
  const actionStreet = (options.street ?? 'flop') === 'preflop' ? 'preflop' : 'postflop';
  const positionSnapshot = seatMap.assignments
    .map((assignment) => createPositionSnapshot(seatMap, assignment.playerId))
    .find((snapshot) => actionOrder(snapshot, actionStreet)[0] === 'human');
  if (!positionSnapshot) throw new Error('Could not place the human at the first action position.');
  const firstPass = actionOrder(positionSnapshot, actionStreet);
  return createBettingRound({
    handId: 'contract-hand',
    street: options.street ?? 'flop',
    bigBlind_u: options.bigBlind_u ?? 100,
    currentBetTo_u: options.currentBetTo_u ?? 0,
    ruleRevision: 'D01-V1.0',
    positionSnapshot,
    players: positionSnapshot.clockwisePlayerIds.map((playerId) => ({
      playerId,
      streetContribution_u: options.contributions?.[playerId] ?? 0,
      remainingStack_u: options.stacks?.[playerId] ?? options.stacksInActionOrder?.[firstPass.indexOf(playerId)] ?? 1000,
      status: options.statuses?.[playerId],
    })),
  });
}

function submit(state: BettingState, actionType: BettingActionType, targetTo_u?: number, actionId = `contract-${state.revision}`): BettingState {
  if (state.currentActorId === null || state.decisionToken === null) throw new Error('No current actor.');
  const result = applyBettingAction(state, {
    actionId,
    handId: state.handId,
    actorId: state.currentActorId,
    decisionToken: state.decisionToken,
    expectedStateRevision: state.revision,
    ruleRevision: state.ruleRevision,
    actionType,
    ...(targetTo_u === undefined ? {} : { targetTo_u }),
  });
  if (!result.ok) throw new Error(`Contract action failed: ${result.error.code}`);
  return result.state;
}

describe('D01 approved betting contracts', () => {
  it('covers D01-09 with a final check or raise option for the unraised big blind', () => {
    let state = round({
      count: 3, street: 'preflop', currentBetTo_u: 100, contributions: { 'ai-1': 50, 'ai-2': 100 },
    });
    state = submit(state, 'call');
    state = submit(state, 'call');
    expect(state.positionSnapshot.positionForPlayer(state.currentActorId!).isBigBlind).toBe(true);
    expect(legalEnvelopeFor(state)).toMatchObject({ checkAvailable: true, callAvailable: false, raiseAvailable: true });
    expect(submit(state, 'check').endReason).toBe('actions-complete');
    expect(submit(state, 'raise', 200).currentBetTo_u).toBe(200);
  });

  it('covers D01-11 with an opening bet of at least one BB or the entire short stack', () => {
    const unopened = round();
    expect(legalEnvelopeFor(unopened)).toMatchObject({
      minimumFullBetTo_u: 100, betTargetRange: { minTo_u: 100, maxTo_u: 1000 }, shortAllInBetTo_u: null,
    });
    expect(() => submit(unopened, 'bet', 99)).toThrow('INVALID_TARGET');
    expect(submit(unopened, 'bet', 100).currentBetTo_u).toBe(100);

    const short = round({ stacks: { human: 60 } });
    expect(legalEnvelopeFor(short)).toMatchObject({ betTargetRange: null, shortAllInBetTo_u: 60 });
    expect(() => submit(short, 'bet', 59)).toThrow('INVALID_TARGET');
    expect(submitResult(short, 'bet', 60)).toMatchObject({ paid_u: 60, resultingPlayerStatus: 'all-in' });
  });

  it('covers D01-10, D01-12 and BET-01 through BET-03 minimum full raise increments', () => {
    expect(legalEnvelopeFor(round({ street: 'preflop', bigBlind_u: 100, currentBetTo_u: 100 }))?.minimumFullRaiseTo_u).toBe(200);
    let state = round({
      bigBlind_u: 100,
      currentBetTo_u: 100,
      contributions: { human: 100, 'ai-1': 100, 'ai-2': 100, 'ai-3': 100 },
    });
    state = submit(state, 'raise', 280, 'bet-02');
    expect(state.lastFullRaiseIncrement_u).toBe(180);
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(460);
    state = submit(state, 'raise', 600, 'bet-03');
    expect(state.lastFullRaiseIncrement_u).toBe(320);
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(920);
  });

  it('covers BET-04 and BET-05 with cumulative targets and distinct Call payments', () => {
    const state = round({
      count: 3,
      currentBetTo_u: 100,
      contributions: { human: 50, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 600, 'ai-1': 1000, 'ai-2': 1000 },
    });
    const actor = state.currentActorId;
    expect(actor).toBe('human');
    const envelope = legalEnvelopeFor(state);
    expect(envelope?.callGap_u).toBe(50);
    expect(envelope?.maxTargetTo_u).toBe(650);
    const call = submitResult(state, 'call', undefined, 'bet-04-call');
    expect(call.paid_u).toBe(50);
    const raise = submitResult(state, 'raise', 300, 'bet-04-raise');
    expect(raise.paid_u).toBe(250);
    expect(raise.resultingContribution_u).toBe(300);
    expect(submit(state, 'raise', 300).players.find(({ playerId }) => playerId === actor)?.remainingStack_u).toBe(350);

    let bigBlind = round({
      count: 3, street: 'preflop', currentBetTo_u: 100,
      contributions: { 'ai-1': 50, 'ai-2': 100 }, stacks: { 'ai-2': 600 },
    });
    bigBlind = submit(bigBlind, 'raise', 200);
    bigBlind = submit(bigBlind, 'call');
    expect(legalEnvelopeFor(bigBlind)).toMatchObject({
      playerContribution_u: 100, callGap_u: 100, remainingStack_u: 600, minimumFullRaiseTo_u: 300,
    });
    expect(submitResult(bigBlind, 'call').paid_u).toBe(100);
    expect(submitResult(bigBlind, 'raise', 300).paid_u).toBe(200);
  });

  it('covers D01-13, D01-17 through D01-19 and BET-06 through BET-10 all-in target rules', () => {
    const lessThanCall = round({
      count: 3,
      currentBetTo_u: 1000,
      contributions: { human: 0, 'ai-1': 1000, 'ai-2': 1000 },
      stacks: { human: 600, 'ai-1': 1000, 'ai-2': 1000 },
    });
    expect(legalEnvelopeFor(lessThanCall)?.callPayment_u).toBe(600);
    expect(legalEnvelopeFor(lessThanCall)?.raiseAvailable).toBe(false);
    expect(submitResult(lessThanCall, 'call')).toMatchObject({ paid_u: 600, resultingPlayerStatus: 'all-in' });

    const equalCall = round({
      count: 3,
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 100, 'ai-1': 1000, 'ai-2': 1000 },
    });
    expect(legalEnvelopeFor(equalCall)?.callPayment_u).toBe(100);
    expect(legalEnvelopeFor(equalCall)?.raiseAvailable).toBe(false);
    expect(submitResult(equalCall, 'call')).toMatchObject({ paid_u: 100, resultingPlayerStatus: 'all-in' });

    const shortRaise = round({
      count: 3,
      currentBetTo_u: 100,
      contributions: { human: 0, 'ai-1': 100, 'ai-2': 100 },
      stacks: { human: 150, 'ai-1': 1000, 'ai-2': 1000 },
    });
    expect(legalEnvelopeFor(shortRaise)?.shortAllInRaiseTo_u).toBe(150);
    expect(() => submit(shortRaise, 'raise', 120)).toThrow('INVALID_TARGET');
    expect(submitResult(shortRaise, 'raise', 150)).toMatchObject({ paid_u: 150, resultingPlayerStatus: 'all-in' });

    let closed = round({ count: 3, stacksInActionOrder: [250, 160, 1000] });
    closed = submit(closed, 'bet', 100);
    closed = submit(closed, 'raise', 160);
    closed = submit(closed, 'call');
    expect(legalEnvelopeFor(closed)).toMatchObject({ hasRaiseRights: false, raiseAvailable: false, callAvailable: true });
    expect(() => submit(closed, 'raise', 250)).toThrow('RAISE_RIGHT_CLOSED');

    const first = round({ count: 3, bigBlind_u: 100, stacks: { human: 1000, 'ai-1': 60, 'ai-2': 1000 } });
    const checked = submit(first, 'check', undefined, 'bet-10-check');
    const shortBet = submit(checked, 'bet', 60, 'bet-10-short-bet');
    expect(legalEnvelopeFor(shortBet)?.minimumFullRaiseTo_u).toBe(160);
    expect(legalEnvelopeFor(shortBet)?.raiseAvailable).toBe(true);
  });

  it('covers D01-14, D01-15, RAISE-01 and RAISE-02 for acted and unacted players', () => {
    let state = round({ count: 4, bigBlind_u: 100, stacksInActionOrder: [1000, 160, 1000, 1000] });
    state = submit(state, 'bet', 100, 'raise-01-open');
    state = submit(state, 'raise', 160, 'raise-01-short');
    expect(legalEnvelopeFor(state)?.hasRaiseRights).toBe(true);
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(260);
    state = submit(state, 'call', undefined, 'raise-01-c-call');
    state = submit(state, 'call', undefined, 'raise-01-d-call');
    expect(legalEnvelopeFor(state)?.hasRaiseRights).toBe(false);
  });

  it('covers D01-16 and RAISE-03 through RAISE-06 cumulative reopening and personal thresholds', () => {
    let state = round({ count: 4, bigBlind_u: 100, stacksInActionOrder: [1000, 160, 200, 1000] });
    state = submit(state, 'bet', 100, 'raise-03-open');
    state = submit(state, 'raise', 160, 'raise-03-short-a');
    expect(state.lastFullRaiseIncrement_u).toBe(100);
    state = submit(state, 'raise', 200, 'raise-03-short-b');
    expect(state.lastFullRaiseIncrement_u).toBe(100);
    state = submit(state, 'call', undefined, 'raise-03-d-call');
    expect(legalEnvelopeFor(state)?.hasRaiseRights).toBe(true);
    expect(legalEnvelopeFor(state)?.minimumFullRaiseTo_u).toBe(300);

    let personal = round({ count: 4, bigBlind_u: 100, stacksInActionOrder: [1000, 160, 1000, 200] });
    personal = submit(personal, 'bet', 100, 'raise-04-open');
    personal = submit(personal, 'raise', 160, 'raise-04-short-a');
    personal = submit(personal, 'call', undefined, 'raise-04-c-call');
    const caller = personal.actionReceipts.at(-1)?.command.actorId;
    personal = submit(personal, 'raise', 200, 'raise-04-short-b');
    expect(legalEnvelopeFor(personal)).toMatchObject({ actorId: 'human', hasRaiseRights: true });
    personal = submit(personal, 'call', undefined, 'raise-04-a-call');
    expect(personal.currentActorId).toBe(caller);
    expect(legalEnvelopeFor(personal)?.hasRaiseRights).toBe(false);

    let checked = round({ count: 3, bigBlind_u: 100, stacks: { human: 1000, 'ai-1': 60, 'ai-2': 1000 } });
    checked = submit(checked, 'check', undefined, 'raise-05-check');
    checked = submit(checked, 'bet', 60, 'raise-05-short-bet');
    checked = submit(checked, 'call', undefined, 'raise-05-call');
    expect(legalEnvelopeFor(checked)?.hasRaiseRights).toBe(false);

    let reopened = round({ count: 3, bigBlind_u: 100, stacks: { human: 1000, 'ai-1': 60, 'ai-2': 1000 } });
    reopened = submit(reopened, 'check', undefined, 'raise-06-check');
    reopened = submit(reopened, 'bet', 60, 'raise-06-short-bet');
    reopened = submit(reopened, 'raise', 160, 'raise-06-full-raise');
    expect(legalEnvelopeFor(reopened)?.hasRaiseRights).toBe(true);
    expect(legalEnvelopeFor(reopened)?.minimumFullRaiseTo_u).toBe(260);
  });

  it('returns a successful outcome for contract actions', () => {
    const state = round({ count: 2 });
    const result = submitResult(state, 'check', undefined, 'd01-smoke');
    expect(result.actionType).toBe('check');
    expect(result.paid_u).toBe(0);
  });
});

function submitResult(state: BettingState, actionType: BettingActionType, targetTo_u?: number, actionId = `result-${state.revision}`) {
  if (state.currentActorId === null || state.decisionToken === null) throw new Error('No current actor.');
  const result = applyBettingAction(state, {
    actionId,
    handId: state.handId,
    actorId: state.currentActorId,
    decisionToken: state.decisionToken,
    expectedStateRevision: state.revision,
    ruleRevision: state.ruleRevision,
    actionType,
    ...(targetTo_u === undefined ? {} : { targetTo_u }),
  });
  if (!result.ok) throw new Error(`Contract action failed: ${result.error.code}`);
  return result.outcome;
}
