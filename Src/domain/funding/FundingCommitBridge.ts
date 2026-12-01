import type { BettingActionType, BettingRoundPlayerInput, BettingState } from '../betting';
import type { PositionSnapshot } from '../positions';
import type { SeatMap } from '../seat-map';
import { ChipLedger } from './ChipLedger';
import type {
  ActionRequest, ChallengePlayer, FundingCandidate, FundingConfiguration, FundingPermit, FundingReceipt,
  FundingRequest, FundingScope, HandEscrow, HandFundingIdentity, LedgerRoot, OpenHandIdentity, OpenHandRequest,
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
}) {
  if (bridges.has(adapter) || challengeIds.has(challengeId)) throw new Error('Duplicate funding challenge.');
  const { ledger, validateForJointCommit } = ChipLedger.createForJointCommit(challengeId, adapter);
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
    bridge, prepareGrant, readOpeningReceipt,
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
