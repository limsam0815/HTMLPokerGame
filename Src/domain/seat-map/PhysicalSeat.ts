export const PHYSICAL_SEAT_IDS = Object.freeze([
  'P0',
  'P1',
  'P2',
  'P3',
  'P4',
  'P5',
  'P6',
  'P7',
  'P8',
] as const);

export type PhysicalSeatId = (typeof PHYSICAL_SEAT_IDS)[number];

export function isPhysicalSeatId(value: unknown): value is PhysicalSeatId {
  return typeof value === 'string' && (PHYSICAL_SEAT_IDS as readonly string[]).includes(value);
}
