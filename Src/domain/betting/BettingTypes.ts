import type { PlayerId } from '../seat-map/SeatAssignment';
import type { PositionSnapshot } from '../positions/PositionSnapshot';

export type BettingStreet = 'preflop' | 'flop' | 'turn' | 'river';
export type BettingPlayerStatus = 'active' | 'folded' | 'all-in';
export type BettingActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise';
export type BettingRoundStatus = 'open' | 'complete';
export type BettingRoundEndReason =
  | 'actions-complete'
  | 'won-by-fold'
  | 'no-further-betting-possible';

export interface BettingPlayerState {
  readonly playerId: PlayerId;
  readonly streetContribution_u: number;
  readonly handContribution_u: number;
  readonly remainingStack_u: number;
  readonly status: BettingPlayerStatus;
  readonly hasActed: boolean;
  readonly lastActedContribution_u: number | null;
}

export interface BettingActionCommand {
  readonly actionId: string;
  readonly handId: string;
  readonly actorId: PlayerId;
  readonly decisionToken: string;
  readonly expectedStateRevision: number;
  readonly ruleRevision: string;
  readonly actionType: BettingActionType;
  readonly targetTo_u?: number;
}

export interface BettingActionOutcome {
  readonly actionId: string;
  readonly actorId: PlayerId;
  readonly actionType: BettingActionType;
  readonly paid_u: number;
  readonly resultingContribution_u: number;
  readonly resultingPlayerStatus: BettingPlayerStatus;
  readonly revision: number;
  readonly decisionToken: string | null;
  readonly roundStatus: BettingRoundStatus;
  readonly endReason: BettingRoundEndReason | null;
}

export interface BettingActionReceipt {
  readonly command: BettingActionCommand;
  readonly outcome: BettingActionOutcome;
}

export interface BettingState {
  readonly handId: string;
  readonly street: BettingStreet;
  readonly bigBlind_u: number;
  readonly currentBetTo_u: number;
  readonly lastFullRaiseIncrement_u: number;
  readonly players: readonly BettingPlayerState[];
  readonly currentActorId: PlayerId | null;
  readonly pendingPlayerIds: readonly PlayerId[];
  readonly positionSnapshot: PositionSnapshot;
  readonly revision: number;
  readonly decisionToken: string | null;
  readonly ruleRevision: string;
  readonly roundStatus: BettingRoundStatus;
  readonly endReason: BettingRoundEndReason | null;
  readonly actionReceipts: readonly BettingActionReceipt[];
}

export interface BettingRoundPlayerInput {
  readonly playerId: PlayerId;
  /** Chips already paid on this street, including any posted blind. */
  readonly streetContribution_u: number;
  /** Total chips already paid this hand. Defaults to streetContribution_u. */
  readonly handContribution_u?: number;
  /** Stack after deducting the chips already paid. */
  readonly remainingStack_u: number;
  readonly status?: BettingPlayerStatus;
}

export interface CreateBettingRoundInput {
  readonly handId: string;
  readonly street: BettingStreet;
  readonly bigBlind_u: number;
  readonly currentBetTo_u: number;
  readonly lastFullRaiseIncrement_u?: number;
  readonly ruleRevision: string;
  readonly positionSnapshot: PositionSnapshot;
  readonly players: readonly BettingRoundPlayerInput[];
}

export type BettingErrorCode =
  | 'STALE_STATE'
  | 'ACTION_NOT_AVAILABLE'
  | 'RAISE_RIGHT_CLOSED'
  | 'INVALID_TARGET'
  | 'NON_INTEGER_U'
  | 'DUPLICATE_CONFLICT';

export interface BettingActionError {
  readonly code: BettingErrorCode;
  readonly actionId: string;
}

export type BettingActionResult =
  | {
      readonly ok: true;
      readonly duplicate: boolean;
      readonly state: BettingState;
      readonly outcome: BettingActionOutcome;
    }
  | {
      readonly ok: false;
      readonly state: BettingState;
      readonly error: BettingActionError;
    };

export interface LegalTargetRange {
  readonly minTo_u: number;
  readonly maxTo_u: number;
}

export interface LegalEnvelope {
  readonly actorId: PlayerId;
  readonly street: BettingStreet;
  readonly ruleRevision: string;
  readonly stateRevision: number;
  readonly decisionToken: string;
  readonly playerContribution_u: number;
  readonly currentBetTo_u: number;
  readonly remainingStack_u: number;
  readonly callGap_u: number;
  readonly maxTargetTo_u: number;
  readonly effectiveCallTarget_u: number;
  readonly minimumFullBetTo_u: number | null;
  readonly minimumFullRaiseTo_u: number | null;
  readonly hasRaiseRights: boolean;
  readonly foldAvailable: boolean;
  readonly checkAvailable: boolean;
  readonly callAvailable: boolean;
  readonly betAvailable: boolean;
  readonly raiseAvailable: boolean;
  readonly callPayment_u: number;
  readonly betTargetRange: LegalTargetRange | null;
  readonly raiseTargetRange: LegalTargetRange | null;
  readonly shortAllInBetTo_u: number | null;
  readonly shortAllInRaiseTo_u: number | null;
  readonly bettingRoundComplete: boolean;
}
