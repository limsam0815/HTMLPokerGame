import type { RandomSource } from '../domain/cards';
import {
  createFundingCommitBridge, type BoundTerminalFunding, type CurrentFundingTerminal, type TerminalFundingPersistence,
} from '../domain/funding/FundingCommitBridge';
import type {
  HandBoundaryRef, HandFundingIdentity, SettlementPlanReadPort, TerminalFundingEvidence,
} from '../domain/funding/FundingTypes';
import type { EventCursor, HandEvent } from '../domain/hand';
import { createPositionSnapshot, nextButtonPlayer, type PositionSnapshot } from '../domain/positions';
import { isPhysicalSeatId, type PhysicalSeatId, type SeatMap } from '../domain/seat-map';
import { createFundingSettlementProbe, openFundingDatabase } from './funding-indexeddb';
import {
  createHandSettledPublisher, createHandSettledRecovery, fundingChallengeLockName,
  type FundingConfirmation, type FundingPublicationResult, type PublicationConfirmation, type PublishedSettlement,
} from './hand-settled-publication';

type Refusal = { readonly ok: false; readonly code: string };
type OpenResult = Refusal | { readonly ok: true; readonly identity: HandFundingIdentity };
type OpeningIntent = { readonly seatIds?: readonly PhysicalSeatId[] };
type ContinuationCommit = HandFundingIdentity & {
  readonly transactionId: string;
  readonly ledgerVersion: number;
  readonly eventId: string;
};
type MatchOutcome = 'PLAYER_ELIMINATED' | 'PLAYER_SURVIVED' | 'MATCH_CONTINUES';
type ContinuationOpening<Endpoints> = {
  readonly openingKey: string;
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly endpoints: Endpoints;
  readonly grant: object;
  readonly readCommittedOpening: () => HandFundingIdentity | undefined;
};
type ContinuationPreparation<Endpoints> =
  | { readonly outcome: 'PLAYER_ELIMINATED' | 'PLAYER_SURVIVED' }
  | { readonly outcome: 'MATCH_CONTINUES'; readonly opening: ContinuationOpening<Endpoints> };

interface OpeningProfile {
  readonly ruleRevision: string;
  readonly smallBlind_u: number;
  readonly bigBlind_u: number;
}

interface Coordinator {
  readonly lifecycle: { requestHandPermit(): number | undefined; revokeHand(): void };
  getStatus(): { readonly cursor: EventCursor; readonly version: Pick<HandFundingIdentity, 'sessionKey' | 'handId'> };
  getTerminalHandoff?(): CurrentFundingTerminal['handoff'] | undefined;
  requestDecision(playerId: string): void;
  advance(after?: EventCursor): unknown;
}

interface CoordinatorInput {
  readonly challengeId: string;
  readonly openingKey: string;
  readonly seatMap: SeatMap;
  readonly funding: object;
  readonly endpoints: readonly {
    readonly seatId: PhysicalSeatId; readonly playerId: string; readonly endpoint: object; readonly kind: 'human' | 'ai';
  }[];
}

interface Host<Input, Runtime> {
  createCoordinator(input: Input): Runtime;
}

interface Facade {
  requestOpenHand(intent?: OpeningIntent): OpenResult;
  requestContinue(expected: HandFundingIdentity & Partial<{
    readonly planId: string; readonly handRevision: number; readonly bettingRevision: number;
    readonly ruleRevision: string; readonly seatMapVersion: string;
  }>): OpenResult;
  readStatus(): { readonly identity: HandFundingIdentity; readonly phase: string; readonly expectedPrevious?: object } | undefined;
  readEvents(after: EventCursor | null):
    | { readonly ok: true; readonly events: readonly HandEvent[]; readonly nextCursor: EventCursor }
    | { readonly ok: false; readonly code: 'UNAUTHORIZED' | 'SESSION_CLOSED' | 'INVALID_CURSOR' };
}

function reject(code: string): Refusal {
  return Object.freeze({ ok: false, code });
}

function invalidAdapterAccess() {
  return Object.freeze({ ok: false as const, code: 'INVALID_FUNDING_STATE' as const });
}

function sameHand(left: HandFundingIdentity | undefined, right: HandFundingIdentity): boolean {
  return !!left && left.challengeId === right.challengeId && left.sessionKey === right.sessionKey &&
    left.handId === right.handId;
}

type SettlementStatus = ReturnType<BoundTerminalFunding['read']>['status'];
type LifecycleSettlementRead = { readonly status: SettlementStatus } | PublishedSettlement;
type PublicationStorage = Parameters<typeof createHandSettledPublisher>[0]['storage'];
type QueuedHandIntent<Runtime> =
  | { readonly kind: 'decision'; readonly playerId: string; readonly cursor: EventCursor; readonly runtime: Runtime }
  | { readonly kind: 'advance'; readonly cursor: EventCursor; readonly runtime: Runtime };
const pending = Object.freeze({ status: 'PENDING' as const });
const unavailable = Object.freeze({ status: 'UNAVAILABLE' as const });
const unauthorized = Object.freeze({ status: 'UNAUTHORIZED' as const });

interface ChallengeFundingOptions<Input extends CoordinatorInput, Runtime extends Coordinator, Public extends Facade> {
    readonly host: Host<Input, Runtime>;
    readonly createLifecycle: (host: Host<Input, Runtime>) => {
      registerChallenge(config: {
        readonly challengeId: string;
        readonly funding: {
          readonly readCommittedBlinds: typeof invalidAdapterAccess;
          readonly prepareActionCheck: typeof invalidAdapterAccess;
          readonly verifyActionCheck: typeof invalidAdapterAccess;
        };
        readonly randomSource: RandomSource;
        prepareOpening(intent: OpeningIntent, profile: OpeningProfile): {
          readonly openingKey: string; readonly seatMap: SeatMap; readonly endpoints: Input['endpoints']; readonly grant: object;
        };
        readMatchOutcome?(identity: HandFundingIdentity, commit: ContinuationCommit): MatchOutcome | undefined;
        prepareContinuation?(identity: HandFundingIdentity, commit: ContinuationCommit): ContinuationPreparation<Input['endpoints']>;
        readonly settlement: {
          bind(identity: HandFundingIdentity, planPort: SettlementPlanReadPort, notify: () => void):
            { read(): LifecycleSettlementRead };
          onPlanReady?(identity: HandFundingIdentity): void;
          verifyFunding(receipt: FundingConfirmation): boolean;
          verifyPublication(publication: PublicationConfirmation): boolean;
        };
      }): Refusal | { readonly ok: true; readonly facade: Public;
        freezeContinuation?(identity: HandFundingIdentity): void };
    };
    readonly configurationId: string;
    readonly configurationVersion: string;
    readonly ruleRevision: string;
    readonly randomSource: RandomSource;
    readonly challengeId: string;
    readonly seatMap: SeatMap;
    readonly position: PositionSnapshot;
    readonly endpoints: Input['endpoints'];
    readonly startingStacks: Readonly<Record<string, number>>;
    readonly aiInitialStacks_u?: Readonly<Record<string, number>>;
    readonly targetHands?: number;
    readonly openingKey: string;
    readonly handId: string;
    readonly onBind?: (identity: HandFundingIdentity) => void;
}

// Synchronous D2 assembly used by existing contract tests.
export function createChallengeFunding<Input extends CoordinatorInput, Runtime extends Coordinator, Public extends Facade>(
  options: ChallengeFundingOptions<Input, Runtime, Public>,
) {
  const { stop: _stop, reconcileSettlement: _reconcile, reconcilePublication: _publication, ...funding } =
    assembleChallengeFunding(options);
  return Object.freeze(funding);
}

function assembleChallengeFunding<Input extends CoordinatorInput, Runtime extends Coordinator, Public extends Facade>(
  options: ChallengeFundingOptions<Input, Runtime, Public>,
  persistence?: TerminalFundingPersistence,
  publicationStorage?: PublicationStorage,
) {
  const { host, createLifecycle, challengeId, configurationId, configurationVersion, ruleRevision, randomSource,
    seatMap, endpoints, startingStacks, aiInitialStacks_u, targetHands, openingKey, handId, onBind } = options;
  const initialPosition = createPositionSnapshot(seatMap, options.position.buttonPlayerId);
  let activePosition = initialPosition;
  const fundsAdapter = Object.freeze({
    readCommittedBlinds: invalidAdapterAccess,
    prepareActionCheck: invalidAdapterAccess,
    verifyActionCheck: invalidAdapterAccess,
  });
  if (endpoints.length !== seatMap.assignments.length || new Set(endpoints.map(({ endpoint }) => endpoint)).size !== endpoints.length ||
      seatMap.assignments.some(({ playerId, physicalSeatId, kind }) => !endpoints.some((endpoint) =>
        endpoint.playerId === playerId && endpoint.seatId === physicalSeatId && endpoint.kind === kind))) {
    throw new Error('Funding endpoints must match the fixed seats.');
  }
  if ((targetHands !== undefined && (!Number.isSafeInteger(targetHands) || targetHands < 1)) ||
      (aiInitialStacks_u !== undefined && seatMap.assignments.some(({ playerId, kind }) => kind === 'ai' &&
        (!Number.isSafeInteger(aiInitialStacks_u[playerId]) || aiInitialStacks_u[playerId] < 1 ||
          startingStacks[playerId] !== aiInitialStacks_u[playerId])))) {
    throw new Error('The challenge target and AI initial stack are invalid.');
  }
  const funding = createFundingCommitBridge(challengeId, fundsAdapter, {
    configurationId, configurationVersion, ruleRevision, seatMap, position: initialPosition, openingKey, handId,
    players: seatMap.assignments.map(({ playerId, physicalSeatId, kind }) => ({
      playerId, physicalSeatId, playerKind: kind, initial_u: startingStacks[playerId],
    })),
  }, persistence);
  const seats = seatMap.assignments.map(({ physicalSeatId }) => physicalSeatId);
  const decisions: QueuedHandIntent<Runtime>[] = [];
  let runtime: Runtime | undefined;
  let pendingRuntime: Runtime | undefined;
  let admittedSession: string | undefined;
  const admittedCoordinators = new WeakSet<object>();
  interface HandBinding {
    readonly identity: HandFundingIdentity;
    readonly epoch: number;
    readonly terminal?: BoundTerminalFunding;
    readonly notify: () => void;
    readonly planPort: SettlementPlanReadPort;
    readonly readCurrentTerminal: () => CurrentFundingTerminal | undefined;
    publisher?: ReturnType<typeof createHandSettledPublisher>;
    notified: boolean;
  }
  let binding: HandBinding | undefined;
  let pendingBinding: HandBinding | undefined;
  let blocked = false;
  let continuationFrozen = false;
  let opening = false;
  let continuing = false;
  let original: OpenResult | undefined;
  let originalIntent: string | undefined;
  let storageUnavailable = false;
  const continuationOpeningKeys = new Set<string>();
  const continuationsByEvent = new Map<string, { readonly boundary: HandBoundaryRef;
    readonly opening: ContinuationOpening<Input['endpoints']>;
    readonly position: PositionSnapshot }>();

  function readBoundSettlement(current: HandBinding | undefined) {
    const result = current?.terminal?.read();
    return result?.status === 'COMMITTED_UNPUBLISHED' ? result : storageUnavailable ? unavailable : result ?? pending;
  }
  function readSettlement() { return readBoundSettlement(binding); }

  function stop(): void {
    blocked = true;
    storageUnavailable = true;
    funding.lock();
    runtime?.lifecycle.revokeHand();
    decisions.length = 0;
  }

  function notifySettlement(current: NonNullable<typeof binding>, status: SettlementStatus): void {
    if (status !== 'COMMITTED_UNPUBLISHED' || current.notified || current !== binding) return;
    current.notified = true;
    try { current.notify(); } catch { /* The committed D3 evidence is still readable. */ }
  }

  function publisherFor(current: NonNullable<typeof binding>) {
    if (binding !== current) return;
    if (current.publisher) return current.publisher;
    const committed = current.terminal?.read();
    if (!persistence || !publicationStorage || committed?.status !== 'COMMITTED_UNPUBLISHED') return;
    const { evidence, receipt } = committed;
    let originalTerminal: CurrentFundingTerminal | undefined;
    try { originalTerminal = current.readCurrentTerminal(); } catch { return; }
    if (!originalTerminal || !sameHand(evidence.identity, current.identity)) return;

    current.publisher = createHandSettledPublisher({
      source: Object.freeze({ databaseInstanceId: persistence.databaseInstanceId, evidence }),
      receipt,
      storage: publicationStorage,
      isCurrent() {
        if (blocked || admittedSession !== current.identity.sessionKey ||
            binding !== current || !persistence.hasOwnership() ||
            current.terminal?.read() !== committed) return false;
        const terminal = current.readCurrentTerminal();
        const planState = current.planPort.read();
        return terminal?.epoch === current.epoch && terminal.handoff === originalTerminal.handoff &&
          planState.status === 'READY' && planState.plan === evidence.plan;
      },
      verifyFunding: (candidate) => current.terminal?.verifyFunding(candidate) ?? false,
      notify: current.notify,
    });
    return current.publisher;
  }

  async function reconcilePublication(): Promise<FundingPublicationResult> {
    if (!binding) return unavailable;
    return await publisherFor(binding)?.reconcile() ?? unavailable;
  }

  async function reconcileSettlement() {
    const current = binding;
    if (current?.terminal) {
      const result = await current.terminal.reconcile();
      notifySettlement(current, result.status);
      if (result.status === 'COMMITTED_UNPUBLISHED' && !blocked) void publisherFor(current)?.publish();
    }
    return readBoundSettlement(current);
  }

  const lifecycle = createLifecycle({
    createCoordinator(input) {
      if (blocked || input.funding !== fundsAdapter || input.challengeId !== challengeId || input.seatMap !== seatMap ||
          ![openingKey, ...Array.from(continuationOpeningKeys)].includes(input.openingKey)) {
        throw new Error('Invalid funding runtime.');
      }
      const coordinator = host.createCoordinator(input);
      let wrapped: Runtime;
      wrapped = Object.freeze({
        ...coordinator,
        requestDecision(playerId: string) {
          if (blocked) return;
          try {
            const status = coordinator.getStatus();
            if (admittedCoordinators.has(wrapped) && admittedSession === status.version.sessionKey) {
              coordinator.requestDecision(playerId);
            } else decisions.push({ kind: 'decision', playerId, cursor: status.cursor, runtime: wrapped });
          } catch {
            // The candidate has no runtime cursor until B1, B2, and D publish together.
          }
        },
        advance(after?: EventCursor) {
          if (blocked) return undefined;
          try {
            const status = coordinator.getStatus();
            if (admittedCoordinators.has(wrapped) && admittedSession === status.version.sessionKey) {
              return coordinator.advance(after);
            }
            decisions.push({ kind: 'advance', cursor: after ?? status.cursor, runtime: wrapped });
            return undefined;
          } catch {
            return undefined;
          }
        },
      });
      if (!runtime) runtime = wrapped;
      else pendingRuntime = wrapped;
      return wrapped;
    },
  });
  function readSettledHand(identity: HandFundingIdentity, commit: ContinuationCommit) {
    const currentBinding = binding;
    const publication = currentBinding?.publisher?.read();
    if (blocked || !currentBinding || !sameHand(currentBinding.identity, identity) || !currentBinding.terminal ||
        publication?.status !== 'PUBLISHED' || !sameHand(publication.receipt, identity) ||
        publication.receipt.fundingTransactionId !== commit.transactionId ||
        publication.receipt.committedLedgerVersion !== commit.ledgerVersion ||
        publication.receipt.handSettledEventId !== commit.eventId ||
        publication.publication.fundingTransactionId !== commit.transactionId ||
        publication.publication.eventId !== commit.eventId || !publication.publication.authorityReference.trim()) {
      throw new Error('The previous hand is not published and settled by both authorities.');
    }
    const root = funding.readFunding();
    const item = root.pendingEvents.find(({ event }) => event.eventId === commit.eventId);
    if (!item || !sameHand(item.event, identity) || item.fundingTransactionId !== commit.transactionId ||
        item.event.fundingTransactionId !== commit.transactionId ||
        item.event.committedLedgerVersion !== commit.ledgerVersion || item.event.finalAccounts !== root.accounts) {
      throw new Error('The previous settlement event does not match the authoritative funding root.');
    }
    const human = seatMap.assignments.find(({ kind }) => kind === 'human');
    const finalHuman = human && item.event.finalAccounts.find(({ playerId }) => playerId === human.playerId);
    if (!finalHuman) throw new Error('The challenge human account is unavailable.');
    const outcome: MatchOutcome | undefined = targetHands === undefined || aiInitialStacks_u === undefined
      ? undefined : finalHuman.available_u === 0 ? 'PLAYER_ELIMINATED'
        : new Set(root.pendingEvents.map(({ event }) => event.eventId)).size >= targetHands
          ? 'PLAYER_SURVIVED' : 'MATCH_CONTINUES';
    return { root, publication, outcome };
  }

  const registration = lifecycle.registerChallenge({
    challengeId, randomSource, funding: fundsAdapter,
    prepareOpening(intent, profile) {
      if (!opening || blocked || profile.ruleRevision !== ruleRevision ||
          (intent.seatIds && (intent.seatIds.length !== seats.length || intent.seatIds.some((seat) => !seats.includes(seat))))) {
        throw new Error('Invalid funding opening.');
      }
      return { openingKey, seatMap, endpoints, grant: funding.prepareGrant(profile.smallBlind_u, profile.bigBlind_u) };
    },
    readMatchOutcome(identity, commit) {
      return readSettledHand(identity, commit).outcome;
    },
    prepareContinuation(identity, commit): ContinuationPreparation<Input['endpoints']> {
      if (!original?.ok || !sameHand(original.identity, identity)) throw new Error('Only H1 can open a continuation.');
      const { root, publication, outcome } = readSettledHand(identity, commit);
      if (!outcome || !aiInitialStacks_u) throw new Error('The validated challenge configuration is unavailable.');
      if (outcome !== 'MATCH_CONTINUES') return Object.freeze({ outcome });
      if (root.accounts.some(({ playerId, playerKind, initial_u }) =>
        playerKind === 'ai' && (startingStacks[playerId] !== aiInitialStacks_u[playerId] ||
          initial_u !== aiInitialStacks_u[playerId]))) {
        throw new Error('The verified AI buy-in stack does not match the original difficulty configuration.');
      }
      const prior = continuationsByEvent.get(commit.eventId);
      if (prior) {
        if (JSON.stringify(prior.boundary) !== JSON.stringify({ ...identity,
          fundingTransactionId: commit.transactionId, handSettledEventId: commit.eventId,
          authorityReference: publication.publication.authorityReference, ruleRevision })) {
          throw new Error('The continuation payload conflicts with its original settlement.');
        }
        continuationOpeningKeys.add(prior.opening.openingKey);
        return Object.freeze({ outcome: 'MATCH_CONTINUES', opening: prior.opening });
      }
      const boundary: HandBoundaryRef = Object.freeze({ ...identity,
        fundingTransactionId: commit.transactionId, handSettledEventId: commit.eventId,
        authorityReference: publication.publication.authorityReference, ruleRevision });
      const nextPosition = createPositionSnapshot(seatMap, nextButtonPlayer(seatMap, activePosition.buttonPlayerId));
      const nextOpeningKey = JSON.stringify(['s2-06d-continuation-v1', challengeId, commit.eventId]);
      const nextHandId = JSON.stringify(['s2-06d-hand-v1', challengeId, commit.eventId]);
      const plan = funding.prepareContinuation({ handBoundaryRef: boundary, openingKey: nextOpeningKey,
        handId: nextHandId, position: nextPosition });
      const nextOpening = Object.freeze({ openingKey: plan.openingKey, handId: plan.handId,
        seatMap, endpoints, grant: plan.grant,
        readCommittedOpening() {
          const escrow = funding.readContinuationEvidence(plan.openingKey, plan.handId)?.fundingReceipt.escrow;
          if (escrow) return Object.freeze({ challengeId, sessionKey: escrow.sessionKey, handId: escrow.handId });
        } });
      continuationsByEvent.set(commit.eventId, Object.freeze({ boundary, opening: nextOpening, position: nextPosition }));
      continuationOpeningKeys.add(nextOpeningKey);
      return Object.freeze({ outcome: 'MATCH_CONTINUES', opening: nextOpening });
    },
    settlement: Object.freeze({
      bind(identity: HandFundingIdentity, planPort: SettlementPlanReadPort, notify: () => void) {
        const next = continuing && binding && continuationFor(binding.identity);
        const evidence = next ? funding.readContinuationEvidence(next.opening.openingKey, next.opening.handId)
          : funding.readOpeningEvidence();
        const boundRuntime = next ? pendingRuntime : runtime;
        const epoch = boundRuntime?.lifecycle.requestHandPermit();
        if ((next ? pendingBinding || identity.handId !== next.opening.handId : !opening || binding) ||
            blocked || !evidence?.ownerReceipt || !sameHand(evidence.fundingReceipt.escrow, identity) ||
            evidence.ownerReceipt.version.sessionKey !== identity.sessionKey ||
            evidence.ownerReceipt.version.handId !== identity.handId || epoch === undefined) {
          throw new Error('Invalid opening receipt binding.');
        }
        onBind?.(identity);
        function readCurrentTerminal() {
          if (runtime !== boundRuntime) return;
          const handoff = boundRuntime?.getTerminalHandoff?.();
          const liveEpoch = boundRuntime?.lifecycle.requestHandPermit();
          const status = boundRuntime?.getStatus();
          if (!handoff || liveEpoch === undefined || liveEpoch !== epoch || status?.version !== handoff.version ||
              status.cursor.sessionKey !== handoff.cursor.sessionKey || status.cursor.seq !== handoff.cursor.seq) return;
          return { handoff, epoch: liveEpoch };
        }
        const terminal = persistence && funding.settlement.bindTerminalPlan({ identity, planPort, readCurrentTerminal });
        if (persistence && !terminal) throw new Error('Invalid terminal funding source binding.');
        const current: HandBinding = { identity, epoch, terminal, notify, planPort, readCurrentTerminal, notified: false };
        const port = Object.freeze({
          read(): LifecycleSettlementRead {
            return this === port ? current.publisher?.read() ?? { status: readBoundSettlement(current).status } : unauthorized;
          },
        });
        if (next) pendingBinding = current;
        else binding = current;
        return port;
      },
      onPlanReady(identity: HandFundingIdentity) {
        const current = pendingBinding?.identity === identity ? pendingBinding : binding;
        if (!current?.terminal || current.identity !== identity) return;
        // C can reach READY before the synchronous opening/action call returns.
        void Promise.resolve().then(async () => {
          if (blocked || admittedSession !== current.identity.sessionKey || binding !== current) return;
          const result = await current.terminal!.settle();
          notifySettlement(current, result.status);
          if (result.status === 'COMMITTED_UNPUBLISHED' && !blocked) await publisherFor(current)?.publish();
        }).catch(() => { if (binding === current) stop(); });
      },
      verifyFunding: (receipt: FundingConfirmation) => binding?.publisher?.verifyFunding(receipt) ?? false,
      verifyPublication: (publication: PublicationConfirmation) => binding?.publisher?.verifyPublication(publication) ?? false,
    }),
  });
  if (!registration.ok) {
    funding.lock();
    throw new Error(registration.code);
  }
  const c = registration.facade;
  const freezeContinuation = registration.freezeContinuation;

  function lockOpening(identity?: HandFundingIdentity): Refusal {
    blocked = true;
    if (identity) {
      continuationFrozen = true;
      freezeContinuation?.(identity);
    }
    funding.lock();
    runtime?.lifecycle.revokeHand();
    pendingRuntime?.lifecycle.revokeHand();
    if (runtime) admittedCoordinators.delete(runtime);
    if (pendingRuntime) admittedCoordinators.delete(pendingRuntime);
    admittedSession = undefined;
    decisions.length = 0;
    return reject('FUNDING_ADMISSION_FAILED');
  }

  function requestOpenHand(intent?: OpeningIntent): OpenResult {
    if (blocked) return reject('FUNDING_ADMISSION_FAILED');
    if (opening) return reject('OPENING_IN_PROGRESS');
    opening = true;
    try {
      if (intent !== undefined && (!intent || typeof intent !== 'object' ||
          Reflect.ownKeys(intent).some((key) => key !== 'seatIds'))) return reject('RULE_PROFILE_MISMATCH');
      const selected = intent?.seatIds;
      if (selected !== undefined && (!Array.isArray(selected) || selected.length !== seats.length ||
          new Set(selected).size !== seats.length || !selected.every(isPhysicalSeatId) ||
          selected.some((seat) => !seats.includes(seat)))) return reject('RULE_PROFILE_MISMATCH');
      const canonical = JSON.stringify(selected === undefined ? null : [...selected].sort());
      if (original) return originalIntent === canonical ? original : reject('IDEMPOTENCY_CONFLICT');
      const result = c.requestOpenHand(selected === undefined ? undefined : { seatIds: Object.freeze([...selected]) });
      const receipt = funding.readOpeningReceipt();
      if (!receipt) return result.ok ? lockOpening() : result;
      const status = c.readStatus();
      const active = runtime?.getStatus();
      if (!result.ok || !runtime || !binding || !sameHand(receipt.escrow, result.identity) ||
          !sameHand(binding.identity, result.identity) || !sameHand(status?.identity, result.identity) ||
          status?.phase === 'REJECTED' || active?.version.sessionKey !== result.identity.sessionKey ||
          active.version.handId !== result.identity.handId || runtime.lifecycle.requestHandPermit() !== binding.epoch ||
          !funding.admit(result.identity.sessionKey)) return lockOpening();
      admittedSession = result.identity.sessionKey;
      admittedCoordinators.add(runtime);
      original = result;
      originalIntent = canonical;
    } catch {
      return funding.readOpeningReceipt() ? lockOpening() : reject('OPENING_FAILED');
    } finally {
      opening = false;
    }

    // C may reserve dispatch before returning. Deliver only intents that still match its current cursor.
    if (runtime) flushDecisions(runtime);
    return original;
  }

  function flushDecisions(target: Runtime): void {
    for (const queued of decisions.splice(0)) {
      if (queued.runtime !== target) continue;
      try {
        const status = target.getStatus();
        if (status.cursor.sessionKey !== queued.cursor.sessionKey || status.cursor.seq !== queued.cursor.seq ||
            !admittedCoordinators.has(target) || admittedSession !== status.version.sessionKey) continue;
        if (queued.kind === 'decision') {
          target.requestDecision(queued.playerId);
          continue;
        }
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const before = target.getStatus();
          const result = target.advance(before.cursor);
          if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) break;
          const after = target.getStatus();
          if (after.cursor.sessionKey === before.cursor.sessionKey && after.cursor.seq === before.cursor.seq) break;
        }
      } catch {
        // The hand has already advanced or the coordinator has been retired.
      }
    }
  }

  function continuationFor(identity: HandFundingIdentity) {
    return Array.from(continuationsByEvent.values()).find(({ boundary }) => sameHand(boundary, identity));
  }

  function continuationIsCommitted(continuation: NonNullable<ReturnType<typeof continuationFor>>) {
    const { opening } = continuation;
    const evidence = funding.readContinuationEvidence(opening.openingKey, opening.handId);
    if (!evidence?.fundingReceipt.escrow || evidence.fundingReceipt.escrow.status !== 'OPEN' ||
        !sameHand(evidence.fundingReceipt.escrow, {
          challengeId, sessionKey: evidence.fundingReceipt.escrow.sessionKey, handId: opening.handId,
        }) || !evidence.ownerReceipt || evidence.ownerReceipt.version.sessionKey !== evidence.fundingReceipt.escrow.sessionKey ||
        evidence.ownerReceipt.version.handId !== opening.handId || !evidence.handBoundaryRef || !pendingRuntime) return;
    const root = funding.readFunding();
    const owner = funding.readOwnerRevision();
    const registration = root.continuations.find(({ handBoundaryRef }) =>
      handBoundaryRef.handSettledEventId === continuation.boundary.handSettledEventId);
    const status = pendingRuntime.getStatus();
    if (!registration || registration.openingKey !== opening.openingKey ||
        registration.openingTransactionId !== evidence.fundingReceipt.transactionId ||
        JSON.stringify(registration.handBoundaryRef) !== JSON.stringify(continuation.boundary) ||
        root.escrows[0]?.sessionKey !== status.version.sessionKey || root.escrows[0]?.handId !== status.version.handId ||
        status.version.sessionKey !== evidence.fundingReceipt.escrow.sessionKey || status.version.handId !== opening.handId ||
        (funding.readCoordinatorRevision() ?? -1) < evidence.coordinatorReceipt.revision ||
        owner?.handRevision !== evidence.ownerReceipt.version.handRevision ||
        owner.bettingRevision !== evidence.ownerReceipt.version.bettingRevision ||
        evidence.ownerReceipt.version.sessionKey !== status.version.sessionKey ||
        evidence.ownerReceipt.version.handId !== status.version.handId) return;
    return Object.freeze({ evidence, status, root });
  }

  function requestContinue(expected: Parameters<Facade['requestContinue']>[0]): OpenResult {
    if (blocked) return reject('FUNDING_ADMISSION_FAILED');
    if (opening || continuing) return reject('OPENING_IN_PROGRESS');
    continuing = true;
    try {
      return continueHand(expected);
    } finally {
      continuing = false;
    }
  }

  function continueHand(expected: Parameters<Facade['requestContinue']>[0]): OpenResult {
    const previousStatus = c.readStatus();
    const beforeFunding = funding.readFunding();
    const beforeOwner = funding.readOwnerRevision();
    const beforeCoordinator = funding.readCoordinatorRevision();
    let result: OpenResult;
    try {
      result = c.requestContinue(expected);
    } catch {
      return lockOpening(previousStatus?.identity);
    }
    if (!result.ok) {
      const continuation = previousStatus && continuationFor(previousStatus.identity);
      if (continuation) {
        const identity = funding.readFunding().escrows[0];
        if (identity?.handId === continuation.opening.handId) return lockOpening(identity);
        if (result.code === 'CONTINUATION_ADMISSION_FAILED' || c.readStatus()?.phase === 'FROZEN' ||
            funding.readFunding() !== beforeFunding || funding.readOwnerRevision()?.rootId !== beforeOwner?.rootId ||
            funding.readCoordinatorRevision() !== beforeCoordinator) return lockOpening(previousStatus?.identity);
      }
      if (pendingRuntime) {
        const failedRuntime = pendingRuntime;
        decisions.splice(0, decisions.length, ...decisions.filter(({ runtime: owner }) => owner !== failedRuntime));
        pendingRuntime = undefined;
      }
      return result;
    }
    const continuation = previousStatus && continuationFor(previousStatus.identity);
    if (!continuation) {
      const active = runtime?.getStatus();
      return active?.version.sessionKey === result.identity.sessionKey &&
        admittedSession === result.identity.sessionKey && runtime ? result : lockOpening();
    }
    let activeStatus: ReturnType<Coordinator['getStatus']> | undefined;
    try { activeStatus = runtime?.getStatus(); } catch { /* H1 is retired after the H2 roots commit. */ }
    if (activeStatus?.version.sessionKey === result.identity.sessionKey && admittedSession === result.identity.sessionKey) {
      return result;
    }
    let committed: ReturnType<typeof continuationIsCommitted>;
    try { committed = continuationIsCommitted(continuation); } catch { return lockOpening(result.identity); }
    let lifecycleStatus: ReturnType<typeof c.readStatus>;
    try { lifecycleStatus = c.readStatus(); } catch { return lockOpening(result.identity); }
    if (!lifecycleStatus || !sameHand(lifecycleStatus.identity, result.identity) ||
        lifecycleStatus.phase === 'REJECTED' || lifecycleStatus.phase === 'FROZEN') return lockOpening(result.identity);
    const priorRuntime = runtime;
    if (!committed || !pendingRuntime || !pendingBinding || !sameHand(pendingBinding.identity, result.identity) ||
        pendingRuntime.lifecycle.requestHandPermit() !== pendingBinding.epoch ||
        !funding.admit(result.identity.sessionKey)) return lockOpening(result.identity);
    if (priorRuntime) admittedCoordinators.delete(priorRuntime);
    runtime = pendingRuntime;
    binding = pendingBinding;
    pendingBinding = undefined;
    pendingRuntime = undefined;
    admittedSession = result.identity.sessionKey;
    admittedCoordinators.add(runtime);
    activePosition = continuation.position;
    flushDecisions(runtime);
    return result;
  }

  // The trusted caller retains read-only audit functions outside the public facade.
  const facade = Object.freeze({
    ...c, requestOpenHand, requestContinue,
    readStatus() {
      const status = c.readStatus();
      return blocked && status ? Object.freeze({ ...status, phase: 'FROZEN', code: 'FUNDING_ADMISSION_FAILED' }) : status;
    },
  });
  return Object.freeze({
    facade, readFunding: funding.readFunding,
    readOpeningReceipt: () => continuationFrozen ? undefined : funding.readOpeningReceipt(),
    readOpeningEvidence: () => continuationFrozen ? undefined : funding.readOpeningEvidence(),
    readOwnerRevision: funding.readOwnerRevision,
    readCoordinatorRevision: funding.readCoordinatorRevision,
    readCommittedContinuation: funding.readCommittedContinuation,
    readSettlement, reconcileSettlement, reconcilePublication, stop,
  });
}

// The trusted composition owns the database and lock. Only its facade is passed to application consumers.
export async function createPersistentChallengeFunding<
  Input extends CoordinatorInput, Runtime extends Coordinator, Public extends Facade,
>(options: ChallengeFundingOptions<Input, Runtime, Public>) {
  if (!globalThis.isSecureContext || !globalThis.navigator?.locks || !options.challengeId.trim()) {
    throw new Error('FUNDING_OWNERSHIP_UNAVAILABLE');
  }
  let storageActive = true;
  let stop: (() => void) | undefined;
  const database = await openFundingDatabase({ purpose: 'CREATE', onUnavailable() {
    storageActive = false;
    stop?.();
  } });
  const { databaseInstanceId } = database;
  const lockName = fundingChallengeLockName(databaseInstanceId, options.challengeId);
  let signalOwnership!: (locked: boolean) => void;
  const acquired = new Promise<boolean>((resolve) => { signalOwnership = resolve; });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let owned = false;
  try {
    const lockTask = navigator.locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      owned = lock?.name === lockName && lock.mode === 'exclusive';
      signalOwnership(owned);
      if (owned) await hold;
      owned = false;
    }).catch(() => {
      owned = false;
      stop?.();
      signalOwnership(false);
    });
    if (!await acquired || !await database.canStartChallenge(options.challengeId) || !storageActive || !owned) {
      throw new Error('FUNDING_OWNERSHIP_UNAVAILABLE');
    }
    const { stop: block, reconcileSettlement, ...funding } = assembleChallengeFunding(options, Object.freeze({
      databaseInstanceId,
      hasOwnership: () => owned && storageActive,
      commit: database.commitSettlement,
      async verify(evidence: TerminalFundingEvidence) {
        return database.verifySettlement(createFundingSettlementProbe(databaseInstanceId, evidence));
      },
    }), database);
    stop = block;
    let closing: Promise<void> | undefined;
    return Object.freeze({ ...funding, databaseInstanceId, reconcileSettlement,
      close() {
        if (closing) return closing;
        block();
        closing = database.drain()
          .then(reconcileSettlement)
          .then(funding.reconcilePublication)
          .finally(() => {
            database.close();
            release();
          })
          .then(() => lockTask);
        return closing;
      },
    });
  } catch (error) {
    database.close();
    release();
    throw error;
  }
}

// Entry for the trusted startup layer. Only history-scoped event capabilities leave this composition.
export async function openHandSettledRecovery(expectedDatabaseInstanceId?: string) {
  try {
    const storage = await openFundingDatabase({ purpose: 'DISCOVER', expectedDatabaseInstanceId });
    const locks = globalThis.isSecureContext ? globalThis.navigator?.locks : undefined;
    return createHandSettledRecovery(storage, locks);
  } catch {
    return createHandSettledRecovery();
  }
}
