import type { PokerPosition, PositionDisplayLabel } from './PokerPosition';

// Each row maps occupied seats in physical clockwise order, starting at the BTN.
const CLOCKWISE_POSITIONS_BY_PLAYER_COUNT: Readonly<Record<number, readonly (readonly PokerPosition[])[]>> =
  Object.freeze({
    2: Object.freeze([Object.freeze(['BTN', 'SB'] as const), Object.freeze(['BB'] as const)]),
    3: Object.freeze([Object.freeze(['BTN'] as const), Object.freeze(['SB'] as const), Object.freeze(['BB'] as const)]),
    4: Object.freeze([
      Object.freeze(['BTN'] as const),
      Object.freeze(['SB'] as const),
      Object.freeze(['BB'] as const),
      Object.freeze(['CO'] as const),
    ]),
    5: Object.freeze([
      Object.freeze(['BTN'] as const),
      Object.freeze(['SB'] as const),
      Object.freeze(['BB'] as const),
      Object.freeze(['UTG'] as const),
      Object.freeze(['CO'] as const),
    ]),
    6: Object.freeze([
      Object.freeze(['BTN'] as const),
      Object.freeze(['SB'] as const),
      Object.freeze(['BB'] as const),
      Object.freeze(['UTG'] as const),
      Object.freeze(['HJ'] as const),
      Object.freeze(['CO'] as const),
    ]),
    7: Object.freeze([
      Object.freeze(['BTN'] as const),
      Object.freeze(['SB'] as const),
      Object.freeze(['BB'] as const),
      Object.freeze(['UTG'] as const),
      Object.freeze(['LJ'] as const),
      Object.freeze(['HJ'] as const),
      Object.freeze(['CO'] as const),
    ]),
    8: Object.freeze([
      Object.freeze(['BTN'] as const),
      Object.freeze(['SB'] as const),
      Object.freeze(['BB'] as const),
      Object.freeze(['UTG'] as const),
      Object.freeze(['UTG+1'] as const),
      Object.freeze(['LJ'] as const),
      Object.freeze(['HJ'] as const),
      Object.freeze(['CO'] as const),
    ]),
    9: Object.freeze([
      Object.freeze(['BTN'] as const),
      Object.freeze(['SB'] as const),
      Object.freeze(['BB'] as const),
      Object.freeze(['UTG'] as const),
      Object.freeze(['UTG+1'] as const),
      Object.freeze(['UTG+2'] as const),
      Object.freeze(['LJ'] as const),
      Object.freeze(['HJ'] as const),
      Object.freeze(['CO'] as const),
    ]),
  });

export function clockwisePositionsForPlayerCount(playerCount: number): readonly (readonly PokerPosition[])[] {
  const positions = CLOCKWISE_POSITIONS_BY_PLAYER_COUNT[playerCount];
  if (!positions) throw new RangeError(`Unsupported player count: ${playerCount}`);
  return positions;
}

export function preflopPositionsInActionOrder(playerCount: number): readonly PositionDisplayLabel[] {
  const clockwise = clockwisePositionsForPlayerCount(playerCount);
  if (playerCount === 2) return Object.freeze(['BTN/SB', 'BB']);
  return Object.freeze([...clockwise.slice(3), ...clockwise.slice(0, 3)].flat());
}

export function postflopPositionsInActionOrder(playerCount: number): readonly PositionDisplayLabel[] {
  const clockwise = clockwisePositionsForPlayerCount(playerCount);
  if (playerCount === 2) return Object.freeze(['BB', 'BTN/SB']);
  return Object.freeze([...clockwise.slice(1), ...clockwise.slice(0, 1)].flat());
}
