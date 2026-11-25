import type { BettingState, BettingStreet } from '../betting';
import type { Card, RandomSource } from '../cards';
import type { PositionSnapshot } from '../positions';
import type { PlayerId, SeatMap } from '../seat-map';

export type HoleCards = readonly [Card, Card];

export interface RevealedHoleCards {
  readonly playerId: PlayerId;
  readonly cards: HoleCards;
}

export interface PublicHandView {
  readonly handId: string;
  readonly revision: number;
  readonly street: BettingStreet;
  readonly positionSnapshot: PositionSnapshot;
  readonly participantIds: readonly PlayerId[];
  readonly communityCards: readonly Card[];
  readonly revealedPlayerIds: readonly PlayerId[];
  readonly revealedHoleCards: readonly RevealedHoleCards[];
}

export interface PlayerHandView extends PublicHandView {
  readonly viewerId: PlayerId;
  readonly ownHoleCards: HoleCards;
}

export interface StartHandInput {
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly positionSnapshot: PositionSnapshot;
  readonly randomSource: RandomSource;
}

export interface HandCommand {
  readonly handId: string;
  readonly expectedRevision: number;
}

type RevealBettingState = Pick<BettingState, 'handId' | 'positionSnapshot' | 'street' | 'roundStatus' | 'endReason'> & {
  readonly players: readonly Pick<BettingState['players'][number], 'playerId' | 'status'>[];
};

export interface RevealHoleCardsCommand extends HandCommand {
  readonly playerIds: readonly PlayerId[];
  readonly eligiblePlayerIds: readonly PlayerId[];
  /** The coordinator supplies the current committed betting state and the approved reveal list. */
  readonly bettingState: RevealBettingState;
}

export type HandErrorCode =
  | 'INVALID_HAND_ID'
  | 'POSITION_MISMATCH'
  | 'HAND_MISMATCH'
  | 'STALE_STATE'
  | 'INVALID_STREET'
  | 'INVALID_BOARD'
  | 'INSUFFICIENT_CARDS'
  | 'DUPLICATE_CARD'
  | 'INVALID_CARD_STATE'
  | 'UNKNOWN_PLAYER'
  | 'INVALID_REVEAL'
  | 'ALREADY_REVEALED';

export class HandError extends Error {
  public constructor(public readonly code: HandErrorCode, message: string) {
    super(message);
    this.name = 'HandError';
  }
}
