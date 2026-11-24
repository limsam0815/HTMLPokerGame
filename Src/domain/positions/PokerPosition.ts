export const POKER_POSITIONS = Object.freeze([
  'BTN',
  'SB',
  'BB',
  'UTG',
  'UTG+1',
  'UTG+2',
  'LJ',
  'HJ',
  'CO',
] as const);

export type PokerPosition = (typeof POKER_POSITIONS)[number];
export type PositionDisplayLabel = PokerPosition | 'BTN/SB';
