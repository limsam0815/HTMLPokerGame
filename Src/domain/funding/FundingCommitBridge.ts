import type { BettingActionType, BettingRoundPlayerInput, BettingState } from '../betting';
import type { PositionSnapshot } from '../positions';
import type { SeatMap } from '../seat-map';
import { ChipLedger } from './ChipLedger';
import { attestTerminalFundingWrite } from './SettlementExecutor';
import type {
  ActionRequest, ChallengePlayer, FundingCandidate, FundingConfiguration, FundingPermit, FundingReceipt,
  FundingRequest, FundingScope, HandEscrow, HandFundingIdentity, LedgerRoot, OpenHandIdentity, OpenHandRequest,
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
  const { openingKey, handId, seatMap, position, configurationId, configurationVersion, ruleRevision, players } = configuration;
  const initialize = Object.freeze({ type: 'INITIALIZE' as const, challengeId });
  const opening = Object.freeze({ type: 'OPEN_HAND' as const, challengeId, openingKey, handId });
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
  const runtimePermits = new Set<FundingPermit>();
  const grant = Object.freeze({});
  let factory: object | undefined;
  let readOwnerRevision: (() => OwnerRevision) | undefined;
  let activeRuntime: object | undefined;
  let activeCoordinatorCell: object | undefined;
  let readCoordinatorRevision: (() => number) | undefined;
  let blindAmounts: readonly [number, number] | undefined;
  let admittedSession: string | undefined;
  let locked = false;
  let terminalBound = false;

  function bindTerminalPlan(this: object, input: {
    readonly identity: HandFundingIdentity;
    readonly planPort: SettlementPlanReadPort;
    readonly readCurrentTerminal: () => CurrentFundingTerminal | undefined;
  }): BoundTerminalFunding | undefined {
    if (this !== settlement || !persistence || !persistence.hasOwnership() || locked || terminalBound || !activeRuntime) return;
    const { identity, planPort, readCurrentTerminal } = input;
    const opening = readOpeningReceipt();
    if (!opening || opening.escrow.challengeId !== identity.challengeId ||
        opening.escrow.sessionKey !== identity.sessionKey || opening.escrow.handId !== identity.handId ||
        !Object.isFrozen(planPort) || planPort.read().status !== 'WAITING') return;

    const boundRuntime = activeRuntime;
    let terminal: CurrentFundingTerminal | undefined;
    let plan: TerminalFundingPlan | undefined;
    let originalRoot: LedgerRoot | undefined;
    let mirror: TerminalFundingRead = pending;

    function isCurrent(): boolean {
      if (locked || !persistence?.hasOwnership() || activeRuntime !== boundRuntime ||
          admittedSession !== identity.sessionKey || !terminal || !plan || ledger.snapshot() !== originalRoot) return false;
      const current = readCurrentTerminal();
      const state = planPort.read();
      return current?.epoch === terminal.epoch && current.handoff === terminal.handoff &&
        state.status === 'READY' && state.plan === plan;
    }

    const binding = bindSettlement(adapter, planPort, { ...identity, type: 'SETTLE_HAND' }, isCurrent,
      (receipt) => ownerReceipts.get(receipt));
    if (!binding) return;
    terminalBound = true;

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
        if (!stillCurrent) locked = true;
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
        if (result.status === 'COMMITTED' || result.status === 'NOT_COMMITTED') inFlight = undefined;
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
    return authority;
  }
  const settlement = Object.freeze({ bindTerminalPlan });

  function readOpeningReceipt(): OpenReceipt | undefined {
    const receipt = ledger.snapshot().receipts.find(({ identity }) =>
      identity.type === 'OPEN_HAND' && identity.openingKey === openingKey && identity.handId === handId);
    if (receipt?.escrow && ledger.verifyReceipt(openingVerifier, receipt)) return receipt as OpenReceipt;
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

  function openingPlayers(root: LedgerRoot) {
    if (!blindAmounts) throw new Error('Opening grant has not been issued.');
    const [smallBlind, bigBlind] = blindAmounts;
    return root.accounts.map(({ playerId, physicalSeatId, available_u }) => {
      const { isSmallBlind, isBigBlind } = position.positionForPlayer(playerId);
      const paid = Math.min(available_u, isSmallBlind ? smallBlind : isBigBlind ? bigBlind : 0);
      return { playerId, physicalSeatId, initial_u: available_u, paid, isSmallBlind, isBigBlind };
    });
  }

  function prepare(runtime: object, request: FundingRequest, identity: Prepared['identity'], ownerReceipt: OwnerReceipt):
    object | undefined {
    const permit = ledger.issuePermit(request.identity as FundingScope, 'EXECUTE');
    let token: object | undefined;
    try {
      const candidate = ledger.prepare(permit, request);
      if (!candidate.ok) return;
      token = Object.freeze({});
      candidates.set(token, { runtime, candidate: candidate.value, permit, identity, ownerReceipt });
      runtimePermits.add(permit);
      return token;
    } finally {
      if (!token) ledger.retirePermit(permit);
    }
  }

  function matchesScope(scope: Scope): boolean {
    return !locked && scope.factoryScope === factory && scope.runtime === activeRuntime &&
      !!scope.permit && Number.isSafeInteger(scope.executionEpoch) && scope.executionEpoch > 0;
  }

  function allowsAction(runtime: object, sessionKey: string): boolean {
    return !locked && activeRuntime === runtime && admittedSession === sessionKey;
  }

  const bridge = Object.freeze({
    registerFactory(factoryScope: object, id: string, readRevision: () => OwnerRevision): boolean {
      if (locked || id !== challengeId || (factory && factory !== factoryScope)) return false;
      factory = factoryScope;
      readOwnerRevision = readRevision;
      return true;
    },
    registerRuntime(factoryScope: object, runtime: object, key: string, cell: object, readRevision: () => number): boolean {
      if (locked || !factory || factoryScope !== factory || key !== openingKey ||
          (activeRuntime && activeRuntime !== runtime) || readOpeningReceipt()) return false;
      activeRuntime = runtime;
      activeCoordinatorCell = cell;
      readCoordinatorRevision = readRevision;
      return true;
    },
    retireRuntime(runtime: object): void {
      if (activeRuntime !== runtime) return;
      activeRuntime = undefined;
      activeCoordinatorCell = undefined;
      admittedSession = undefined;
      for (const permit of runtimePermits) ledger.retirePermit(permit);
      runtimePermits.clear();
    },
    allowsAction,
    readOpening(input: object, factoryScope: object):
      { readonly ok: true; readonly value: OpeningFacts } | { readonly ok: false; readonly code: 'INVALID_FUNDING_STATE' } {
      if (locked || input !== grant || factoryScope !== factory || !activeRuntime || !blindAmounts || readOpeningReceipt()) {
        return { ok: false, code: 'INVALID_FUNDING_STATE' };
      }
      const root = ledger.snapshot();
      const playersAfterBlinds: readonly BettingRoundPlayerInput[] = Object.freeze(openingPlayers(root).map(
        ({ playerId, initial_u, paid }) => Object.freeze({
          playerId, streetContribution_u: paid, handContribution_u: paid, remainingStack_u: initial_u - paid,
          status: initial_u === paid ? 'all-in' : 'active',
        }),
      ));
      return { ok: true, value: Object.freeze({
        challengeId, factoryScope, openingKey, handId, seatMap, position, playersAfterBlinds,
        committedFundingVersion: String(root.ledgerVersion + 1),
      }) };
    },
    prepareOpening(input: Scope & {
      grant: object; facts: OpeningFacts; version: Version; betting: BettingState; ownerReceipt: OwnerReceipt;
    }) {
      const { grant: inputGrant, facts, version, betting, runtime } = input;
      if (!matchesScope(input) || inputGrant !== grant || !blindAmounts ||
          facts.openingKey !== openingKey || facts.handId !== handId || version.handId !== handId ||
          version.ruleRevision !== ruleRevision || version.seatMapVersion !== seatMap.definition.version) return;
      const root = ledger.snapshot();
      const calculated = openingPlayers(root);
      if (facts.committedFundingVersion !== String(root.ledgerVersion + 1) ||
          betting.players.length !== calculated.length || calculated.some(({ playerId, paid, initial_u }) => {
            const player = betting.players.find((row) => row.playerId === playerId);
            return !player || player.remainingStack_u !== initial_u - paid ||
              player.streetContribution_u !== paid || player.handContribution_u !== paid;
          })) return;
      const { sessionKey } = version;
      const to = Object.freeze({ kind: 'ESCROW' as const, sessionKey, handId });
      const blinds = calculated.filter(({ isSmallBlind, isBigBlind }) => isSmallBlind || isBigBlind)
        .map(({ playerId, physicalSeatId, paid, isSmallBlind }) => ({
          blind: isSmallBlind ? 'SB' as const : 'BB' as const, playerId, physicalSeatId, amount_u: paid,
          from: { kind: 'PLAYER' as const, playerId }, to,
        }));
      const request: OpenHandRequest = {
        identity: opening, ...versions(root), sessionKey, ruleRevision, seatMapVersion: version.seatMapVersion,
        buttonSeatId: position.buttonSeatId,
        players: calculated.map(({ playerId, physicalSeatId, initial_u }) => ({ playerId, physicalSeatId, initial_u })),
        blinds,
      };
      return prepare(runtime, request, Object.freeze({ ...opening, sessionKey }), input.ownerReceipt);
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
      if (!matchesScope(input) || !allowsAction(runtime, sessionKey) || check.handId !== handId ||
          from.sessionKey !== sessionKey || to.sessionKey !== sessionKey || from.handId !== handId ||
          to.handId !== handId || from.ruleRevision !== ruleRevision || to.ruleRevision !== ruleRevision ||
          from.seatMapVersion !== seatMap.definition.version || to.seatMapVersion !== from.seatMapVersion ||
          from.bettingRevision !== bettingBase.revision || to.bettingRevision !== bettingNext.revision) return;
      const root = ledger.snapshot();
      const escrow = root.escrows.find((hand) => hand.sessionKey === sessionKey && hand.handId === handId);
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
      const identity = Object.freeze({ type: 'ACTION' as const, challengeId, sessionKey, handId,
        generation: executionEpoch, playerId: actorId, actionId, physicalSeatId: actor.physicalSeatId });
      return prepare(runtime, {
        identity, ...versions(root), action: actionType, targetTo_u, paid_u, ruleRevision,
        seatMapVersion: from.seatMapVersion, fromHandRevision: from.handRevision, toHandRevision: to.handRevision,
        fromBettingRevision: from.bettingRevision, toBettingRevision: to.bettingRevision,
      }, identity, input.ownerReceipt);
    },
    validate(token: object, coordinatorCell: object) {
      const record = candidates.get(token);
      if (locked || !record || record.runtime !== activeRuntime || coordinatorCell !== activeCoordinatorCell ||
          (record.identity.type === 'ACTION' && !allowsAction(record.runtime, record.identity.sessionKey))) return;
      const result = validateForJointCommit(adapter, record.permit, record.candidate, record.identity);
      if (!result.ok) return;
      ownerReceipts.set(result.value.receipt, record.ownerReceipt);
      return result.value;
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
    bridge, prepareGrant, readOpeningReceipt, settlement,
    readOpeningEvidence() {
      const fundingReceipt = readOpeningReceipt();
      const ownerReceipt = fundingReceipt && ownerReceipts.get(fundingReceipt);
      return fundingReceipt && ownerReceipt && Object.freeze({ fundingReceipt, ownerReceipt });
    },
    readFunding: () => ledger.snapshot(),
    readOwnerRevision: () => readOwnerRevision?.(),
    readCoordinatorRevision: () => readCoordinatorRevision?.(),
    admit(sessionKey: string): boolean {
      if (!activeRuntime || locked || readOpeningReceipt()?.escrow.sessionKey !== sessionKey) return false;
      admittedSession = sessionKey;
      return true;
    },
    lock(): void {
      locked = true;
      if (activeRuntime) bridge.retireRuntime(activeRuntime);
    },
  });
}
