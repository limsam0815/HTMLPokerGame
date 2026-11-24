import type { PlayerId } from '../seat-map/SeatAssignment';
import type { SeatMap } from '../seat-map/SeatMap';
import type { PositionAssignment } from './PositionAssignment';
import { clockwisePositionsForPlayerCount } from './PositionRules';
import type { PokerPosition } from './PokerPosition';

function freezePosition(assignment: PositionAssignment): PositionAssignment {
  return Object.freeze({ ...assignment, positions: Object.freeze([...assignment.positions]) });
}

export class PositionSnapshot {
  public readonly seatMapVersion: string;
  public readonly participantCount: number;
  public readonly buttonPlayerId: PlayerId;
  public readonly buttonSeatId: PositionAssignment['physicalSeatId'];
  public readonly assignments: readonly PositionAssignment[];
  public readonly clockwisePlayerIds: readonly PlayerId[];
  public readonly preflopFirstActor: PlayerId;
  public readonly postflopFirstActor: PlayerId;

  public constructor(
    seatMapVersion: string,
    buttonPlayerId: PlayerId,
    buttonSeatId: PositionAssignment['physicalSeatId'],
    assignments: readonly PositionAssignment[],
    clockwisePlayerIds: readonly PlayerId[],
    preflopFirstActor: PlayerId,
    postflopFirstActor: PlayerId,
  ) {
    this.seatMapVersion = seatMapVersion;
    this.participantCount = assignments.length;
    this.buttonPlayerId = buttonPlayerId;
    this.buttonSeatId = buttonSeatId;
    this.assignments = Object.freeze(assignments.map(freezePosition));
    this.clockwisePlayerIds = Object.freeze([...clockwisePlayerIds]);
    this.preflopFirstActor = preflopFirstActor;
    this.postflopFirstActor = postflopFirstActor;
    Object.freeze(this);
  }

  public positionForPlayer(playerId: PlayerId): PositionAssignment {
    const assignment = this.assignments.find((candidate) => candidate.playerId === playerId);
    if (!assignment) throw new RangeError(`Unknown PlayerId: ${playerId}`);
    return assignment;
  }

  public positionsForPlayer(playerId: PlayerId): readonly PokerPosition[] {
    return this.positionForPlayer(playerId).positions;
  }
}

export function createPositionSnapshot(seatMap: SeatMap, buttonPlayerId: PlayerId): PositionSnapshot {
  const button = seatMap.assignmentForPlayer(buttonPlayerId);
  const clockwiseAssignments = seatMap.clockwiseAssignments(button.physicalSeatId);
  const rolesByOffset = clockwisePositionsForPlayerCount(seatMap.playerCount);
  const assignments = clockwiseAssignments.map((seatAssignment, index) => {
    const positions = rolesByOffset[index];
    return {
      playerId: seatAssignment.playerId,
      physicalSeatId: seatAssignment.physicalSeatId,
      positions,
      displayLabel: positions.length === 2 ? 'BTN/SB' as const : positions[0],
      isButton: positions.includes('BTN'),
      isSmallBlind: positions.includes('SB'),
      isBigBlind: positions.includes('BB'),
    };
  });
  const firstActor = (after: 'BB' | 'BTN'): PlayerId => {
    const start = assignments.findIndex((assignment) => assignment.positions.includes(after));
    if (start < 0) throw new Error(`Position snapshot is missing ${after}.`);
    return assignments[(start + 1) % assignments.length].playerId;
  };
  return new PositionSnapshot(
    seatMap.definition.version,
    buttonPlayerId,
    button.physicalSeatId,
    assignments,
    clockwiseAssignments.map((assignment) => assignment.playerId),
    firstActor('BB'),
    firstActor('BTN'),
  );
}
