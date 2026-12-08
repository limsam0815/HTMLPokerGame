import type { BettingStreet, LegalEnvelope } from '../betting';
import type { Card } from '../cards';
import { D0_BOARD_CARD_COUNT, INVALID_D0_CARD_MODEL } from '../ai/d0-card-contract';
import type { PositionSnapshot } from '../positions';
import type { PlayerId } from '../seat-map';
import type { HandEvent, PlayerHandView, PublicActionOutcome } from './HandTypes';

export type WorkerActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'all-in';

export interface WorkerPlayerProjection {
  readonly playerId: PlayerId;
  readonly status: 'active' | 'folded' | 'all-in';
  readonly remainingStack_u: number;
  readonly streetContribution_u: number;
  readonly handContribution_u: number;
}

export interface WorkerBettingProjection {
  readonly street: BettingStreet;
  readonly currentBetTo_u: number;
  readonly currentActorId: PlayerId | null;
  readonly players: readonly WorkerPlayerProjection[];
}

export interface WorkerLegalOptions {
  readonly playerContribution_u: number;
  readonly currentBetTo_u: number;
  readonly remainingStack_u: number;
  readonly callGap_u: number;
  readonly maxTargetTo_u: number;
  readonly callPayment_u: number;
  readonly hasRaiseRights: boolean;
  readonly foldAvailable: boolean;
  readonly checkAvailable: boolean;
  readonly callAvailable: boolean;
  readonly betAvailable: boolean;
  readonly raiseAvailable: boolean;
  readonly minimumFullBetTo_u: number | null;
  readonly minimumFullRaiseTo_u: number | null;
  readonly shortAllInBetTo_u: number | null;
  readonly shortAllInRaiseTo_u: number | null;
  readonly betTargetRange: LegalEnvelope['betTargetRange'];
  readonly raiseTargetRange: LegalEnvelope['raiseTargetRange'];
}

export interface WorkerDecisionRequest {
  readonly requestId: string;
  readonly hand: WorkerHandView;
  readonly betting: WorkerBettingProjection;
  readonly legal: WorkerLegalOptions;
  readonly history: readonly WorkerPublicHistoryEntry[];
}

export type WorkerPublicHistoryEntry =
  | { readonly type: 'StreetDealt'; readonly street: Exclude<BettingStreet, 'preflop'> }
  | ({ readonly type: 'ActionCommitted'; readonly street: BettingStreet } &
    Pick<PublicActionOutcome, 'actorId' | 'actionType' | 'paid_u' | 'resultingContribution_u' | 'resultingPlayerStatus'>);

export interface WorkerEndpointFailure {
  readonly endpoint: object;
  readonly code: 'WORKER_ERROR' | 'WORKER_MESSAGE_ERROR' | 'WORKER_TIMEOUT' | 'WORKER_TERMINATED' | 'WORKER_POST_FAILED';
  readonly requestId?: string;
}

export type WorkerEndpointFailureListener = (failure: WorkerEndpointFailure) => void;

type WorkerCard = Pick<Card, 'rank' | 'suit' | 'id'>;
type WorkerHoleCards = readonly [WorkerCard, WorkerCard];
type WorkerPositionSnapshot = Pick<PositionSnapshot,
  'seatMapVersion' | 'participantCount' | 'buttonPlayerId' | 'buttonSeatId' |
  'assignments' | 'clockwisePlayerIds' | 'preflopFirstActor' | 'postflopFirstActor'>;

export interface WorkerHandView {
  readonly handId: string;
  readonly revision: number;
  readonly street: BettingStreet;
  readonly positionSnapshot: WorkerPositionSnapshot;
  readonly participantIds: readonly PlayerId[];
  readonly communityCards: readonly WorkerCard[];
  readonly revealedPlayerIds: readonly PlayerId[];
  readonly revealedHoleCards: readonly { readonly playerId: PlayerId; readonly cards: WorkerHoleCards }[];
  readonly viewerId: PlayerId;
  readonly ownHoleCards: WorkerHoleCards;
}

export interface WorkerActionSelection {
  readonly actionType: WorkerActionType;
  readonly targetTo_u?: number;
}

export interface WorkerActionReply {
  readonly requestId: string;
  readonly selection: WorkerActionSelection;
}

export type WorkerReplyResult =
  | { readonly ok: true; readonly value: WorkerActionReply }
  | { readonly ok: false; readonly code: 'INVALID_WORKER_REPLY' };

function copyRange(range: LegalEnvelope['betTargetRange']): LegalEnvelope['betTargetRange'] {
  return range === null ? null : Object.freeze({ minTo_u: range.minTo_u, maxTo_u: range.maxTo_u });
}

function projectCard(card: Card): WorkerCard {
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw new RangeError(INVALID_D0_CARD_MODEL);
  }
  const { rank, suit, id } = card;
  return Object.freeze({ rank, suit, id });
}

function projectHoleCards(cards: PlayerHandView['ownHoleCards']): WorkerHoleCards {
  if (!Array.isArray(cards) || cards.length !== 2) throw new RangeError(INVALID_D0_CARD_MODEL);
  return Object.freeze([projectCard(cards[0]), projectCard(cards[1])]);
}

function projectPositions(position: PositionSnapshot): WorkerPositionSnapshot {
  return Object.freeze({
    seatMapVersion: position.seatMapVersion,
    participantCount: position.participantCount,
    buttonPlayerId: position.buttonPlayerId,
    buttonSeatId: position.buttonSeatId,
    assignments: Object.freeze(position.assignments.map((assignment) => Object.freeze({
      playerId: assignment.playerId,
      physicalSeatId: assignment.physicalSeatId,
      positions: Object.freeze([...assignment.positions]),
      displayLabel: assignment.displayLabel,
      isButton: assignment.isButton,
      isSmallBlind: assignment.isSmallBlind,
      isBigBlind: assignment.isBigBlind,
    }))),
    clockwisePlayerIds: Object.freeze([...position.clockwisePlayerIds]),
    preflopFirstActor: position.preflopFirstActor,
    postflopFirstActor: position.postflopFirstActor,
  });
}

function projectDecisionRequest(
  requestId: string,
  view: PlayerHandView,
  legal: LegalEnvelope,
  betting: WorkerBettingProjection,
  publicEvents: readonly HandEvent[],
): WorkerDecisionRequest {
  if (typeof requestId !== 'string' || requestId.trim() === '' ||
      view.viewerId !== legal.actorId || betting.currentActorId !== view.viewerId ||
      view.street !== betting.street ||
      !betting.players.some(({ playerId }) => playerId === view.viewerId)) {
    throw new TypeError('Worker decision inputs do not identify the routed player.');
  }
  if (!Array.isArray(view.communityCards) || view.communityCards.length !== D0_BOARD_CARD_COUNT[view.street]) {
    throw new RangeError(INVALID_D0_CARD_MODEL);
  }

  const hand: WorkerHandView = Object.freeze({
    handId: view.handId,
    revision: view.revision,
    street: view.street,
    positionSnapshot: projectPositions(view.positionSnapshot),
    participantIds: Object.freeze([...view.participantIds]),
    communityCards: Object.freeze(view.communityCards.map(projectCard)),
    revealedPlayerIds: Object.freeze([...view.revealedPlayerIds]),
    revealedHoleCards: Object.freeze(view.revealedHoleCards.map(({ playerId, cards }) =>
      Object.freeze({ playerId, cards: projectHoleCards(cards) }))),
    viewerId: view.viewerId,
    ownHoleCards: projectHoleCards(view.ownHoleCards),
  });
  const bettingView: WorkerBettingProjection = Object.freeze({
    street: betting.street,
    currentBetTo_u: betting.currentBetTo_u,
    currentActorId: betting.currentActorId,
    players: Object.freeze(betting.players.map((player) => Object.freeze({
      playerId: player.playerId,
      status: player.status,
      remainingStack_u: player.remainingStack_u,
      streetContribution_u: player.streetContribution_u,
      handContribution_u: player.handContribution_u,
    }))),
  });
  const options: WorkerLegalOptions = Object.freeze({
    playerContribution_u: legal.playerContribution_u,
    currentBetTo_u: legal.currentBetTo_u,
    remainingStack_u: legal.remainingStack_u,
    callGap_u: legal.callGap_u,
    maxTargetTo_u: legal.maxTargetTo_u,
    callPayment_u: legal.callPayment_u,
    hasRaiseRights: legal.hasRaiseRights,
    foldAvailable: legal.foldAvailable,
    checkAvailable: legal.checkAvailable,
    callAvailable: legal.callAvailable,
    betAvailable: legal.betAvailable,
    raiseAvailable: legal.raiseAvailable,
    minimumFullBetTo_u: legal.minimumFullBetTo_u,
    minimumFullRaiseTo_u: legal.minimumFullRaiseTo_u,
    shortAllInBetTo_u: legal.shortAllInBetTo_u,
    shortAllInRaiseTo_u: legal.shortAllInRaiseTo_u,
    betTargetRange: copyRange(legal.betTargetRange),
    raiseTargetRange: copyRange(legal.raiseTargetRange),
  });
  let street: BettingStreet = 'preflop';
  const history: WorkerPublicHistoryEntry[] = [];
  for (const event of publicEvents) {
    if (event.handId !== hand.handId) throw new TypeError('Public history belongs to a different hand.');
    if (event.type === 'StreetDealt') {
      street = event.street;
      history.push(Object.freeze({ type: 'StreetDealt', street }));
    } else if (event.type === 'ActionCommitted') {
      const { actorId, actionType, paid_u, resultingContribution_u, resultingPlayerStatus } = event.action;
      history.push(Object.freeze({ type: 'ActionCommitted', street, actorId, actionType, paid_u,
        resultingContribution_u, resultingPlayerStatus }));
    }
  }
  if (street !== hand.street) throw new TypeError('Public history does not reach the current street.');
  return Object.freeze({ requestId, hand, betting: bettingView, legal: options, history: Object.freeze(history) });
}

export function parseWorkerActionReply(expectedRequestId: string, input: unknown): WorkerReplyResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return Object.freeze({ ok: false, code: 'INVALID_WORKER_REPLY' });
  }
  const record = input as Record<string, unknown>;
  const requestKeys = Object.keys(record).sort();
  if (requestKeys.length !== 2 || requestKeys[0] !== 'requestId' || requestKeys[1] !== 'selection' ||
      record.requestId !== expectedRequestId || typeof record.selection !== 'object' ||
      record.selection === null || Array.isArray(record.selection)) {
    return Object.freeze({ ok: false, code: 'INVALID_WORKER_REPLY' });
  }
  const selection = record.selection as Record<string, unknown>;
  const keys = Object.keys(selection).sort();
  const actionType = selection.actionType;
  const allowedAction = actionType === 'fold' || actionType === 'check' || actionType === 'call' ||
    actionType === 'bet' || actionType === 'raise' || actionType === 'all-in';
  const targetAction = actionType === 'bet' || actionType === 'raise';
  const validKeys = targetAction ? ['actionType', 'targetTo_u'] : ['actionType'];
  if (keys.length !== validKeys.length || keys.some((key, index) => key !== validKeys[index]) || !allowedAction ||
      (targetAction && !Number.isSafeInteger(selection.targetTo_u)) ||
      (!targetAction && 'targetTo_u' in selection)) {
    return Object.freeze({ ok: false, code: 'INVALID_WORKER_REPLY' });
  }
  return Object.freeze({ ok: true, value: Object.freeze({
    requestId: expectedRequestId,
    selection: Object.freeze({
      actionType,
      ...(targetAction ? { targetTo_u: selection.targetTo_u as number } : {}),
    }),
  }) });
}

// Keep the authority to send a decision in the host realm. The Worker receives only the cloned DTO.
const issuedRequests = new WeakSet<WorkerDecisionRequest>();

export function createWorkerDecisionRequest(...args: Parameters<typeof projectDecisionRequest>): WorkerDecisionRequest {
  const request = projectDecisionRequest(...args);
  issuedRequests.add(request);
  return request;
}

export function isProjectedWorkerDecisionRequest(input: unknown): input is WorkerDecisionRequest {
  return typeof input === 'object' && input !== null && issuedRequests.has(input as WorkerDecisionRequest);
}
