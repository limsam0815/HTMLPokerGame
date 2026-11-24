import type { PlayerId } from '../seat-map/SeatAssignment';
import type { PositionSnapshot } from './PositionSnapshot';

export type PlayerActionStatus = 'active' | 'folded' | 'all-in';
export type ActionStreet = 'preflop' | 'postflop';

export interface PlayerActionState {
  readonly playerId: PlayerId;
  readonly status: PlayerActionStatus;
}

function validateStates(
  snapshot: PositionSnapshot,
  states: readonly PlayerActionState[],
): ReadonlyMap<PlayerId, PlayerActionStatus> {
  if (!Array.isArray(states) || states.length !== snapshot.participantCount) {
    throw new RangeError('Action state must contain exactly one entry for each hand participant.');
  }
  const stateByPlayer = new Map<PlayerId, PlayerActionStatus>();
  for (const state of states) {
    if (!snapshot.assignments.some((assignment) => assignment.playerId === state.playerId)) {
      throw new RangeError(`Unknown action-state PlayerId: ${state.playerId}`);
    }
    if (stateByPlayer.has(state.playerId)) throw new RangeError(`Duplicate action state for ${state.playerId}.`);
    if (state.status !== 'active' && state.status !== 'folded' && state.status !== 'all-in') {
      throw new RangeError(`Invalid action status for ${state.playerId}.`);
    }
    stateByPlayer.set(state.playerId, state.status);
  }
  return stateByPlayer;
}

export function actionOrder(
  snapshot: PositionSnapshot,
  street: ActionStreet,
  states: readonly PlayerActionState[] = snapshot.assignments.map((assignment) => ({
    playerId: assignment.playerId,
    status: 'active' as const,
  })),
): readonly PlayerId[] {
  if (street !== 'preflop' && street !== 'postflop') throw new RangeError(`Invalid action street: ${street}`);
  const stateByPlayer = validateStates(snapshot, states);
  const firstActor = street === 'preflop' ? snapshot.preflopFirstActor : snapshot.postflopFirstActor;
  const firstIndex = snapshot.clockwisePlayerIds.indexOf(firstActor);
  const ordered: PlayerId[] = [];
  for (let offset = 0; offset < snapshot.clockwisePlayerIds.length; offset += 1) {
    const playerId = snapshot.clockwisePlayerIds[(firstIndex + offset) % snapshot.clockwisePlayerIds.length];
    if (stateByPlayer.get(playerId) === 'active') ordered.push(playerId);
  }
  return Object.freeze(ordered);
}

export function potEligiblePlayerIds(
  snapshot: PositionSnapshot,
  states: readonly PlayerActionState[],
): readonly PlayerId[] {
  const stateByPlayer = validateStates(snapshot, states);
  return Object.freeze(snapshot.clockwisePlayerIds.filter((playerId) => stateByPlayer.get(playerId) !== 'folded'));
}
