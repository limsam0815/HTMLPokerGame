import type { RandomSource } from '../cards/RandomSource';
import type { PlayerId } from '../seat-map/SeatAssignment';
import type { SeatMap } from '../seat-map/SeatMap';

export function selectInitialButton(seatMap: SeatMap, randomSource: RandomSource): PlayerId {
  if (!randomSource || typeof randomSource.nextInt !== 'function') {
    throw new TypeError('A random source with nextInt(maxExclusive) is required.');
  }
  const index = randomSource.nextInt(seatMap.playerCount);
  if (!Number.isInteger(index) || index < 0 || index >= seatMap.playerCount) {
    throw new RangeError(`Random source returned an invalid index: ${String(index)}`);
  }
  return seatMap.clockwiseAssignments()[index].playerId;
}

export function nextButtonPlayer(seatMap: SeatMap, currentButtonPlayerId: PlayerId): PlayerId {
  const currentButton = seatMap.assignmentForPlayer(currentButtonPlayerId);
  const nextSeat = seatMap.nextOccupiedSeat(currentButton.physicalSeatId);
  if (!nextSeat) throw new Error('No occupied seat is available for the next button.');
  const nextAssignment = seatMap.assignmentAt(nextSeat);
  if (!nextAssignment) throw new Error(`SeatMap reported an unoccupied next seat: ${nextSeat}`);
  return nextAssignment.playerId;
}
