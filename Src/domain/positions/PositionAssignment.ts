import type { PhysicalSeatId } from '../seat-map/PhysicalSeat';
import type { PlayerId } from '../seat-map/SeatAssignment';
import type { PokerPosition, PositionDisplayLabel } from './PokerPosition';

export interface PositionAssignment {
  readonly playerId: PlayerId;
  readonly physicalSeatId: PhysicalSeatId;
  readonly positions: readonly PokerPosition[];
  readonly displayLabel: PositionDisplayLabel;
  readonly isButton: boolean;
  readonly isSmallBlind: boolean;
  readonly isBigBlind: boolean;
}
