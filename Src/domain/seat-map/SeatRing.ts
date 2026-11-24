import type { PhysicalSeatId } from './PhysicalSeat';
import type { SeatAssignment } from './SeatAssignment';
import type { SeatMap } from './SeatMap';

export function walkOccupiedSeats(seatMap: SeatMap, startSeat: PhysicalSeatId): readonly SeatAssignment[] {
  return seatMap.clockwiseAssignments(startSeat);
}
