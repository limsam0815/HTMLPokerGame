import type { BettingActionType, BettingRoundPlayerInput, BettingState } from '../betting';
import type { PositionSnapshot } from '../positions';
import type { SeatMap } from '../seat-map';
import { ChipLedger } from './ChipLedger';
import { attestTerminalFundingWrite } from './SettlementExecutor';
import type {
  ActionRequest, ChallengePlayer, ContinuationOpenHandRequest, FundingCandidate, FundingConfiguration, FundingPermit,
  FundingReceipt, FundingRequest, FundingScope, HandBoundaryRef, HandEscrow, HandFundingIdentity, LedgerRoot,
  OpenHandIdentity, OpenHandRequest,
  SettlementPlanReadPort, TerminalFundingEvidence, TerminalFundingPlan,
} from './FundingTypes';

type Version = Omit<HandFundingIdentity, 'challengeId'> & {
  readonly handRevision: number;
  readonly bettingRevision: number;
  readonly seatMapVersion: string;
  readonly ruleRevision: string;
};

interface OpeningFacts {
  readonly challengeId: string;
  readonly factoryScope: object;
  readonly openingKey: string;
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly position: PositionSnapshot;
  readonly playersAfterBlinds: readonly BettingRoundPlayerInput[];
  readonly committedFundingVersion: string;
  readonly previousIdentity?: HandFundingIdentity;
  readonly handBoundaryRef?: HandBoundaryRef;
}

interface OpeningPlan {
  readonly openingKey: string;
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly position: PositionSnapshot;
  readonly grant: object;
  readonly handBoundaryRef?: HandBoundaryRef;
  readonly previousIdentity?: HandFundingIdentity;
  readonly buyIns: readonly { readonly playerId: ChallengePlayer['playerId'];
    readonly physicalSeatId: ChallengePlayer['physicalSeatId']; readonly amount_u: number }[];
  readonly previousRuntime?: object;
}

interface Scope {
  readonly factoryScope: object;
  readonly runtime: object;
  readonly permit: object;
  readonly executionEpoch: number;
}

interface Prepared {
  readonly runtime: object;
  readonly candidate: FundingCandidate;
  readonly permit: FundingPermit;
  readonly ownerReceipt: OwnerReceipt;
  readonly identity: Parameters<ReturnType<typeof ChipLedger.createForJointCommit>['validateForJointCommit']>[3];
  readonly openingPlan: OpeningPlan;
}

type OpenReceipt = FundingReceipt & { readonly identity: OpenHandIdentity; readonly escrow: HandEscrow };
type OwnerReceipt = {
  readonly commandId: string;
  readonly version: Omit<Version, 'seatMapVersion'>;
  readonly batchId: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
};
type OwnerRevision = { readonly rootId: number; readonly handRevision: number; readonly bettingRevision: number };

export interface CurrentFundingTerminal {
  readonly epoch: number;
  readonly handoff: {
    readonly handoffId: string;
    readonly version: Omit<Version, 'seatMapVersion'>;
    readonly cursor: { readonly sessionKey: string; readonly seq: number };
    readonly kind: 'UncontestedWin' | 'ShowdownReady';
    readonly winnerId?: string;
    readonly betting: Pick<BettingState, 'street' | 'endReason'> & {
      readonly players: readonly Pick<BettingState['players'][number], 'playerId' | 'handContribution_u' | 'remainingStack_u'>[];
    };
    readonly potStructure: {
      readonly refunds: TerminalFundingPlan['refunds'];
      readonly pots: readonly Pick<TerminalFundingPlan['pots'][number], 'potIndex' | 'amount_u' | 'eligiblePlayerIds'>[];
    };
  };
}

type DurableResult = { readonly status: 'COMMITTED' | 'NOT_COMMITTED' | 'UNKNOWN' | 'UNAVAILABLE' | 'CONFLICT' };

export interface TerminalFundingPersistence {
  readonly databaseInstanceId: string;
  hasOwnership(): boolean;
  commit(evidence: TerminalFundingEvidence, isCurrent: () => boolean): Promise<DurableResult>;
  verify(evidence: TerminalFundingEvidence): Promise<DurableResult>;
}

interface FundingConfirmation extends HandFundingIdentity {
  readonly planId: string;
  readonly source: TerminalFundingPlan['source'];
  readonly fundingTransactionId: string;
  readonly committedLedgerVersion: number;
  readonly handSettledEventId: string;
}

export type TerminalFundingRead =
  | { readonly status: 'PENDING' | 'UNAVAILABLE' | 'UNAUTHORIZED' | 'STALE_SOURCE' }
  | { readonly status: 'COMMITTED_UNPUBLISHED'; readonly evidence: TerminalFundingEvidence;
      readonly receipt: FundingConfirmation };

export interface BoundTerminalFunding {
  settle(): Promise<TerminalFundingRead>;
  reconcile(): Promise<TerminalFundingRead>;
  read(): TerminalFundingRead;
  verifyFunding(receipt: FundingConfirmation): boolean;
  verifyPublication(): false;
}

const pending = Object.freeze({ status: 'PENDING' as const });
const unavailable = Object.freeze({ status: 'UNAVAILABLE' as const });
const unauthorized = Object.freeze({ status: 'UNAUTHORIZED' as const });
const staleSource = Object.freeze({ status: 'STALE_SOURCE' as const });

function matchesTerminalPlan(plan: TerminalFundingPlan, terminal: CurrentFundingTerminal, root: LedgerRoot): boolean {
  const { source } = plan;
  const { version, handoffId, cursor, kind, winnerId, betting, potStructure } = terminal.handoff;
  if (source.sessionKey !== version.sessionKey || source.handId !== version.handId ||
      source.handRevision !== version.handRevision || source.bettingRevision !== version.bettingRevision ||
      source.ruleRevision !== version.ruleRevision || source.handoffId !== handoffId ||
      source.cursor.sessionKey !== cursor.sessionKey || source.cursor.seq !== cursor.seq ||
      plan.planId !== JSON.stringify([1, source.challengeId, version.sessionKey, version.handId, version.handRevision,
        version.bettingRevision, version.ruleRevision, source.seatMapVersion, handoffId, cursor.seq,
        kind, betting.street, betting.endReason])) return false;

  return betting.players.length === plan.contributions.length && betting.players.every((player) =>
    plan.contributions.some((row) => row.playerId === player.playerId && row.handContribution_u === player.handContribution_u) &&
    root.accounts.some((account) => account.playerId === player.playerId && account.available_u === player.remainingStack_u)) &&
    potStructure.refunds.length === plan.refunds.length && potStructure.refunds.every((row, i) => {
      const refund = plan.refunds[i];
      return row.playerId === refund.playerId && row.amount_u === refund.amount_u &&
        row.fromThreshold_u === refund.fromThreshold_u && row.throughThreshold_u === refund.throughThreshold_u;
    }) &&
    potStructure.pots.length === plan.pots.length && potStructure.pots.every((row, i) => {
      const pot = plan.pots[i];
      return row.potIndex === pot.potIndex && row.amount_u === pot.amount_u &&
        row.eligiblePlayerIds.length === pot.eligiblePlayerIds.length &&
        row.eligiblePlayerIds.every((playerId, j) => playerId === pot.eligiblePlayerIds[j]) &&
        (kind !== 'UncontestedWin' || (pot.winnerIds.length === 1 && pot.winnerIds[0] === winnerId));
    });
}

function versions(root: LedgerRoot) {
  return { expectedLedgerVersion: root.ledgerVersion, expectedRootRevision: root.rootRevision };
}

const bridges = new WeakMap<object, FundingCommitBridge>();
const challengeIds = new Set<string>();

export function getFundingCommitBridge(adapter: object): FundingCommitBridge | undefined {
  return bridges.get(adapter);
}

export type FundingCommitBridge = ReturnType<typeof createFundingCommitBridge>['bridge'];

export function createFundingCommitBridge(challengeId: string, adapter: object, configuration: FundingConfiguration & {
  readonly players: readonly ChallengePlayer[];
  readonly openingKey: string;
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly position: PositionSnapshot;
}, persistence?: TerminalFundingPersistence) {
  if (bridges.has(adapter) || challengeIds.has(challengeId)) throw new Error('Duplicate funding challenge.');
  const { ledger, validateForJointCommit, bindSettlement } = ChipLedger.createForJointCommit(challengeId, adapter);
  const { openingKey: initialOpeningKey, handId: initialHandId, seatMap, position: initialPosition,
    configurationId, configurationVersion, ruleRevision, players } = configuration;
  const initialize = Object.freeze({ type: 'INITIALIZE' as const, challengeId });
  const opening = Object.freeze({ type: 'OPEN_HAND' as const, challengeId,
    openingKey: initialOpeningKey, handId: initialHandId });
  const initPermit = ledger.issuePermit(initialize, 'EXECUTE');
  try {
    const candidate = ledger.prepare(initPermit, {
      identity: initialize, ...versions(ledger.snapshot()), configurationId, configurationVersion, ruleRevision, players,
    });
    if (!candidate.ok || !ledger.commit(initPermit, candidate.value).ok) throw new Error('Invalid challenge funding configuration.');
  } finally {
    ledger.retirePermit(initPermit);
  }

  const openingVerifier = ledger.issuePermit(opening, 'VERIFY');
  const candidates = new WeakMap<object, Prepared>();
  const ownerReceipts = new WeakMap<FundingReceipt, OwnerReceipt>();
  const continuationCoordinatorRevisions = new Map<OpeningPlan, number>();
  const runtimePermits = new Map<FundingPermit, object>();
  const grant = Object.freeze({});
  const initialPlan: OpeningPlan = Object.freeze({ openingKey: initialOpeningKey, handId: initialHandId,
    seatMap, position: initialPosition, grant, buyIns: Object.freeze([]) });
  const openingPlans = new WeakMap<object, OpeningPlan>([[grant, initialPlan]]);
  const continuationPlans = new Map<string, OpeningPlan>();
  let activePlan = initialPlan;
  let pendingRuntime: object | undefined;
  let pendingCoordinatorCell: object | undefined;
  let pendingReadCoordinatorRevision: (() => number) | undefined;
  let factory: object | undefined;
  let readOwnerRevision: (() => OwnerRevision) | undefined;
  let activeRuntime: object | undefined;
  let activeCoordinatorCell: object | undefined;
  let readCoordinatorRevision: (() => number) | undefined;
  let blindAmounts: readonly [number, number] | undefined;
  let admittedSession: string | undefined;
  let locked = false;
  const terminalBindings = new Map<OpeningPlan, BoundTerminalFunding>();

  function bindTerminalPlan(this: object, input: {
    readonly identity: HandFundingIdentity;
    readonly planPort: SettlementPlanReadPort;
    readonly readCurrentTerminal: () => CurrentFundingTerminal | undefined;
  }): BoundTerminalFunding | undefined {
    if (this !== settlement || !persistence || !persistence.hasOwnership() || locked || !activeRuntime) return;
    const { identity, planPort, readCurrentTerminal } = input;
    const boundRuntime = activeRuntime;
    const boundPlan = activePlan;
    const opening = readOpeningReceiptFor(boundPlan);
    const owner = opening && ownerReceipts.get(opening);
    if (!opening || !owner || owner.commandId !== boundPlan.openingKey ||
        owner.version.sessionKey !== identity.sessionKey || owner.version.handId !== identity.handId ||
        opening.escrow.challengeId !== identity.challengeId ||
        opening.escrow.sessionKey !== identity.sessionKey || opening.escrow.handId !== identity.handId ||
        !Object.isFrozen(planPort) || planPort.read().status !== 'WAITING' ||
        activeRuntime !== boundRuntime || activePlan !== boundPlan || terminalBindings.has(boundPlan)) return;
    if (boundPlan !== initialPlan) {
      const boundary = boundPlan.handBoundaryRef;
      const prior = terminalBindings.get(initialPlan)?.read();
      if (!boundary || prior?.status !== 'COMMITTED_UNPUBLISHED' || !continuationCoordinatorRevisions.has(boundPlan) ||
          continuationPlans.get(boundary.handSettledEventId) !== boundPlan ||
          prior.receipt.fundingTransactionId !== boundary.fundingTransactionId ||
          prior.receipt.handSettledEventId !== boundary.handSettledEventId ||
          boundary.authorityReference !== JSON.stringify(['s2-06d-hand-settled-authority-v1',
            persistence.databaseInstanceId, boundary.fundingTransactionId, boundary.handSettledEventId])) return;
    }

    let terminal: CurrentFundingTerminal | undefined;
    let plan: TerminalFundingPlan | undefined;
    let originalRoot: LedgerRoot | undefined;
    let mirror: TerminalFundingRead = pending;

    function isCurrent(): boolean {
      if (locked || !persistence?.hasOwnership() || activeRuntime !== boundRuntime || activePlan !== boundPlan ||
          admittedSession !== identity.sessionKey || !terminal || !plan || ledger.snapshot() !== originalRoot) return false;
      const current = readCurrentTerminal();
      const state = planPort.read();
      return current?.epoch === terminal.epoch && current.handoff === terminal.handoff &&
        state.status === 'READY' && state.plan === plan;
    }

    const binding = bindSettlement(adapter, planPort, { ...identity, type: 'SETTLE_HAND' }, isCurrent,
      (receipt) => ownerReceipts.get(receipt));
    if (!binding) return;

    let attempt: {
      readonly evidence: TerminalFundingEvidence;
      readonly candidate: FundingCandidate;
      readonly committed: TerminalFundingRead;
    } | undefined;
    let inFlight: Promise<TerminalFundingRead> | undefined;

    function finish(previous: NonNullable<typeof attempt>, result: DurableResult): TerminalFundingRead {
      if (attempt !== previous || mirror.status === 'COMMITTED_UNPUBLISHED') return mirror;
      if (result.status === 'COMMITTED') {
        const published = ledger.publishSettlement(binding!, previous.candidate);
        mirror = published.ok ? previous.committed : unavailable;
      } else if (result.status === 'NOT_COMMITTED') {
        const stillCurrent = isCurrent();
        const discarded = ledger.discardSettlement(binding!, previous.candidate);
        mirror = discarded && stillCurrent ? pending : discarded ? staleSource : unavailable;
        if (discarded) attempt = undefined;
        if (!stillCurrent && activePlan === boundPlan) locked = true;
      } else {
        mirror = unavailable;
      }
      return mirror;
    }

    const authority: BoundTerminalFunding = Object.freeze({
      settle(this: BoundTerminalFunding) {
        if (this !== authority) return Promise.resolve(unauthorized);
        if (inFlight) return inFlight;
        if (attempt || mirror.status !== 'PENDING') return Promise.resolve(mirror);
        const state = planPort.read();
        if (state.status === 'WAITING') return Promise.resolve(pending);
        if (state.status !== 'READY') {
          mirror = state.status === 'UNAUTHORIZED' ? unauthorized : staleSource;
          return Promise.resolve(mirror);
        }
        terminal = readCurrentTerminal();
        plan = state.plan;
        originalRoot = ledger.snapshot();
        if (!terminal || !isCurrent() || !matchesTerminalPlan(plan, terminal, originalRoot)) {
          mirror = staleSource;
          return Promise.resolve(mirror);
        }
        const result = ledger.prepareSettlement(binding);
        if (!result.ok) {
          mirror = result.code === 'UNAUTHORIZED' ? unauthorized : staleSource;
          return Promise.resolve(mirror);
        }
        const { candidate, evidence, receipt } = result.value;
        const confirmation = Object.freeze({ ...identity, planId: receipt.planId, source: receipt.source,
          fundingTransactionId: receipt.transactionId, committedLedgerVersion: receipt.committedLedgerVersion,
          handSettledEventId: receipt.handSettledEventId });
        const previous = { candidate, evidence, committed: Object.freeze({
          status: 'COMMITTED_UNPUBLISHED' as const, evidence, receipt: confirmation,
        }) };
        attempt = previous;
        const validate = () => ledger.validateSettlement(binding, candidate);
        const revokeWrite = attestTerminalFundingWrite(evidence, persistence.databaseInstanceId, validate);
        inFlight = persistence.commit(evidence, validate).then(
          (outcome) => finish(previous, outcome),
          () => finish(previous, unavailable),
        ).finally(() => {
          revokeWrite();
          if (inFlight === running) inFlight = undefined;
        });
        const running = inFlight;
        return running;
      },
      async reconcile(this: BoundTerminalFunding) {
        if (this !== authority) return unauthorized;
        const previous = attempt;
        if (!previous || mirror.status === 'COMMITTED_UNPUBLISHED') return mirror;
        let result: DurableResult;
        try {
          result = await persistence.verify(previous.evidence);
        } catch {
          result = unavailable;
        }
        const read = finish(previous, result);
        if (attempt === previous && result.status === 'COMMITTED' ||
            !attempt && result.status === 'NOT_COMMITTED') inFlight = undefined;
        return read;
      },
      read(this: BoundTerminalFunding) {
        return this === authority ? mirror : unauthorized;
      },
      verifyFunding(this: BoundTerminalFunding, receipt: FundingConfirmation) {
        return this === authority && mirror.status === 'COMMITTED_UNPUBLISHED' && mirror.receipt === receipt;
      },
      verifyPublication: () => false,
    });
    terminalBindings.set(boundPlan, authority);
    return authority;
  }
  const settlement = Object.freeze({ bindTerminalPlan });

  function readOpeningReceipt(): OpenReceipt | undefined {
    return readOpeningReceiptFor(initialPlan);
  }

  function readOpeningReceiptFor(plan: OpeningPlan): OpenReceipt | undefined {
    const identity = Object.freeze({ type: 'OPEN_HAND' as const, challengeId, openingKey: plan.openingKey,
      handId: plan.handId });
    const permit = plan === initialPlan ? openingVerifier : ledger.issuePermit(identity, 'VERIFY');
    try {
      const receipt = ledger.snapshot().receipts.find(({ identity: committed }) =>
        committed.type === 'OPEN_HAND' && committed.openingKey === plan.openingKey && committed.handId === plan.handId);
      if (receipt?.escrow && ledger.verifyReceipt(permit, receipt)) return receipt as OpenReceipt;
    } finally {
      if (plan !== initialPlan) ledger.retirePermit(permit);
    }
  }

  function openingPlan(input: object): OpeningPlan | undefined {
    return openingPlans.get(input);
  }

  function handoffForOpening(input: object) {
    const plan = openingPlan(input);
    if (!plan?.handBoundaryRef || !plan.previousIdentity || !plan.previousRuntime) return;
    return Object.freeze({
      openingKey: plan.openingKey,
      handId: plan.handId,
      previousIdentity: plan.previousIdentity,
      handBoundaryRef: plan.handBoundaryRef,
      previousRuntime: plan.previousRuntime,
    });
  }

  function handoffForOpeningKey(key: string) {
    const plan = Array.from(continuationPlans.values()).find((item) => item.openingKey === key);
    if (!plan?.handBoundaryRef || !plan.previousIdentity || !plan.previousRuntime) return;
    return Object.freeze({ openingKey: plan.openingKey, handId: plan.handId,
      previousIdentity: plan.previousIdentity, handBoundaryRef: plan.handBoundaryRef,
      previousRuntime: plan.previousRuntime });
  }

  function prepareGrant(smallBlind_u: number, bigBlind_u: number) {
    if (locked || readOpeningReceipt() || !Number.isSafeInteger(smallBlind_u) || smallBlind_u < 1 ||
        !Number.isSafeInteger(bigBlind_u) || bigBlind_u < smallBlind_u) throw new Error('Opening funding is unavailable.');
    if (blindAmounts && (blindAmounts[0] !== smallBlind_u || blindAmounts[1] !== bigBlind_u)) {
      throw new Error('Conflicting funding rules.');
    }
    blindAmounts ??= Object.freeze([smallBlind_u, bigBlind_u] as const);
    return grant;
  }

  function prepareContinuation(input: {
    readonly handBoundaryRef: HandBoundaryRef;
    readonly openingKey: string;
    readonly handId: string;
    readonly position: PositionSnapshot;
  }) {
    const { handBoundaryRef: boundary, openingKey, handId } = input;
    if (locked || !persistence?.hasOwnership() || !activeRuntime || pendingRuntime || !blindAmounts ||
        !openingKey.trim() || !handId.trim() ||
        input.position.seatMapVersion !== seatMap.definition.version ||
        input.position.assignments.length !== players.length ||
        input.position.assignments.some(({ playerId }) => !players.some((player) => player.playerId === playerId))) {
      throw new Error('Continuation funding is unavailable.');
    }
    const root = ledger.snapshot();
    const prior = root.escrows[0];
    const settlement = root.transactions.find(({ receipt }) => receipt.identity.type === 'SETTLE_HAND' &&
      receipt.identity.challengeId === boundary.challengeId && receipt.identity.sessionKey === boundary.sessionKey &&
      receipt.identity.handId === boundary.handId);
    const event = root.pendingEvents.find(({ event }) => event.eventId === boundary.handSettledEventId &&
      event.fundingTransactionId === boundary.fundingTransactionId);
    if (root.escrows.length !== 1 || prior?.status !== 'SETTLED' || prior.challengeId !== boundary.challengeId ||
        prior.sessionKey !== boundary.sessionKey || prior.handId !== boundary.handId ||
        prior.ruleRevision !== boundary.ruleRevision || boundary.challengeId !== challengeId || !event ||
        settlement?.transactionId !== boundary.fundingTransactionId ||
        (settlement.receipt as FundingReceipt & { readonly handSettledEventId?: string }).handSettledEventId !==
          boundary.handSettledEventId || boundary.authorityReference.trim() === '' ||
        root.continuations.some(({ handBoundaryRef }) =>
          handBoundaryRef.handSettledEventId === boundary.handSettledEventId)) {
      throw new Error('Continuation settlement evidence is stale.');
    }
    const existing = continuationPlans.get(boundary.handSettledEventId);
    if (existing) {
      if (existing.openingKey !== openingKey || existing.handId !== handId ||
          existing.position.buttonPlayerId !== input.position.buttonPlayerId ||
          JSON.stringify(existing.handBoundaryRef) !== JSON.stringify(boundary)) {
        throw new Error('Continuation request conflicts with its original payload.');
      }
      return Object.freeze({ openingKey: existing.openingKey, handId: existing.handId, grant: existing.grant });
    }
    const zeroAi = root.accounts.filter(({ playerKind, available_u }) => playerKind === 'ai' && available_u === 0);
    if (zeroAi.some(({ initial_u }) => initial_u <= 0)) throw new Error('Continuation buy-in is invalid.');
    const continuationGrant = Object.freeze({});
    const plan: OpeningPlan = Object.freeze({
      openingKey, handId, seatMap, position: input.position, grant: continuationGrant,
      handBoundaryRef: Object.freeze({ ...boundary }),
      previousIdentity: Object.freeze({ challengeId, sessionKey: boundary.sessionKey, handId: boundary.handId }),
      buyIns: Object.freeze(zeroAi.map(({ playerId, physicalSeatId, initial_u }) =>
        Object.freeze({ playerId, physicalSeatId, amount_u: initial_u }))),
      previousRuntime: activeRuntime,
    });
    continuationPlans.set(boundary.handSettledEventId, plan);
    openingPlans.set(continuationGrant, plan);
    return Object.freeze({ openingKey, handId, grant: continuationGrant });
  }

  function openingPlayers(root: LedgerRoot, plan: OpeningPlan) {
    if (!blindAmounts) throw new Error('Opening grant has not been issued.');
    const [smallBlind, bigBlind] = blindAmounts;
    return root.accounts.map(({ playerId, physicalSeatId, available_u }) => {
      const buyIn = plan.buyIns.find((event) => event.playerId === playerId)?.amount_u ?? 0;
      const initial_u = available_u + buyIn;
      if (!Number.isSafeInteger(initial_u)) throw new Error('Continuation stack exceeds the supported range.');
      const { isSmallBlind, isBigBlind } = plan.position.positionForPlayer(playerId);
      const paid = Math.min(initial_u, isSmallBlind ? smallBlind : isBigBlind ? bigBlind : 0);
      return { playerId, physicalSeatId, initial_u, paid, isSmallBlind, isBigBlind };
    });
  }

  function prepare(runtime: object, request: FundingRequest, identity: Prepared['identity'], ownerReceipt: OwnerReceipt,
    plan: OpeningPlan = activePlan):
    object | undefined {
    const permit = ledger.issuePermit(request.identity as FundingScope, 'EXECUTE');
    let token: object | undefined;
    try {
      const candidate = ledger.prepare(permit, request);
      if (!candidate.ok) return;
      token = Object.freeze({});
      candidates.set(token, { runtime, candidate: candidate.value, permit, identity, ownerReceipt, openingPlan: plan });
      runtimePermits.set(permit, runtime);
      return token;
    } finally {
      if (!token) ledger.retirePermit(permit);
    }
  }

  function matchesScope(scope: Scope): boolean {
    return !locked && scope.factoryScope === factory &&
      (scope.runtime === activeRuntime || scope.runtime === pendingRuntime) &&
      !!scope.permit && Number.isSafeInteger(scope.executionEpoch) && scope.executionEpoch > 0;
  }

  function allowsAction(runtime: object, sessionKey: string): boolean {
    return !locked && activeRuntime === runtime && admittedSession === sessionKey &&
      (!activePlan.previousIdentity || persistence?.hasOwnership() === true);
  }

  function readContinuationEvidence(openingKey: string, continuationHandId: string) {
    const plan = Array.from(continuationPlans.values()).find((item) =>
      item.openingKey === openingKey && item.handId === continuationHandId);
    if (!plan?.handBoundaryRef) return;
    const fundingReceipt = readOpeningReceiptFor(plan);
    const ownerReceipt = fundingReceipt && ownerReceipts.get(fundingReceipt);
    const revision = continuationCoordinatorRevisions.get(plan);
    if (!fundingReceipt || !ownerReceipt || revision === undefined) return;
    return Object.freeze({ fundingReceipt, ownerReceipt, handBoundaryRef: plan.handBoundaryRef,
      openingKey, handId: continuationHandId, coordinatorReceipt: Object.freeze({
        openingKey, handId: continuationHandId, sessionKey: fundingReceipt.escrow.sessionKey, revision,
      }) });
  }

  const bridge = Object.freeze({
    registerFactory(factoryScope: object, id: string, readRevision: () => OwnerRevision): boolean {
      if (locked || id !== challengeId || (factory && factory !== factoryScope)) return false;
      factory = factoryScope;
      readOwnerRevision = readRevision;
      return true;
    },
    registerRuntime(factoryScope: object, runtime: object, key: string, cell: object, readRevision: () => number): boolean {
      if (locked || !factory || factoryScope !== factory || typeof readRevision !== 'function') return false;
      if (!activeRuntime) {
        if (key !== initialPlan.openingKey || readOpeningReceipt()) return false;
        activeRuntime = runtime;
        activeCoordinatorCell = cell;
        readCoordinatorRevision = readRevision;
        activePlan = initialPlan;
        return true;
      }
      const next = Array.from(continuationPlans.values()).find((plan) => plan.openingKey === key);
      if (!next || next.previousRuntime !== activeRuntime || pendingRuntime) return false;
      pendingRuntime = runtime;
      pendingCoordinatorCell = cell;
      pendingReadCoordinatorRevision = readRevision;
      return true;
    },
    retireRuntime(runtime: object): void {
      if (pendingRuntime === runtime) {
        pendingRuntime = undefined;
        pendingCoordinatorCell = undefined;
        pendingReadCoordinatorRevision = undefined;
      }
      for (const [permit, owner] of runtimePermits) {
        if (owner !== runtime) continue;
        ledger.retirePermit(permit);
        runtimePermits.delete(permit);
      }
      if (activeRuntime !== runtime) return;
      activeRuntime = undefined;
      activeCoordinatorCell = undefined;
      admittedSession = undefined;
    },
    allowsAction,
    readOpening(input: object, factoryScope: object):
      { readonly ok: true; readonly value: OpeningFacts } | { readonly ok: false; readonly code: 'INVALID_FUNDING_STATE' } {
      const plan = openingPlan(input);
      const expectedRuntime = plan?.previousIdentity ? pendingRuntime : activeRuntime;
      if (locked || !plan || factoryScope !== factory || !expectedRuntime || !blindAmounts ||
          (plan === initialPlan ? !!readOpeningReceipt() : !!readOpeningReceiptFor(plan))) {
        return { ok: false, code: 'INVALID_FUNDING_STATE' };
      }
      const root = ledger.snapshot();
      const playersAfterBlinds: readonly BettingRoundPlayerInput[] = Object.freeze(openingPlayers(root, plan).map(
        ({ playerId, initial_u, paid }) => Object.freeze({
          playerId, streetContribution_u: paid, handContribution_u: paid, remainingStack_u: initial_u - paid,
          status: initial_u === paid ? 'all-in' : 'active',
        }),
      ));
      return { ok: true, value: Object.freeze({
        challengeId, factoryScope, openingKey: plan.openingKey, handId: plan.handId, seatMap: plan.seatMap,
        position: plan.position, playersAfterBlinds,
        ...(plan.previousIdentity ? { previousIdentity: plan.previousIdentity } : {}),
        ...(plan.handBoundaryRef ? { handBoundaryRef: plan.handBoundaryRef } : {}),
        committedFundingVersion: String(root.ledgerVersion + 1),
      }) };
    },
    readOpeningHandoff(input: object) {
      return openingPlan(input) ? handoffForOpening(input) : undefined;
    },
    readOpeningHandoffByKey: handoffForOpeningKey,
    readContinuationEvidence,
    prepareOpening(input: Scope & {
      grant: object; facts: OpeningFacts; version: Version; betting: BettingState; ownerReceipt: OwnerReceipt;
    }) {
      const { grant: inputGrant, facts, version, betting, runtime } = input;
      const plan = openingPlan(inputGrant);
      if (!matchesScope(input) || !plan || !blindAmounts ||
          facts.openingKey !== plan.openingKey || facts.handId !== plan.handId || version.handId !== plan.handId ||
          version.ruleRevision !== ruleRevision || version.seatMapVersion !== plan.seatMap.definition.version ||
          (plan.previousIdentity ? runtime !== pendingRuntime : runtime !== activeRuntime)) return;
      const root = ledger.snapshot();
      const calculated = openingPlayers(root, plan);
      if (facts.committedFundingVersion !== String(root.ledgerVersion + 1) ||
          betting.players.length !== calculated.length || calculated.some(({ playerId, paid, initial_u }) => {
            const player = betting.players.find((row) => row.playerId === playerId);
            return !player || player.remainingStack_u !== initial_u - paid ||
              player.streetContribution_u !== paid || player.handContribution_u !== paid;
          })) return;
      const { sessionKey } = version;
      const to = Object.freeze({ kind: 'ESCROW' as const, sessionKey, handId: plan.handId });
      const blinds = calculated.filter(({ isSmallBlind, isBigBlind }) => isSmallBlind || isBigBlind)
        .map(({ playerId, physicalSeatId, paid, isSmallBlind }) => ({
          blind: isSmallBlind ? 'SB' as const : 'BB' as const, playerId, physicalSeatId, amount_u: paid,
          from: { kind: 'PLAYER' as const, playerId }, to,
        }));
      const identity = Object.freeze({ type: 'OPEN_HAND' as const, challengeId, openingKey: plan.openingKey,
        handId: plan.handId });
      const common = {
        identity, ...versions(root), sessionKey, ruleRevision, seatMapVersion: version.seatMapVersion,
        buttonSeatId: plan.position.buttonSeatId,
        players: calculated.map(({ playerId, physicalSeatId, initial_u }) => ({ playerId, physicalSeatId, initial_u })),
        blinds,
      };
      const request: FundingRequest = plan.handBoundaryRef
        ? { ...common, handBoundaryRef: plan.handBoundaryRef, buyIns: plan.buyIns }
        : common;
      return prepare(runtime, request, Object.freeze({ ...identity, sessionKey }), input.ownerReceipt, plan);
    },
    prepareAction(input: Scope & {
      check: { sessionKey: string; handId: string; actorId: string; actionId: string; paid_u: number;
        bettingBase: BettingState; bettingNext: BettingState };
      actionType: BettingActionType;
      targetTo_u?: number;
      from: Version;
      to: Version;
      ownerReceipt: OwnerReceipt;
    }) {
      const { runtime, executionEpoch, check, actionType, targetTo_u, from, to } = input;
      const { sessionKey, actorId, actionId, paid_u, bettingBase, bettingNext } = check;
      if (!matchesScope(input) || !allowsAction(runtime, sessionKey) || check.handId !== activePlan.handId ||
          from.sessionKey !== sessionKey || to.sessionKey !== sessionKey || from.handId !== activePlan.handId ||
          to.handId !== activePlan.handId || from.ruleRevision !== ruleRevision || to.ruleRevision !== ruleRevision ||
          from.seatMapVersion !== seatMap.definition.version || to.seatMapVersion !== from.seatMapVersion ||
          from.bettingRevision !== bettingBase.revision || to.bettingRevision !== bettingNext.revision) return;
      const root = ledger.snapshot();
      const escrow = root.escrows.find((hand) => hand.sessionKey === sessionKey && hand.handId === activePlan.handId);
      const actor = root.accounts.find(({ playerId }) => playerId === actorId);
      if (!escrow || !actor || bettingBase.players.length !== root.accounts.length ||
          bettingNext.players.length !== root.accounts.length || root.accounts.some(({ playerId, available_u }) => {
            const before = bettingBase.players.find((row) => row.playerId === playerId);
            const after = bettingNext.players.find((row) => row.playerId === playerId);
            const paid = playerId === actorId ? paid_u : 0;
            const previouslyPaid = escrow.paidByPlayer_u.find((row) => row.playerId === playerId)?.amount_u;
            return !before || !after || before.remainingStack_u !== available_u ||
              before.handContribution_u !== previouslyPaid ||
              after.remainingStack_u !== before.remainingStack_u - paid ||
              after.streetContribution_u !== before.streetContribution_u + paid ||
              after.handContribution_u !== before.handContribution_u + paid;
          })) return;
      const identity = Object.freeze({ type: 'ACTION' as const, challengeId, sessionKey, handId: activePlan.handId,
        generation: executionEpoch, playerId: actorId, actionId, physicalSeatId: actor.physicalSeatId });
      return prepare(runtime, {
        identity, ...versions(root), action: actionType, targetTo_u, paid_u, ruleRevision,
        seatMapVersion: from.seatMapVersion, fromHandRevision: from.handRevision, toHandRevision: to.handRevision,
        fromBettingRevision: from.bettingRevision, toBettingRevision: to.bettingRevision,
      }, identity, input.ownerReceipt);
    },
    validate(token: object, coordinatorCell: object) {
      const record = candidates.get(token);
      const expectedCell = record?.runtime === pendingRuntime ? pendingCoordinatorCell : activeCoordinatorCell;
      if (locked || !record || (record.runtime !== activeRuntime && record.runtime !== pendingRuntime) ||
          coordinatorCell !== expectedCell ||
          (record.identity.type === 'ACTION' && !allowsAction(record.runtime, record.identity.sessionKey))) return;
      const result = validateForJointCommit(adapter, record.permit, record.candidate, record.identity);
      if (!result.ok) return;
      ownerReceipts.set(result.value.receipt, record.ownerReceipt);
      return result.value;
    },
    commitOpening(token: object, coordinatorCell: object, coordinatorRevision?: number): boolean {
      const record = candidates.get(token);
      if (locked || !record || record.identity.type !== 'OPEN_HAND') return false;
      if (record.openingPlan.previousIdentity) {
        if (!persistence?.hasOwnership() || coordinatorRevision === undefined ||
            record.runtime !== pendingRuntime || coordinatorCell !== pendingCoordinatorCell ||
            record.openingPlan.previousRuntime !== activeRuntime) return false;
        continuationCoordinatorRevisions.set(record.openingPlan, coordinatorRevision);
        for (const [permit, owner] of runtimePermits) {
          if (owner !== activeRuntime) continue;
          ledger.retirePermit(permit);
          runtimePermits.delete(permit);
        }
        activeRuntime = record.runtime;
        activeCoordinatorCell = coordinatorCell;
        readCoordinatorRevision = pendingReadCoordinatorRevision;
        pendingRuntime = undefined;
        pendingCoordinatorCell = undefined;
        pendingReadCoordinatorRevision = undefined;
      } else if (record.runtime !== activeRuntime || coordinatorCell !== activeCoordinatorCell) {
        return false;
      }
      activePlan = record.openingPlan;
      admittedSession = undefined;
      return true;
    },
    discard(token: object): void {
      const record = candidates.get(token);
      if (!record) return;
      candidates.delete(token);
      runtimePermits.delete(record.permit);
      ledger.retirePermit(record.permit);
    },
  });

  bridges.set(adapter, bridge);
  challengeIds.add(challengeId);
  return Object.freeze({
    bridge, prepareGrant, prepareContinuation, readOpeningReceipt, readOpeningHandoffByKey: handoffForOpeningKey,
    readOpeningReceiptFor: (openingKey: string, handId: string) => {
      const plan = Array.from(continuationPlans.values()).find((item) =>
        item.openingKey === openingKey && item.handId === handId);
      return plan && readOpeningReceiptFor(plan);
    }, readOpeningHandoff: handoffForOpening, settlement,
    readOpeningEvidence() {
      const fundingReceipt = readOpeningReceipt();
      const ownerReceipt = fundingReceipt && ownerReceipts.get(fundingReceipt);
      return fundingReceipt && ownerReceipt && Object.freeze({ fundingReceipt, ownerReceipt });
    },
    readContinuationEvidence,
    readCommittedContinuation(openingKey: string, sessionKey: string) {
      const plan = Array.from(continuationPlans.values()).find((item) => item.openingKey === openingKey);
      const evidence = plan && readContinuationEvidence(openingKey, plan.handId);
      return evidence?.fundingReceipt.escrow.sessionKey === sessionKey ? evidence : undefined;
    },
    readFunding: () => ledger.snapshot(),
    readOwnerRevision: () => readOwnerRevision?.(),
    readCoordinatorRevision: () => readCoordinatorRevision?.(),
    admit(sessionKey: string): boolean {
      if (!activeRuntime || locked || (activePlan.previousIdentity && !persistence?.hasOwnership()) ||
          readOpeningReceiptFor(activePlan)?.escrow.sessionKey !== sessionKey) return false;
      admittedSession = sessionKey;
      return true;
    },
    lock(): void {
      locked = true;
      if (activeRuntime) bridge.retireRuntime(activeRuntime);
    },
  });
}
