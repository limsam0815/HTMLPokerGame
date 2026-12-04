import {
  applyBettingAction,
  createBettingRound,
  legalEnvelopeFor,
  startNextBettingStreet,
  type BettingActionType,
  type BettingErrorCode,
  type BettingPlayerState,
  type BettingRoundPlayerInput,
  type BettingState,
  type LegalEnvelope,
} from '../betting';
import type { RandomSource } from '../cards';
import { getFundingCommitBridge, type FundingCommitBridge } from '../funding/FundingCommitBridge';
import type { PositionSnapshot } from '../positions';
import type { PhysicalSeatId, PlayerId, SeatMap } from '../seat-map';
import { calculatePotStructure } from '../settlement';
import {
  finalizeHandCandidate,
  HandError,
  prepareHoleReveal,
  prepareOpeningHand,
  prepareStreetDeal,
  readPlayerHand,
  type HandState,
} from './HandState';
import type {
  BatchMode,
  EventCursor,
  HandEvent,
  HandEventPayload,
  PlayerHandAccess,
  PublicHandAccess,
  PublicHandView,
  ReadResult,
} from './HandTypes';

export type CommittedBlindsGrant = object;
export type ExecutionPermit = object;
export type ExecutionEpoch = number;
export type ExecutionScope =
  | { readonly kind: 'opening'; readonly openingKey: string }
  | { readonly kind: 'hand'; readonly sessionKey: string; readonly handId: string };

export interface OpeningFacts {
  readonly factoryScope: object;
  readonly challengeId: string;
  readonly openingKey: string;
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly position: PositionSnapshot;
  readonly playersAfterBlinds: readonly BettingRoundPlayerInput[];
  readonly committedFundingVersion: string;
}

export interface ActionFundingCheck {
  readonly sessionKey: string;
  readonly handId: string;
  readonly bettingBase: BettingState;
  readonly bettingNext: BettingState;
  readonly actorId: PlayerId;
  readonly actionId: string;
  readonly paid_u: number;
}

export type FundingProof = object;
export type FundingResult<T> = { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: 'INVALID_FUNDING_STATE' };

export interface FundingAdapter {
  readCommittedBlinds(grant: CommittedBlindsGrant, factoryScope: object): FundingResult<OpeningFacts>;
  prepareActionCheck(input: ActionFundingCheck): FundingResult<FundingProof>;
  verifyActionCheck(proof: FundingProof, input: ActionFundingCheck): FundingResult<true>;
}

export interface TrustedSeatBinding {
  readonly seatId: PhysicalSeatId;
  readonly playerId: PlayerId;
  readonly kind: 'human' | 'ai';
  readonly endpointGrant: object;
}

export interface RegisteredSeatTarget extends Omit<TrustedSeatBinding, 'endpointGrant'> {
  readonly openingKey: string;
  readonly endpoint: object;
}

export interface BoundSeatPort {
  readonly view: PlayerHandAccess;
  inspectDecision(permit: ExecutionPermit): DecisionResult;
  applyAction<T extends object>(
    proposal: ActionProposal, permit?: ExecutionPermit, joint?: JointAction<T>,
  ): CommandResult;
}

export interface HandSessionFactory {
  open<T extends object>(
    blinds: CommittedBlindsGrant, bindings: readonly TrustedSeatBinding[], permit?: ExecutionPermit, joint?: JointOpening<T>,
  ): OpenResult;
  revoke(flow: HandFlowAccess): RevokeResult;
}

export interface OpenFacade {
  readonly flow: HandFlowAccess;
  readonly publicAccess: PublicHandAccess;
  readonly receipt: CommandReceipt;
}

type OpenError = 'UNAUTHORIZED' | 'INVALID_OPENING' | 'INVALID_SEAT_BINDING'
  | 'IDEMPOTENCY_CONFLICT' | 'OPEN_CONFLICT' | 'MATCH_NOT_RUNNING'
  | 'STALE_EXECUTION_PERMIT' | 'SESSION_CLOSED';

export type OpenResult = { readonly ok: true; readonly facade: OpenFacade }
  | { readonly ok: false; readonly code: OpenError };

export type RevokeResult = { readonly ok: true; readonly revoked: boolean }
  | { readonly ok: false; readonly code: 'UNAUTHORIZED' };

export interface VersionStamp {
  readonly sessionKey: string;
  readonly handId: string;
  readonly handRevision: number;
  readonly bettingRevision: number;
  readonly ruleRevision: string;
}

export type StreetCommandKind = 'DealNextStreet' | 'Showdown' | 'AutoRunout';
export type NextStep = 'AwaitAction' | StreetCommandKind | 'UncontestedWin' | 'ReadyToSettle';

export interface BettingProjection {
  readonly street: BettingState['street'];
  readonly roundStatus: BettingState['roundStatus'];
  readonly endReason: BettingState['endReason'];
  readonly currentActorId: PlayerId | null;
  readonly currentBetTo_u: number;
  readonly players: readonly BettingPlayerProjection[];
}

type BettingPlayerProjection = Readonly<Pick<BettingPlayerState,
  'playerId' | 'status' | 'remainingStack_u' | 'streetContribution_u' | 'handContribution_u'>>;

export interface FlowSnapshot {
  readonly version: VersionStamp;
  readonly health: 'ACTIVE' | 'FROZEN';
  readonly hand: PublicHandView;
  readonly betting: BettingProjection;
  readonly next: NextStep;
  readonly cursor: EventCursor;
}

export interface StreetCommand {
  readonly kind: StreetCommandKind;
  readonly commandId: string;
  readonly expected: VersionStamp;
  readonly executionEpoch: ExecutionEpoch;
}

export interface DecisionEnvelope extends LegalEnvelope {
  readonly handId: string;
  readonly expected: VersionStamp;
  readonly executionEpoch: ExecutionEpoch;
  readonly bettingState: BettingProjection;
}

type PermitFailure = 'MATCH_NOT_RUNNING' | 'STALE_EXECUTION_PERMIT';
export type DecisionResult = { readonly ok: true; readonly envelope: DecisionEnvelope }
  | { readonly ok: false; readonly code: 'UNAUTHORIZED' | 'FOLDED' | 'NO_CURRENT_DECISION'
      | PermitFailure | 'SESSION_CLOSED' | 'SESSION_FROZEN' };

export interface ActionProposal {
  readonly actionId: string;
  readonly expected: VersionStamp;
  readonly executionEpoch: ExecutionEpoch;
  readonly decisionToken: string;
  readonly actionType: BettingActionType;
  readonly targetTo_u?: number;
}

export interface HandFlowAccess {
  inspect(): ReadResult<FlowSnapshot>;
  advance(command: StreetCommand, permit?: ExecutionPermit): CommandResult;
}

export interface CommandReceipt {
  readonly commandId: string;
  readonly version: VersionStamp;
  readonly batchId: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

type FatalError = 'INVALID_ELIGIBILITY' | 'INSUFFICIENT_CARDS' | 'DUPLICATE_CARD'
  | 'INVALID_CARD_STATE' | 'INVALID_FUNDING_STATE' | 'INVARIANT_VIOLATION';

export type CommandErrorCode = Exclude<BettingErrorCode, 'DUPLICATE_CONFLICT'> | FatalError
  | 'UNAUTHORIZED' | 'HAND_MISMATCH' | 'IDEMPOTENCY_CONFLICT' | PermitFailure
  | 'BETTING_OPEN' | 'INVALID_ROUTE' | 'SESSION_CLOSED' | 'SESSION_FROZEN'
  | 'COMMIT_CONFLICT' | 'FOLDED';

export type CommandResult =
  | SuccessfulCommand
  | { readonly ok: false; readonly phase: 'prepare' | 'commit';
      readonly code: CommandErrorCode; readonly severity: 'rejected' | 'fatal' };

type SuccessfulCommand = { readonly ok: true; readonly duplicate: boolean; readonly receipt: CommandReceipt };

export interface CoordinatorPublication<T extends object> {
  readonly cell: { current: T };
  readonly base: T;
  readonly next: T;
}

export interface JointOpening<T extends object> {
  readonly runtime: object;
  prepare(facade: OpenFacade, snapshot: FlowSnapshot): CoordinatorPublication<T> | undefined;
}

export interface JointAction<T extends object> {
  readonly runtime: object;
  prepare(result: SuccessfulCommand, snapshot: FlowSnapshot): CoordinatorPublication<T> | undefined;
}

export interface HandSessionOptions {
  readonly challengeId: string;
  readonly ruleRevision: string;
  readonly randomSource: RandomSource;
  readonly funding: FundingAdapter;
  readonly smallBlind_u?: number;
  readonly bigBlind_u?: number;
}

interface PermitRecord {
  readonly permit: ExecutionPermit;
  readonly epoch: ExecutionEpoch;
}

interface ExecutionAuthority {
  issue(scope: ExecutionScope): PermitRecord;
  revoke(scope: ExecutionScope): void;
  current(scope: ExecutionScope): PermitRecord | undefined;
}

interface TrustedHandComposition {
  readonly factoryScope: object;
  readonly factory: HandSessionFactory;
  readonly execution: ExecutionAuthority;
  registerSeatTarget(target: RegisteredSeatTarget): object;
  unregisterOpeningTargets(openingKey: string): void;
  resolveActiveSeatPort(endpoint: object): BoundSeatPort | undefined;
}

function scopeKey(scope: ExecutionScope): string {
  return scope.kind === 'opening'
    ? JSON.stringify(['opening', scope.openingKey])
    : JSON.stringify(['hand', scope.sessionKey, scope.handId]);
}

function permitFailure(current: PermitRecord | undefined, permit: ExecutionPermit | undefined,
  epoch?: ExecutionEpoch): PermitFailure | undefined {
  if (permit === undefined || (current === undefined && epoch === undefined)) return 'MATCH_NOT_RUNNING';
  if (current?.permit !== permit || (epoch !== undefined && current.epoch !== epoch)) {
    return 'STALE_EXECUTION_PERMIT';
  }
  return undefined;
}

export function streetCommandId(sessionKey: string, localId: string): string {
  return JSON.stringify([sessionKey, 'flow', localId]);
}

export function seatActionId(sessionKey: string, playerId: PlayerId, localId: string): string {
  return JSON.stringify([sessionKey, 'seat', playerId, localId]);
}

function isWithinCommandScope(id: unknown, sessionKey: string, playerId?: PlayerId): id is string {
  if (typeof id !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(id);
    if (!Array.isArray(parsed)) return false;
    const localId: unknown = parsed[parsed.length - 1];
    if (typeof localId !== 'string' || localId.trim() === '') return false;
    return id === (playerId === undefined ? streetCommandId(sessionKey, localId)
      : seatActionId(sessionKey, playerId, localId));
  } catch {
    return false;
  }
}

function readable<T>(value: T): ReadResult<T> {
  return Object.freeze({ ok: true, value });
}

function readRejected(code: 'UNAUTHORIZED' | 'SESSION_CLOSED' | 'INVALID_CURSOR'): ReadResult<never> {
  return Object.freeze({ ok: false, code });
}

function openRejected(code: OpenError): OpenResult {
  return Object.freeze({ ok: false, code });
}

function commandRejected(
  code: CommandErrorCode,
  phase: 'prepare' | 'commit' = 'prepare',
  severity: 'rejected' | 'fatal' = 'rejected',
): CommandResult {
  return Object.freeze({ ok: false, code, phase, severity });
}

function commandSucceeded(receipt: CommandReceipt, duplicate: boolean): SuccessfulCommand {
  return Object.freeze({ ok: true, receipt, duplicate });
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

type CommandSignature = readonly (string | number | undefined)[];

interface StoredReceipt {
  readonly id: string;
  readonly signature: CommandSignature;
  readonly receipt: CommandReceipt;
}

interface CommittedRoot {
  readonly hand: HandState;
  readonly betting: BettingState;
  readonly version: VersionStamp;
  readonly next: NextStep;
  readonly events: readonly HandEvent[];
  readonly receipts: readonly StoredReceipt[];
  readonly cursor: EventCursor;
}

interface NormalizedCommand {
  readonly id: string;
  readonly expected: VersionStamp;
  readonly epoch: ExecutionEpoch;
  readonly signature: CommandSignature;
}

interface NormalizedAction extends NormalizedCommand {
  readonly actorId: PlayerId;
  readonly action: Readonly<Pick<ActionProposal, 'actionType' | 'decisionToken' | 'targetTo_u'>>;
}

function normalizeVersion(version: VersionStamp): VersionStamp {
  return Object.freeze({
    sessionKey: version.sessionKey,
    handId: version.handId,
    handRevision: version.handRevision,
    bettingRevision: version.bettingRevision,
    ruleRevision: version.ruleRevision,
  });
}

function normalizedCommand(
  id: string, expected: VersionStamp, epoch: ExecutionEpoch, fields: CommandSignature,
): NormalizedCommand {
  const signature = Object.freeze([
    expected.sessionKey, expected.handId, expected.handRevision, expected.bettingRevision,
    expected.ruleRevision, epoch, ...fields,
  ]);
  return Object.freeze({ id, expected, epoch, signature });
}

function matchesVersion(first: VersionStamp, second: VersionStamp): boolean {
  return first.sessionKey === second.sessionKey && first.handId === second.handId &&
    first.handRevision === second.handRevision && first.bettingRevision === second.bettingRevision &&
    first.ruleRevision === second.ruleRevision;
}

function bettingProjection(state: BettingState): BettingProjection {
  return Object.freeze({
    street: state.street, roundStatus: state.roundStatus, endReason: state.endReason,
    currentActorId: state.currentActorId, currentBetTo_u: state.currentBetTo_u,
    players: Object.freeze(state.players.map((player) => Object.freeze({
      playerId: player.playerId, status: player.status, remainingStack_u: player.remainingStack_u,
      streetContribution_u: player.streetContribution_u, handContribution_u: player.handContribution_u,
    }))),
  });
}

function authoritativeRoute(hand: HandState, betting: BettingState): NextStep {
  if (hand.view.handId !== betting.handId || hand.view.positionSnapshot !== betting.positionSnapshot ||
      hand.view.street !== betting.street ||
      hand.view.participantIds.length !== betting.players.length ||
      !betting.players.every((player, index) => player.playerId === hand.view.participantIds[index] &&
        (player.status === 'active' || player.status === 'all-in' || player.status === 'folded'))) {
    throw new PreparationFailure('INVARIANT_VIOLATION');
  }
  if (betting.roundStatus === 'open') return 'AwaitAction';
  if (betting.currentActorId !== null || betting.decisionToken !== null || betting.pendingPlayerIds.length !== 0) {
    throw new PreparationFailure('INVARIANT_VIOLATION');
  }
  switch (betting.endReason) {
    case 'won-by-fold': return 'UncontestedWin';
    case 'actions-complete': return betting.street === 'river' ? 'Showdown' : 'DealNextStreet';
    case 'no-further-betting-possible': return betting.street === 'river' ? 'Showdown' : 'AutoRunout';
    default: throw new PreparationFailure('INVARIANT_VIOLATION');
  }
}

function eligiblePlayers(betting: BettingState): readonly PlayerId[] {
  try {
    const { pots } = calculatePotStructure({
      positionSnapshot: betting.positionSnapshot,
      players: betting.players.map(({ playerId, status, handContribution_u }) =>
        ({ playerId, status, handContribution_u })),
    });
    const available = new Set(betting.players.filter(({ status }) => status !== 'folded')
      .map(({ playerId }) => playerId));
    const eligible = new Set<PlayerId>();
    for (const pot of pots) {
      for (const id of pot.eligiblePlayerIds) {
        if (!available.has(id)) throw new PreparationFailure('INVALID_ELIGIBILITY');
        eligible.add(id);
      }
    }
    if (eligible.size < 2) throw new PreparationFailure('INVALID_ELIGIBILITY');
    return Object.freeze(betting.positionSnapshot.clockwisePlayerIds.filter((id) => eligible.has(id)));
  } catch {
    throw new PreparationFailure('INVALID_ELIGIBILITY');
  }
}

const remainingStreets = Object.freeze({
  preflop: Object.freeze(['flop', 'turn', 'river'] as const),
  flop: Object.freeze(['turn', 'river'] as const),
  turn: Object.freeze(['river'] as const),
  river: Object.freeze([]),
});

function prepareStreet(base: CommittedRoot, kind: StreetCommandKind) {
  if (kind === 'DealNextStreet') {
    const target = remainingStreets[base.hand.view.street][0];
    if (target === undefined) throw new PreparationFailure('INVARIANT_VIOLATION');
    const dealt = prepareStreetDeal(base.hand, target);
    const hand = finalizeHandCandidate(base.hand, dealt.hand);
    const betting = startNextBettingStreet(base.betting, target);
    return { hand, betting, next: authoritativeRoute(hand, betting), payloads: [dealt.event] };
  }
  const reveal = prepareHoleReveal(base.hand, eligiblePlayers(base.betting));
  let hand = reveal.hand;
  const payloads: HandEventPayload[] = [reveal.event];
  for (const target of remainingStreets[base.hand.view.street]) {
    const dealt = prepareStreetDeal(hand, target);
    hand = dealt.hand;
    payloads.push(dealt.event);
  }
  return { hand: finalizeHandCandidate(base.hand, hand), betting: base.betting,
    next: 'ReadyToSettle' as const, payloads };
}

function prepareRoot(
  base: CommittedRoot | undefined, sessionKey: string, hand: HandState, betting: BettingState,
  next: NextStep, mode: BatchMode, id: string, payloads: readonly HandEventPayload[],
  command?: NormalizedCommand,
) {
  const version = Object.freeze({
    sessionKey, handId: hand.view.handId, handRevision: hand.view.revision,
    bettingRevision: betting.revision, ruleRevision: betting.ruleRevision,
  });
  const firstSeq = (base?.cursor.seq ?? 0) + 1;
  const lastSeq = firstSeq + payloads.length - 1;
  const batchId = `${sessionKey}:${firstSeq}`;
  const events = payloads.map((payload, offset): HandEvent => {
    const seq = firstSeq + offset;
    return Object.freeze({
      ...payload, id: `${sessionKey}:${seq}`, handId: version.handId, seq, batchId, offset, mode,
      handRevision: version.handRevision, bettingRevision: version.bettingRevision,
    });
  });
  const receipt = Object.freeze({ commandId: id, version, batchId, firstSeq, lastSeq });
  const receiptRecords = base?.receipts ?? [];
  const receipts = command === undefined ? Object.freeze([]) : Object.freeze([
    ...receiptRecords, Object.freeze({ id, signature: command.signature, receipt }),
  ]);
  const root: CommittedRoot = Object.freeze({
    hand, betting, version, next, receipts,
    cursor: Object.freeze({ sessionKey, seq: lastSeq }),
    events: Object.freeze([...(base?.events ?? []), ...events]),
  });
  return Object.freeze({ root, receipt });
}

class PreparationFailure extends Error {
  constructor(readonly code: FatalError) {
    super(code);
  }
}

function classifyPreparationFailure(error: unknown): FatalError {
  if (error instanceof PreparationFailure) return error.code;
  if (error instanceof HandError) {
    switch (error.code) {
      case 'INSUFFICIENT_CARDS':
      case 'DUPLICATE_CARD':
      case 'INVALID_CARD_STATE':
      case 'INVALID_ELIGIBILITY':
        return error.code;
    }
  }
  return 'INVARIANT_VIOLATION';
}

interface DecisionRecord {
  readonly authorization: BoundSeatPort;
  readonly root: CommittedRoot;
  readonly permit: ExecutionPermit;
  readonly envelope: DecisionEnvelope;
}

interface PreparedWrite {
  readonly base: CommittedRoot;
  readonly root: CommittedRoot;
  readonly success: SuccessfulCommand;
  readonly permit: ExecutionPermit;
  readonly epoch: ExecutionEpoch;
  readonly actionFunding?: {
    readonly check: ActionFundingCheck;
    readonly actionType: BettingActionType;
    readonly targetTo_u?: number;
  };
}

type PreparationResult = { readonly ok: true; readonly candidate: PreparedWrite }
  | { readonly ok: false; readonly failure: CommandResult };

function flowSnapshot(root: CommittedRoot, frozen: boolean): FlowSnapshot {
  return Object.freeze({
    version: root.version,
    health: frozen ? 'FROZEN' : 'ACTIVE',
    hand: root.hand.view,
    betting: bettingProjection(root.betting),
    next: root.next,
    cursor: root.cursor,
  });
}

function fundingVersion(root: CommittedRoot) {
  return Object.freeze({ ...root.version, seatMapVersion: root.hand.view.positionSnapshot.seatMapVersion });
}

const observedOwnerRoots = new WeakMap<object, number>();
let nextObservedOwnerRoot = 0;

function observeOwnerRoot(root: object, version?: VersionStamp) {
  let rootId = observedOwnerRoots.get(root);
  if (rootId === undefined) {
    rootId = ++nextObservedOwnerRoot;
    observedOwnerRoots.set(root, rootId);
  }
  return Object.freeze({
    rootId, handRevision: version?.handRevision ?? 0, bettingRevision: version?.bettingRevision ?? 0,
  });
}

function createOwner(
  initial: CommittedRoot,
  funding: FundingAdapter,
  isActive: () => boolean,
  currentPermit: () => PermitRecord | undefined,
  bridge: FundingCommitBridge | undefined,
  factoryScope: object,
) {
  let ownerCurrent = initial;
  let frozen = false;
  let issuedDecision: DecisionRecord | undefined;
  let decisionSequence = 0;

  function inspect(): ReadResult<FlowSnapshot> {
    return readable(flowSnapshot(ownerCurrent, frozen));
  }

  function readPublic() {
    const base = ownerCurrent;
    return readable(Object.freeze({ hand: base.hand.view, cursor: base.cursor }));
  }

  function readEvents(after: EventCursor | null) {
    let seq = 0;
    if (after !== null) {
      try {
        const { sessionKey, seq: afterSeq } = after;
        if (sessionKey !== initial.version.sessionKey || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
          return readRejected('INVALID_CURSOR');
        }
        seq = afterSeq;
      } catch {
        return readRejected('INVALID_CURSOR');
      }
    }
    if (!isActive()) return readRejected('SESSION_CLOSED');
    const base = ownerCurrent;
    if (seq > base.cursor.seq) return readRejected('INVALID_CURSOR');
    return readable(Object.freeze({
      events: Object.freeze(base.events.slice(seq)),
      nextCursor: base.cursor,
    }));
  }

  function readPlayer(playerId: PlayerId) {
    return readable(readPlayerHand(ownerCurrent.hand, playerId));
  }

  function inspectDecision(
    authorization: BoundSeatPort, playerId: PlayerId, permit: ExecutionPermit,
  ): DecisionResult {
    if (frozen) return Object.freeze({ ok: false, code: 'SESSION_FROZEN' });
    const base = ownerCurrent;
    const player = base.betting.players.find((player) => player.playerId === playerId);
    if (player?.status === 'folded') return Object.freeze({ ok: false, code: 'FOLDED' });
    const registered = currentPermit();
    const failure = permitFailure(registered, permit);
    if (failure !== undefined || registered === undefined) {
      return Object.freeze({ ok: false, code: failure ?? 'MATCH_NOT_RUNNING' });
    }
    if (issuedDecision?.root === base && issuedDecision.authorization === authorization &&
        issuedDecision.permit === permit) {
      return Object.freeze({ ok: true, envelope: issuedDecision.envelope });
    }
    const legal = legalEnvelopeFor(base.betting, playerId);
    if (legal === undefined) return Object.freeze({ ok: false, code: 'NO_CURRENT_DECISION' });
    const envelope: DecisionEnvelope = Object.freeze({
      ...legal,
      handId: base.version.handId,
      expected: base.version,
      executionEpoch: registered.epoch,
      bettingState: bettingProjection(base.betting),
      decisionToken: `${base.version.sessionKey}:decision:${++decisionSequence}`,
    });
    issuedDecision = Object.freeze({ root: base, authorization, permit, envelope });
    return Object.freeze({ ok: true, envelope });
  }

  function storeCandidate(
    base: CommittedRoot, command: NormalizedCommand, permit: ExecutionPermit,
    hand: HandState, betting: BettingState, next: NextStep, mode: BatchMode,
    payloads: readonly HandEventPayload[],
    actionFunding?: PreparedWrite['actionFunding'],
  ): PreparationResult {
    if (betting.ruleRevision !== base.version.ruleRevision) throw new PreparationFailure('INVARIANT_VIOLATION');
    const { root, receipt } = prepareRoot(base, base.version.sessionKey, hand, betting, next, mode,
      command.id, payloads, command);
    return { ok: true, candidate: Object.freeze({
      base, root, permit, epoch: command.epoch, actionFunding,
      success: commandSucceeded(receipt, false),
    }) };
  }

  function prepareAction(
    base: CommittedRoot, command: NormalizedAction, permit: ExecutionPermit, authorization: BoundSeatPort,
  ): PreparationResult {
    const { actorId, action } = command;
    const player = base.betting.players.find((candidate) => candidate.playerId === actorId);
    if (player?.status === 'folded') return { ok: false, failure: commandRejected('FOLDED') };
    const decision = issuedDecision;
    if (decision?.root !== base || decision.authorization !== authorization || decision.permit !== permit ||
        decision.envelope.executionEpoch !== command.epoch || decision.envelope.decisionToken !== action.decisionToken ||
        base.betting.currentActorId !== actorId || base.betting.decisionToken === null) {
      return { ok: false, failure: commandRejected('ACTION_NOT_AVAILABLE') };
    }
    const result = applyBettingAction(base.betting, {
      actionId: command.id,
      handId: base.version.handId,
      actorId,
      decisionToken: base.betting.decisionToken,
      expectedStateRevision: command.expected.bettingRevision,
      ruleRevision: base.version.ruleRevision,
      actionType: action.actionType,
      targetTo_u: action.targetTo_u,
    });
    if (!result.ok) {
      const code = result.error.code === 'DUPLICATE_CONFLICT' ? 'IDEMPOTENCY_CONFLICT' : result.error.code;
      return { ok: false, failure: commandRejected(code) };
    }
    if (result.duplicate || result.state.revision !== base.betting.revision + 1) {
      throw new PreparationFailure('INVARIANT_VIOLATION');
    }
    const { actionId, actionType, paid_u, resultingContribution_u, resultingPlayerStatus,
      revision, roundStatus, endReason } = result.outcome;
    if (!Number.isSafeInteger(paid_u) || paid_u < 0 || actionId !== command.id || result.outcome.actorId !== actorId) {
      throw new PreparationFailure('INVARIANT_VIOLATION');
    }
    const check: ActionFundingCheck = Object.freeze({
      sessionKey: base.version.sessionKey, handId: base.version.handId,
      bettingBase: base.betting, bettingNext: result.state, actorId, actionId, paid_u,
    });
    if (!bridge) {
      const proof = funding.prepareActionCheck(check);
      if (!proof.ok || !isObject(proof.value)) throw new PreparationFailure('INVALID_FUNDING_STATE');
      const verification = funding.verifyActionCheck(proof.value, check);
      if (!verification.ok || verification.value !== true) throw new PreparationFailure('INVALID_FUNDING_STATE');
    }
    const publicAction = Object.freeze({
      actionId, actorId, actionType, paid_u, resultingContribution_u, resultingPlayerStatus,
      revision, roundStatus, endReason,
    });
    return storeCandidate(base, command, permit, base.hand, result.state,
      authoritativeRoute(base.hand, result.state), 'Action', [
        Object.freeze({ type: 'ActionCommitted', action: publicAction }),
      ], bridge && Object.freeze({ check, actionType, targetTo_u: action.targetTo_u }));
  }

  function verifyOwner(candidate: PreparedWrite): CommandResult | undefined {
    if (!isActive()) return commandRejected('SESSION_CLOSED', 'commit');
    const { base } = candidate;
    if (frozen || ownerCurrent !== base || ownerCurrent.betting !== base.betting ||
        ownerCurrent.hand.view.positionSnapshot !== base.hand.view.positionSnapshot ||
        !matchesVersion(ownerCurrent.version, base.version)) {
      return commandRejected('COMMIT_CONFLICT', 'commit');
    }
    const failure = permitFailure(currentPermit(), candidate.permit, candidate.epoch);
    if (failure !== undefined) return commandRejected(failure, 'commit');
  }

  function commit<T extends object>(candidate: PreparedWrite, joint?: JointAction<T>): CommandResult {
    const ownerFailure = verifyOwner(candidate);
    if (ownerFailure) return ownerFailure;
    const { actionFunding, root: nextOwnerRoot, success } = candidate;
    if (!actionFunding) {
      ownerCurrent = nextOwnerRoot;
      return success;
    }
    if (!bridge || !joint) return commandRejected('UNAUTHORIZED', 'commit');

    let fundingCandidate: object | undefined;
    try {
      fundingCandidate = bridge.prepareAction({
        ...actionFunding, factoryScope, runtime: joint.runtime, permit: candidate.permit,
        executionEpoch: candidate.epoch, ownerReceipt: success.receipt,
        from: fundingVersion(candidate.base), to: fundingVersion(nextOwnerRoot),
      });
      if (!fundingCandidate) return commandRejected('INVALID_FUNDING_STATE', 'commit');
      const coordinator = joint.prepare(success, flowSnapshot(nextOwnerRoot, false));
      if (!coordinator) return commandRejected('COMMIT_CONFLICT', 'commit');
      const { cell: coordinatorCell, base: baseCoordinatorRoot, next: nextCoordinatorRoot } = coordinator;
      const fundingPublication = bridge.validate(fundingCandidate, coordinatorCell);
      if (!fundingPublication) return commandRejected('INVALID_FUNDING_STATE', 'commit');
      const failure = verifyOwner(candidate);
      if (failure) return failure;
      if (coordinatorCell.current !== baseCoordinatorRoot) return commandRejected('COMMIT_CONFLICT', 'commit');
      const { cell: fundingCell, nextFundingRoot } = fundingPublication;

      fundingCell.current = nextFundingRoot;
      ownerCurrent = nextOwnerRoot;
      coordinatorCell.current = nextCoordinatorRoot;
      return success;
    } catch {
      return commandRejected('COMMIT_CONFLICT', 'commit');
    } finally {
      if (fundingCandidate) bridge.discard(fundingCandidate);
    }
  }

  function handleCommand<T extends object>(
    command: NormalizedCommand, permit: ExecutionPermit | undefined,
    prepare: (base: CommittedRoot, permit: ExecutionPermit) => PreparationResult,
    joint?: JointAction<T>,
  ): CommandResult {
    if (!isActive() || command.expected.sessionKey !== initial.version.sessionKey) {
      return commandRejected('UNAUTHORIZED');
    }
    if (command.expected.handId !== initial.version.handId) return commandRejected('HAND_MISMATCH');
    const base = ownerCurrent;
    if (bridge && joint) {
      const currentFailure = permitFailure(currentPermit(), permit, command.epoch);
      if (currentFailure !== undefined) return commandRejected(currentFailure);
    }
    const prior = base.receipts.find(({ id }) => id === command.id);
    if (prior !== undefined) {
      const same = prior.signature.length === command.signature.length &&
        prior.signature.every((value, index) => Object.is(value, command.signature[index]));
      return same ? commandSucceeded(prior.receipt, true) : commandRejected('IDEMPOTENCY_CONFLICT');
    }
    if (!Number.isSafeInteger(command.epoch) || command.epoch < 1) return commandRejected('STALE_EXECUTION_PERMIT');
    const failure = permitFailure(currentPermit(), permit, command.epoch);
    if (failure !== undefined || permit === undefined) return commandRejected(failure ?? 'MATCH_NOT_RUNNING');
    if (frozen) return commandRejected('SESSION_FROZEN');
    if (!matchesVersion(command.expected, base.version)) return commandRejected('STALE_STATE');
    let prepared: PreparationResult;
    try {
      prepared = prepare(base, permit);
    } catch (error) {
      if (!isActive()) return commandRejected('SESSION_CLOSED', 'commit');
      if (ownerCurrent !== base || frozen) return commandRejected('COMMIT_CONFLICT', 'commit');
      const failure = permitFailure(currentPermit(), permit, command.epoch);
      if (failure !== undefined) return commandRejected(failure, 'commit');
      frozen = true;
      return commandRejected(classifyPreparationFailure(error), 'prepare', 'fatal');
    }
    return prepared.ok ? commit(prepared.candidate, joint) : prepared.failure;
  }

  function advance(input: StreetCommand, permit?: ExecutionPermit): CommandResult {
    let command: NormalizedCommand;
    let kind: StreetCommandKind;
    try {
      const { commandId, expected, executionEpoch } = input;
      if (!isWithinCommandScope(commandId, initial.version.sessionKey)) return commandRejected('UNAUTHORIZED');
      kind = input.kind;
      if (typeof kind !== 'string') return commandRejected('INVALID_ROUTE');
      command = normalizedCommand(commandId, normalizeVersion(expected), executionEpoch, [kind]);
    } catch {
      return commandRejected('UNAUTHORIZED');
    }
    return handleCommand(command, permit, (base, activePermit) => {
      if (kind !== 'DealNextStreet' && kind !== 'Showdown' && kind !== 'AutoRunout') {
        return { ok: false, failure: commandRejected('INVALID_ROUTE') };
      }
      if (base.next !== kind) {
        return { ok: false, failure: commandRejected(base.next === 'AwaitAction' ? 'BETTING_OPEN' : 'INVALID_ROUTE') };
      }
      const step = prepareStreet(base, kind);
      return storeCandidate(base, command, activePermit, step.hand, step.betting, step.next, kind, step.payloads);
    });
  }

  function applyAction<T extends object>(
    authorization: BoundSeatPort, playerId: PlayerId, input: ActionProposal, permit?: ExecutionPermit,
    joint?: JointAction<T>,
  ): CommandResult {
    if (bridge && (!joint || !bridge.allowsAction(joint.runtime, initial.version.sessionKey))) {
      return commandRejected('UNAUTHORIZED');
    }
    let command: NormalizedAction;
    try {
      if ('actorId' in input || 'playerId' in input || 'viewerId' in input || 'seatId' in input) {
        return commandRejected('UNAUTHORIZED');
      }
      const { actionId, expected, executionEpoch, actionType, decisionToken, targetTo_u } = input;
      if (!isWithinCommandScope(actionId, initial.version.sessionKey, playerId)) return commandRejected('UNAUTHORIZED');
      if (typeof actionType !== 'string' || typeof decisionToken !== 'string' ||
          (targetTo_u !== undefined && typeof targetTo_u !== 'number')) {
        return commandRejected('ACTION_NOT_AVAILABLE');
      }
      command = Object.freeze({
        ...normalizedCommand(actionId, normalizeVersion(expected), executionEpoch,
          ['Action', playerId, decisionToken, actionType, targetTo_u]),
        actorId: playerId,
        action: Object.freeze({ actionType, decisionToken, targetTo_u }),
      });
    } catch {
      return commandRejected('UNAUTHORIZED');
    }
    return handleCommand(command, permit, (base, activePermit) => prepareAction(base, command, activePermit, authorization),
      joint);
  }

  return Object.freeze({
    inspect, readPublic, readEvents, readPlayer, inspectDecision, advance, applyAction,
    observe: () => observeOwnerRoot(ownerCurrent, ownerCurrent.version),
  });
}

interface EndPointRoute {
  readonly endpoint: object;
  readonly port: BoundSeatPort;
}

interface TargetRegistration {
  readonly grant: object;
  readonly target: RegisteredSeatTarget;
}

interface CapabilityBinding {
  readonly openingKey: string;
  readonly group: object;
  readonly role: 'flow' | 'public' | 'seat' | 'player';
}

interface ActiveBindingGroup {
  readonly kind: 'active';
  readonly openingKey: string;
  readonly sessionKey: string;
  readonly handId: string;
  readonly group: object;
  readonly signature: readonly (string | number | object)[];
  readonly owner: ReturnType<typeof createOwner>;
  readonly routes: readonly EndPointRoute[];
  readonly result: Extract<OpenResult, { ok: true }>;
}

interface RevokedBindingGroup {
  readonly kind: 'revoked';
  readonly openingKey: string;
  readonly group: object;
}

type RegistryRoot = readonly (ActiveBindingGroup | RevokedBindingGroup)[];

interface OpeningHandoff {
  readonly previousIdentity: { readonly challengeId: string; readonly sessionKey: string; readonly handId: string };
  readonly previousRuntime: object;
}

interface OpeningSeed {
  readonly grant: object;
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly position: PositionSnapshot;
  readonly committedFundingVersion: string;
  readonly playersAfterBlinds: readonly BettingRoundPlayerInput[];
  readonly sessionKey: string;
  readonly hand: HandState;
  readonly betting: BettingState;
  readonly openingSignature: string;
}

class OpeningFailure extends Error {
  constructor(readonly code: OpenError) {
    super(code);
  }
}

interface OpeningPlayer extends BettingRoundPlayerInput {
  readonly handContribution_u: number;
  readonly status: NonNullable<BettingRoundPlayerInput['status']>;
}

type VerifiedOpeningFacts = Omit<OpeningFacts, 'playersAfterBlinds'> & {
  readonly playersAfterBlinds: readonly OpeningPlayer[];
};

function normalizeOpeningPlayers(facts: OpeningFacts): readonly OpeningPlayer[] {
  const { position, playersAfterBlinds } = facts;
  if (!Array.isArray(playersAfterBlinds) || playersAfterBlinds.length !== position.participantCount) {
    throw new OpeningFailure('INVALID_OPENING');
  }
  const players = Array.from({ length: playersAfterBlinds.length }, (_, index) => {
    const input = playersAfterBlinds[index];
    const { playerId, streetContribution_u, remainingStack_u } = input;
    const handContribution_u = input.handContribution_u ?? streetContribution_u;
    const status = input.status ?? (remainingStack_u === 0 ? 'all-in' : 'active');
    if (!nonempty(playerId) || typeof streetContribution_u !== 'number' ||
        typeof remainingStack_u !== 'number' || typeof handContribution_u !== 'number' ||
        (status !== 'active' && status !== 'all-in' && status !== 'folded')) {
      throw new OpeningFailure('INVALID_OPENING');
    }
    return Object.freeze({ playerId, streetContribution_u, remainingStack_u, handContribution_u, status });
  });
  return Object.freeze(players.sort((first, second) => first.playerId < second.playerId ? -1
    : first.playerId > second.playerId ? 1 : 0));
}

function openingPlayers(facts: VerifiedOpeningFacts, smallBlind_u: number, bigBlind_u: number) {
  const { position, playersAfterBlinds: players } = facts;
  for (const { playerId, streetContribution_u, remainingStack_u, handContribution_u, status } of players) {
    const roles = position.positionForPlayer(playerId);
    const nominal_u = roles.isSmallBlind ? smallBlind_u : roles.isBigBlind ? bigBlind_u : 0;
    const startingStack_u = streetContribution_u + remainingStack_u;
    if (!Number.isSafeInteger(streetContribution_u) || streetContribution_u < 0 ||
        !Number.isSafeInteger(remainingStack_u) || remainingStack_u < 0 ||
        !Number.isSafeInteger(startingStack_u) || startingStack_u <= 0 ||
        streetContribution_u !== Math.min(startingStack_u, nominal_u) ||
        handContribution_u !== streetContribution_u ||
        status !== (remainingStack_u === 0 ? 'all-in' : 'active')) {
      throw new OpeningFailure('INVALID_OPENING');
    }
  }
  const funded = players.filter(({ status }) => status === 'active');
  return Object.freeze({
    players,
    currentBetTo_u: funded.length >= 2 ? bigBlind_u : Math.max(...players.map((p) => p.streetContribution_u)),
  });
}

let nextSessionSequence = 0;

export function createHandSessionFactory(options: HandSessionOptions): TrustedHandComposition {
  const { challengeId, ruleRevision, randomSource } = options;
  const { smallBlind_u = 1, bigBlind_u = 2 } = options;
  if (!nonempty(challengeId) || !nonempty(ruleRevision) || !Number.isSafeInteger(smallBlind_u) ||
      !Number.isSafeInteger(bigBlind_u) || smallBlind_u < 1 || bigBlind_u < smallBlind_u) {
    throw new RangeError('Invalid hand session configuration.');
  }
  const originalFunding = options.funding;
  const factoryScope = Object.freeze({});
  let ownerCurrent: RegistryRoot = Object.freeze([]);
  const bridge = getFundingCommitBridge(originalFunding);
  const readOwner = () => {
    const active = ownerCurrent.find((entry): entry is ActiveBindingGroup => entry.kind === 'active');
    return active ? active.owner.observe() : observeOwnerRoot(ownerCurrent);
  };
  if (bridge && !bridge.registerFactory(factoryScope, challengeId, readOwner)) {
    throw new TypeError('Invalid funding factory registration.');
  }
  const funding = Object.freeze({
    readCommittedBlinds: originalFunding.readCommittedBlinds.bind(originalFunding),
    prepareActionCheck: originalFunding.prepareActionCheck.bind(originalFunding),
    verifyActionCheck: originalFunding.verifyActionCheck.bind(originalFunding),
  });
  const capabilityBindings = new WeakMap<object, CapabilityBinding>();
  const readingGrants = new WeakSet<object>();
  const openingKeys = new Set<string>();
  const openingSeeds = new Map<string, OpeningSeed>();
  const openingSessionKeys = new Map<string, string>();
  const openingRandomValues = new Map<string, { readonly maxExclusive: number; readonly value: number }[]>();
  const permits = new Map<string, Readonly<{ epoch: number; active?: PermitRecord }>>();
  let registrations: readonly TargetRegistration[] = Object.freeze([]);

  const execution: ExecutionAuthority = Object.freeze({
    issue(scope: ExecutionScope): PermitRecord {
      const key = scopeKey(scope);
      const epoch = (permits.get(key)?.epoch ?? 0) + 1;
      const active = Object.freeze({ permit: Object.freeze({}), epoch });
      permits.set(key, Object.freeze({ epoch, active }));
      return active;
    },
    revoke(scope: ExecutionScope): void {
      const key = scopeKey(scope);
      permits.set(key, Object.freeze({ epoch: (permits.get(key)?.epoch ?? 0) + 1 }));
    },
    current(scope: ExecutionScope): PermitRecord | undefined {
      return permits.get(scopeKey(scope))?.active;
    },
  });

  function registerSeatTarget(input: RegisteredSeatTarget): object {
    const { openingKey, seatId, playerId, kind, endpoint } = input;
    if (!nonempty(openingKey) || !nonempty(playerId) || !isObject(endpoint) ||
        (kind !== 'human' && kind !== 'ai')) {
      throw new TypeError('Invalid seat target.');
    }
    const grant = Object.freeze({});
    const target = Object.freeze({ openingKey, seatId, playerId, kind, endpoint });
    registrations = Object.freeze([...registrations, Object.freeze({ grant, target })]);
    return grant;
  }

  function unregisterOpeningTargets(openingKey: string): void {
    registrations = Object.freeze(registrations.filter(({ target }) => target.openingKey !== openingKey));
  }

  function resolveActiveSeatPort(endpoint: object): BoundSeatPort | undefined {
    for (const entry of ownerCurrent) {
      if (entry.kind !== 'active') continue;
      const route = entry.routes.find((route) => route.endpoint === endpoint);
      if (route !== undefined) return route.port;
    }
    return undefined;
  }

  function resolveGroup(base: RegistryRoot, openingKey: string) {
    return base.find((entry) => entry.openingKey === openingKey);
  }

  function matchingGroup(binding: CapabilityBinding): ActiveBindingGroup | undefined {
    const entry = resolveGroup(ownerCurrent, binding.openingKey);
    return entry?.kind === 'active' && entry.group === binding.group ? entry : undefined;
  }

  function matchesReceiver(receiver: unknown, original: object, binding: CapabilityBinding): boolean {
    return receiver === original && capabilityBindings.get(original) === binding;
  }

  function registerCapability<T extends object>(capability: T, binding: CapabilityBinding): T {
    capabilityBindings.set(capability, binding);
    return Object.freeze(capability);
  }

  function bindingFor(openingKey: string, group: object, role: CapabilityBinding['role']): CapabilityBinding {
    return Object.freeze({ openingKey, group, role });
  }

  function buildFlow(binding: CapabilityBinding): HandFlowAccess {
    const flow: HandFlowAccess = registerCapability({
      inspect(this: unknown): ReadResult<FlowSnapshot> {
        if (!matchesReceiver(this, flow, binding)) return readRejected('UNAUTHORIZED');
        const owner = matchingGroup(binding)?.owner;
        return owner === undefined ? readRejected('SESSION_CLOSED') : owner.inspect();
      },
      advance(this: unknown, command: StreetCommand, permit?: ExecutionPermit): CommandResult {
        if (!matchesReceiver(this, flow, binding)) return commandRejected('UNAUTHORIZED');
        const owner = matchingGroup(binding)?.owner;
        return owner === undefined ? commandRejected('UNAUTHORIZED') : owner.advance(command, permit);
      },
    }, binding);
    return flow;
  }

  function buildPublicAccess(binding: CapabilityBinding): PublicHandAccess {
    const access: PublicHandAccess = registerCapability({
      read(this: unknown) {
        if (!matchesReceiver(this, access, binding)) return readRejected('UNAUTHORIZED');
        const owner = matchingGroup(binding)?.owner;
        return owner === undefined ? readRejected('SESSION_CLOSED') : owner.readPublic();
      },
      readEvents(this: unknown, after: EventCursor | null) {
        if (!matchesReceiver(this, access, binding)) return readRejected('UNAUTHORIZED');
        const owner = matchingGroup(binding)?.owner;
        return owner === undefined ? readRejected('SESSION_CLOSED') : owner.readEvents(after);
      },
    }, binding);
    return access;
  }

  function buildPort(openingKey: string, group: object, playerId: PlayerId): BoundSeatPort {
    const readBinding = bindingFor(openingKey, group, 'player');
    const view: PlayerHandAccess = registerCapability({
      read(this: unknown) {
        if (!matchesReceiver(this, view, readBinding)) return readRejected('UNAUTHORIZED');
        const owner = matchingGroup(readBinding)?.owner;
        return owner === undefined ? readRejected('SESSION_CLOSED') : owner.readPlayer(playerId);
      },
    }, readBinding);
    const binding = bindingFor(openingKey, group, 'seat');
    const port: BoundSeatPort = registerCapability({
      view,
      inspectDecision(this: unknown, permit: ExecutionPermit): DecisionResult {
        if (!matchesReceiver(this, port, binding)) return Object.freeze({ ok: false, code: 'UNAUTHORIZED' });
        const owner = matchingGroup(binding)?.owner;
        return owner === undefined ? Object.freeze({ ok: false, code: 'SESSION_CLOSED' })
          : owner.inspectDecision(port, playerId, permit);
      },
      applyAction<T extends object>(
        this: unknown, proposal: ActionProposal, permit?: ExecutionPermit, joint?: JointAction<T>,
      ): CommandResult {
        if (!matchesReceiver(this, port, binding)) return commandRejected('UNAUTHORIZED');
        const owner = matchingGroup(binding)?.owner;
        return owner === undefined ? commandRejected('UNAUTHORIZED')
          : owner.applyAction(port, playerId, proposal, permit, joint);
      },
    }, binding);
    return port;
  }

  function validateTargets(
    snapshot: readonly TargetRegistration[], facts: OpeningFacts, bindings: readonly TrustedSeatBinding[],
  ): readonly TargetRegistration[] {
    if (!Array.isArray(bindings) || bindings.length !== facts.seatMap.playerCount) {
      throw new OpeningFailure('INVALID_SEAT_BINDING');
    }
    const seats = new Set<PhysicalSeatId>();
    const grants = new Set<object>();
    const endpoints = new Set<object>();
    const targets = Array.from({ length: bindings.length }, (_, index) => {
      const binding: TrustedSeatBinding | undefined = bindings[index];
      if (binding === undefined || binding === null) throw new OpeningFailure('INVALID_SEAT_BINDING');
      const { seatId, playerId, kind, endpointGrant } = binding;
      const registration = snapshot.find(({ grant }) => grant === endpointGrant);
      const assigned = facts.seatMap.assignmentAt(seatId);
      const target = registration?.target;
      if (registration === undefined || target === undefined || target.openingKey !== facts.openingKey ||
          target.seatId !== seatId || target.playerId !== playerId || target.kind !== kind ||
          assigned?.playerId !== playerId || assigned.kind !== kind ||
          seats.has(seatId) || grants.has(endpointGrant) || endpoints.has(target.endpoint)) {
        throw new OpeningFailure('INVALID_SEAT_BINDING');
      }
      seats.add(seatId);
      grants.add(endpointGrant);
      endpoints.add(target.endpoint);
      return registration;
    });
    return Object.freeze(targets.sort((a, b) => a.target.seatId.localeCompare(b.target.seatId)));
  }

  function prepareBindingGroup(
    base: RegistryRoot, facts: VerifiedOpeningFacts, targets: readonly TargetRegistration[],
    signature: ActiveBindingGroup['signature'], grant: object, handoff?: OpeningHandoff,
  ) {
    const { openingKey, handId, seatMap, position } = facts;
    const previous = handoff && base.find((entry): entry is ActiveBindingGroup => entry.kind === 'active' &&
      entry.sessionKey === handoff.previousIdentity.sessionKey && entry.handId === handoff.previousIdentity.handId);
    const overlapping = base.filter((entry): entry is ActiveBindingGroup => entry.kind === 'active' &&
      targets.some(({ target }) => entry.routes.some(({ endpoint }) => endpoint === target.endpoint)));
    if (handoff ? !previous || overlapping.some((entry) => entry !== previous) : overlapping.length > 0) {
      throw new OpeningFailure('INVALID_SEAT_BINDING');
    }
    const openingSignature = JSON.stringify([handId, seatMap.definition.version, position.assignments,
      facts.committedFundingVersion, facts.playersAfterBlinds]);
    let seed = openingSeeds.get(openingKey);
    if (seed && (seed.grant !== grant || seed.handId !== handId || seed.seatMap !== seatMap ||
        seed.position !== position || seed.openingSignature !== openingSignature)) {
      throw new OpeningFailure('IDEMPOTENCY_CONFLICT');
    }
    if (!seed) {
      let sessionKey = openingSessionKeys.get(openingKey);
      if (!sessionKey) {
        sessionKey = `hand-${++nextSessionSequence}`;
        if (handoff) openingSessionKeys.set(openingKey, sessionKey);
      }
      const randomValues = openingRandomValues.get(openingKey) ?? [];
      if (handoff) openingRandomValues.set(openingKey, randomValues);
      let randomIndex = 0;
      const openingRandomSource: RandomSource = Object.freeze({
        nextInt(maxExclusive: number) {
          const cached = randomValues[randomIndex];
          if (cached) {
            if (cached.maxExclusive !== maxExclusive) throw new OpeningFailure('IDEMPOTENCY_CONFLICT');
            randomIndex += 1;
            return cached.value;
          }
          const value = randomSource.nextInt(maxExclusive);
          randomValues.push(Object.freeze({ maxExclusive, value }));
          randomIndex += 1;
          return value;
        },
      });
      const { players, currentBetTo_u } = openingPlayers(facts, smallBlind_u, bigBlind_u);
      const betting = createBettingRound({
        handId, street: 'preflop', bigBlind_u, currentBetTo_u, ruleRevision, positionSnapshot: position, players,
      });
      const hand = prepareOpeningHand({ handId, seatMap, positionSnapshot: position,
        randomSource: handoff ? openingRandomSource : randomSource });
      seed = Object.freeze({ grant, handId, seatMap, position, committedFundingVersion: facts.committedFundingVersion,
        playersAfterBlinds: facts.playersAfterBlinds, sessionKey, hand, betting, openingSignature });
      if (handoff) openingSeeds.set(openingKey, seed);
    }
    const { sessionKey, hand, betting } = seed;
    const { root, receipt } = prepareRoot(undefined, sessionKey, hand, betting, authoritativeRoute(hand, betting),
      'Open', openingKey, [Object.freeze({ type: 'HoleCardsDealt', dealOrder: hand.dealOrder })]);
    const group = Object.freeze({});
    const handPermitKey = scopeKey({ kind: 'hand', sessionKey, handId });
    const flowBinding = bindingFor(openingKey, group, 'flow');
    const owner = createOwner(root, funding, () => matchingGroup(flowBinding) !== undefined,
      () => permits.get(handPermitKey)?.active, bridge, factoryScope);
    const routes = Object.freeze(targets.map(({ target }) => Object.freeze({
      endpoint: target.endpoint,
      port: buildPort(openingKey, group, target.playerId),
    })));
    const result: ActiveBindingGroup['result'] = Object.freeze({
      ok: true,
      facade: Object.freeze({
        flow: buildFlow(flowBinding),
        publicAccess: buildPublicAccess(bindingFor(openingKey, group, 'public')),
        receipt,
      }),
    });
    const entry: ActiveBindingGroup = Object.freeze({ kind: 'active', openingKey, sessionKey, handId,
      group, signature, owner, routes, result });
    const nextBase = previous ? Object.freeze(base.map((existing) => existing === previous
      ? Object.freeze({ kind: 'revoked' as const, openingKey: previous.openingKey, group: previous.group })
      : existing)) : base;
    return Object.freeze({ entry, nextRoot: Object.freeze([...nextBase, entry]), initialOwner: root });
  }

  function open<T extends object>(
    grant: CommittedBlindsGrant, bindings: readonly TrustedSeatBinding[], permit?: ExecutionPermit,
    joint?: JointOpening<T>,
  ): OpenResult {
    if (!isObject(grant) || (bridge && !joint)) return openRejected('UNAUTHORIZED');
    if (readingGrants.has(grant)) return openRejected('OPEN_CONFLICT');
    readingGrants.add(grant);
    const base = ownerCurrent;
    const registrationSnapshot = registrations;
    let reservation: string | undefined;
    try {
      const proof = bridge ? bridge.readOpening(grant, factoryScope) : funding.readCommittedBlinds(grant, factoryScope);
      if (!proof.ok) return openRejected('UNAUTHORIZED');
      const handoff = bridge?.readOpeningHandoff(grant) as OpeningHandoff | undefined;
      const rawFacts = proof.value;
      const { factoryScope: provenFactory, challengeId: provenChallenge, openingKey,
        handId, seatMap, position, committedFundingVersion } = rawFacts;
      if (provenFactory !== factoryScope || provenChallenge !== challengeId) return openRejected('UNAUTHORIZED');
      if (!nonempty(openingKey) || !nonempty(handId) || !nonempty(committedFundingVersion) ||
          !Object.isFrozen(seatMap) || !Object.isFrozen(position)) {
        return openRejected('INVALID_OPENING');
      }
      if (openingKeys.has(openingKey)) return openRejected('OPEN_CONFLICT');
      openingKeys.add(openingKey);
      reservation = openingKey;
      const playersAfterBlinds = normalizeOpeningPlayers(rawFacts);
      const facts: VerifiedOpeningFacts = Object.freeze({
        factoryScope, challengeId, openingKey, handId, seatMap, position, playersAfterBlinds, committedFundingVersion,
      });
      const targets = validateTargets(registrationSnapshot, facts, bindings);
      const signature = Object.freeze([
        grant, handId, seatMap, position, ruleRevision, committedFundingVersion,
        ...playersAfterBlinds.flatMap(({ playerId, streetContribution_u, handContribution_u, remainingStack_u, status }) =>
          [playerId, streetContribution_u, handContribution_u, remainingStack_u, status]),
        ...targets.map(({ grant }) => grant),
      ]);
      const existing = resolveGroup(ownerCurrent, openingKey);
      if (existing?.kind === 'revoked') return openRejected('SESSION_CLOSED');
      if (existing?.kind === 'active') {
        const same = existing.signature.length === signature.length &&
          existing.signature.every((value, index) => Object.is(value, signature[index]));
        return same ? existing.result : openRejected('IDEMPOTENCY_CONFLICT');
      }
      const openingPermitKey = scopeKey({ kind: 'opening', openingKey });
      const openingPermit = permits.get(openingPermitKey)?.active;
      const failure = permitFailure(openingPermit, permit);
      if (failure !== undefined || openingPermit === undefined) return openRejected(failure ?? 'MATCH_NOT_RUNNING');
      const { entry, nextRoot: nextOwnerRoot, initialOwner } =
        prepareBindingGroup(base, facts, targets, signature, grant, handoff);
      if (!bridge || !joint) {
        if (ownerCurrent !== base || registrations !== registrationSnapshot) return openRejected('OPEN_CONFLICT');
        const commitFailure = permitFailure(permits.get(openingPermitKey)?.active, permit, openingPermit.epoch);
        if (commitFailure !== undefined) return openRejected(commitFailure);
        ownerCurrent = nextOwnerRoot;
        return entry.result;
      }

      const fundingCandidate = bridge.prepareOpening({
        grant, factoryScope, runtime: joint.runtime, permit: openingPermit.permit, executionEpoch: openingPermit.epoch,
        ownerReceipt: entry.result.facade.receipt, facts,
        version: fundingVersion(initialOwner), betting: initialOwner.betting,
      });
      if (!fundingCandidate) return openRejected('INVALID_OPENING');
      try {
        const coordinator = joint.prepare(entry.result.facade, flowSnapshot(initialOwner, false));
        if (!coordinator) return openRejected('OPEN_CONFLICT');
        const { cell: coordinatorCell, base: baseCoordinatorRoot, next: nextCoordinatorRoot } = coordinator;
        const fundingPublication = bridge.validate(fundingCandidate, coordinatorCell);
        if (!fundingPublication) return openRejected('INVALID_OPENING');
        if (ownerCurrent !== base || registrations !== registrationSnapshot) return openRejected('OPEN_CONFLICT');
        const commitFailure = permitFailure(permits.get(openingPermitKey)?.active, permit, openingPermit.epoch);
        if (commitFailure !== undefined) return openRejected(commitFailure);
        if (coordinatorCell.current !== baseCoordinatorRoot) return openRejected('OPEN_CONFLICT');
        const { cell: fundingCell, baseFundingRoot, nextFundingRoot } = fundingPublication;
        if (fundingCell.current !== baseFundingRoot) return openRejected('OPEN_CONFLICT');
        const coordinatorRevision = 'revision' in nextCoordinatorRoot && typeof nextCoordinatorRoot.revision === 'number'
          ? nextCoordinatorRoot.revision : undefined;
        if (!bridge.commitOpening(fundingCandidate, coordinatorCell, coordinatorRevision)) return openRejected('OPEN_CONFLICT');

        fundingCell.current = nextFundingRoot;
        ownerCurrent = nextOwnerRoot;
        coordinatorCell.current = nextCoordinatorRoot;
        openingSeeds.delete(openingKey);
        openingSessionKeys.delete(openingKey);
        openingRandomValues.delete(openingKey);
        return entry.result;
      } finally {
        bridge.discard(fundingCandidate);
      }
    } catch (error) {
      return openRejected(error instanceof OpeningFailure ? error.code : 'INVALID_OPENING');
    } finally {
      readingGrants.delete(grant);
      if (reservation !== undefined) openingKeys.delete(reservation);
    }
  }

  function revoke(flow: HandFlowAccess): RevokeResult {
    const binding = capabilityBindings.get(flow);
    if (binding?.role !== 'flow') return Object.freeze({ ok: false, code: 'UNAUTHORIZED' });
    const existing = resolveGroup(ownerCurrent, binding.openingKey);
    if (existing?.group !== binding.group) return Object.freeze({ ok: false, code: 'UNAUTHORIZED' });
    if (existing.kind === 'revoked') return Object.freeze({ ok: true, revoked: false });
    const revoked: RevokedBindingGroup = Object.freeze({
      kind: 'revoked', openingKey: existing.openingKey, group: existing.group,
    });
    ownerCurrent = Object.freeze(ownerCurrent.map((entry) => entry === existing ? revoked : entry));
    return Object.freeze({ ok: true, revoked: true });
  }

  const factory: HandSessionFactory = Object.freeze({ open, revoke });
  return Object.freeze({ factoryScope, factory, execution, registerSeatTarget, unregisterOpeningTargets,
    resolveActiveSeatPort });
}
