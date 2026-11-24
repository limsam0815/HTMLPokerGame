import {
  DEFAULT_SEAT_MAP_DEFINITION,
  D03_AI_SEAT_ORDER,
  D03_SEAT_MAP_VERSION,
  type SeatMapDefinition,
  validateSeatMapDefinition,
} from './SeatMapDefinition';
import { isPhysicalSeatId, type PhysicalSeatId } from './PhysicalSeat';
import type {
  P08RosterEntry,
  P08SeatMapConfig,
  PlayerId,
  RosterEntry,
  SeatAssignment,
  SeatMapPlayer,
} from './SeatAssignment';

export interface SeatMapRosterInput {
  readonly humanPlayerId: PlayerId;
  readonly roster: readonly RosterEntry[];
  readonly definition?: SeatMapDefinition;
}

function freezeAssignment(assignment: SeatAssignment): SeatAssignment {
  return Object.freeze(assignment);
}

function validatePlayerId(playerId: unknown): asserts playerId is PlayerId {
  if (typeof playerId !== 'string' || playerId.trim() === '') {
    throw new TypeError('PlayerId must be a non-empty string.');
  }
}

export class SeatMap {
  public readonly definition: SeatMapDefinition;
  public readonly assignments: readonly SeatAssignment[];

  private constructor(definition: SeatMapDefinition, assignments: readonly SeatAssignment[]) {
    this.definition = Object.freeze({
      ...definition,
      physicalSeats: Object.freeze([...definition.physicalSeats]),
      clockwiseOrder: Object.freeze([...definition.clockwiseOrder]),
      aiSeatOrder: Object.freeze([...definition.aiSeatOrder]),
    });
    this.assignments = Object.freeze(assignments.map(freezeAssignment));
    Object.freeze(this);
  }

  public static create(
    players: readonly SeatMapPlayer[],
    definition: SeatMapDefinition = DEFAULT_SEAT_MAP_DEFINITION,
  ): SeatMap {
    validateSeatMapDefinition(definition);
    if (!Array.isArray(players) || players.length < 2 || players.length > 9) {
      throw new RangeError('A SeatMap requires between two and nine players.');
    }

    const playerIds = players.map((player) => player.playerId);
    playerIds.forEach(validatePlayerId);
    if (new Set(playerIds).size !== playerIds.length) {
      throw new RangeError('A PlayerId cannot occupy more than one seat.');
    }
    const humans = players.filter((player) => player.kind === 'human');
    const ais = players.filter((player) => player.kind === 'ai');
    if (humans.length !== 1) {
      throw new RangeError('A SeatMap requires exactly one human player.');
    }
    if (ais.length !== players.length - 1) {
      throw new RangeError('AI count must equal total players minus one.');
    }
    if (humans[0].seatBinding !== undefined && humans[0].seatBinding !== definition.humanSeat) {
      throw new RangeError('The human player must use the configured human seat.');
    }

    const assignments: SeatAssignment[] = [
      {
        playerId: humans[0].playerId,
        physicalSeatId: definition.humanSeat,
        kind: 'human',
      },
    ];
    const sortedAis = ais.map((player, index) => ({ player, index })).sort((left, right) => {
      const leftSlot = left.player.rosterSlot ?? left.index + 1;
      const rightSlot = right.player.rosterSlot ?? right.index + 1;
      return leftSlot - rightSlot;
    });
    const rosterSlots = sortedAis.map(({ player, index }) => player.rosterSlot ?? index + 1);
    if (new Set(rosterSlots).size !== rosterSlots.length || rosterSlots.some((slot, index) => slot !== index + 1)) {
      throw new RangeError('AI roster slots must be a unique contiguous sequence starting at one.');
    }

    sortedAis.forEach(({ player }, index) => {
      const physicalSeatId = definition.aiSeatOrder[index];
      if (player.seatBinding !== undefined && player.seatBinding !== physicalSeatId) {
        throw new RangeError(`AI ${player.playerId} is bound to the wrong physical seat.`);
      }
      assignments.push({
        playerId: player.playerId,
        physicalSeatId,
        kind: 'ai',
        rosterSlot: index + 1,
      });
    });
    return new SeatMap(definition, assignments);
  }

  public static fromRoster(input: SeatMapRosterInput): SeatMap {
    validatePlayerId(input.humanPlayerId);
    if (!Array.isArray(input.roster) || input.roster.length < 1 || input.roster.length > 8) {
      throw new RangeError('A roster must contain between one and eight AI entries.');
    }
    const players: SeatMapPlayer[] = [
      { playerId: input.humanPlayerId, kind: 'human' },
      ...input.roster.map((entry) => ({
        playerId: entry.aiId,
        kind: 'ai' as const,
        rosterSlot: entry.slot,
        seatBinding: entry.seatBinding,
      })),
    ];
    return SeatMap.create(players, input.definition ?? DEFAULT_SEAT_MAP_DEFINITION);
  }

  public static fromP08Roster(
    humanPlayerId: PlayerId,
    roster: readonly P08RosterEntry[],
    definition: SeatMapDefinition = DEFAULT_SEAT_MAP_DEFINITION,
  ): SeatMap {
    const parsedRoster: RosterEntry[] = roster.map((entry) => {
      if (typeof entry.ai_id !== 'string' || typeof entry.slot !== 'number' || !Number.isInteger(entry.slot)) {
        throw new TypeError('P08 roster entries require string ai_id and integer slot fields.');
      }
      if (!isPhysicalSeatId(entry.seat_binding)) {
        throw new TypeError('P08 roster entries require a valid seat_binding field.');
      }
      return { aiId: entry.ai_id, slot: entry.slot, seatBinding: entry.seat_binding };
    });
    return SeatMap.fromRoster({ humanPlayerId, roster: parsedRoster, definition });
  }

  public static fromP08Config(humanPlayerId: PlayerId, config: P08SeatMapConfig): SeatMap {
    if (config.seat_map_version !== D03_SEAT_MAP_VERSION) {
      throw new RangeError(`Unsupported P08 seat_map_version: ${String(config.seat_map_version)}`);
    }
    const seatOrder = typeof config.seat_order === 'string' ? [config.seat_order] : config.seat_order;
    if (!Array.isArray(seatOrder) || seatOrder.length < 1 || seatOrder.length > D03_AI_SEAT_ORDER.length) {
      throw new TypeError('P08 seat_order must be one to eight physical seats.');
    }
    const expectedOrder = D03_AI_SEAT_ORDER.slice(0, seatOrder.length);
    if (expectedOrder.some((seat, index) => seat !== seatOrder[index])) {
      throw new RangeError('P08 seat_order does not match the approved D03 fill sequence.');
    }
    if (!Array.isArray(config.roster) || config.roster.length !== seatOrder.length) {
      throw new RangeError('P08 roster length must match seat_order length.');
    }
    return SeatMap.fromP08Roster(humanPlayerId, config.roster, DEFAULT_SEAT_MAP_DEFINITION);
  }

  public get playerCount(): number {
    return this.assignments.length;
  }

  public get occupiedSeats(): readonly PhysicalSeatId[] {
    return Object.freeze(this.assignments.map((assignment) => assignment.physicalSeatId));
  }

  public assignmentForPlayer(playerId: PlayerId): SeatAssignment {
    const assignment = this.assignments.find((candidate) => candidate.playerId === playerId);
    if (!assignment) throw new RangeError(`Unknown PlayerId: ${playerId}`);
    return assignment;
  }

  public assignmentAt(seatId: PhysicalSeatId): SeatAssignment | undefined {
    return this.assignments.find((assignment) => assignment.physicalSeatId === seatId);
  }

  public isOccupied(seatId: PhysicalSeatId): boolean {
    return this.assignmentAt(seatId) !== undefined;
  }

  public clockwiseSeat(seatId: PhysicalSeatId, steps = 1): PhysicalSeatId {
    const index = this.definition.clockwiseOrder.indexOf(seatId);
    if (index < 0 || !Number.isInteger(steps) || steps < 0) {
      throw new RangeError('clockwiseSeat requires a known seat and non-negative integer steps.');
    }
    return this.definition.clockwiseOrder[(index + steps) % this.definition.clockwiseOrder.length];
  }

  public nextOccupiedSeat(seatId: PhysicalSeatId): PhysicalSeatId | undefined {
    for (let step = 1; step <= this.definition.clockwiseOrder.length; step += 1) {
      const candidate = this.clockwiseSeat(seatId, step);
      if (this.isOccupied(candidate)) return candidate;
    }
    return undefined;
  }

  public clockwiseAssignments(startSeat: PhysicalSeatId = this.definition.clockwiseOrder[0]): readonly SeatAssignment[] {
    if (!this.definition.clockwiseOrder.includes(startSeat)) throw new RangeError(`Unknown physical seat: ${startSeat}`);
    const ordered: SeatAssignment[] = [];
    for (let step = 0; step < this.definition.clockwiseOrder.length; step += 1) {
      const assignment = this.assignmentAt(this.clockwiseSeat(startSeat, step));
      if (assignment) ordered.push(assignment);
    }
    return Object.freeze(ordered);
  }
}
