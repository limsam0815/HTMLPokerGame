import type { PlayerId } from '../seat-map/SeatAssignment';
import { freezeBettingState, playerStateFor, rotateRespondersAfter, stateWithTransition } from './BettingRound';
import { legalEnvelopeFor } from './LegalEnvelope';
import type {
  BettingActionCommand,
  BettingActionError,
  BettingActionOutcome,
  BettingActionReceipt,
  BettingActionResult,
  BettingActionType,
  BettingPlayerState,
  BettingState,
} from './BettingTypes';

function errorResult(state: BettingState, command: BettingActionCommand, code: BettingActionError['code']): BettingActionResult {
  return Object.freeze({
    ok: false,
    state,
    error: Object.freeze({ code, actionId: command.actionId }),
  });
}

function sameCommand(left: BettingActionCommand, right: BettingActionCommand): boolean {
  return left.actionId === right.actionId &&
    left.handId === right.handId &&
    left.actorId === right.actorId &&
    left.decisionToken === right.decisionToken &&
    left.expectedStateRevision === right.expectedStateRevision &&
    left.ruleRevision === right.ruleRevision &&
    left.actionType === right.actionType &&
    left.targetTo_u === right.targetTo_u;
}

function hasResponders(state: BettingState, actorId: PlayerId): boolean {
  return state.players.some((player) => player.playerId !== actorId && player.status === 'active');
}

function validActionType(value: unknown): value is BettingActionType {
  return value === 'fold' || value === 'check' || value === 'call' || value === 'bet' || value === 'raise';
}

function validateCommand(state: BettingState, command: BettingActionCommand): BettingActionError['code'] | null {
  if (typeof command.actionId !== 'string' || command.actionId.trim() === '' || command.handId !== state.handId) {
    return 'ACTION_NOT_AVAILABLE';
  }
  const receipt = state.actionReceipts.find((entry) => entry.command.actionId === command.actionId);
  if (receipt) return sameCommand(receipt.command, command) ? null : 'DUPLICATE_CONFLICT';
  if (state.roundStatus !== 'open' || state.currentActorId === null) return 'ACTION_NOT_AVAILABLE';
  if (command.ruleRevision !== state.ruleRevision || command.expectedStateRevision !== state.revision ||
      command.decisionToken !== state.decisionToken) return 'STALE_STATE';
  if (command.actorId !== state.currentActorId) return 'ACTION_NOT_AVAILABLE';
  if (!validActionType(command.actionType)) return 'ACTION_NOT_AVAILABLE';
  return null;
}

function isTargetInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function targetError(command: BettingActionCommand): BettingActionError['code'] | null {
  if (command.actionType !== 'bet' && command.actionType !== 'raise') {
    return command.targetTo_u === undefined ? null : 'INVALID_TARGET';
  }
  if (!isTargetInteger(command.targetTo_u)) return 'NON_INTEGER_U';
  if (command.targetTo_u < 0) return 'INVALID_TARGET';
  return null;
}

function actionAvailabilityError(
  state: BettingState,
  command: BettingActionCommand,
): BettingActionError['code'] | null {
  const envelope = legalEnvelopeFor(state, command.actorId);
  if (!envelope) return 'ACTION_NOT_AVAILABLE';

  if (command.actionType === 'fold') return envelope.foldAvailable ? null : 'ACTION_NOT_AVAILABLE';
  if (command.actionType === 'check') return envelope.checkAvailable ? null : 'ACTION_NOT_AVAILABLE';
  if (command.actionType === 'call') return envelope.callAvailable ? null : 'ACTION_NOT_AVAILABLE';
  if (command.actionType === 'bet') {
    if (state.currentBetTo_u !== 0 || !hasResponders(state, command.actorId)) return 'ACTION_NOT_AVAILABLE';
    const target = command.targetTo_u as number;
    if (target > envelope.maxTargetTo_u) return 'INVALID_TARGET';
    const inFullRange = envelope.betTargetRange !== null && target >= envelope.betTargetRange.minTo_u &&
      target <= envelope.betTargetRange.maxTo_u;
    const shortAllIn = envelope.shortAllInBetTo_u !== null && target === envelope.shortAllInBetTo_u;
    return inFullRange || shortAllIn ? null : 'INVALID_TARGET';
  }

  if (state.currentBetTo_u === 0) return 'ACTION_NOT_AVAILABLE';
  if (!envelope.hasRaiseRights) return 'RAISE_RIGHT_CLOSED';
  if (!hasResponders(state, command.actorId)) return 'ACTION_NOT_AVAILABLE';
  const target = command.targetTo_u as number;
  if (target > envelope.maxTargetTo_u) return 'INVALID_TARGET';
  const inFullRange = envelope.raiseTargetRange !== null && target >= envelope.raiseTargetRange.minTo_u &&
    target <= envelope.raiseTargetRange.maxTo_u;
  const shortAllIn = envelope.shortAllInRaiseTo_u !== null && target === envelope.shortAllInRaiseTo_u;
  return inFullRange || shortAllIn ? null : 'INVALID_TARGET';
}

function markActorActed(player: BettingPlayerState, contribution_u: number, status = player.status): BettingPlayerState {
  return Object.freeze({
    ...player,
    streetContribution_u: contribution_u,
    status,
    hasActed: true,
    lastActedContribution_u: contribution_u,
  });
}

function actionPayment(
  state: BettingState,
  player: BettingPlayerState,
  command: BettingActionCommand,
): { paid_u: number; targetContribution_u: number; currentBetTo_u: number; fullIncrement_u: number; respondersReset: boolean } {
  if (command.actionType === 'call') {
    const paid_u = Math.min(player.remainingStack_u, Math.max(0, state.currentBetTo_u - player.streetContribution_u));
    return {
      paid_u,
      targetContribution_u: player.streetContribution_u + paid_u,
      currentBetTo_u: state.currentBetTo_u,
      fullIncrement_u: state.lastFullRaiseIncrement_u,
      respondersReset: false,
    };
  }

  if (command.actionType !== 'bet' && command.actionType !== 'raise') {
    return {
      paid_u: 0,
      targetContribution_u: player.streetContribution_u,
      currentBetTo_u: state.currentBetTo_u,
      fullIncrement_u: state.lastFullRaiseIncrement_u,
      respondersReset: false,
    };
  }

  const targetTo_u = command.targetTo_u as number;
  const increment_u = targetTo_u - state.currentBetTo_u;
  const isFull = increment_u >= state.lastFullRaiseIncrement_u;
  return {
    paid_u: targetTo_u - player.streetContribution_u,
    targetContribution_u: targetTo_u,
    currentBetTo_u: targetTo_u,
    fullIncrement_u: isFull ? increment_u : state.lastFullRaiseIncrement_u,
    respondersReset: true,
  };
}

function updatedPlayers(
  state: BettingState,
  actorId: PlayerId,
  command: BettingActionCommand,
  payment: ReturnType<typeof actionPayment>,
): readonly BettingPlayerState[] {
  const actor = playerStateFor(state, actorId);
  const newStack = actor.remainingStack_u - payment.paid_u;
  const resultStatus = command.actionType === 'fold'
    ? 'folded'
    : newStack === 0 && payment.paid_u > 0
      ? 'all-in'
      : actor.status;
  return Object.freeze(state.players.map((player) => player.playerId === actorId
    ? markActorActed(
        Object.freeze({
          ...player,
          remainingStack_u: newStack,
          handContribution_u: player.handContribution_u + payment.paid_u,
        }),
        payment.targetContribution_u,
        resultStatus,
      )
    : player));
}

function actionOutcome(
  command: BettingActionCommand,
  payment: ReturnType<typeof actionPayment>,
  players: readonly BettingPlayerState[],
  state: BettingState,
): BettingActionOutcome {
  const actor = playerStateFor({ ...state, players }, command.actorId);
  return Object.freeze({
    actionId: command.actionId,
    actorId: command.actorId,
    actionType: command.actionType,
    paid_u: payment.paid_u,
    resultingContribution_u: actor.streetContribution_u,
    resultingPlayerStatus: actor.status,
    revision: state.revision,
    decisionToken: state.decisionToken,
    roundStatus: state.roundStatus,
    endReason: state.endReason,
  });
}

export function applyBettingAction(state: BettingState, command: BettingActionCommand): BettingActionResult {
  const existingReceipt = state.actionReceipts.find((receipt) => receipt.command.actionId === command.actionId);
  if (existingReceipt) {
    return sameCommand(existingReceipt.command, command)
      ? Object.freeze({ ok: true, duplicate: true, state, outcome: existingReceipt.outcome })
      : { ok: false, state, error: Object.freeze({ code: 'DUPLICATE_CONFLICT', actionId: command.actionId }) };
  }

  const commandError = validateCommand(state, command);
  if (commandError) return errorResult(state, command, commandError);
  const invalidTarget = targetError(command);
  if (invalidTarget) return errorResult(state, command, invalidTarget);
  const unavailable = actionAvailabilityError(state, command);
  if (unavailable) return errorResult(state, command, unavailable);

  const actor = playerStateFor(state, command.actorId);
  const payment = actionPayment(state, actor, command);
  const players = updatedPlayers(state, command.actorId, command, payment);
  const pendingPlayerIds = payment.respondersReset
    ? rotateRespondersAfter(state, command.actorId, players)
    : Object.freeze(state.pendingPlayerIds.filter((playerId) => playerId !== command.actorId &&
        players.find((player) => player.playerId === playerId)?.status === 'active'));

  const nextState = stateWithTransition(
    state,
    players,
    pendingPlayerIds,
    payment.currentBetTo_u,
    payment.fullIncrement_u,
  );
  const outcome = actionOutcome(command, payment, players, nextState);
  const receipt: BettingActionReceipt = Object.freeze({
    command: Object.freeze({ ...command }),
    outcome,
  });
  const finalState = freezeBettingState({
    ...nextState,
    actionReceipts: Object.freeze([...state.actionReceipts, receipt]),
  });
  return Object.freeze({ ok: true, duplicate: false, state: finalState, outcome });
}
