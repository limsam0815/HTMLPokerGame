import { actionOrder, type PlayerActionStatus } from '../positions/ActionOrder';
import type { PlayerId } from '../seat-map/SeatAssignment';
import {
  type BettingPlayerState,
  type BettingRoundEndReason,
  type BettingRoundPlayerInput,
  type BettingState,
  type BettingStreet,
  type CreateBettingRoundInput,
} from './BettingTypes';

const STREET_ORDER: readonly BettingStreet[] = ['preflop', 'flop', 'turn', 'river'];

function assertAmount(value: number, label: string, allowZero = true): void {
  if (!Number.isSafeInteger(value) || value < 0 || (!allowZero && value === 0)) {
    throw new RangeError(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} safe integer in u.`);
  }
}

function makeToken(handId: string, revision: number, actorId: PlayerId | null): string | null {
  return actorId === null ? null : `${handId}:${revision}:${actorId}`;
}

function freezePlayer(player: BettingPlayerState): BettingPlayerState {
  return Object.freeze({ ...player });
}

function freezeState(state: BettingState): BettingState {
  return Object.freeze({
    ...state,
    players: Object.freeze(state.players.map(freezePlayer)),
    pendingPlayerIds: Object.freeze([...state.pendingPlayerIds]),
    actionReceipts: Object.freeze([...state.actionReceipts]),
  });
}

function playerStatuses(players: readonly BettingPlayerState[]): readonly { playerId: PlayerId; status: PlayerActionStatus }[] {
  return players.map(({ playerId, status }) => ({ playerId, status }));
}

function actionStreet(street: BettingStreet): 'preflop' | 'postflop' {
  return street === 'preflop' ? 'preflop' : 'postflop';
}

function createDecisionOrder(
  positionSnapshot: BettingState['positionSnapshot'],
  street: BettingStreet,
  players: readonly BettingPlayerState[],
): readonly PlayerId[] {
  return actionOrder(positionSnapshot, actionStreet(street), playerStatuses(players));
}

function getPlayer(players: readonly BettingPlayerState[], playerId: PlayerId): BettingPlayerState {
  const player = players.find((entry) => entry.playerId === playerId);
  if (!player) throw new RangeError(`Unknown PlayerId in betting state: ${playerId}`);
  return player;
}

function deriveRoundEnd(
  players: readonly BettingPlayerState[],
  currentBetTo_u: number,
  pendingPlayerIds: readonly PlayerId[],
): BettingRoundEndReason | null {
  const remaining = players.filter((player) => player.status !== 'folded');
  if (remaining.length <= 1) return 'won-by-fold';

  const active = players.filter((player) => player.status === 'active');
  if (active.length <= 1) {
    const needsResponse = active.some((player) => player.streetContribution_u < currentBetTo_u);
    if (needsResponse) return null;
    return 'no-further-betting-possible';
  }

  if (pendingPlayerIds.length === 0) return 'actions-complete';
  return null;
}

function createState(
  fields: Omit<BettingState, 'currentActorId' | 'decisionToken' | 'roundStatus' | 'endReason'> & {
    readonly pendingPlayerIds: readonly PlayerId[];
  },
): BettingState {
  let currentBetTo_u = fields.currentBetTo_u;
  if (fields.street === 'preflop' && currentBetTo_u <= fields.bigBlind_u) {
    const bigBlindPosition = fields.positionSnapshot.assignments.find((seat) => seat.isBigBlind);
    const bigBlind = bigBlindPosition && getPlayer(fields.players, bigBlindPosition.playerId);
    if (bigBlind?.status === 'all-in' && bigBlind.streetContribution_u < fields.bigBlind_u) {
      const activeCount = fields.players.filter((player) => player.status === 'active').length;
      if (activeCount > 1) currentBetTo_u = fields.bigBlind_u;
      if (activeCount === 1) {
        // A lone funded player can only match chips that were actually posted.
        currentBetTo_u = Math.max(...fields.players.map((player) => player.streetContribution_u));
      }
    }
  }
  const currentActorId = fields.pendingPlayerIds[0] ?? null;
  const provisional = {
    ...fields,
    currentBetTo_u,
    currentActorId,
    decisionToken: makeToken(fields.handId, fields.revision, currentActorId),
    roundStatus: 'open' as const,
    endReason: null,
  };
  const endReason = deriveRoundEnd(fields.players, currentBetTo_u, fields.pendingPlayerIds);
  if (endReason === null) return freezeState(provisional);
  return freezeState({
    ...provisional,
    currentActorId: null,
    decisionToken: null,
    pendingPlayerIds: [],
    roundStatus: 'complete',
    endReason,
  });
}

function validatePlayerInputs(
  positionSnapshot: BettingState['positionSnapshot'],
  inputs: readonly BettingRoundPlayerInput[],
): readonly BettingPlayerState[] {
  if (!Array.isArray(inputs) || inputs.length !== positionSnapshot.participantCount) {
    throw new RangeError('Betting state must contain exactly one input for each hand participant.');
  }

  const inputById = new Map<PlayerId, BettingRoundPlayerInput>();
  for (const input of inputs) {
    if (!positionSnapshot.assignments.some((assignment) => assignment.playerId === input.playerId)) {
      throw new RangeError(`Unknown betting PlayerId: ${input.playerId}`);
    }
    if (inputById.has(input.playerId)) throw new RangeError(`Duplicate betting PlayerId: ${input.playerId}`);
    assertAmount(input.streetContribution_u, `${input.playerId} street contribution`);
    const handContribution_u = input.handContribution_u ?? input.streetContribution_u;
    assertAmount(handContribution_u, `${input.playerId} hand contribution`);
    if (handContribution_u < input.streetContribution_u) {
      throw new RangeError(`${input.playerId} hand contribution cannot be below the street contribution.`);
    }
    assertAmount(input.remainingStack_u, `${input.playerId} remaining stack`);
    if (handContribution_u + input.remainingStack_u > Number.MAX_SAFE_INTEGER) {
      throw new RangeError(`${input.playerId} total available amount exceeds the safe integer range.`);
    }
    if (input.status !== undefined && !['active', 'folded', 'all-in'].includes(input.status)) {
      throw new RangeError(`Invalid status for ${input.playerId}.`);
    }
    if (input.status === 'all-in' && input.remainingStack_u !== 0) {
      throw new RangeError(`All-in player ${input.playerId} must have no remaining stack.`);
    }
    inputById.set(input.playerId, input);
  }

  const players = positionSnapshot.clockwisePlayerIds.map((playerId) => {
    const input = inputById.get(playerId);
    if (!input) throw new RangeError(`Missing betting PlayerId: ${playerId}`);
    const status = input.status ?? (input.remainingStack_u === 0 ? 'all-in' : 'active');
    if (status === 'active' && input.remainingStack_u === 0) {
      throw new RangeError(`Active player ${playerId} must have a positive remaining stack.`);
    }
    return Object.freeze({
      playerId,
      streetContribution_u: input.streetContribution_u,
      handContribution_u: input.handContribution_u ?? input.streetContribution_u,
      remainingStack_u: input.remainingStack_u,
      status,
      hasActed: false,
      lastActedContribution_u: null,
    });
  });
  const tableAmount = players.reduce(
    (total, player) => total + player.handContribution_u + player.remainingStack_u,
    0,
  );
  if (!Number.isSafeInteger(tableAmount)) {
    throw new RangeError('Total table amount exceeds the safe integer range.');
  }
  return Object.freeze(players);
}

function initialPending(
  positionSnapshot: BettingState['positionSnapshot'],
  street: BettingStreet,
  players: readonly BettingPlayerState[],
  currentBetTo_u: number,
): readonly PlayerId[] {
  const active = players.filter((player) => player.status === 'active');
  if (active.length === 0) return [];
  if (active.length === 1 && active[0].streetContribution_u >= currentBetTo_u) return [];
  return createDecisionOrder(positionSnapshot, street, players);
}

export function createBettingRound(input: CreateBettingRoundInput): BettingState {
  if (typeof input.handId !== 'string' || input.handId.trim() === '') throw new TypeError('handId is required.');
  if (typeof input.ruleRevision !== 'string' || input.ruleRevision.trim() === '') {
    throw new TypeError('ruleRevision is required.');
  }
  if (!STREET_ORDER.includes(input.street)) throw new RangeError(`Invalid betting street: ${input.street}`);
  assertAmount(input.bigBlind_u, 'bigBlind_u', false);
  assertAmount(input.currentBetTo_u, 'currentBetTo_u');
  const suppliedIncrement_u = input.lastFullRaiseIncrement_u ?? input.bigBlind_u;
  assertAmount(suppliedIncrement_u, 'lastFullRaiseIncrement_u', false);
  const lastFullRaiseIncrement_u = input.currentBetTo_u <= input.bigBlind_u
    ? input.bigBlind_u
    : Math.max(input.bigBlind_u, suppliedIncrement_u);
  const players = validatePlayerInputs(input.positionSnapshot, input.players);
  const highestContribution_u = Math.max(...players.map((player) => player.streetContribution_u));
  if (input.currentBetTo_u < highestContribution_u) {
    throw new RangeError('currentBetTo_u cannot be below any player street contribution.');
  }
  const pendingPlayerIds = initialPending(input.positionSnapshot, input.street, players, input.currentBetTo_u);
  return createState({
    handId: input.handId,
    street: input.street,
    bigBlind_u: input.bigBlind_u,
    currentBetTo_u: input.currentBetTo_u,
    lastFullRaiseIncrement_u,
    players,
    pendingPlayerIds,
    positionSnapshot: input.positionSnapshot,
    revision: 0,
    ruleRevision: input.ruleRevision,
    actionReceipts: [],
  });
}

export function startNextBettingStreet(state: BettingState, street: BettingStreet): BettingState {
  const currentIndex = STREET_ORDER.indexOf(state.street);
  if (state.roundStatus !== 'complete' || state.endReason !== 'actions-complete') {
    throw new RangeError('The next street can start only after a normally completed betting round.');
  }
  if (STREET_ORDER[currentIndex + 1] !== street) throw new RangeError('Betting streets must advance in order.');

  const players = state.players.map((player) => Object.freeze({
    ...player,
    streetContribution_u: 0,
    hasActed: false,
    lastActedContribution_u: null,
  }));
  const pendingPlayerIds = initialPending(state.positionSnapshot, street, players, 0);
  return createState({
    handId: state.handId,
    street,
    bigBlind_u: state.bigBlind_u,
    currentBetTo_u: 0,
    lastFullRaiseIncrement_u: state.bigBlind_u,
    players,
    pendingPlayerIds,
    positionSnapshot: state.positionSnapshot,
    revision: state.revision + 1,
    ruleRevision: state.ruleRevision,
    actionReceipts: state.actionReceipts,
  });
}

export function playerStateFor(state: BettingState, playerId: PlayerId): BettingPlayerState {
  return getPlayer(state.players, playerId);
}

export function endReasonFor(
  players: readonly BettingPlayerState[],
  currentBetTo_u: number,
  pendingPlayerIds: readonly PlayerId[],
): BettingRoundEndReason | null {
  return deriveRoundEnd(players, currentBetTo_u, pendingPlayerIds);
}

export function decisionOrderFor(state: BettingState): readonly PlayerId[] {
  return createDecisionOrder(state.positionSnapshot, state.street, state.players);
}

export function rotateRespondersAfter(
  state: BettingState,
  actorId: PlayerId,
  players: readonly BettingPlayerState[],
): readonly PlayerId[] {
  const order = actionOrder(state.positionSnapshot, actionStreet(state.street));
  const actorIndex = order.indexOf(actorId);
  if (actorIndex < 0) throw new RangeError(`Actor is missing from PositionSnapshot order: ${actorId}`);
  const rotated = [...order.slice(actorIndex + 1), ...order.slice(0, actorIndex + 1)];
  const activeIds = new Set(players.filter((player) => player.status === 'active').map((player) => player.playerId));
  return Object.freeze(rotated.filter((playerId) => playerId !== actorId && activeIds.has(playerId)));
}

export function freezeBettingState(state: BettingState): BettingState {
  return freezeState(state);
}

export function stateWithTransition(
  state: BettingState,
  players: readonly BettingPlayerState[],
  pendingPlayerIds: readonly PlayerId[],
  currentBetTo_u: number,
  lastFullRaiseIncrement_u: number,
  actionReceipts = state.actionReceipts,
): BettingState {
  return createState({
    ...state,
    players,
    pendingPlayerIds,
    currentBetTo_u,
    lastFullRaiseIncrement_u,
    revision: state.revision + 1,
    actionReceipts,
  });
}
