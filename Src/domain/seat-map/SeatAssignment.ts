import type { PhysicalSeatId } from './PhysicalSeat';

export type PlayerId = string;

export interface SeatMapPlayer {
  readonly playerId: PlayerId;
  readonly kind: 'human' | 'ai';
  readonly rosterSlot?: number;
  readonly seatBinding?: PhysicalSeatId;
}

export interface SeatAssignment {
  readonly playerId: PlayerId;
  readonly physicalSeatId: PhysicalSeatId;
  readonly kind: SeatMapPlayer['kind'];
  readonly rosterSlot?: number;
}

export interface RosterEntry {
  readonly aiId: PlayerId;
  readonly slot: number;
  readonly seatBinding?: PhysicalSeatId;
}

export interface P08RosterEntry {
  readonly ai_id: unknown;
  readonly slot: unknown;
  readonly seat_binding?: unknown;
}

export interface P08SeatMapConfig {
  readonly seat_map_version: unknown;
  readonly player_count: unknown;
  readonly ai_count: unknown;
  readonly seat_order: unknown;
  readonly roster: unknown;
}
