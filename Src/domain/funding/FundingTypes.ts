import type { BettingActionType } from '../betting/BettingTypes';
import type { PhysicalSeatId } from '../seat-map/PhysicalSeat';
import type { PlayerId, SeatMapPlayer } from '../seat-map/SeatAssignment';
import type { SettlementAudit, SettlementPayout, SettlementRefund, SettlementResult } from '../settlement/SettlementCalculator';

export type AmountU = number;
export const DISPLAY_POINTS_PER_U = 10;

export function isFundingAmount(value: unknown): value is AmountU {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function toDisplayPoints(amount_u: AmountU): number {
  if (!isFundingAmount(amount_u) || amount_u > Math.floor(Number.MAX_SAFE_INTEGER / DISPLAY_POINTS_PER_U)) {
    throw new RangeError('Amount cannot be represented as safe integer display points');
  }
  return amount_u === 0 ? 0 : amount_u * DISPLAY_POINTS_PER_U;
}

export interface FundingVersions {
  readonly ledgerVersion: number;
  readonly rootRevision: number;
}

interface ExpectedFundingVersions {
  readonly expectedLedgerVersion: number;
  readonly expectedRootRevision: number;
}

export interface FundingSeat {
  readonly playerId: PlayerId;
  readonly physicalSeatId: PhysicalSeatId;
}

export interface ChallengePlayer extends FundingSeat {
  readonly playerKind: SeatMapPlayer['kind'];
  readonly initial_u: AmountU;
}

export interface PlayerAccount extends ChallengePlayer {
  readonly available_u: AmountU;
  readonly buyInCount: number;
  readonly totalInjected_u: AmountU;
}

export interface HandFundingIdentity {
  readonly challengeId: string;
  readonly sessionKey: string;
  readonly handId: string;
}

// These data shapes accept the original B1 and C facts without depending on their private modules.
interface HandVersion {
  readonly sessionKey: string;
  readonly handId: string;
  readonly handRevision: number;
  readonly bettingRevision: number;
  readonly ruleRevision: string;
}

export interface HandCommandReceipt {
  readonly commandId: string;
  readonly version: HandVersion;
  readonly batchId: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export interface TerminalFundingSource extends HandVersion {
  readonly challengeId: string;
  readonly seatMapVersion: string;
  readonly handoffId: string;
  readonly cursor: { readonly sessionKey: string; readonly seq: number };
}

export interface TerminalFundingPlan {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly source: TerminalFundingSource;
  readonly contributions: readonly { readonly playerId: PlayerId; readonly handContribution_u: AmountU }[];
  readonly refunds: readonly SettlementRefund[];
  readonly pots: readonly {
    readonly potIndex: number;
    readonly amount_u: AmountU;
    readonly eligiblePlayerIds: readonly PlayerId[];
    readonly winnerIds: readonly PlayerId[];
    readonly payouts: readonly SettlementPayout[];
  }[];
  readonly totals: Readonly<Pick<SettlementResult,
    'totalContributions_u' | 'totalRefunds_u' | 'totalPots_u' | 'totalPayouts_u'>>;
  readonly audit: SettlementAudit;
}

export interface SettlementPlanReadPort {
  read(): { readonly status: 'WAITING' } | { readonly status: 'READY'; readonly plan: TerminalFundingPlan } |
    { readonly status: 'REJECTED' | 'UNAUTHORIZED' | 'STALE_SOURCE' };
}

declare const settlementBindingBrand: unique symbol;
export type SettlementBinding = { readonly [settlementBindingBrand]: true };

export interface PreparedSettlement {
  readonly candidate: FundingCandidate;
  readonly originalPlan: TerminalFundingPlan;
  readonly transaction: FundingTransaction;
  readonly receipt: SettlementFundingReceipt;
  readonly evidence: TerminalFundingEvidence;
}

export interface OpeningPlayer extends FundingSeat {
  readonly initial_u: AmountU;
}

export interface PlayerPayment {
  readonly playerId: PlayerId;
  readonly amount_u: AmountU;
}

export type HandEscrow = HandFundingIdentity & {
  readonly openingKey: string;
  readonly ruleRevision: string;
  readonly seatMapVersion: string;
  readonly buttonSeatId: PhysicalSeatId;
  readonly players: readonly OpeningPlayer[];
  readonly initialTotal_u: AmountU;
  readonly paidByPlayer_u: readonly PlayerPayment[];
} & (
  | { readonly status: 'OPEN'; readonly held_u: AmountU }
  | { readonly status: 'SETTLED'; readonly held_u: 0 }
);

interface PlayerEndpoint {
  readonly kind: 'PLAYER';
  readonly playerId: PlayerId;
}

interface EscrowEndpoint {
  readonly kind: 'ESCROW';
  readonly sessionKey: string;
  readonly handId: string;
}

interface InitializationSource { readonly kind: 'CHALLENGE_INITIALIZATION' }
interface BuyInSource { readonly kind: 'CHALLENGE_BUY_IN' }

export type LedgerEndpoint = PlayerEndpoint | EscrowEndpoint | InitializationSource | BuyInSource;

export interface BlindPayment extends FundingSeat {
  readonly blind: 'SB' | 'BB';
  readonly amount_u: AmountU;
  readonly from: PlayerEndpoint;
  readonly to: EscrowEndpoint;
}

export interface InitializeIdentity {
  readonly type: 'INITIALIZE';
  readonly challengeId: string;
}

export interface OpenHandIdentity {
  readonly type: 'OPEN_HAND';
  readonly challengeId: string;
  readonly openingKey: string;
  readonly handId: string;
}

export interface ActionScope extends HandFundingIdentity, FundingSeat {
  readonly type: 'ACTION';
  readonly generation: number;
}

export interface ActionIdentity extends ActionScope {
  readonly actionId: string;
}

export interface SettleHandIdentity extends HandFundingIdentity {
  readonly type: 'SETTLE_HAND';
}

export type FundingIdentity = InitializeIdentity | OpenHandIdentity | ActionIdentity | SettleHandIdentity;
export type FundingScope = InitializeIdentity | OpenHandIdentity | ActionScope;

declare const permitBrand: unique symbol;
declare const candidateBrand: unique symbol;
export type FundingPermit = { readonly [permitBrand]: true };
export type FundingCandidate = { readonly [candidateBrand]: true };

export interface FundingConfiguration {
  readonly configurationId: string;
  readonly configurationVersion: string;
  readonly ruleRevision: string;
}

export interface InitializeRequest extends ExpectedFundingVersions, FundingConfiguration {
  readonly identity: InitializeIdentity;
  readonly players: readonly ChallengePlayer[];
}

export interface OpenHandRequest extends ExpectedFundingVersions {
  readonly identity: OpenHandIdentity;
  readonly sessionKey: string;
  readonly ruleRevision: string;
  readonly seatMapVersion: string;
  readonly buttonSeatId: PhysicalSeatId;
  readonly players: readonly OpeningPlayer[];
  readonly blinds: readonly BlindPayment[];
  readonly handBoundaryRef?: never;
  readonly buyIns?: never;
}

export interface ActionRequest extends ExpectedFundingVersions {
  readonly identity: ActionIdentity;
  readonly action: BettingActionType;
  readonly targetTo_u?: AmountU;
  readonly paid_u: AmountU;
  readonly fromHandRevision: number;
  readonly toHandRevision: number;
  readonly fromBettingRevision: number;
  readonly toBettingRevision: number;
  readonly ruleRevision: string;
  readonly seatMapVersion: string;
}

export interface SettleHandRequest extends ExpectedFundingVersions {
  readonly identity: SettleHandIdentity;
  readonly plan: TerminalFundingPlan;
}

export type FundingRequest = InitializeRequest | OpenHandRequest | ContinuationOpenHandRequest | ActionRequest;

type NormalizedValue = string | number | boolean | null | readonly NormalizedValue[];
export type NormalizedFundingPayload = readonly [
  schema: 's2-06d-funding-v1',
  operation: FundingIdentity['type'],
  ...fields: readonly NormalizedValue[],
];

export interface NormalizedFundingRequest {
  readonly payload: NormalizedFundingPayload;
  readonly canonical: string;
}

export type NormalizedSettlementPayload = readonly [
  schema: 's2-06d-funding-v1',
  operation: 'SETTLE_HAND',
  key: string,
  challengeId: string,
  expectedVersions: readonly [ledgerVersion: number, rootRevision: number],
  planSchemaVersion: 1,
  planId: string,
  source: readonly [
    sessionKey: string, handId: string, handRevision: number, bettingRevision: number,
    ruleRevision: string, seatMapVersion: string, handoffId: string, cursorSessionKey: string, cursorSeq: number,
  ],
  contributions: readonly (readonly [playerId: PlayerId, amount_u: AmountU])[],
  refunds: readonly (readonly [
    playerId: PlayerId, amount_u: AmountU, fromThreshold_u: AmountU, throughThreshold_u: AmountU,
  ])[],
  pots: readonly (readonly [
    potIndex: number, amount_u: AmountU, eligiblePlayerIds: readonly PlayerId[], winnerIds: readonly PlayerId[],
    payouts: readonly (readonly [playerId: PlayerId, amount_u: AmountU])[],
  ])[],
  totals: readonly [contributions_u: AmountU, refunds_u: AmountU, pots_u: AmountU, payouts_u: AmountU],
  audit: readonly [
    contributionConserved: boolean, payoutConserved: boolean, everyPotConserved: boolean, noSingleContributorPot: boolean,
  ],
];

interface LedgerEntryBase extends FundingVersions, FundingSeat {
  readonly entryId: string;
  readonly transactionId: string;
  readonly sequence: number;
  readonly challengeId: string;
  readonly amount_u: AmountU;
}

interface HandLedgerEntry extends LedgerEntryBase, HandFundingIdentity {
  readonly openingKey: string;
}

export type LedgerEntry =
  | (LedgerEntryBase & { readonly type: 'INITIALIZE'; readonly from: InitializationSource; readonly to: PlayerEndpoint })
  | (HandLedgerEntry & {
      readonly type: 'BLIND'; readonly blind: 'SB' | 'BB'; readonly from: PlayerEndpoint; readonly to: EscrowEndpoint;
    })
  | (HandLedgerEntry & {
      readonly type: 'ACTION'; readonly actionId: string; readonly from: PlayerEndpoint; readonly to: EscrowEndpoint;
    })
  | (HandLedgerEntry & {
      readonly type: 'BUY_IN';
      readonly from: BuyInSource;
      readonly to: PlayerEndpoint;
      readonly handBoundaryRef: HandBoundaryRef;
      readonly eventId: string;
    })
  | (HandLedgerEntry & {
      readonly type: 'REFUND';
      readonly from: EscrowEndpoint;
      readonly to: PlayerEndpoint;
      readonly planId: string;
      readonly fromThreshold_u: AmountU;
      readonly throughThreshold_u: AmountU;
    })
  | (HandLedgerEntry & {
      readonly type: 'PAYOUT';
      readonly from: EscrowEndpoint;
      readonly to: PlayerEndpoint;
      readonly planId: string;
      readonly potIndex: number;
    });

export interface ZeroAmountRecord {
  readonly recordId: string;
  readonly identity: ActionIdentity;
  readonly action: 'fold' | 'check';
  readonly amount_u: 0;
}

export interface FundingReceipt extends ExpectedFundingVersions {
  readonly identity: FundingIdentity;
  readonly normalizedRequest: NormalizedFundingRequest;
  readonly committedLedgerVersion: number;
  readonly committedRootRevision: number;
  readonly transactionId: string;
  readonly entryIds: readonly string[];
  readonly buyIns?: readonly BuyInApplied[];
  readonly zeroAmountRecord?: ZeroAmountRecord;
  readonly accounts: readonly PlayerAccount[];
  readonly escrow?: HandEscrow;
}

export interface OpeningFundingReceipt extends FundingReceipt {
  readonly identity: OpenHandIdentity;
  readonly escrow: HandEscrow & { readonly status: 'OPEN' };
  readonly openingReceipt: HandCommandReceipt;
  readonly buyIns: readonly BuyInApplied[];
}

export interface ActionFundingReceipt extends FundingReceipt {
  readonly identity: ActionIdentity;
  readonly ownerReceipt: HandCommandReceipt;
}

export interface FundingTransaction {
  readonly transactionId: string;
  readonly key: string;
  readonly receipt: FundingReceipt;
}

export interface FundingIdempotencyRecord {
  readonly key: string;
  readonly transactionId: string;
  readonly identity: FundingIdentity;
  readonly normalizedRequest: NormalizedFundingRequest;
}

export interface HandBoundaryRef extends HandFundingIdentity {
  readonly fundingTransactionId: string;
  readonly handSettledEventId: string;
  readonly authorityReference: string;
  readonly ruleRevision: string;
}

export interface ContinuationOpenHandRequest extends Omit<OpenHandRequest, 'handBoundaryRef' | 'buyIns'> {
  readonly handBoundaryRef: HandBoundaryRef;
  readonly buyIns: readonly (FundingSeat & { readonly amount_u: AmountU })[];
}

export interface BuyInApplied extends FundingVersions {
  readonly type: 'BuyInApplied';
  readonly eventId: string;
  readonly aiId: PlayerId;
  readonly amount_u: AmountU;
  readonly handBoundaryRef: HandBoundaryRef;
  readonly stateRevision: number;
  readonly challengeId: string;
  readonly physicalSeatId: PhysicalSeatId;
  readonly openingTransactionId: string;
}

export interface ContinuationRegistration {
  readonly handBoundaryRef: HandBoundaryRef;
  readonly openingKey: string;
  readonly openingTransactionId: string;
  readonly buyIns: readonly BuyInApplied[];
}

export function handSettledEventId({ challengeId, sessionKey, handId }: HandFundingIdentity): string {
  return JSON.stringify(['s2-06d-hand-settled-v1', challengeId, sessionKey, handId]);
}

export interface HandSettledEvent extends HandFundingIdentity {
  readonly schemaVersion: 1;
  readonly type: 'HandSettled';
  readonly eventId: string;
  readonly planId: string;
  readonly source: TerminalFundingSource;
  readonly fundingTransactionId: string;
  readonly committedLedgerVersion: number;
  readonly committedRootRevision: number;
  readonly finalAccounts: readonly PlayerAccount[];
}

export interface HandSettledOutboxItem extends HandFundingIdentity {
  readonly eventId: string;
  readonly fundingTransactionId: string;
  readonly normalizedEvent: string;
  readonly event: HandSettledEvent;
}

export interface SettlementFundingReceipt extends FundingReceipt {
  readonly identity: SettleHandIdentity;
  readonly normalizedRequest: NormalizedFundingRequest & { readonly payload: NormalizedSettlementPayload };
  readonly planId: string;
  readonly source: TerminalFundingSource;
  readonly handSettledEventId: string;
  readonly escrow: HandEscrow & { readonly status: 'SETTLED' };
}

export interface TerminalFundingEvidence {
  readonly schemaVersion: 1;
  readonly identity: SettleHandIdentity;
  readonly plan: TerminalFundingPlan;
  readonly openingReceipt: OpeningFundingReceipt;
  readonly actionReceipts: readonly ActionFundingReceipt[];
  readonly entries: readonly LedgerEntry[];
  readonly transactions: readonly FundingTransaction[];
  readonly idempotency: readonly FundingIdempotencyRecord[];
  readonly accountsBefore: readonly PlayerAccount[];
  readonly escrowBefore: HandEscrow & { readonly status: 'OPEN' };
  readonly settlementReceipt: SettlementFundingReceipt;
  readonly outboxItem: HandSettledOutboxItem;
}

export interface LedgerRoot extends FundingVersions {
  readonly challengeId: string;
  readonly configuration?: FundingConfiguration;
  readonly totalInjected_u: AmountU;
  readonly accounts: readonly PlayerAccount[];
  readonly escrows: readonly HandEscrow[];
  readonly entries: readonly LedgerEntry[];
  readonly transactions: readonly FundingTransaction[];
  readonly idempotency: readonly FundingIdempotencyRecord[];
  readonly receipts: readonly FundingReceipt[];
  readonly continuations: readonly ContinuationRegistration[];
  readonly pendingEvents: readonly HandSettledOutboxItem[];
}

export type FundingErrorCode = 'INVALID_REQUEST' | 'INVALID_AMOUNT' | 'INVALID_TRANSFER' | 'INSUFFICIENT_FUNDS'
  | 'UNAUTHORIZED' | 'STALE_SOURCE' | 'STALE_LEDGER_VERSION' | 'STALE_ROOT_REVISION' | 'TRANSACTION_CONFLICT'
  | 'NOT_FOUND' | 'FUNDING_INVARIANT';

export type FundingResult<T> = { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: FundingErrorCode };
