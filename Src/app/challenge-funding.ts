import type { RandomSource } from '../domain/cards';
import {
  createFundingCommitBridge, type BoundTerminalFunding, type CurrentFundingTerminal, type TerminalFundingPersistence,
} from '../domain/funding/FundingCommitBridge';
import type { HandFundingIdentity, SettlementPlanReadPort, TerminalFundingEvidence } from '../domain/funding/FundingTypes';
import type { EventCursor } from '../domain/hand';
import { createPositionSnapshot, type PositionSnapshot } from '../domain/positions';
import { isPhysicalSeatId, type PhysicalSeatId, type SeatMap } from '../domain/seat-map';
import { createFundingSettlementProbe, openFundingDatabase } from './funding-indexeddb';
import {
  createHandSettledPublisher, createHandSettledRecovery, fundingChallengeLockName,
  type FundingConfirmation, type FundingPublicationResult, type PublicationConfirmation, type PublishedSettlement,
} from './hand-settled-publication';

type Refusal = { readonly ok: false; readonly code: string };
type OpenResult = Refusal | { readonly ok: true; readonly identity: HandFundingIdentity };
type OpeningIntent = { readonly seatIds?: readonly PhysicalSeatId[] };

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
  readStatus(): { readonly identity: HandFundingIdentity; readonly phase: string } | undefined;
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
        canContinue(): false;
        readonly settlement: {
          bind(identity: HandFundingIdentity, planPort: SettlementPlanReadPort, notify: () => void):
            { read(): LifecycleSettlementRead };
          onPlanReady?(identity: HandFundingIdentity): void;
          verifyFunding(receipt: FundingConfirmation): boolean;
          verifyPublication(publication: PublicationConfirmation): boolean;
        };
      }): Refusal | { readonly ok: true; readonly facade: Public };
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
    seatMap, endpoints, startingStacks, openingKey, handId, onBind } = options;
  const position = createPositionSnapshot(seatMap, options.position.buttonPlayerId);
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
  const funding = createFundingCommitBridge(challengeId, fundsAdapter, {
    configurationId, configurationVersion, ruleRevision, seatMap, position, openingKey, handId,
    players: seatMap.assignments.map(({ playerId, physicalSeatId, kind }) => ({
      playerId, physicalSeatId, playerKind: kind, initial_u: startingStacks[playerId],
    })),
  }, persistence);
  const seats = seatMap.assignments.map(({ physicalSeatId }) => physicalSeatId);
  const decisions: { readonly playerId: string; readonly cursor: EventCursor }[] = [];
  let runtime: Runtime | undefined;
  let binding: {
    readonly identity: HandFundingIdentity;
    readonly epoch: number;
    readonly terminal?: BoundTerminalFunding;
    readonly notify: () => void;
    readonly planPort: SettlementPlanReadPort;
    readonly readCurrentTerminal: () => CurrentFundingTerminal | undefined;
  } | undefined;
  let admitted = false;
  let blocked = false;
  let opening = false;
  let original: OpenResult | undefined;
  let originalIntent: string | undefined;
  let storageUnavailable = false;
  let settlementNotified = false;
  let publisher: ReturnType<typeof createHandSettledPublisher> | undefined;

  function readSettlement() {
    const result = binding?.terminal?.read();
    return result?.status === 'COMMITTED_UNPUBLISHED' ? result : storageUnavailable ? unavailable : result ?? pending;
  }

  function stop(): void {
    blocked = true;
    storageUnavailable = true;
    funding.lock();
    runtime?.lifecycle.revokeHand();
    decisions.length = 0;
  }

  function notifySettlement(current: NonNullable<typeof binding>, status: SettlementStatus): void {
    if (status !== 'COMMITTED_UNPUBLISHED' || settlementNotified) return;
    settlementNotified = true;
    try { current.notify(); } catch { /* The committed D3 evidence is still readable. */ }
  }

  function publisherFor(current: NonNullable<typeof binding>) {
    if (publisher) return publisher;
    const committed = current.terminal?.read();
    if (!persistence || !publicationStorage || committed?.status !== 'COMMITTED_UNPUBLISHED') return;
    const { evidence, receipt } = committed;
    const originalTerminal = current.readCurrentTerminal();
    if (!originalTerminal || !sameHand(evidence.identity, current.identity)) return;

    publisher = createHandSettledPublisher({
      source: Object.freeze({ databaseInstanceId: persistence.databaseInstanceId, evidence }),
      receipt,
      storage: publicationStorage,
      isCurrent() {
        if (blocked || !admitted || binding !== current || !persistence.hasOwnership() ||
            current.terminal?.read() !== committed) return false;
        const terminal = current.readCurrentTerminal();
        const planState = current.planPort.read();
        return terminal?.epoch === current.epoch && terminal.handoff === originalTerminal.handoff &&
          planState.status === 'READY' && planState.plan === evidence.plan;
      },
      verifyFunding: (candidate) => current.terminal?.verifyFunding(candidate) ?? false,
      notify: current.notify,
    });
    return publisher;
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
    return readSettlement();
  }

  const lifecycle = createLifecycle({
    createCoordinator(input) {
      if (blocked || input.funding !== fundsAdapter || input.challengeId !== challengeId ||
          input.openingKey !== openingKey || input.seatMap !== seatMap) throw new Error('Invalid funding runtime.');
      const coordinator = host.createCoordinator(input);
      runtime = coordinator;
      return Object.freeze({
        ...coordinator,
        requestDecision(playerId: string) {
          if (blocked) return;
          if (admitted) coordinator.requestDecision(playerId);
          else decisions.push({ playerId, cursor: coordinator.getStatus().cursor });
        },
        advance(after?: EventCursor) {
          return !blocked && (admitted || binding) ? coordinator.advance(after) : undefined;
        },
      });
    },
  });
  const registration = lifecycle.registerChallenge({
    challengeId, randomSource, funding: fundsAdapter,
    prepareOpening(intent, profile) {
      if (!opening || blocked || profile.ruleRevision !== ruleRevision ||
          (intent.seatIds && (intent.seatIds.length !== seats.length || intent.seatIds.some((seat) => !seats.includes(seat))))) {
        throw new Error('Invalid funding opening.');
      }
      return { openingKey, seatMap, endpoints, grant: funding.prepareGrant(profile.smallBlind_u, profile.bigBlind_u) };
    },
    canContinue: () => false,
    settlement: Object.freeze({
      bind(identity: HandFundingIdentity, planPort: SettlementPlanReadPort, notify: () => void) {
        const evidence = funding.readOpeningEvidence();
        const epoch = runtime?.lifecycle.requestHandPermit();
        if (!opening || blocked || binding || !evidence || !sameHand(evidence.fundingReceipt.escrow, identity) ||
            evidence.ownerReceipt.version.sessionKey !== identity.sessionKey ||
            evidence.ownerReceipt.version.handId !== identity.handId || epoch === undefined) {
          throw new Error('Invalid opening receipt binding.');
        }
        onBind?.(identity);
        const boundRuntime = runtime;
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
        const port = Object.freeze({
          read(): LifecycleSettlementRead {
            return this === port ? publisher?.read() ?? { status: readSettlement().status } : unauthorized;
          },
        });
        binding = Object.freeze({ identity, epoch, terminal, notify, planPort, readCurrentTerminal });
        return port;
      },
      onPlanReady(identity: HandFundingIdentity) {
        const current = binding;
        if (!current?.terminal || current.identity !== identity) return;
        // C can reach READY before the synchronous opening/action call returns.
        void Promise.resolve().then(async () => {
          if (blocked || !admitted || binding !== current) return;
          const result = await current.terminal!.settle();
          notifySettlement(current, result.status);
          if (result.status === 'COMMITTED_UNPUBLISHED' && !blocked) await publisherFor(current)?.publish();
        }).catch(() => stop());
      },
      verifyFunding: (receipt: FundingConfirmation) => publisher?.verifyFunding(receipt) ?? false,
      verifyPublication: (publication: PublicationConfirmation) => publisher?.verifyPublication(publication) ?? false,
    }),
  });
  if (!registration.ok) {
    funding.lock();
    throw new Error(registration.code);
  }
  const c = registration.facade;

  function lockOpening(): Refusal {
    blocked = true;
    funding.lock();
    runtime?.lifecycle.revokeHand();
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
      admitted = true;
      original = result;
      originalIntent = canonical;
    } catch {
      return funding.readOpeningReceipt() ? lockOpening() : reject('OPENING_FAILED');
    } finally {
      opening = false;
    }

    // C may reserve dispatch before returning. Deliver only intents that still match its current cursor.
    for (const { playerId, cursor } of decisions.splice(0)) {
      try {
        const current = runtime?.getStatus().cursor;
        if (runtime && current?.sessionKey === cursor.sessionKey && current.seq === cursor.seq &&
            runtime.lifecycle.requestHandPermit() === binding?.epoch) runtime.requestDecision(playerId);
      } catch {
        // A notification failure cannot change the completed opening.
      }
    }
    return original;
  }

  // The trusted caller retains read-only audit functions outside the public facade.
  const facade = Object.freeze({
    ...c, requestOpenHand,
    requestContinue: (_identity?: HandFundingIdentity) => reject(blocked ? 'FUNDING_ADMISSION_FAILED' : 'CONTINUATION_NOT_ALLOWED'),
  });
  return Object.freeze({
    facade, readFunding: funding.readFunding, readOpeningReceipt: funding.readOpeningReceipt,
    readOpeningEvidence: funding.readOpeningEvidence, readOwnerRevision: funding.readOwnerRevision,
    readCoordinatorRevision: funding.readCoordinatorRevision,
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
