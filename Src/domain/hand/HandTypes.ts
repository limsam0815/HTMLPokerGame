import type { BettingActionOutcome, BettingStreet } from '../betting';
import type { Card } from '../cards';
import type { PositionSnapshot } from '../positions';
import type { PlayerId } from '../seat-map';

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

export type ReadFailure = 'UNAUTHORIZED' | 'SESSION_CLOSED' | 'INVALID_CURSOR';

export type ReadResult<T> = { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ReadFailure };

export interface EventCursor {
  readonly sessionKey: string;
  readonly seq: number;
}

export interface PublicHandAccess {
  read(): ReadResult<{ readonly hand: PublicHandView; readonly cursor: EventCursor }>;
  readEvents(after: EventCursor | null): ReadResult<{
    readonly events: readonly HandEvent[];
    readonly nextCursor: EventCursor;
  }>;
}

export interface PlayerHandAccess {
  read(): ReadResult<PlayerHandView>;
}

export type BatchMode = 'Open' | 'Action' | 'DealNextStreet' | 'Showdown' | 'AutoRunout';

export interface EventMeta {
  readonly id: string;
  readonly handId: string;
  readonly seq: number;
  readonly batchId: string;
  readonly offset: number;
  readonly mode: BatchMode;
  readonly handRevision: number;
  readonly bettingRevision: number;
}

export type PublicActionOutcome = Readonly<Pick<BettingActionOutcome,
  'actorId' | 'actionId' | 'actionType' | 'paid_u' | 'resultingContribution_u' |
  'resultingPlayerStatus' | 'revision' | 'roundStatus' | 'endReason'>>;

export type HandEventPayload =
  | { readonly type: 'HoleCardsDealt'; readonly dealOrder: readonly PlayerId[] }
  | { readonly type: 'ActionCommitted'; readonly action: PublicActionOutcome }
  | { readonly type: 'HoleCardsRevealed'; readonly reveals: readonly RevealedHoleCards[] }
  | { readonly type: 'StreetDealt'; readonly street: Exclude<BettingStreet, 'preflop'>;
      readonly cards: readonly Card[] };

export type HandEvent = EventMeta & HandEventPayload;
