import type { BettingActionType, BettingStreet } from '../betting';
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
  type RegisteredSeatTarget,
  type StreetCommandKind,
  type TrustedSeatBinding,
  type VersionStamp,
} from './HandSession';
import type { EventCursor, HandEvent, PlayerHandAccess, PlayerHandView, PublicHandAccess, PublicHandView } from './HandTypes';
import { createWorkerDecisionRequest, parseWorkerActionReply } from './HandWorkerBridge';

type HandFactory = ReturnType<typeof createHandSessionFactory>;

interface EndpointIdentity {
  readonly seatId: PhysicalSeatId;
  readonly playerId: PlayerId;
  readonly endpoint: object;
}

type WorkerListener = (event: MessageEvent<unknown>) => void;

export type HandFlowEndpointSpec = EndpointIdentity & (
  | {
    readonly kind: 'ai';
    readonly postMessage: (message: unknown) => void;
    readonly addMessageListener: (listener: WorkerListener) => void;
    readonly removeMessageListener: (listener: WorkerListener) => void;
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
  readonly proposal: ActionProposal;
}

interface EndpointRecord {
  readonly spec: HandFlowEndpointSpec;
  readonly endpointGrant: object;
}

interface OpenedHand {
  readonly flow: HandFlowAccess;
  readonly publicAccess: PublicHandAccess;
  readonly scope: ExecutionScope;
  readonly openingStatus: HandFlowStatus;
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
    if (spec.kind === 'ai' && (typeof spec.postMessage !== 'function' ||
        typeof spec.addMessageListener !== 'function' || typeof spec.removeMessageListener !== 'function')) {
      throw new TypeError('AI endpoints require postMessage, addMessageListener and removeMessageListener functions.');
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
  const occupiedEndpoints = new WeakMap<object, object>();

  function reserveEndpoints(specs: readonly HandFlowEndpointSpec[]): (() => void) | undefined {
    const endpoints = specs.map(({ endpoint }) => endpoint);
    if (endpoints.some((endpoint) => occupiedEndpoints.has(endpoint))) return undefined;
    const reservation = {};
    for (const endpoint of endpoints) occupiedEndpoints.set(endpoint, reservation);
    return () => {
      for (const endpoint of endpoints) {
        if (occupiedEndpoints.get(endpoint) === reservation) occupiedEndpoints.delete(endpoint);
      }
    };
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
      return createHandFlowCoordinator(options, runtime.composition, () => reserveEndpoints(endpoints));
    },
  });
}

function createHandFlowCoordinator(
  options: HandFlowCoordinatorOptions,
  composition: HandFactory,
  reserveEndpoints: () => (() => void) | undefined,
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
  const pendingByEndpoint = new Map<object, PendingDecision>();
  const completedByRequest = new Map<string, CompletedDecision>();
  const completedStreetCommands = new Map<number, StreetCommand>();
  const openingScope: ExecutionScope = Object.freeze({ kind: 'opening', openingKey });
  let opened: OpenedHand | undefined;
  let closed = false;
  let committing = false;
  let presentationReadyCursor: EventCursor | undefined;
  let handoff: TerminalHandOff | undefined;
  let failedHandoff = false;
  let handoffDelivered = false;
  let activeBinding: { readonly flow: HandFlowAccess; readonly dispose: () => void } | undefined;

  const lifecycle: HandFlowLifecycleRequests = Object.freeze({
    requestOpeningPermit: () => composition.execution.current(openingScope)?.epoch,
    beginOpening: () => {
      if (closed) throw new Error('The hand flow is closed.');
      return composition.execution.issue(openingScope).epoch;
    },
    revokeOpening: () => composition.execution.revoke(openingScope),
    requestHandPermit: () => opened ? composition.execution.current(opened.scope)?.epoch : undefined,
    beginHand: () => {
      if (!opened || closed) throw new Error('The hand must be open before hand execution can begin.');
      return composition.execution.issue(opened.scope).epoch;
    },
    revokeHand: () => { if (opened) composition.execution.revoke(opened.scope); },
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
    if (!opened || closed) return undefined;
    const result = opened.flow.inspect();
    if (!result.ok) {
      closed = true;
      pendingByEndpoint.clear();
      return undefined;
    }
    return result.value;
  }

  function terminalHandoff(snapshot: FlowSnapshot): TerminalHandOff | undefined {
    if (snapshot.health !== 'ACTIVE' || failedHandoff ||
        (snapshot.next !== 'UncontestedWin' && snapshot.next !== 'ReadyToSettle')) return undefined;
    if (handoff) return handoff;
    try {
      handoff = makeTerminalHandoff(snapshot);
      return handoff;
    } catch (error) {
      failedHandoff = true;
      reportFailure('handoff', error instanceof SettlementError ? error.code : 'INVALID_ELIGIBILITY');
      return undefined;
    }
  }

  function refreshTerminal(snapshot: FlowSnapshot): void {
    const terminal = terminalHandoff(snapshot);
    if (!terminal || !options.requestTerminal || handoffDelivered) return;
    handoffDelivered = true;
    try {
      options.requestTerminal(terminal);
    } catch {
      handoffDelivered = false;
      reportFailure('handoff', 'DELIVERY_UNCONFIRMED');
    }
  }

  function acceptReply(endpoint: object, requestId: string, selection: TableActionSelection): CommandResult {
    if (!opened || closed) return rejected('UNAUTHORIZED');
    if (committing) return rejected('COMMIT_CONFLICT');
    const port = composition.resolveActiveSeatPort(endpoint);
    if (!port) return rejected('UNAUTHORIZED');
    const replay = completedByRequest.get(requestId);
    if (replay) {
      if (replay.endpoint !== endpoint) return rejected('UNAUTHORIZED');
      if (replay.selection.actionType !== selection.actionType || replay.selection.targetTo_u !== selection.targetTo_u) {
        return rejected('IDEMPOTENCY_CONFLICT');
      }
      return port.applyAction(replay.proposal);
    }
    const pending = pendingByEndpoint.get(endpoint);
    if (!pending || pending.requestId !== requestId) return rejected('UNAUTHORIZED');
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
    const result = writeToOwner(() => port.applyAction(proposal, pending.permit));
    if (result.ok) {
      pendingByEndpoint.delete(endpoint);
      completedByRequest.set(requestId, Object.freeze({ endpoint, selection, proposal }));
      const updated = inspect();
      if (updated) refreshTerminal(updated);
    } else if (result.severity === 'fatal' || result.code === 'STALE_EXECUTION_PERMIT' ||
        result.code === 'MATCH_NOT_RUNNING' || result.code === 'STALE_STATE') {
      pendingByEndpoint.delete(endpoint);
    }
    return result;
  }

  function installWorkerListeners(detachListeners: (() => void)[]): void {
    for (const { spec } of endpointRecords) {
      if (spec.kind !== 'ai') continue;
      const { endpoint } = spec;
      let attached = true;
      const listener: WorkerListener = (event) => {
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
        const result = acceptReply(endpoint, reply.value.requestId, reply.value.selection);
        if (!result.ok) reportFailure('command', result.code);
      };
      // An adapter can attach a listener before throwing.
      detachListeners.push(() => {
        attached = false;
        spec.removeMessageListener(listener);
      });
      spec.addMessageListener(listener);
    }
  }

  function openBinding(grant: CommittedBlindsGrant, bindings: readonly TrustedSeatBinding[]) {
    const permit = composition.execution.current(openingScope)?.permit;
    if (activeBinding) return composition.factory.open(grant, bindings, permit);
    if (!permit) return { ok: false as const, code: 'MATCH_NOT_RUNNING' };
    const release = reserveEndpoints();
    if (!release) return { ok: false as const, code: 'ENDPOINT_IN_USE' };
    const detachListeners: (() => void)[] = [];
    const dispose = () => {
      for (const detach of detachListeners.splice(0).reverse()) {
        try {
          detach();
        } catch {
          reportFailure('endpoint', 'WORKER_DETACH_FAILED');
        }
      }
      release();
    };
    try {
      try {
        installWorkerListeners(detachListeners);
      } catch {
        return { ok: false as const, code: 'WORKER_LISTENER_INSTALL_FAILED' };
      }
      const result = composition.factory.open(grant, bindings, permit);
      if (result.ok) activeBinding = { flow: result.facade.flow, dispose };
      return result;
    } finally {
      if (!activeBinding) dispose();
    }
  }

  function open(grant: CommittedBlindsGrant) {
    if (closed || committing) return Object.freeze({ ok: false as const, code: 'OPEN_CONFLICT' });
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
    if (opened) return Object.freeze({ ok: true as const, status: opened.openingStatus });
    const version = result.facade.flow.inspect();
    if (!version.ok) return Object.freeze({ ok: false as const, code: version.code });
    const status = statusOf(version.value);
    opened = Object.freeze({
      flow: result.facade.flow,
      publicAccess: result.facade.publicAccess,
      scope: Object.freeze({ kind: 'hand', sessionKey: version.value.version.sessionKey,
        handId: version.value.version.handId }),
      openingStatus: status,
    });
    refreshTerminal(version.value);
    return Object.freeze({ ok: true as const, status });
  }

  function getStatus(): HandFlowStatus {
    const snapshot = inspect();
    if (!snapshot) throw new Error('The hand flow is not active.');
    return statusOf(snapshot);
  }

  function readPublic(): PublicHandView {
    if (!opened || closed) throw new Error('The hand flow is not active.');
    const result = opened.publicAccess.read();
    if (!result.ok) throw new Error(`Public hand read failed: ${result.code}`);
    return result.value.hand;
  }

  function uiAccess(endpoint: object) {
    const endpointRecord = endpointRecords.find(({ spec }) => spec.endpoint === endpoint && spec.kind === 'human');
    const port = endpointRecord && composition.resolveActiveSeatPort(endpoint);
    if (!port || !opened || closed) return undefined;
    return Object.freeze({ publicAccess: opened.publicAccess, ownHand: port.view });
  }

  function readEvents(after: EventCursor | null) {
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
    if (!opened || closed || !opened.publicAccess.readEvents(after).ok) return undefined;
    return createEventReader(opened.publicAccess, after);
  }

  function markPresentationReady(cursor: EventCursor): boolean {
    const snapshot = inspect();
    if (!snapshot || !sameCursor(cursor, snapshot.cursor)) return false;
    presentationReadyCursor = snapshot.cursor;
    return true;
  }

  function requestDecision(playerId: PlayerId): void {
    if (committing) return;
    const snapshot = inspect();
    if (!opened || !snapshot || snapshot.next !== 'AwaitAction' || snapshot.health !== 'ACTIVE' ||
        snapshot.betting.currentActorId !== playerId || !presentationReadyCursor ||
        !sameCursor(presentationReadyCursor, snapshot.cursor)) return;
    const endpoint = endpointRecords.find(({ spec }) => spec.playerId === playerId);
    if (!endpoint) return;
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
    pendingByEndpoint.set(endpoint.spec.endpoint, pending);
    const request = Object.freeze({ requestId, actions: decisionOptions(decision.envelope) });
    if (endpoint.spec.kind === 'ai') {
      try {
        endpoint.spec.postMessage(createWorkerDecisionRequest(requestId, view.value, decision.envelope, snapshot.betting));
      } catch {
        pendingByEndpoint.delete(endpoint.spec.endpoint);
        reportFailure('endpoint', 'WORKER_POST_FAILED');
      }
      return;
    }
    try {
      endpoint.spec.postHumanDecision(request);
    } catch {
      pendingByEndpoint.delete(endpoint.spec.endpoint);
      reportFailure('endpoint', 'HUMAN_DECISION_DELIVERY_FAILED');
    }
  }

  function advance(after?: EventCursor): CommandResult | undefined {
    if (committing) return rejected('COMMIT_CONFLICT');
    const snapshot = inspect();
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
      pendingByEndpoint.clear();
      completedStreetCommands.set(snapshot.cursor.seq, command);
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
    if (closed || (!opened && committing)) return false;
    if (activeBinding && !composition.factory.revoke(activeBinding.flow).ok) return false;
    closed = true;
    pendingByEndpoint.clear();
    completedByRequest.clear();
    completedStreetCommands.clear();
    if (opened) composition.execution.revoke(opened.scope);
    composition.execution.revoke(openingScope);
    activeBinding?.dispose();
    activeBinding = undefined;
    return true;
  }

  return Object.freeze({ lifecycle, open, getStatus, readPublic, uiAccess, readEvents, getTerminalHandoff,
    createEventReader: createReader, markPresentationReady, requestDecision, advance,
    submitHuman, requestPause, requestContinue, revoke });
}
