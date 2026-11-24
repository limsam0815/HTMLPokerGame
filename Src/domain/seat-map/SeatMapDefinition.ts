import { PHYSICAL_SEAT_IDS, type PhysicalSeatId, isPhysicalSeatId } from './PhysicalSeat';

export const D03_SEAT_MAP_VERSION = 'D03-B-V1.0';
export const D03_CLOCKWISE_ORDER: readonly PhysicalSeatId[] = PHYSICAL_SEAT_IDS;
export const D03_AI_SEAT_ORDER: readonly PhysicalSeatId[] = Object.freeze([
  'P4',
  'P5',
  'P2',
  'P7',
  'P3',
  'P6',
  'P1',
  'P8',
]);

export const SUPPORTED_SEAT_MAP_VERSIONS: readonly string[] = Object.freeze([D03_SEAT_MAP_VERSION]);

export interface SeatMapDefinition {
  readonly version: string;
  readonly physicalSeats: readonly PhysicalSeatId[];
  readonly clockwiseOrder: readonly PhysicalSeatId[];
  readonly humanSeat: PhysicalSeatId;
  readonly aiSeatOrder: readonly PhysicalSeatId[];
}

export const DEFAULT_SEAT_MAP_DEFINITION: SeatMapDefinition = Object.freeze({
  version: D03_SEAT_MAP_VERSION,
  physicalSeats: PHYSICAL_SEAT_IDS,
  clockwiseOrder: D03_CLOCKWISE_ORDER,
  humanSeat: 'P0',
  aiSeatOrder: D03_AI_SEAT_ORDER,
});

function hasUniqueValues(values: readonly PhysicalSeatId[]): boolean {
  return new Set(values).size === values.length;
}

export function validateSeatMapDefinition(definition: SeatMapDefinition): void {
  if (!definition || typeof definition !== 'object') {
    throw new TypeError('SeatMapDefinition is required.');
  }
  if (!Array.isArray(definition.physicalSeats) || !Array.isArray(definition.clockwiseOrder) || !Array.isArray(definition.aiSeatOrder)) {
    throw new TypeError('SeatMapDefinition seat collections must be arrays.');
  }
  if (!SUPPORTED_SEAT_MAP_VERSIONS.includes(definition.version)) {
    throw new RangeError(`Unsupported SeatMapDefinition version: ${String(definition.version)}`);
  }
  if (definition.physicalSeats.length !== PHYSICAL_SEAT_IDS.length || !hasUniqueValues(definition.physicalSeats)) {
    throw new RangeError('SeatMapDefinition must contain nine unique physical seats.');
  }
  if (definition.physicalSeats.some((seat) => !isPhysicalSeatId(seat))) {
    throw new RangeError('SeatMapDefinition contains an invalid physical seat.');
  }
  if (definition.clockwiseOrder.length !== PHYSICAL_SEAT_IDS.length || !hasUniqueValues(definition.clockwiseOrder)) {
    throw new RangeError('SeatMapDefinition.clockwiseOrder must contain nine unique seats.');
  }
  if (definition.clockwiseOrder.some((seat) => !definition.physicalSeats.includes(seat))) {
    throw new RangeError('SeatMapDefinition.clockwiseOrder contains a seat outside physicalSeats.');
  }
  if (!definition.physicalSeats.every((seat) => definition.clockwiseOrder.includes(seat))) {
    throw new RangeError('SeatMapDefinition.clockwiseOrder must cover every physical seat.');
  }
  if (
    PHYSICAL_SEAT_IDS.some((seat, index) => seat !== definition.physicalSeats[index]) ||
    D03_CLOCKWISE_ORDER.some((seat, index) => seat !== definition.clockwiseOrder[index])
  ) {
    throw new RangeError('SeatMapDefinition must preserve the approved D03 physical seat order.');
  }
  if (!definition.physicalSeats.includes(definition.humanSeat)) {
    throw new RangeError('SeatMapDefinition.humanSeat must be a physical seat.');
  }
  if (definition.aiSeatOrder.length !== 8 || !hasUniqueValues(definition.aiSeatOrder)) {
    throw new RangeError('SeatMapDefinition.aiSeatOrder must contain eight unique seats.');
  }
  if (definition.aiSeatOrder.includes(definition.humanSeat)) {
    throw new RangeError('The human seat cannot be an AI seat.');
  }
  if (definition.aiSeatOrder.some((seat) => !definition.physicalSeats.includes(seat))) {
    throw new RangeError('SeatMapDefinition.aiSeatOrder contains a seat outside physicalSeats.');
  }
  if (D03_AI_SEAT_ORDER.some((seat, index) => seat !== definition.aiSeatOrder[index])) {
    throw new RangeError('SeatMapDefinition.aiSeatOrder must preserve the approved D03 fill sequence.');
  }
}
