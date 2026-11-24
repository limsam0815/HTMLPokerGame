import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { applyBettingAction, createBettingRound, legalEnvelopeFor, type BettingActionType, type BettingState } from '../../Src/domain/betting';
import { actionOrder, createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const PROPERTY_RUNS = 200;

function verifyRuns(property: fc.IProperty<unknown[]>): void {
  const details = fc.check(property, { numRuns: PROPERTY_RUNS, seed: 20261124 });
  expect(details.failed).toBe(false);
  expect(details.numRuns).toBe(PROPERTY_RUNS);
}

function makeState(options: {
  readonly count?: number;
  readonly bigBlind_u?: number;
  readonly currentBetTo_u?: number;
  readonly contributions?: Readonly<Record<string, number>>;
  readonly stacks?: Readonly<Record<string, number>>;
  readonly statuses?: Readonly<Record<string, 'active' | 'folded' | 'all-in'>>;
} = {}): BettingState {
  const count = options.count ?? 3;
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: count - 1 }, (_, index) => ({ playerId: `ai-${index + 1}`, kind: 'ai' as const, rosterSlot: index + 1 })),
  ]);
  const positionSnapshot = seatMap.assignments
    .map((assignment) => createPositionSnapshot(seatMap, assignment.playerId))
    .find((snapshot) => actionOrder(snapshot, 'postflop')[0] === 'human');
  if (!positionSnapshot) throw new Error('Could not place the human at the first action position.');
  return createBettingRound({
    handId: 'property-hand',
    street: 'flop',
    bigBlind_u: options.bigBlind_u ?? 2,
    currentBetTo_u: options.currentBetTo_u ?? 0,
    ruleRevision: 'D01-V1.0',
    positionSnapshot,
    players: positionSnapshot.clockwisePlayerIds.map((playerId) => ({
      playerId,
      streetContribution_u: options.contributions?.[playerId] ?? 0,
      remainingStack_u: options.stacks?.[playerId] ?? 1000,
      status: options.statuses?.[playerId],
    })),
  });
}

function command(state: BettingState, actionType: BettingActionType, targetTo_u?: number, actionId = `property-${state.revision}`) {
  if (state.currentActorId === null || state.decisionToken === null) throw new Error('No action is available.');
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

function submit(state: BettingState, actionType: BettingActionType, targetTo_u?: number, actionId?: string) {
  const result = applyBettingAction(state, command(state, actionType, targetTo_u, actionId));
  if (!result.ok) throw new Error(`Property action failed: ${result.error.code}`);
  return result;
}

describe('betting engine fast-check properties', () => {
  it('keeps every remaining balance and contribution non-negative after an action', () => {
    verifyRuns(fc.property(fc.integer({ min: 1, max: 1000 }), (stack) => {
      const state = makeState({ stacks: { [stateActorId('human')]: stack } });
      const actor = state.currentActorId;
      if (actor === null) throw new Error('Missing actor.');
      const target = stack < 2 ? stack : 2;
      const result = submit(state, 'bet', target);
      expect(result.state.players.every((player) => player.remainingStack_u >= 0 && player.streetContribution_u >= 0)).toBe(true);
    }));
  });

  it('keeps all monetary state as non-negative safe integers', () => {
    verifyRuns(fc.property(fc.integer({ min: 2, max: 10000 }), (stack) => {
      const state = makeState({ stacks: { human: stack, 'ai-1': stack + 1, 'ai-2': stack + 2 } });
      const result = submit(state, 'bet', 2);
      expect(result.state.players.every((player) =>
        Number.isSafeInteger(player.streetContribution_u) && player.streetContribution_u >= 0 &&
        Number.isSafeInteger(player.remainingStack_u) && player.remainingStack_u >= 0,
      )).toBe(true);
    }));
  });

  it('pays Call exactly min(S, C)', () => {
    verifyRuns(fc.property(
      fc.integer({ min: 1, max: 10000 }),
      fc.integer({ min: 1, max: 10000 }),
      (callGap, stack) => {
        const state = makeState({
          currentBetTo_u: callGap,
          stacks: { human: stack, 'ai-1': 0, 'ai-2': 0 },
          statuses: { human: 'active', 'ai-1': 'all-in', 'ai-2': 'all-in' },
          contributions: { 'ai-1': callGap },
        });
        const result = submit(state, 'call');
        expect(result.outcome.paid_u).toBe(Math.min(stack, callGap));
      },
    ));
  });

  it('pays Bet exactly T minus P', () => {
    verifyRuns(fc.property(fc.integer({ min: 2, max: 10000 }), (target) => {
      const state = makeState({ bigBlind_u: 2, stacks: { human: target + 5, 'ai-1': 10001, 'ai-2': 10001 } });
      const result = submit(state, 'bet', target);
      expect(result.outcome.paid_u).toBe(target);
      expect(result.outcome.resultingContribution_u).toBe(target);
    }));
  });

  it('pays Raise exactly T minus a nonzero prior contribution', () => {
    verifyRuns(fc.property(
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 102, max: 1000 }),
      (priorContribution, target) => {
        const state = makeState({
          currentBetTo_u: 100, contributions: { human: priorContribution, 'ai-1': 100 },
        });
        const result = submit(state, 'raise', target);
        expect(result.outcome.paid_u).toBe(target - priorContribution);
        expect(result.outcome.resultingContribution_u).toBe(target);
      },
    ));
  });

  it('never lowers the effective call target within a street', () => {
    verifyRuns(fc.property(fc.integer({ min: 0, max: 200 }), (extra) => {
      let state = makeState({ count: 3, bigBlind_u: 2 });
      const targets = [state.currentBetTo_u];
      state = submit(state, 'bet', 2).state;
      targets.push(state.currentBetTo_u);
      state = submit(state, 'raise', 4 + extra).state;
      targets.push(state.currentBetTo_u);
      expect(targets[1]).toBeGreaterThanOrEqual(targets[0]);
      expect(targets[2]).toBeGreaterThanOrEqual(targets[1]);
    }));
  });

  it('updates the full increment for a full bet and preserves it after a short all-in raise', () => {
    verifyRuns(fc.property(fc.integer({ min: 121, max: 239 }), (shortStack) => {
      let state = makeState({
        bigBlind_u: 100,
        stacks: { human: 1000, 'ai-1': shortStack, 'ai-2': 1000 },
      });
      state = submit(state, 'bet', 120).state;
      expect(state.lastFullRaiseIncrement_u).toBe(120);
      state = submit(state, 'raise', shortStack).state;
      expect(state.lastFullRaiseIncrement_u).toBe(120);
      state = submit(state, 'raise', shortStack + 125).state;
      expect(state.lastFullRaiseIncrement_u).toBe(125);
    }));
  });

  it('matches the per-player Raise Rights formula', () => {
    verifyRuns(fc.property(fc.integer({ min: 1, max: 100 }), (shortIncrease) => {
      let state = makeState({
        bigBlind_u: 100,
        stacks: { human: 1000, 'ai-1': 100 + shortIncrease, 'ai-2': 1000 },
      });
      state = submit(state, 'bet', 100).state;
      state = submit(state, 'raise', 100 + shortIncrease).state;
      state = submit(state, 'call').state;
      const envelope = legalEnvelopeFor(state);
      const actor = state.players.find((player) => player.playerId === state.currentActorId);
      if (!actor || !envelope) throw new Error('Expected a current player.');
      const expected = !actor.hasActed || (
        actor.lastActedContribution_u !== null &&
        state.currentBetTo_u - actor.lastActedContribution_u >= state.lastFullRaiseIncrement_u
      );
      expect(envelope.hasRaiseRights).toBe(expected);
    }));
  });

  it('lets each player act once before the round ends when there is no new bet', () => {
    verifyRuns(fc.property(fc.integer({ min: 2, max: 9 }), (count) => {
      let state = makeState({ count });
      const actors: string[] = [];
      while (state.roundStatus === 'open') {
        if (state.currentActorId === null) throw new Error('Open round must have an actor.');
        actors.push(state.currentActorId);
        state = submit(state, 'check').state;
      }
      expect(new Set(actors).size).toBe(count);
      expect(actors).toHaveLength(count);
      expect(actors).toEqual(actionOrder(state.positionSnapshot, 'postflop'));
    }));
  });

  it('never places Folded or All-in players in the action queue', () => {
    verifyRuns(fc.property(fc.boolean(), (thirdIsAllIn) => {
      const state = makeState({
        statuses: { human: 'active', 'ai-1': 'active', 'ai-2': thirdIsAllIn ? 'all-in' : 'folded' },
        stacks: { human: 100, 'ai-1': 100, 'ai-2': thirdIsAllIn ? 0 : 100 },
      });
      expect(state.pendingPlayerIds.every((playerId) =>
        state.players.find((player) => player.playerId === playerId)?.status === 'active',
      )).toBe(true);
      expect(state.currentActorId === null || state.players.find((player) => player.playerId === state.currentActorId)?.status === 'active').toBe(true);
    }));
  });

  it('does not mutate balances or revision when the same ActionId is replayed', () => {
    verifyRuns(fc.property(fc.integer({ min: 2, max: 10000 }), (stack) => {
      const state = makeState({ stacks: { human: stack, 'ai-1': 10001, 'ai-2': 10001 } });
      const submittedCommand = command(state, 'bet', 2, 'stable-action-id');
      const accepted = applyBettingAction(state, submittedCommand);
      if (!accepted.ok) throw new Error(`Expected success, received ${accepted.error.code}`);
      const repeated = applyBettingAction(accepted.state, submittedCommand);
      expect(repeated.ok && repeated.duplicate).toBe(true);
      expect(repeated.state.revision).toBe(accepted.state.revision);
      expect(repeated.state.players).toEqual(accepted.state.players);
    }));
  });
});

function stateActorId(playerId: string): string {
  return playerId;
}
