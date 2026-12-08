import type { BettingActionType, BettingStreet } from '../betting';
import { INVALID_D0_CARD_MODEL } from '../ai/d0-card-contract';
import { getFundingCommitBridge } from '../funding/FundingCommitBridge';
import { calculatePotStructure, SettlementError } from '../settlement';
import type { PlayerId, PhysicalSeatId, SeatMap } from '../seat-map';
import {
  createHandSessionFactory,
  seatActionId,
  streetCommandId,
  type ActionProposal,
  type CommittedBlindsGrant,
  type CommandResult,
  type CommandErrorCode,
  type StreetCommand,
  type DecisionEnvelope,
  type HandFlowAccess,
  type ExecutionPermit,
  type ExecutionScope,
  type FlowSnapshot,
  type FundingAdapter,
  type HandSessionOptions,
  type OpenFacade,
  type RegisteredSeatTarget,
  type StreetCommandKind,
  type TrustedSeatBinding,
  type VersionStamp,
} from './HandSession';
import type { EventCursor, HandEvent, PlayerHandAccess, PlayerHandView, PublicHandAccess, PublicHandView } from './HandTypes';
import { createWorkerDecisionRequest, parseWorkerActionReply,
  type WorkerEndpointFailure, type WorkerEndpointFailureListener } from './HandWorkerBridge';

type HandFactory = ReturnType<typeof createHandSessionFactory>;

interface EndpointIdentity {
  readonly seatId: PhysicalSeatId;
  readonly playerId: PlayerId;
  readonly endpoint: object;
}

interface EndpointReservationRecord {
  readonly challengeId: string;
  readonly openingKey: string;
  sessionKey?: string;
  handId?: string;
}

interface EndpointReservation {
  isCurrent(): boolean;
  commit(sessionKey: string, handId: string): void;
  release(): void;
}

type WorkerListener = (event: MessageEvent<unknown>) => void;

export type HandFlowEndpointSpec = EndpointIdentity & (
  | {
    readonly kind: 'ai';
    readonly availability?: never;
    readonly postMessage: (message: unknown) => void;
    readonly addMessageListener: (listener: WorkerListener) => void;
    readonly removeMessageListener: (listener: WorkerListener) => void;
    readonly addFailureListener?: (listener: WorkerEndpointFailureListener) => void;
    readonly removeFailureListener?: (listener: WorkerEndpointFailureListener) => void;
  }
  | {
    readonly kind: 'ai';
    readonly availability: 'unavailable';
  }
  | {
    readonly kind: 'human';
    readonly postHumanDecision: (message: HumanDecisionRequest) => void;
  }
);

export interface HandFlowCoordinatorOptions extends Omit<HandSessionOptions, 'funding'> {
  readonly openingKey: string;
  readonly funding: FundingAdapter;
  readonly smallBlind_u: number;
  readonly bigBlind_u: number;
  readonly seatMap: SeatMap;
  readonly endpoints: readonly HandFlowEndpointSpec[];
  readonly requestTerminal?: (handoff: TerminalHandOff) => void;
  readonly onFailure?: (failure: HandFlowFailure) => void;
  readonly requestPause?: (request: HandFlowLifecycleRequest) => void;
  readonly requestContinue?: (request: HandFlowLifecycleRequest) => void;
}

export interface HandFlowRuntimeHost {
  createCoordinator(options: HandFlowCoordinatorOptions): HandFlowCoordinator;
}

type ChallengeConfig = Pick<HandFlowCoordinatorOptions,
  'challengeId' | 'funding' | 'ruleRevision' | 'randomSource' | 'smallBlind_u' | 'bigBlind_u'>;

interface ChallengeRuntime {
  readonly config: ChallengeConfig;
  readonly composition: HandFactory;
  readonly openingKeys: Set<string>;
}

export interface HandFlowFailure {
  readonly kind: 'opening' | 'command' | 'handoff' | 'endpoint';
  readonly code: string;
}

export interface HandFlowLifecycleRequest {
  readonly sessionKey: string;
  readonly handId: string;
  readonly cursor: EventCursor;
}

export interface TableActionSelection {
  readonly actionType: BettingActionType | 'all-in';
  readonly targetTo_u?: number;
}

export interface HumanDecisionRequest {
  readonly requestId: string;
  readonly actions: DecisionActionOptions;
}

export interface DecisionActionOptions {
  readonly street: BettingStreet;
  readonly playerContribution_u: number;
  readonly currentBetTo_u: number;
  readonly remainingStack_u: number;
  readonly callGap_u: number;
  readonly callPayment_u: number;
  readonly maxTargetTo_u: number;
  readonly hasRaiseRights: boolean;
  readonly foldAvailable: boolean;
  readonly checkAvailable: boolean;
  readonly callAvailable: boolean;
  readonly betAvailable: boolean;
  readonly raiseAvailable: boolean;
  readonly betTargetRange: DecisionEnvelope['betTargetRange'];
  readonly raiseTargetRange: DecisionEnvelope['raiseTargetRange'];
  readonly shortAllInBetTo_u: number | null;
  readonly shortAllInRaiseTo_u: number | null;
}

export interface HandFlowStatus {
  readonly health: FlowSnapshot['health'];
  readonly next: FlowSnapshot['next'];
  readonly currentActorId: FlowSnapshot['betting']['currentActorId'];
  readonly version: VersionStamp;
  readonly cursor: EventCursor;
  readonly hand: PublicHandView;
}

interface TerminalHandoffBase {
  readonly handoffId: string;
  readonly version: VersionStamp;
  readonly hand: PublicHandView;
  readonly betting: FlowSnapshot['betting'];
  readonly potStructure: ReturnType<typeof calculatePotStructure>;
  readonly cursor: EventCursor;
}

export type TerminalHandOff = TerminalHandoffBase & (
  | { readonly kind: 'UncontestedWin'; readonly winnerId: PlayerId }
  | { readonly kind: 'ShowdownReady' }
);

export interface HandEventRead {
  readonly events: readonly HandEvent[];
  readonly nextCursor: EventCursor;
}

export interface HandEventReader {
  read(): HandEventRead | undefined;
}

export interface HandFlowCoordinator {
  readonly lifecycle: HandFlowLifecycleRequests;
  open(grant: CommittedBlindsGrant): { readonly ok: true; readonly status: HandFlowStatus } | { readonly ok: false; readonly code: string };
  getStatus(): HandFlowStatus;
  readPublic(): PublicHandView;
  uiAccess(endpoint: object): { readonly publicAccess: PublicHandAccess; readonly ownHand: PlayerHandAccess } | undefined;
  readEvents(after: EventCursor | null):
    | { readonly ok: true; readonly events: readonly HandEvent[]; readonly nextCursor: EventCursor }
    | { readonly ok: false; readonly code: 'UNAUTHORIZED' | 'SESSION_CLOSED' | 'INVALID_CURSOR' };
  getTerminalHandoff(): TerminalHandOff | undefined;
  createEventReader(after?: EventCursor | null): HandEventReader | undefined;
  markPresentationReady(cursor: EventCursor): boolean;
  requestDecision(playerId: PlayerId): void;
  advance(after?: EventCursor): CommandResult | undefined;
  submitHuman(endpoint: object, requestId: string, selection: TableActionSelection): CommandResult;
  requestPause(): void;
  requestContinue(): void;
  revoke(): boolean;
}

export interface HandFlowLifecycleRequests {
  requestOpeningPermit(): number | undefined;
  beginOpening(): number;
  revokeOpening(): void;
  requestHandPermit(): number | undefined;
  beginHand(): number;
  revokeHand(): void;
}

interface PendingDecision {
  readonly requestId: string;
  readonly endpoint: object;
  readonly playerId: PlayerId;
  readonly expected: VersionStamp;
  readonly executionEpoch: number;
  readonly decisionToken: string;
  readonly permit: ExecutionPermit;
  readonly envelope: DecisionEnvelope;
}

interface CompletedDecision {
  readonly endpoint: object;
  readonly selection: TableActionSelection;
  readonly permit: ExecutionPermit;
  readonly result: Extract<CommandResult, { ok: true }>;
}

interface EndpointRecord {
  readonly spec: HandFlowEndpointSpec;
  readonly endpointGrant: object;
}

interface OpenedHand {
  readonly flow: HandFlowAccess;
  readonly publicAccess: PublicHandAccess;
  readonly scope: ExecutionScope;
  readonly grant: CommittedBlindsGrant;
  readonly opening: { readonly ok: true; readonly status: HandFlowStatus };
}

interface CoordinatorRoot {
  readonly revision: number;
  readonly pendingByEndpoint: ReadonlyMap<object, PendingDecision>;
  readonly completedByRequest: ReadonlyMap<string, CompletedDecision>;
  readonly completedStreetCommands: ReadonlyMap<number, StreetCommand>;
  readonly opened?: OpenedHand;
  readonly activeBinding?: { readonly flow: HandFlowAccess; readonly dispose: () => void };
  readonly closed: boolean;
  readonly endpointFailure?: WorkerEndpointFailure['code'];
  readonly presentationReadyCursor?: EventCursor;
  readonly handoff?: TerminalHandOff;
  readonly handoffFailure?: string;
  readonly handoffFailureReported?: boolean;
  readonly handoffDelivered?: boolean;
}

let nextRequestSequence = 0;

function assertEndpointCoverage(seatMap: SeatMap, specs: readonly HandFlowEndpointSpec[]): void {
  if (specs.length !== seatMap.playerCount) throw new TypeError('Every occupied seat requires one endpoint.');
  const seen = new Set<object>();
  const players = new Set<PlayerId>();
  const seats = new Set<PhysicalSeatId>();
  for (const spec of specs) {
    if (!spec || (typeof spec.endpoint !== 'object' && typeof spec.endpoint !== 'function') ||
        spec.endpoint === null) {
      throw new TypeError('An endpoint must be an object.');
    }
    const seat = seatMap.assignmentAt(spec.seatId);
    if (!seat || seat.playerId !== spec.playerId || seat.kind !== spec.kind ||
        seen.has(spec.endpoint) || players.has(spec.playerId) || seats.has(spec.seatId)) {
      throw new TypeError('Endpoint specifications must match unique occupied seats.');
    }
    if (spec.kind === 'ai' && spec.availability !== 'unavailable' && (typeof spec.postMessage !== 'function' ||
        typeof spec.addMessageListener !== 'function' || typeof spec.removeMessageListener !== 'function')) {
      throw new TypeError('AI endpoints require postMessage, addMessageListener and removeMessageListener functions.');
    }
    if (spec.kind === 'ai' && spec.availability !== 'unavailable' && (spec.addFailureListener !== undefined || spec.removeFailureListener !== undefined) &&
        (typeof spec.addFailureListener !== 'function' || typeof spec.removeFailureListener !== 'function')) {
      throw new TypeError('AI endpoints must support both adding and removing failure listeners.');
    }
    if (spec.kind === 'human' && typeof spec.postHumanDecision !== 'function') {
      throw new TypeError('Human endpoints require a postHumanDecision function.');
    }
    seen.add(spec.endpoint);
    players.add(spec.playerId);
    seats.add(spec.seatId);
  }
}

function statusOf(snapshot: FlowSnapshot): HandFlowStatus {
  return Object.freeze({
    health: snapshot.health,
    next: snapshot.next,
    currentActorId: snapshot.betting.currentActorId,
    version: snapshot.version,
    cursor: snapshot.cursor,
    hand: snapshot.hand,
  });
}

function sameCursor(first: EventCursor, second: EventCursor): boolean {
  return first.sessionKey === second.sessionKey && first.seq === second.seq;
}

function createEventReader(access: PublicHandAccess, after: EventCursor | null): HandEventReader {
  let cursor: EventCursor | null = after && Object.freeze({ sessionKey: after.sessionKey, seq: after.seq });
  const consumedIds = new Set<string>();
  return Object.freeze({
    read(): HandEventRead | undefined {
      const result = access.readEvents(cursor);
      if (!result.ok) return undefined;
      const events = result.value.events.filter((event) => !consumedIds.has(event.id));
      for (const event of events) consumedIds.add(event.id);
      cursor = result.value.nextCursor;
      return Object.freeze({ events: Object.freeze(events), nextCursor: cursor });
    },
  });
}

function potStructure(snapshot: FlowSnapshot): ReturnType<typeof calculatePotStructure> {
  return calculatePotStructure({
    positionSnapshot: snapshot.hand.positionSnapshot,
    players: snapshot.betting.players.map(({ playerId, handContribution_u, status }) =>
      ({ playerId, handContribution_u, status })),
  });
}

function makeTerminalHandoff(snapshot: FlowSnapshot): TerminalHandOff {
  const survivors = snapshot.betting.players.filter(({ status }) => status !== 'folded');
  const base = {
    handoffId: `${snapshot.version.sessionKey}:terminal:${snapshot.cursor.seq}`,
    version: snapshot.version,
    hand: snapshot.hand,
    betting: snapshot.betting,
    potStructure: potStructure(snapshot),
    cursor: snapshot.cursor,
  };
  if (snapshot.next === 'UncontestedWin') {
    if (survivors.length !== 1 || snapshot.hand.revealedHoleCards.length !== 0) {
      throw new Error('Invalid uncontested hand.');
    }
    return Object.freeze({ ...base, kind: 'UncontestedWin', winnerId: survivors[0].playerId });
  }
  const eligible = new Set(base.potStructure.pots.flatMap(({ eligiblePlayerIds }) => eligiblePlayerIds));
  if (survivors.length < 2 || snapshot.hand.communityCards.length !== 5 || eligible.size < 2 ||
      snapshot.hand.revealedHoleCards.length !== eligible.size ||
      snapshot.hand.revealedHoleCards.some(({ playerId }) => !eligible.has(playerId))) {
    throw new Error('Invalid showdown hand.');
  }
  return Object.freeze({ ...base, kind: 'ShowdownReady' });
}

function prepareTerminal(snapshot: FlowSnapshot): Pick<CoordinatorRoot, 'handoff' | 'handoffFailure'> | undefined {
  if (snapshot.health !== 'ACTIVE' ||
      (snapshot.next !== 'UncontestedWin' && snapshot.next !== 'ReadyToSettle')) return undefined;
  try {
    return { handoff: makeTerminalHandoff(snapshot) };
  } catch (error) {
    return { handoffFailure: error instanceof SettlementError ? error.code : 'INVALID_ELIGIBILITY' };
  }
}

function rejected(code: CommandErrorCode): CommandResult {
  return Object.freeze({ ok: false, phase: 'prepare', code, severity: 'rejected' });
}

function streetCommandKind(next: FlowSnapshot['next']): StreetCommandKind | undefined {
  if (next === 'DealNextStreet' || next === 'Showdown' || next === 'AutoRunout') return next;
}

function normalizeSelection(
  envelope: DecisionEnvelope, { actionType, targetTo_u }: TableActionSelection,
): Readonly<Pick<ActionProposal, 'actionType' | 'targetTo_u'>> | undefined {
  if (actionType !== 'all-in') return { actionType, targetTo_u };
  if (envelope.callAvailable && envelope.callPayment_u === envelope.remainingStack_u) {
    return Object.freeze({ actionType: 'call' });
  }
  if (envelope.currentBetTo_u === 0 && envelope.betAvailable) {
    return Object.freeze({ actionType: 'bet', targetTo_u: envelope.maxTargetTo_u });
  }
  if (envelope.currentBetTo_u > 0 && envelope.raiseAvailable) {
    return Object.freeze({ actionType: 'raise', targetTo_u: envelope.maxTargetTo_u });
  }
  return undefined;
}

function decisionOptions(envelope: DecisionEnvelope): DecisionActionOptions {
  return Object.freeze({
    street: envelope.street,
    playerContribution_u: envelope.playerContribution_u,
    currentBetTo_u: envelope.currentBetTo_u,
    remainingStack_u: envelope.remainingStack_u,
    callGap_u: envelope.callGap_u,
    callPayment_u: envelope.callPayment_u,
    maxTargetTo_u: envelope.maxTargetTo_u,
    hasRaiseRights: envelope.hasRaiseRights,
    foldAvailable: envelope.foldAvailable,
    checkAvailable: envelope.checkAvailable,
    callAvailable: envelope.callAvailable,
    betAvailable: envelope.betAvailable,
    raiseAvailable: envelope.raiseAvailable,
    betTargetRange: envelope.betTargetRange,
    raiseTargetRange: envelope.raiseTargetRange,
    shortAllInBetTo_u: envelope.shortAllInBetTo_u,
    shortAllInRaiseTo_u: envelope.shortAllInRaiseTo_u,
  });
}

export function createHandFlowRuntimeHost(): HandFlowRuntimeHost {
  const challenges = new Map<string, ChallengeRuntime>();
  const initializing = new Set<string>();
  const occupiedEndpoints = new WeakMap<object, EndpointReservationRecord>();

  function reserveEndpoints(
    specs: readonly HandFlowEndpointSpec[], challengeId: string, openingKey: string,
    handoff?: { readonly previousIdentity: { readonly sessionKey: string; readonly handId: string } },
  ): EndpointReservation | undefined {
    const endpoints = specs.map(({ endpoint }) => endpoint);
    const previous = endpoints.map((endpoint) => occupiedEndpoints.get(endpoint));
    const existing = previous[0];
    if (handoff) {
      if (!existing || previous.some((record) => record !== existing) || existing.challengeId !== challengeId ||
          existing.sessionKey !== handoff.previousIdentity.sessionKey || existing.handId !== handoff.previousIdentity.handId) {
        return undefined;
      }
    } else if (previous.some((record) => record !== undefined)) {
      return undefined;
    }
    const reservation: EndpointReservationRecord = { challengeId, openingKey };
    return Object.freeze({
      isCurrent: () => previous.every((record, index) => occupiedEndpoints.get(endpoints[index]) === record),
      commit(sessionKey: string, handId: string) {
        reservation.sessionKey = sessionKey;
        reservation.handId = handId;
        for (const endpoint of endpoints) occupiedEndpoints.set(endpoint, reservation);
      },
      release() {
      for (const endpoint of endpoints) {
        if (occupiedEndpoints.get(endpoint) === reservation) occupiedEndpoints.delete(endpoint);
      }
      },
    });
  }

  return Object.freeze({
    createCoordinator(input: HandFlowCoordinatorOptions): HandFlowCoordinator {
      const endpoints = Object.freeze(input.endpoints.map((spec) => Object.freeze({ ...spec })));
      const options = Object.freeze({ ...input, endpoints });
      const { seatMap, funding, openingKey, challengeId, ruleRevision, randomSource, smallBlind_u, bigBlind_u } = options;
      if (typeof openingKey !== 'string' || openingKey.trim() === '') throw new TypeError('An opening key is required.');
      if (!Number.isSafeInteger(smallBlind_u) || !Number.isSafeInteger(bigBlind_u)) {
        throw new TypeError('Explicit blind amounts are required.');
      }
      assertEndpointCoverage(seatMap, endpoints);
      const bridge = getFundingCommitBridge(funding);
      const handoff = bridge?.readOpeningHandoffByKey(openingKey);
      let runtime = challenges.get(challengeId);
      if (runtime) {
        const { config } = runtime;
        if (config.ruleRevision !== ruleRevision || config.randomSource !== randomSource ||
            config.funding !== funding || config.smallBlind_u !== smallBlind_u || config.bigBlind_u !== bigBlind_u) {
          throw new TypeError('Conflicting hand flow configuration for this challenge.');
        }
      } else {
        if (initializing.has(challengeId)) throw new Error('Hand flow initialization is already active for this challenge.');
        const config = Object.freeze({ challengeId, ruleRevision, randomSource, funding, smallBlind_u, bigBlind_u });
        initializing.add(challengeId);
        try {
          runtime = { config, composition: createHandSessionFactory(config), openingKeys: new Set() };
          challenges.set(challengeId, runtime);
        } finally {
          initializing.delete(challengeId);
        }
      }
      if (runtime.openingKeys.has(openingKey)) throw new TypeError('Duplicate opening key for this challenge.');
      runtime.openingKeys.add(openingKey);
      try {
        const coordinator = createHandFlowCoordinator(options, runtime.composition, (openingHandoff) =>
          reserveEndpoints(endpoints, challengeId, openingKey, openingHandoff));
        return Object.freeze({
          ...coordinator,
          revoke() {
            const revoked = coordinator.revoke();
            const committed = handoff && bridge?.readContinuationEvidence(openingKey, handoff.handId);
            if (revoked && handoff && !committed) {
              runtime?.openingKeys.delete(openingKey);
              runtime?.composition.unregisterOpeningTargets(openingKey);
            }
            return revoked;
          },
        });
      } catch (error) {
        runtime.openingKeys.delete(openingKey);
        if (handoff) runtime.composition.unregisterOpeningTargets(openingKey);
        throw error;
      }
    },
  });
}

function createHandFlowCoordinator(
  options: HandFlowCoordinatorOptions,
  composition: HandFactory,
  reserveEndpoints: (handoff?: { readonly previousIdentity: { readonly sessionKey: string; readonly handId: string } }) =>
    EndpointReservation | undefined,
): HandFlowCoordinator {
  const { endpoints: specs, openingKey } = options;
  const endpointRecords: readonly EndpointRecord[] = Object.freeze(specs.map((spec) => {
    const endpointGrant = composition.registerSeatTarget({
      openingKey,
      seatId: spec.seatId,
      playerId: spec.playerId,
      kind: spec.kind,
      endpoint: spec.endpoint,
    } satisfies RegisteredSeatTarget);
    return Object.freeze({ spec, endpointGrant });
  }));
  const coordinatorCell = Object.seal<{ current: CoordinatorRoot }>({
    current: Object.freeze({
      revision: 0, closed: false, pendingByEndpoint: new Map(),
      completedByRequest: new Map(), completedStreetCommands: new Map(),
    }),
  });
  const funding = getFundingCommitBridge(options.funding);
  const runtime = Object.freeze({});
  if (funding && !funding.registerRuntime(composition.factoryScope, runtime, openingKey,
    coordinatorCell, () => coordinatorCell.current.revision)) {
    throw new TypeError('Funding rejected the coordinator identity.');
  }
  const openingScope: ExecutionScope = Object.freeze({ kind: 'opening', openingKey });
  let committing = false;

  function candidate(base: CoordinatorRoot, fields: Partial<CoordinatorRoot>): CoordinatorRoot {
    return Object.freeze({ ...base, ...fields, revision: base.revision + 1 });
  }

  function replace(fields: Partial<CoordinatorRoot>): void {
    coordinatorCell.current = candidate(coordinatorCell.current, fields);
  }

  const lifecycle: HandFlowLifecycleRequests = Object.freeze({
    requestOpeningPermit: () => composition.execution.current(openingScope)?.epoch,
    beginOpening: () => {
      if (coordinatorCell.current.closed) throw new Error('The hand flow is closed.');
      return composition.execution.issue(openingScope).epoch;
    },
    revokeOpening: () => composition.execution.revoke(openingScope),
    requestHandPermit: () => {
      const { opened } = coordinatorCell.current;
      return opened ? composition.execution.current(opened.scope)?.epoch : undefined;
    },
    beginHand: () => {
      const { opened, closed, endpointFailure } = coordinatorCell.current;
      if (!opened || closed || endpointFailure) throw new Error('The hand must be open and healthy before execution can begin.');
      return composition.execution.issue(opened.scope).epoch;
    },
    revokeHand: () => {
      const { opened } = coordinatorCell.current;
      if (opened) composition.execution.revoke(opened.scope);
    },
  });

  function reportFailure(kind: HandFlowFailure['kind'], code: string): void {
    try {
      options.onFailure?.(Object.freeze({ kind, code }));
    } catch {
      // Diagnostics cannot change a command result.
    }
  }

  function writeToOwner<T>(write: () => T): T {
    committing = true;
    try {
      return write();
    } finally {
      committing = false;
    }
  }

  function inspect(): FlowSnapshot | undefined {
    const { opened, closed } = coordinatorCell.current;
    if (!opened || closed) return undefined;
    const result = opened.flow.inspect();
    if (!result.ok) {
      replace({ closed: true, pendingByEndpoint: new Map() });
      funding?.retireRuntime(runtime);
      return undefined;
    }
    return coordinatorCell.current.endpointFailure
      ? Object.freeze({ ...result.value, health: 'FROZEN' as const })
      : result.value;
  }

  function terminalHandoff(snapshot: FlowSnapshot): TerminalHandOff | undefined {
    if (snapshot.health !== 'ACTIVE' ||
        (snapshot.next !== 'UncontestedWin' && snapshot.next !== 'ReadyToSettle')) return undefined;
    const current = coordinatorCell.current;
    const terminal = current.handoff || current.handoffFailure ? current : prepareTerminal(snapshot);
    if (!terminal) return undefined;
    if (terminal.handoffFailure && !current.handoffFailureReported) {
      replace({ handoffFailure: terminal.handoffFailure, handoffFailureReported: true });
      reportFailure('handoff', terminal.handoffFailure);
    } else if (terminal.handoff && !current.handoff) {
      replace({ handoff: terminal.handoff });
    }
    return terminal.handoff;
  }

  function refreshTerminal(snapshot: FlowSnapshot): void {
    const terminal = terminalHandoff(snapshot);
    if (!terminal || !options.requestTerminal || coordinatorCell.current.handoffDelivered) return;
    replace({ handoffDelivered: true });
    try {
      options.requestTerminal(terminal);
    } catch {
      if (!coordinatorCell.current.closed) replace({ handoffDelivered: false });
      reportFailure('handoff', 'DELIVERY_UNCONFIRMED');
    }
  }

  function removePending(pending: PendingDecision): void {
    const { pendingByEndpoint } = coordinatorCell.current;
    if (pendingByEndpoint.get(pending.endpoint) !== pending) return;
    const remaining = new Map(pendingByEndpoint);
    remaining.delete(pending.endpoint);
    replace({ pendingByEndpoint: remaining });
  }

  function freezeOnWorkerFailure(code: WorkerEndpointFailure['code']): void {
    const { opened, closed, endpointFailure } = coordinatorCell.current;
    if (!opened || closed || endpointFailure || !opened.flow.inspect().ok) return;
    replace({ endpointFailure: code, pendingByEndpoint: new Map() });
    composition.execution.revoke(opened.scope);
    reportFailure('endpoint', code);
  }

  function acceptReply(endpoint: object, requestId: string, selection: TableActionSelection, worker = false): CommandResult {
    const base = coordinatorCell.current;
    const { opened, closed, completedByRequest, pendingByEndpoint } = base;
    if (!opened || closed) return rejected('UNAUTHORIZED');
    if (base.endpointFailure) return rejected('MATCH_NOT_RUNNING');
    if (committing) return rejected('COMMIT_CONFLICT');
    const port = composition.resolveActiveSeatPort(endpoint);
    if (!port) return rejected('UNAUTHORIZED');
    const replay = completedByRequest.get(requestId);
    if (replay) {
      if (replay.endpoint !== endpoint) return rejected('UNAUTHORIZED');
      if (replay.selection.actionType !== selection.actionType || replay.selection.targetTo_u !== selection.targetTo_u) {
        return rejected('IDEMPOTENCY_CONFLICT');
      }
      if (funding && (worker || composition.execution.current(opened.scope)?.permit !== replay.permit)) {
        return rejected('STALE_EXECUTION_PERMIT');
      }
      return replay.result;
    }
    const pending = pendingByEndpoint.get(endpoint);
    if (!pending || pending.requestId !== requestId) return rejected('UNAUTHORIZED');
    if (funding && !funding.allowsAction(runtime, pending.expected.sessionKey)) return rejected('MATCH_NOT_RUNNING');
    const normalized = normalizeSelection(pending.envelope, selection);
    if (!normalized) return rejected('ACTION_NOT_AVAILABLE');
    const proposal: ActionProposal = Object.freeze({
      actionId: seatActionId(pending.expected.sessionKey, pending.playerId, requestId),
      expected: pending.expected,
      executionEpoch: pending.executionEpoch,
      decisionToken: pending.decisionToken,
      actionType: normalized.actionType,
      targetTo_u: normalized.targetTo_u,
    });
    const prepare = (result: Extract<CommandResult, { ok: true }>, snapshot?: FlowSnapshot) => {
      if (coordinatorCell.current !== base || (funding &&
          (composition.execution.current(opened.scope)?.permit !== pending.permit ||
            !funding.allowsAction(runtime, pending.expected.sessionKey)))) return undefined;
      const remaining = new Map(pendingByEndpoint);
      remaining.delete(endpoint);
      const completed = new Map(completedByRequest);
      completed.set(requestId, Object.freeze({ endpoint, selection, permit: pending.permit,
        result: Object.freeze({ ...result, duplicate: true }) }));
      const next = candidate(base, {
        pendingByEndpoint: remaining, completedByRequest: completed, ...(snapshot && prepareTerminal(snapshot)),
      });
      return Object.freeze({ cell: coordinatorCell, base, next });
    };
    const result = writeToOwner(() => funding
      ? port.applyAction(proposal, pending.permit, { runtime, prepare })
      : port.applyAction(proposal, pending.permit));
    if (result.ok) {
      if (!funding) {
        const prepared = prepare(result);
        if (prepared) coordinatorCell.current = prepared.next;
      }
      const updated = inspect();
      if (updated) refreshTerminal(updated);
    } else if (result.severity === 'fatal' || result.code === 'STALE_EXECUTION_PERMIT' ||
        result.code === 'MATCH_NOT_RUNNING' || result.code === 'STALE_STATE') {
      removePending(pending);
    }
    return result;
  }

  function installWorkerListeners(
    detachListeners: (() => void)[], onOpeningFailure: (code: WorkerEndpointFailure['code']) => void,
  ): void {
    for (const { spec } of endpointRecords) {
      if (spec.kind !== 'ai' || spec.availability === 'unavailable') continue;
      const { endpoint } = spec;
      let attached = true;
      const listener: WorkerListener = (event) => {
        const { opened, closed } = coordinatorCell.current;
        if (!attached || !opened || closed || event.currentTarget !== endpoint) return;
        const data = event.data;
        const requestId = typeof data === 'object' && data !== null && 'requestId' in data
          ? data.requestId : undefined;
        if (typeof requestId !== 'string') return;
        const reply = parseWorkerActionReply(requestId, data);
        if (!reply.ok) {
          reportFailure('endpoint', reply.code);
          return;
        }
        const result = acceptReply(endpoint, reply.value.requestId, reply.value.selection, true);
        if (!result.ok) reportFailure('command', result.code);
      };
      // An adapter can attach a listener before throwing.
      detachListeners.push(() => {
        attached = false;
        spec.removeMessageListener(listener);
      });
      spec.addMessageListener(listener);
      if (spec.addFailureListener && spec.removeFailureListener) {
        const failureListener: WorkerEndpointFailureListener = (failure) => {
          const { opened, closed, pendingByEndpoint } = coordinatorCell.current;
          if (!attached || closed || failure.endpoint !== endpoint) return;
          if (failure.requestId !== undefined && pendingByEndpoint.get(endpoint)?.requestId !== failure.requestId) return;
          if (!opened) {
            onOpeningFailure(failure.code);
            return;
          }
          freezeOnWorkerFailure(failure.code);
        };
        detachListeners.push(() => {
          attached = false;
          spec.removeFailureListener?.(failureListener);
        });
        spec.addFailureListener(failureListener);
      }
    }
  }

  function openBinding(grant: CommittedBlindsGrant, bindings: readonly TrustedSeatBinding[]) {
    const base = coordinatorCell.current;
    const permit = composition.execution.current(openingScope)?.permit;
    if (base.activeBinding) return composition.factory.open(grant, bindings, permit);
    if (!permit) return { ok: false as const, code: 'MATCH_NOT_RUNNING' };
    const handoff = funding?.readOpeningHandoff(grant);
    const reservation = reserveEndpoints(handoff);
    if (!reservation) return { ok: false as const, code: 'ENDPOINT_IN_USE' };
    const detachListeners: (() => void)[] = [];
    let openingFailure: WorkerEndpointFailure['code'] | undefined;
    const dispose = () => {
      for (const detach of detachListeners.splice(0).reverse()) {
        try {
          detach();
        } catch {
          reportFailure('endpoint', 'WORKER_DETACH_FAILED');
        }
      }
      reservation.release();
    };
    const prepare = (facade: OpenFacade, snapshot: FlowSnapshot) => {
      if (coordinatorCell.current !== base || !reservation.isCurrent() ||
          (funding && composition.execution.current(openingScope)?.permit !== permit)) {
        return undefined;
      }
      const opened: OpenedHand = Object.freeze({
        flow: facade.flow,
        publicAccess: facade.publicAccess,
        grant,
        scope: Object.freeze({ kind: 'hand', sessionKey: snapshot.version.sessionKey, handId: snapshot.version.handId }),
        opening: Object.freeze({ ok: true, status: statusOf(snapshot) }),
      });
      const next = candidate(base, {
        opened, activeBinding: Object.freeze({ flow: facade.flow, dispose }), ...prepareTerminal(snapshot),
      });
      return Object.freeze({ cell: coordinatorCell, base, next });
    };
    try {
      try {
        installWorkerListeners(detachListeners, (code) => {
          openingFailure = code;
          composition.execution.revoke(openingScope);
        });
      } catch {
        return { ok: false as const, code: 'WORKER_LISTENER_INSTALL_FAILED' };
      }
      if (openingFailure) return { ok: false as const, code: openingFailure };
      const result = funding
        ? composition.factory.open(grant, bindings, permit, { runtime, prepare })
        : composition.factory.open(grant, bindings, permit);
      if (result.ok && !funding) {
        const snapshot = result.facade.flow.inspect();
        if (!snapshot.ok) return { ok: false as const, code: snapshot.code };
        const prepared = prepare(result.facade, snapshot.value);
        if (!prepared) return { ok: false as const, code: 'OPEN_CONFLICT' };
        coordinatorCell.current = prepared.next;
      }
      if (result.ok) reservation.commit(result.facade.receipt.version.sessionKey, result.facade.receipt.version.handId);
      return result;
    } finally {
      if (coordinatorCell.current.activeBinding?.dispose !== dispose) dispose();
    }
  }

  function open(grant: CommittedBlindsGrant) {
    const base = coordinatorCell.current;
    if (base.closed || committing) return Object.freeze({ ok: false as const, code: 'OPEN_CONFLICT' });
    if (funding && base.opened) {
      return grant === base.opened.grant ? base.opened.opening
        : Object.freeze({ ok: false as const, code: 'IDEMPOTENCY_CONFLICT' });
    }
    const bindings: readonly TrustedSeatBinding[] = endpointRecords.map(({ spec, endpointGrant }) => Object.freeze({
      seatId: spec.seatId,
      playerId: spec.playerId,
      kind: spec.kind,
      endpointGrant,
    }));
    const result = writeToOwner(() => openBinding(grant, bindings));
    if (!result.ok) {
      reportFailure('opening', result.code);
      return Object.freeze({ ok: false as const, code: result.code });
    }
    const opened = coordinatorCell.current.opened;
    if (!opened) return Object.freeze({ ok: false as const, code: 'OPEN_CONFLICT' });
    const initial = inspect();
    if (!base.opened && initial) refreshTerminal(initial);
    return opened.opening;
  }

  function getStatus(): HandFlowStatus {
    const snapshot = inspect();
    if (!snapshot) throw new Error('The hand flow is not active.');
    return statusOf(snapshot);
  }

  function readPublic(): PublicHandView {
    const { opened, closed } = coordinatorCell.current;
    if (!opened || closed) throw new Error('The hand flow is not active.');
    const result = opened.publicAccess.read();
    if (!result.ok) throw new Error(`Public hand read failed: ${result.code}`);
    return result.value.hand;
  }

  function uiAccess(endpoint: object) {
    const { opened, closed } = coordinatorCell.current;
    const endpointRecord = endpointRecords.find(({ spec }) => spec.endpoint === endpoint && spec.kind === 'human');
    const port = endpointRecord && composition.resolveActiveSeatPort(endpoint);
    if (!port || !opened || closed) return undefined;
    return Object.freeze({ publicAccess: opened.publicAccess, ownHand: port.view });
  }

  function readEvents(after: EventCursor | null) {
    const { opened, closed } = coordinatorCell.current;
    if (!opened || closed) return Object.freeze({ ok: false as const, code: 'SESSION_CLOSED' as const });
    const result = opened.publicAccess.readEvents(after);
    return result.ok
      ? Object.freeze({ ok: true as const, events: result.value.events, nextCursor: result.value.nextCursor })
      : result;
  }

  function getTerminalHandoff(): TerminalHandOff | undefined {
    const snapshot = inspect();
    return snapshot && terminalHandoff(snapshot);
  }

  function createReader(after: EventCursor | null = null): HandEventReader | undefined {
    const { opened, closed } = coordinatorCell.current;
    if (!opened || closed || !opened.publicAccess.readEvents(after).ok) return undefined;
    return createEventReader(opened.publicAccess, after);
  }

  function markPresentationReady(cursor: EventCursor): boolean {
    const snapshot = inspect();
    if (!snapshot || !sameCursor(cursor, snapshot.cursor)) return false;
    if (coordinatorCell.current.presentationReadyCursor !== snapshot.cursor) {
      replace({ presentationReadyCursor: snapshot.cursor });
    }
    return true;
  }

  function requestDecision(playerId: PlayerId): void {
    if (committing) return;
    const snapshot = inspect();
    const { opened, presentationReadyCursor, pendingByEndpoint } = coordinatorCell.current;
    if (!opened || !snapshot || snapshot.next !== 'AwaitAction' || snapshot.health !== 'ACTIVE' ||
        snapshot.betting.currentActorId !== playerId || !presentationReadyCursor ||
        !sameCursor(presentationReadyCursor, snapshot.cursor)) return;
    const endpoint = endpointRecords.find(({ spec }) => spec.playerId === playerId);
    if (!endpoint || (endpoint.spec.kind === 'ai' && endpoint.spec.availability === 'unavailable')) return;
    const port = composition.resolveActiveSeatPort(endpoint.spec.endpoint);
    if (!port) return;
    const permit = composition.execution.current(opened.scope)?.permit;
    if (!permit) return;
    const decision = port.inspectDecision(permit);
    if (!decision.ok) return;
    const view = port.view.read();
    if (!view.ok) return;
    const requestId = `${snapshot.version.sessionKey}:request:${++nextRequestSequence}`;
    const pending: PendingDecision = Object.freeze({
      requestId,
      endpoint: endpoint.spec.endpoint,
      playerId,
      expected: decision.envelope.expected,
      executionEpoch: decision.envelope.executionEpoch,
      decisionToken: decision.envelope.decisionToken,
      permit,
      envelope: decision.envelope,
    });
    const registered = new Map(pendingByEndpoint);
    registered.set(endpoint.spec.endpoint, pending);
    replace({ pendingByEndpoint: registered });
    const request = Object.freeze({ requestId, actions: decisionOptions(decision.envelope) });
    if (endpoint.spec.kind === 'ai') {
      try {
        const history = opened.publicAccess.readEvents(null);
        if (!history.ok || !sameCursor(history.value.nextCursor, snapshot.cursor)) {
          removePending(pending);
          reportFailure('endpoint', 'PUBLIC_HISTORY_UNAVAILABLE');
          return;
        }
        endpoint.spec.postMessage(createWorkerDecisionRequest(requestId, view.value, decision.envelope,
          snapshot.betting, history.value.events));
      } catch (error) {
        if (error instanceof RangeError && error.message === INVALID_D0_CARD_MODEL) {
          removePending(pending);
          reportFailure('endpoint', INVALID_D0_CARD_MODEL);
          return;
        }
        if (endpoint.spec.addFailureListener) {
          freezeOnWorkerFailure('WORKER_POST_FAILED');
        } else {
          removePending(pending);
          reportFailure('endpoint', 'WORKER_POST_FAILED');
        }
      }
      return;
    }
    try {
      endpoint.spec.postHumanDecision(request);
    } catch {
      removePending(pending);
      reportFailure('endpoint', 'HUMAN_DECISION_DELIVERY_FAILED');
    }
  }

  function advance(after?: EventCursor): CommandResult | undefined {
    if (committing) return rejected('COMMIT_CONFLICT');
    const snapshot = inspect();
    const { opened, completedStreetCommands, presentationReadyCursor } = coordinatorCell.current;
    if (!opened || !snapshot) return undefined;
    if (after !== undefined) {
      if (after.sessionKey !== snapshot.cursor.sessionKey) return rejected('STALE_STATE');
      const prior = completedStreetCommands.get(after.seq);
      if (prior) return opened.flow.advance(prior);
      if (!sameCursor(after, snapshot.cursor)) return rejected('STALE_STATE');
    }
    if (snapshot.health !== 'ACTIVE') return undefined;
    const kind = streetCommandKind(snapshot.next);
    if (!kind) {
      refreshTerminal(snapshot);
      return undefined;
    }
    if (!presentationReadyCursor || !sameCursor(presentationReadyCursor, snapshot.cursor)) return undefined;
    const permitRecord = composition.execution.current(opened.scope);
    if (!permitRecord) return rejected('MATCH_NOT_RUNNING');
    const command: StreetCommand = Object.freeze({
      kind,
      commandId: streetCommandId(snapshot.version.sessionKey, `${kind}:${snapshot.cursor.seq}`),
      expected: snapshot.version,
      executionEpoch: permitRecord.epoch,
    });
    const { flow } = opened;
    const result = writeToOwner(() => flow.advance(command, permitRecord.permit));
    if (result.ok) {
      const completed = new Map(completedStreetCommands);
      completed.set(snapshot.cursor.seq, command);
      replace({ pendingByEndpoint: new Map(), completedStreetCommands: completed });
      const updated = inspect();
      if (updated) refreshTerminal(updated);
    } else {
      reportFailure('command', result.code);
    }
    return result;
  }

  function submitHuman(endpoint: object, requestId: string, selection: TableActionSelection) {
    if (typeof requestId !== 'string' ||
        !endpointRecords.some(({ spec }) => spec.endpoint === endpoint && spec.kind === 'human')) {
      return rejected('UNAUTHORIZED');
    }
    const reply = parseWorkerActionReply(requestId, { requestId, selection });
    if (!reply.ok) return rejected('UNAUTHORIZED');
    const result = acceptReply(endpoint, requestId, reply.value.selection);
    if (!result.ok) reportFailure('command', result.code);
    return result;
  }

  function requestPause(): void {
    const snapshot = inspect();
    if (snapshot) options.requestPause?.(Object.freeze({
      sessionKey: snapshot.version.sessionKey, handId: snapshot.version.handId, cursor: snapshot.cursor,
    }));
  }

  function requestContinue(): void {
    const snapshot = inspect();
    if (snapshot) options.requestContinue?.(Object.freeze({
      sessionKey: snapshot.version.sessionKey, handId: snapshot.version.handId, cursor: snapshot.cursor,
    }));
  }

  function revoke(): boolean {
    const { opened, closed, activeBinding } = coordinatorCell.current;
    if (closed || (!opened && committing)) return false;
    if (activeBinding && !composition.factory.revoke(activeBinding.flow).ok) return false;
    replace({
      closed: true, activeBinding: undefined, pendingByEndpoint: new Map(),
      completedByRequest: new Map(), completedStreetCommands: new Map(),
    });
    funding?.retireRuntime(runtime);
    if (opened) composition.execution.revoke(opened.scope);
    composition.execution.revoke(openingScope);
    activeBinding?.dispose();
    return true;
  }

  return Object.freeze({ lifecycle, open, getStatus, readPublic, uiAccess, readEvents, getTerminalHandoff,
    createEventReader: createReader, markPresentationReady, requestDecision, advance,
    submitHuman, requestPause, requestContinue, revoke });
}
