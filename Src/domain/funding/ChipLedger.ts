import { isPhysicalSeatId } from '../seat-map/PhysicalSeat';
import { isFundingAmount } from './FundingTypes';
import type {
  ActionIdentity, ActionRequest, AmountU, BuyInApplied, ChallengePlayer, ContinuationOpenHandRequest, ContinuationRegistration,
  FundingCandidate, FundingConfiguration, FundingErrorCode, FundingIdentity,
  FundingPermit, FundingReceipt, FundingRequest, FundingResult, FundingScope, FundingTransaction, FundingVersions,
  HandCommandReceipt, HandFundingIdentity, InitializeRequest, LedgerEntry, LedgerRoot, NormalizedFundingPayload,
  HandBoundaryRef, NormalizedFundingRequest, OpenHandRequest, OpeningPlayer, PlayerAccount, PlayerPayment, ZeroAmountRecord,
  HandEscrow, PreparedSettlement, SettlementBinding, SettlementPlanReadPort, SettlementFundingReceipt,
  SettleHandIdentity, TerminalFundingEvidence, TerminalFundingPlan,
} from './FundingTypes';
import { buildTerminalFundingEvidence, makeHandSettledOutbox, validateSettlementPlan } from './SettlementExecutor';

type PermitKind = 'EXECUTE' | 'VERIFY';
type EntryDraft = LedgerEntry extends infer Entry
  ? Entry extends LedgerEntry ? Omit<Entry, 'entryId' | 'transactionId' | 'sequence' | keyof FundingVersions> : never
  : never;

interface PreparedMovement {
  readonly accounts: readonly PlayerAccount[];
  readonly totalInjected_u: AmountU;
  readonly configuration?: FundingConfiguration;
  readonly escrow?: HandEscrow;
  readonly entries: readonly EntryDraft[];
  readonly zeroAmountRecord?: ZeroAmountRecord;
  readonly buyIns?: readonly Omit<BuyInApplied, 'ledgerVersion' | 'rootRevision' | 'openingTransactionId'>[];
  readonly continuationBoundary?: ContinuationOpenHandRequest['handBoundaryRef'];
}

class PublishedRoot {
  readonly #byKey: ReadonlyMap<string, FundingTransaction>;

  constructor(readonly snapshot: LedgerRoot, byKey: ReadonlyMap<string, FundingTransaction> = new Map()) {
    this.#byKey = byKey;
    Object.freeze(this);
  }

  readTransaction(key: string): FundingTransaction | undefined {
    return this.#byKey.get(key);
  }

  withTransaction(snapshot: LedgerRoot, transaction: FundingTransaction): PublishedRoot {
    const byKey = new Map(this.#byKey);
    byKey.set(transaction.key, transaction);
    return new PublishedRoot(snapshot, byKey);
  }
}

interface FundingRootCell {
  current: PublishedRoot;
}

interface PreparedWrite {
  readonly base: PublishedRoot;
  readonly next: PublishedRoot;
  readonly permit: FundingPermit;
  readonly transactionKey: string;
  readonly success: { readonly ok: true; readonly value: FundingReceipt };
}

interface SettlementBindingRecord {
  readonly port: SettlementPlanReadPort;
  readonly identity: SettleHandIdentity;
  readonly isCurrent: () => boolean;
  readonly readOwnerReceipt: (receipt: FundingReceipt) => HandCommandReceipt | undefined;
  readonly predecessor?: TerminalFundingEvidence;
  committed?: TerminalFundingEvidence;
  originalPlan?: TerminalFundingPlan;
}

interface SettlementReservation extends FundingVersions {
  readonly base: PublishedRoot;
  readonly binding: SettlementBinding;
  readonly identity: SettleHandIdentity;
  readonly transactionId: string;
}

interface PreparedSettlementWrite {
  readonly reservation: SettlementReservation;
  readonly next: PublishedRoot;
  readonly originalPlan: TerminalFundingPlan;
  readonly success: FundingResult<{ readonly receipt: SettlementFundingReceipt; readonly evidence: TerminalFundingEvidence }>;
}

type JointOpeningIdentity = OpenHandRequest['identity'] & Pick<OpenHandRequest, 'sessionKey'>;
type JointFundingIdentity = InitializeRequest['identity'] | JointOpeningIdentity | ActionIdentity;

interface JointFundingPublication {
  readonly cell: FundingRootCell;
  readonly baseFundingRoot: PublishedRoot;
  readonly nextFundingRoot: PublishedRoot;
  readonly receipt: FundingReceipt;
}

class FundingFailure extends Error {
  constructor(readonly code: FundingErrorCode) {
    super(code);
  }
}

function reject<T>(code: FundingErrorCode): FundingResult<T> {
  return { ok: false, code };
}

function fromFailure<T>(error: unknown): FundingResult<T> {
  if (error instanceof FundingFailure) return reject(error.code);
  if (error instanceof TypeError) return reject('INVALID_REQUEST');
  throw error;
}

function requireValid(condition: boolean, code: FundingErrorCode = 'INVALID_REQUEST'): asserts condition {
  if (!condition) throw new FundingFailure(code);
}

function amount(value: unknown): AmountU {
  requireValid(isFundingAmount(value), 'INVALID_AMOUNT');
  return value === 0 ? 0 : value;
}

function add(left: AmountU, right: AmountU): AmountU {
  return amount(left + right);
}

function debit(balance: AmountU, payment: AmountU): AmountU {
  requireValid(balance >= payment, 'INSUFFICIENT_FUNDS');
  return amount(balance - payment);
}

function counter(value: unknown): number {
  requireValid(isFundingAmount(value));
  return value === 0 ? 0 : value;
}

function id(value: unknown): string {
  requireValid(typeof value === 'string' && value.length > 0);
  return value;
}

// Only ledger-owned data reaches this function. Frozen subtrees come from an earlier published root.
function freezeOwned<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const field of Object.values(value)) freezeOwned(field);
    Object.freeze(value);
  }
  return value;
}

function readScope(scope: FundingScope): FundingScope {
  const challengeId = id(scope.challengeId);
  switch (scope.type) {
    case 'INITIALIZE':
      return { type: 'INITIALIZE', challengeId };
    case 'OPEN_HAND':
      return { type: 'OPEN_HAND', challengeId, handId: id(scope.handId), openingKey: id(scope.openingKey) };
    case 'ACTION': {
      const physicalSeatId = scope.physicalSeatId;
      requireValid(isPhysicalSeatId(physicalSeatId));
      return {
        type: 'ACTION', challengeId, physicalSeatId, generation: counter(scope.generation),
        playerId: id(scope.playerId), handId: id(scope.handId), sessionKey: id(scope.sessionKey),
      };
    }
    default:
      throw new FundingFailure('INVALID_REQUEST');
  }
}

function scopeKey(scope: FundingScope): string {
  switch (scope.type) {
    case 'INITIALIZE':
      return JSON.stringify([scope.type, scope.challengeId]);
    case 'OPEN_HAND':
      return JSON.stringify([scope.type, scope.challengeId, scope.openingKey, scope.handId]);
    case 'ACTION':
      return JSON.stringify([
        scope.type, scope.challengeId, scope.sessionKey, scope.handId, scope.playerId, scope.physicalSeatId,
        scope.generation,
      ]);
  }
}

function transactionKey(identity: FundingIdentity): string {
  switch (identity.type) {
    case 'INITIALIZE':
      return JSON.stringify([identity.type, identity.challengeId]);
    case 'OPEN_HAND':
      return JSON.stringify([identity.type, identity.challengeId, identity.openingKey, identity.handId]);
    case 'ACTION':
      return JSON.stringify([identity.type, identity.challengeId, identity.sessionKey, identity.handId, identity.actionId]);
    case 'SETTLE_HAND':
      return JSON.stringify([identity.type, identity.challengeId, identity.sessionKey, identity.handId]);
  }
}

function stablePlayers<T extends OpeningPlayer>(input: readonly T[], copy: (player: T) => T): T[] {
  requireValid(Array.isArray(input) && input.length >= 2 && input.length <= 9);
  const players = Array.from(input, copy);
  requireValid(new Set(players.map((player) => player.playerId)).size === players.length &&
    new Set(players.map((player) => player.physicalSeatId)).size === players.length);
  return players.sort((left, right) => left.playerId < right.playerId ? -1 : Number(left.playerId > right.playerId));
}

function copyOpeningPlayer(player: OpeningPlayer): OpeningPlayer {
  const physicalSeatId = player.physicalSeatId;
  requireValid(isPhysicalSeatId(physicalSeatId));
  return { playerId: id(player.playerId), physicalSeatId, initial_u: amount(player.initial_u) };
}

function copyHandBoundaryRef(input: HandBoundaryRef): HandBoundaryRef {
  return Object.freeze({
    challengeId: id(input.challengeId), sessionKey: id(input.sessionKey), handId: id(input.handId),
    fundingTransactionId: id(input.fundingTransactionId), handSettledEventId: id(input.handSettledEventId),
    authorityReference: id(input.authorityReference), ruleRevision: id(input.ruleRevision),
  });
}

function copyChallengePlayer(player: ChallengePlayer): ChallengePlayer {
  const playerKind = player.playerKind;
  requireValid(playerKind === 'human' || playerKind === 'ai');
  const openingPlayer = copyOpeningPlayer(player);
  requireValid(openingPlayer.initial_u > 0, 'INVALID_AMOUNT');
  return { ...openingPlayer, playerKind };
}

// Property order and caller-owned references never enter the ledger. Only declared semantic fields are retained.
function copyRequest(request: FundingRequest, scope: FundingScope, actionId: string | undefined): FundingRequest {
  const versions = {
    expectedLedgerVersion: counter(request.expectedLedgerVersion),
    expectedRootRevision: counter(request.expectedRootRevision),
  };
  const ruleRevision = id(request.ruleRevision);
  switch (scope.type) {
    case 'INITIALIZE': {
      const input = request as InitializeRequest;
      return {
        identity: scope, ...versions, ruleRevision,
        configurationId: id(input.configurationId), configurationVersion: id(input.configurationVersion),
        players: stablePlayers(input.players, copyChallengePlayer),
      };
    }
    case 'OPEN_HAND': {
      const input = request as OpenHandRequest | ContinuationOpenHandRequest;
      const boundary = input.handBoundaryRef;
      const buyIns = input.buyIns;
      if (boundary === undefined) requireValid(buyIns === undefined);
      else requireValid(Array.isArray(buyIns));
      const sessionKey = id(input.sessionKey);
      const buttonSeatId = input.buttonSeatId;
      requireValid(isPhysicalSeatId(buttonSeatId) && Array.isArray(input.blinds) && input.blinds.length === 2);
      const blinds = Array.from(input.blinds, ({ blind, playerId, physicalSeatId, amount_u, from, to }) => {
        requireValid(blind === 'SB' || blind === 'BB');
        const player = copyOpeningPlayer({ playerId, physicalSeatId, initial_u: amount_u });
        requireValid(from?.kind === 'PLAYER' && from.playerId === player.playerId &&
          to?.kind === 'ESCROW' && to.sessionKey === sessionKey && to.handId === scope.handId, 'INVALID_TRANSFER');
        return {
          blind, playerId: player.playerId, physicalSeatId: player.physicalSeatId, amount_u: player.initial_u,
          from: { kind: 'PLAYER' as const, playerId: player.playerId },
          to: { kind: 'ESCROW' as const, sessionKey, handId: scope.handId },
        };
      });
      requireValid(blinds[0].blind !== blinds[1].blind && blinds[0].playerId !== blinds[1].playerId);
      const common = {
        identity: scope, ...versions, sessionKey, ruleRevision, seatMapVersion: id(input.seatMapVersion),
        buttonSeatId, players: stablePlayers(input.players, copyOpeningPlayer), blinds,
      };
      if (boundary === undefined) return common as OpenHandRequest;
      const handBoundaryRef = copyHandBoundaryRef(boundary);
      requireValid(handBoundaryRef.challengeId === scope.challengeId && handBoundaryRef.ruleRevision === ruleRevision);
      const copiedBuyIns = Array.from(buyIns!, ({ playerId, physicalSeatId, amount_u }) => {
        const player = copyOpeningPlayer({ playerId, physicalSeatId, initial_u: amount_u });
        requireValid(player.initial_u > 0, 'INVALID_AMOUNT');
        return { playerId: player.playerId, physicalSeatId: player.physicalSeatId, amount_u: player.initial_u };
      });
      requireValid(new Set(copiedBuyIns.map(({ playerId }) => playerId)).size === copiedBuyIns.length);
      copiedBuyIns.sort((left, right) => left.playerId < right.playerId ? -1 : Number(left.playerId > right.playerId));
      return { ...common, handBoundaryRef, buyIns: copiedBuyIns };
    }
    case 'ACTION': {
      const input = request as ActionRequest;
      const action = input.action;
      requireValid(action === 'fold' || action === 'check' || action === 'call' || action === 'bet' || action === 'raise');
      const paid_u = amount(input.paid_u);
      const target = input.targetTo_u;
      const targetTo_u = target === undefined ? undefined : amount(target);
      requireValid((action === 'bet' || action === 'raise') === (targetTo_u !== undefined));
      requireValid((action === 'fold' || action === 'check') === (paid_u === 0), 'INVALID_AMOUNT');
      return {
        identity: { ...scope, actionId: id(actionId) }, ...versions, ruleRevision, action, paid_u,
        ...(targetTo_u === undefined ? {} : { targetTo_u }),
        fromHandRevision: counter(input.fromHandRevision), toHandRevision: counter(input.toHandRevision),
        fromBettingRevision: counter(input.fromBettingRevision), toBettingRevision: counter(input.toBettingRevision),
        seatMapVersion: id(input.seatMapVersion),
      };
    }
  }
}

function normalize(request: FundingRequest, key: string): NormalizedFundingRequest {
  const versions = [request.expectedLedgerVersion, request.expectedRootRevision];
  const { identity } = request;
  const prefix = ['s2-06d-funding-v1', identity.type, key, identity.challengeId, versions] as const;
  let payload: NormalizedFundingPayload;
  switch (identity.type) {
    case 'INITIALIZE': {
      const input = request as InitializeRequest;
      payload = [
        ...prefix, input.configurationId, input.configurationVersion, input.ruleRevision,
        input.players.map(({ playerId, physicalSeatId, playerKind, initial_u }) =>
          [playerId, physicalSeatId, playerKind, initial_u]),
      ];
      break;
    }
    case 'OPEN_HAND': {
      const input = request as OpenHandRequest | ContinuationOpenHandRequest;
      const continuation = input.handBoundaryRef === undefined ? [] : [
        'CONTINUATION', input.handBoundaryRef.challengeId, input.handBoundaryRef.sessionKey,
        input.handBoundaryRef.handId, input.handBoundaryRef.fundingTransactionId,
        input.handBoundaryRef.handSettledEventId, input.handBoundaryRef.authorityReference,
        input.handBoundaryRef.ruleRevision,
      ];
      // The session key is an opening result bound to the stored escrow.
      payload = [
        ...prefix, identity.openingKey, identity.handId,
        ...(continuation.length ? continuation : ['FIRST_HAND']), input.buttonSeatId,
        input.ruleRevision, input.seatMapVersion,
        input.players.map(({ playerId, physicalSeatId, initial_u }) => [playerId, physicalSeatId, initial_u]),
        input.buyIns?.map(({ playerId, physicalSeatId, amount_u }) => [playerId, physicalSeatId, amount_u]) ?? [],
        input.blinds.map(({ blind, playerId, physicalSeatId, amount_u, from, to }) =>
          [blind, playerId, physicalSeatId, amount_u, [from.kind, from.playerId], [to.kind, to.handId]]),
      ];
      break;
    }
    case 'ACTION': {
      const input = request as ActionRequest;
      payload = [
        ...prefix, identity.sessionKey, identity.handId, identity.actionId, identity.playerId, identity.physicalSeatId,
        identity.generation, input.action, input.targetTo_u ?? null, input.paid_u,
        input.fromHandRevision, input.toHandRevision, input.fromBettingRevision, input.toBettingRevision,
        input.ruleRevision, input.seatMapVersion,
      ];
      break;
    }
  }
  return { payload, canonical: JSON.stringify(payload) };
}

function initialize(root: LedgerRoot, request: InitializeRequest): PreparedMovement {
  requireValid(root.accounts.length === 0, 'TRANSACTION_CONFLICT');
  requireValid(request.players.filter(({ playerKind }) => playerKind === 'human').length === 1);
  let totalInjected_u = 0;
  const entries: EntryDraft[] = [];
  const accounts = request.players.map((player) => {
    const { playerId, physicalSeatId, initial_u } = player;
    totalInjected_u = add(totalInjected_u, initial_u);
    entries.push({
      type: 'INITIALIZE', challengeId: root.challengeId, playerId, physicalSeatId, amount_u: initial_u,
      from: { kind: 'CHALLENGE_INITIALIZATION' }, to: { kind: 'PLAYER', playerId },
    });
    return { ...player, available_u: initial_u, totalInjected_u: initial_u, buyInCount: 0 };
  });
  const { configurationId, configurationVersion, ruleRevision } = request;
  return { accounts, totalInjected_u, entries, configuration: { configurationId, configurationVersion, ruleRevision } };
}

function sameHand(left: HandFundingIdentity, right: HandFundingIdentity): boolean {
  return left.challengeId === right.challengeId && left.sessionKey === right.sessionKey && left.handId === right.handId;
}

function openHand(root: LedgerRoot, request: OpenHandRequest | ContinuationOpenHandRequest): PreparedMovement {
  requireValid(root.accounts.length > 0, 'STALE_SOURCE');
  requireValid(root.configuration?.ruleRevision === request.ruleRevision, 'STALE_SOURCE');
  const boundary = request.handBoundaryRef;
  const priorEscrow = boundary === undefined ? undefined : root.escrows[0];
  if (boundary === undefined) requireValid(root.escrows.length === 0, 'TRANSACTION_CONFLICT');
  else {
    requireValid(root.escrows.length === 1 && priorEscrow?.status === 'SETTLED' &&
      sameHand(priorEscrow, boundary) && priorEscrow.ruleRevision === boundary.ruleRevision, 'STALE_SOURCE');
    requireValid(!root.continuations.some(({ handBoundaryRef }) =>
      handBoundaryRef.handSettledEventId === boundary.handSettledEventId), 'TRANSACTION_CONFLICT');
    const settlement = root.transactions.find(({ receipt }) => receipt.identity.type === 'SETTLE_HAND' &&
      sameHand(receipt.identity, boundary));
    requireValid(settlement?.transactionId === boundary.fundingTransactionId &&
      (settlement.receipt as FundingReceipt & { readonly handSettledEventId?: string }).handSettledEventId ===
        boundary.handSettledEventId && root.pendingEvents.some(({ event }) =>
        event.eventId === boundary.handSettledEventId && event.fundingTransactionId === boundary.fundingTransactionId),
      'STALE_SOURCE');
    requireValid(boundary.authorityReference.trim().length > 0, 'UNAUTHORIZED');
  }

  const { handId, openingKey } = request.identity;
  const { sessionKey, ruleRevision, seatMapVersion, buttonSeatId, players } = request;
  requireValid(players.some((player) => player.physicalSeatId === buttonSeatId) && players.length === root.accounts.length);
  let accounts = root.accounts;
  let totalInjected_u = root.totalInjected_u;
  const entries: EntryDraft[] = [];
  let buyIns: PreparedMovement['buyIns'];
  if (boundary !== undefined) {
    const continuation = request as ContinuationOpenHandRequest;
    const eligible = root.accounts.filter(({ playerKind, available_u }) => playerKind === 'ai' && available_u === 0);
    requireValid(continuation.buyIns.length === eligible.length, 'STALE_SOURCE');
    const expected = eligible.map((account) => ({
      playerId: account.playerId, physicalSeatId: account.physicalSeatId, amount_u: account.initial_u,
    })).sort((left, right) => left.playerId < right.playerId ? -1 : Number(left.playerId > right.playerId));
    requireValid(expected.every((item, index) => {
      const supplied = continuation.buyIns[index];
      return supplied?.playerId === item.playerId && supplied.physicalSeatId === item.physicalSeatId &&
        supplied.amount_u === item.amount_u && supplied.amount_u > 0;
    }), 'STALE_SOURCE');
    const events = expected.map((item) => {
      const account = root.accounts.find(({ playerId }) => playerId === item.playerId)!;
      const eventId = JSON.stringify(['s2-06d-buy-in-v1', root.challengeId, boundary.sessionKey,
        boundary.handId, account.playerId]);
      return Object.freeze({
        type: 'BuyInApplied' as const, eventId, aiId: account.playerId, amount_u: item.amount_u,
        handBoundaryRef: boundary, stateRevision: root.ledgerVersion, challengeId: root.challengeId,
        physicalSeatId: account.physicalSeatId,
      });
    });
    buyIns = Object.freeze(events);
    totalInjected_u = events.reduce((sum, event) => add(sum, event.amount_u), totalInjected_u);
    accounts = root.accounts.map((account) => {
      const event = events.find(({ aiId }) => aiId === account.playerId);
      return event ? {
        ...account, available_u: add(account.available_u, event.amount_u),
        totalInjected_u: add(account.totalInjected_u, event.amount_u),
        buyInCount: add(account.buyInCount, 1),
      } : account;
    });
    for (const event of events) {
      entries.push({ ...request.identity, sessionKey: request.sessionKey, type: 'BUY_IN', playerId: event.aiId,
        physicalSeatId: event.physicalSeatId, amount_u: event.amount_u,
        from: { kind: 'CHALLENGE_BUY_IN' }, to: { kind: 'PLAYER', playerId: event.aiId },
        handBoundaryRef: boundary, eventId: event.eventId });
    }
  }

  for (const player of players) {
    const account = accounts.find(({ playerId }) => playerId === player.playerId);
    requireValid(account?.physicalSeatId === player.physicalSeatId, 'UNAUTHORIZED');
    requireValid(account.available_u === player.initial_u, 'STALE_SOURCE');
  }
  let held_u = 0;
  const hand = { challengeId: root.challengeId, sessionKey, handId, openingKey };
  const payments = new Map<string, AmountU>();
  for (const { playerId, physicalSeatId, amount_u, blind, from, to } of request.blinds) {
    const player = players.find((seat) => seat.playerId === playerId);
    requireValid(player?.physicalSeatId === physicalSeatId, 'INVALID_TRANSFER');
    requireValid(amount_u > 0, 'INVALID_AMOUNT');
    debit(player.initial_u, amount_u);
    payments.set(playerId, amount_u);
    held_u = add(held_u, amount_u);
    entries.push({ ...hand, type: 'BLIND', playerId, physicalSeatId, blind, amount_u, from, to });
  }
  const paidByPlayer_u = players.map(({ playerId }) => ({ playerId, amount_u: payments.get(playerId) ?? 0 }));
  accounts = accounts.map((account) => {
    const payment = payments.get(account.playerId);
    return payment === undefined ? account : { ...account, available_u: debit(account.available_u, payment) };
  });
  const escrow: HandEscrow = {
    ...hand, ruleRevision, seatMapVersion, buttonSeatId, players, paidByPlayer_u, held_u,
    initialTotal_u: totalInjected_u, status: 'OPEN',
  };
  return { accounts, totalInjected_u, escrow, entries, buyIns, continuationBoundary: boundary };
}

function postAction(root: LedgerRoot, request: ActionRequest, transactionId: string): PreparedMovement {
  const { identity, paid_u } = request;
  const { playerId, physicalSeatId, challengeId, sessionKey, handId, actionId } = identity;
  const escrow = root.escrows.find((hand) => sameHand(hand, identity));
  requireValid(escrow?.status === 'OPEN' && escrow.ruleRevision === request.ruleRevision &&
    escrow.seatMapVersion === request.seatMapVersion, 'STALE_SOURCE');
  const account = root.accounts.find((player) => player.playerId === playerId);
  requireValid(account?.physicalSeatId === physicalSeatId &&
    escrow.players.some((player) => player.playerId === playerId && player.physicalSeatId === physicalSeatId), 'UNAUTHORIZED');
  const unchanged = { accounts: root.accounts, totalInjected_u: root.totalInjected_u, escrow };
  if (request.action === 'fold' || request.action === 'check') {
    const zeroAmountRecord: ZeroAmountRecord = {
      recordId: JSON.stringify(['s2-06d-zero-v1', transactionId]), identity, action: request.action, amount_u: 0,
    };
    return { ...unchanged, entries: [], zeroAmountRecord };
  }
  const available_u = debit(account.available_u, paid_u);
  const accounts = root.accounts.map((player) => player === account ? { ...player, available_u } : player);
  const paidByPlayer_u = escrow.paidByPlayer_u.map((payment) => payment.playerId === playerId
    ? { playerId, amount_u: add(payment.amount_u, paid_u) } : payment);
  return {
    ...unchanged, accounts, escrow: { ...escrow, held_u: add(escrow.held_u, paid_u), paidByPlayer_u },
    entries: [{
      type: 'ACTION', challengeId, playerId, physicalSeatId, openingKey: escrow.openingKey, sessionKey, handId, actionId,
      amount_u: paid_u, from: { kind: 'PLAYER', playerId }, to: { kind: 'ESCROW', sessionKey, handId },
    }],
  };
}

function sumPayments(payments: readonly PlayerPayment[]): AmountU {
  return payments.reduce((total, payment) => add(total, payment.amount_u), 0);
}

function verifyConservation(movement: PreparedMovement): void {
  let available_u = 0;
  let injected_u = 0;
  for (const account of movement.accounts) {
    available_u = add(available_u, account.available_u);
    injected_u = add(injected_u, account.totalInjected_u);
  }
  const { escrow, totalInjected_u } = movement;
  requireValid(injected_u === totalInjected_u && add(available_u, escrow?.held_u ?? 0) === totalInjected_u,
    'FUNDING_INVARIANT');
  if (escrow?.status === 'OPEN') {
    requireValid(escrow.initialTotal_u === totalInjected_u && sumPayments(escrow.paidByPlayer_u) === escrow.held_u,
      'FUNDING_INVARIANT');
  }
}

function createNext(
  base: PublishedRoot, request: FundingRequest, key: string, normalizedRequest: NormalizedFundingRequest,
): { next: PublishedRoot; receipt: FundingReceipt } {
  const original = base.snapshot;
  const transactionId = JSON.stringify(['s2-06d-transaction-v1', key]);
  let movement: PreparedMovement;
  switch (request.identity.type) {
    case 'INITIALIZE':
      movement = initialize(original, request as InitializeRequest);
      break;
    case 'OPEN_HAND':
      movement = openHand(original, request as OpenHandRequest | ContinuationOpenHandRequest);
      break;
    case 'ACTION':
      movement = postAction(original, request as ActionRequest, transactionId);
      break;
  }
  verifyConservation(movement);
  const ledgerVersion = add(original.ledgerVersion, Number(movement.entries.length > 0));
  const rootRevision = add(original.rootRevision, 1);
  const newEntries = movement.entries.map((entry, sequence): LedgerEntry => {
    requireValid(entry.amount_u > 0 && isFundingAmount(entry.amount_u), 'FUNDING_INVARIANT');
    return {
      ...entry, transactionId, sequence, ledgerVersion, rootRevision,
      entryId: JSON.stringify(['s2-06d-entry-v1', transactionId, sequence]),
    };
  });
  const { accounts, escrow, totalInjected_u, zeroAmountRecord, configuration } = movement;
  const buyIns: readonly BuyInApplied[] | undefined = movement.buyIns?.map((event) => Object.freeze({
    ...event, ledgerVersion, rootRevision, openingTransactionId: transactionId,
  }));
  const continuation: ContinuationRegistration | undefined = movement.continuationBoundary === undefined
    ? undefined
    : Object.freeze({ handBoundaryRef: movement.continuationBoundary, openingKey: request.identity.type === 'OPEN_HAND'
      ? request.identity.openingKey : '', openingTransactionId: transactionId, buyIns: buyIns ?? Object.freeze([]) });
  const { identity, expectedLedgerVersion, expectedRootRevision } = request;
  const receipt: FundingReceipt = {
    identity, normalizedRequest, expectedLedgerVersion, expectedRootRevision, transactionId, accounts,
    committedLedgerVersion: ledgerVersion, committedRootRevision: rootRevision,
    entryIds: newEntries.map(({ entryId }) => entryId),
    ...(buyIns === undefined ? {} : { buyIns }),
    ...(escrow === undefined ? {} : { escrow }),
    ...(zeroAmountRecord === undefined ? {} : { zeroAmountRecord }),
  };
  const transaction = { transactionId, key, receipt };
  const snapshot: LedgerRoot = freezeOwned({
    ...original, accounts, totalInjected_u, ledgerVersion, rootRevision,
    ...(configuration === undefined ? {} : { configuration }),
    escrows: escrow === undefined || original.escrows[0] === escrow ? original.escrows : [escrow],
    entries: newEntries.length === 0 ? original.entries : [...original.entries, ...newEntries],
    receipts: [...original.receipts, receipt],
    transactions: [...original.transactions, transaction],
    idempotency: [...original.idempotency, { key, transactionId, identity, normalizedRequest }],
    continuations: continuation === undefined ? original.continuations : [...original.continuations, continuation],
  });
  return { next: base.withTransaction(snapshot, transaction), receipt };
}

function versionFailure(root: LedgerRoot, expectedLedgerVersion: number, expectedRootRevision: number) {
  if (root.ledgerVersion !== expectedLedgerVersion) return 'STALE_LEDGER_VERSION';
  if (root.rootRevision !== expectedRootRevision) return 'STALE_ROOT_REVISION';
  return undefined;
}

// The trusted challenge composition owns this instance. Readers receive the frozen snapshot.
export class ChipLedger {
  readonly #cell: FundingRootCell;
  readonly #permits = new WeakMap<FundingPermit, { readonly kind: PermitKind; readonly scopeKey: string }>();
  readonly #candidates = new WeakMap<FundingCandidate, PreparedWrite>();
  readonly #settlementBindings = new WeakMap<SettlementBinding, SettlementBindingRecord>();
  readonly #settlementCandidates = new WeakMap<FundingCandidate, PreparedSettlementWrite>();
  #settlementBinding: SettlementBinding | undefined;
  #settlementReservation: SettlementReservation | undefined;

  constructor(challengeId: string) {
    const snapshot: LedgerRoot = freezeOwned({
      challengeId: id(challengeId), totalInjected_u: 0, ledgerVersion: 0, rootRevision: 0,
      accounts: [], escrows: [], entries: [], transactions: [], idempotency: [], receipts: [],
      continuations: [], pendingEvents: [],
    });
    this.#cell = Object.seal({ current: new PublishedRoot(snapshot) });
  }

  // The trusted composition retains this capability when registering the original adapter with FundingCommitBridge.
  static createForJointCommit(challengeId: string, originalAdapter: object) {
    requireValid(typeof originalAdapter === 'object' && originalAdapter !== null, 'UNAUTHORIZED');
    const ledger = new ChipLedger(challengeId);
    return Object.freeze({
      ledger,
      validateForJointCommit(
        adapter: object, permit: FundingPermit, candidate: FundingCandidate, expectedIdentity: JointFundingIdentity,
      ): FundingResult<JointFundingPublication> {
        if (adapter !== originalAdapter) return reject('UNAUTHORIZED');
        try {
          // Read caller input before checking live state. Property reads can reenter the ledger.
          const scope = readScope(expectedIdentity);
          const key = transactionKey(scope.type === 'ACTION'
            ? { ...scope, actionId: id((expectedIdentity as ActionIdentity).actionId) }
            : scope);
          const openingSession = scope.type === 'OPEN_HAND' ? id((expectedIdentity as JointOpeningIdentity).sessionKey) : undefined;
          if (ledger.#permits.get(permit)?.scopeKey !== scopeKey(scope)) return reject('UNAUTHORIZED');
          const validated = ledger.#validateCandidate(permit, candidate);
          if (!validated.ok) return validated;
          const { base, next, success } = validated.value;
          const receipt = success.value;
          if (validated.value.transactionKey !== key ||
              (openingSession !== undefined && receipt.escrow?.sessionKey !== openingSession)) {
            return reject('TRANSACTION_CONFLICT');
          }
          // The trusted caller uses these references immediately, after all reentrant work and before any external call.
          return { ok: true, value: Object.freeze({ cell: ledger.#cell, baseFundingRoot: base, nextFundingRoot: next, receipt }) };
        } catch (error) {
          return fromFailure(error);
        }
      },
      bindSettlement(
        adapter: object, port: SettlementPlanReadPort, identity: SettleHandIdentity, isCurrent: () => boolean,
        readOwnerReceipt: (receipt: FundingReceipt) => HandCommandReceipt | undefined,
      ): SettlementBinding | undefined {
        if (adapter !== originalAdapter || typeof isCurrent !== 'function' || typeof readOwnerReceipt !== 'function' ||
            !Object.isFrozen(port) || typeof port?.read !== 'function' ||
            identity.type !== 'SETTLE_HAND' || identity.challengeId !== challengeId) return;
        const { sessionKey, handId } = identity;
        const hand = Object.freeze({ type: 'SETTLE_HAND' as const, challengeId, sessionKey, handId });
        const base = ledger.#cell.current;
        const root = base.snapshot;
        const escrow = root.escrows.find((item) => sameHand(item, hand));
        if (ledger.#settlementReservation || root.escrows.length !== 1 || escrow?.status !== 'OPEN' ||
            base.readTransaction(transactionKey(hand))) return;
        const opening = base.readTransaction(transactionKey({ type: 'OPEN_HAND', challengeId, handId,
          openingKey: escrow.openingKey }));
        if (!opening?.receipt.escrow || !sameHand(opening.receipt.escrow, hand)) return;
        let predecessor: TerminalFundingEvidence | undefined;
        if (ledger.#settlementBinding) {
          const prior = ledger.#settlementBindings.get(ledger.#settlementBinding);
          predecessor = prior?.committed;
          const registration = root.continuations.find((item) => item.openingTransactionId === opening.transactionId);
          const boundary = registration?.handBoundaryRef;
          if (!prior || !predecessor || prior.predecessor || root.continuations.length !== 1 || !boundary ||
              sameHand(prior.identity, hand) || !sameHand(prior.identity, boundary) ||
              registration.openingKey !== escrow.openingKey ||
              escrow.openingKey !== JSON.stringify(['s2-06d-continuation-v1', challengeId, boundary.handSettledEventId]) ||
              handId !== JSON.stringify(['s2-06d-hand-v1', challengeId, boundary.handSettledEventId]) ||
              boundary.fundingTransactionId !== predecessor.settlementReceipt.transactionId ||
              boundary.handSettledEventId !== predecessor.outboxItem.eventId ||
              boundary.ruleRevision !== predecessor.plan.source.ruleRevision ||
              base.readTransaction(transactionKey(prior.identity))?.receipt !== predecessor.settlementReceipt ||
              !root.pendingEvents.includes(predecessor.outboxItem) || opening.receipt.escrow !== escrow ||
              opening.receipt.expectedLedgerVersion !== predecessor.settlementReceipt.committedLedgerVersion ||
              opening.receipt.expectedRootRevision !== predecessor.settlementReceipt.committedRootRevision) return;
        } else if (root.continuations.length !== 0) return;
        const capability = Object.freeze({}) as SettlementBinding;
        ledger.#settlementBindings.set(capability, { port, isCurrent, readOwnerReceipt, identity: hand, predecessor });
        ledger.#settlementBinding = capability;
        return capability;
      },
    });
  }

  snapshot(): LedgerRoot {
    return this.#cell.current.snapshot;
  }

  readAccount(playerId: string): PlayerAccount | undefined {
    return this.#cell.current.snapshot.accounts.find((account) => account.playerId === playerId);
  }

  readEntries(): readonly LedgerEntry[] {
    return this.#cell.current.snapshot.entries;
  }

  issuePermit(scope: FundingScope, kind: PermitKind): FundingPermit {
    const trusted = readScope(scope);
    requireValid(trusted.challengeId === this.#cell.current.snapshot.challengeId, 'UNAUTHORIZED');
    requireValid(kind === 'EXECUTE' || kind === 'VERIFY', 'UNAUTHORIZED');
    const permit = Object.freeze({}) as FundingPermit;
    this.#permits.set(permit, { scopeKey: scopeKey(trusted), kind });
    return permit;
  }

  retirePermit(permit: FundingPermit): void {
    this.#permits.delete(permit);
  }

  prepare(permit: FundingPermit, request: FundingRequest): FundingResult<FundingCandidate> {
    if (this.#settlementReservation) return reject('TRANSACTION_CONFLICT');
    const authorization = this.#permits.get(permit);
    if (authorization?.kind !== 'EXECUTE') return reject('UNAUTHORIZED');
    const base = this.#cell.current;
    try {
      const suppliedIdentity = request.identity;
      const scope = readScope(suppliedIdentity);
      if (scopeKey(scope) !== authorization.scopeKey) return reject('UNAUTHORIZED');
      const actionId = scope.type === 'ACTION' ? id((suppliedIdentity as ActionIdentity).actionId) : undefined;
      const copy = copyRequest(request, scope, actionId);
      const key = transactionKey(copy.identity);
      if (base.readTransaction(key) !== undefined) return reject('TRANSACTION_CONFLICT');
      const failure = versionFailure(base.snapshot, copy.expectedLedgerVersion, copy.expectedRootRevision);
      if (failure) return reject(failure);
      const { next, receipt } = createNext(base, copy, key, normalize(copy, key));
      if (this.#permits.get(permit) !== authorization) return reject('UNAUTHORIZED');
      if (this.#settlementReservation) return reject('TRANSACTION_CONFLICT');
      if (this.#cell.current !== base) return reject('STALE_ROOT_REVISION');
      const candidate = Object.freeze({}) as FundingCandidate;
      this.#candidates.set(candidate, {
        base, next, permit, transactionKey: key, success: Object.freeze({ ok: true, value: receipt }),
      });
      return { ok: true, value: candidate };
    } catch (error) {
      return fromFailure(error);
    }
  }

  commit(permit: FundingPermit, candidate: FundingCandidate): FundingResult<FundingReceipt> {
    if (this.#settlementReservation) return reject('TRANSACTION_CONFLICT');
    const validated = this.#validateCandidate(permit, candidate);
    if (!validated.ok) return validated;
    this.#cell.current = validated.value.next;
    return validated.value.success;
  }

  prepareSettlement(binding: SettlementBinding): FundingResult<PreparedSettlement> {
    if (this.#settlementReservation) return reject('TRANSACTION_CONFLICT');
    const authority = this.#settlementBindings.get(binding);
    if (!authority || this.#settlementBinding !== binding) return reject('UNAUTHORIZED');
    const base = this.#cell.current;
    const key = transactionKey(authority.identity);
    if (base.readTransaction(key)) return reject('TRANSACTION_CONFLICT');
    const reservation: SettlementReservation = Object.freeze({
      base, binding, identity: authority.identity, ledgerVersion: base.snapshot.ledgerVersion,
      rootRevision: base.snapshot.rootRevision, transactionId: JSON.stringify(['s2-06d-transaction-v1', key]),
    });
    this.#settlementReservation = reservation;
    let prepared = false;
    try {
      if (!authority.isCurrent()) return reject('UNAUTHORIZED');
      const state = authority.port.read();
      if (state.status === 'WAITING') return reject('NOT_FOUND');
      if (state.status === 'UNAUTHORIZED') return reject('UNAUTHORIZED');
      if (state.status !== 'READY') return reject('STALE_SOURCE');
      const originalPlan = state.plan;
      if (authority.originalPlan && authority.originalPlan !== originalPlan) return reject('TRANSACTION_CONFLICT');
      authority.originalPlan = originalPlan;
      const validated = validateSettlementPlan(base.snapshot, originalPlan, authority.identity, key,
        authority.readOwnerReceipt, authority.predecessor);
      if (!validated.ok) return validated;
      const { plan, identity, normalizedRequest, openingReceipt, actionReceipts, entriesBefore,
        transactionsBefore, idempotencyBefore, accountsBefore, escrowBefore } = validated.value;
      const { transactionId } = reservation;
      const ledgerVersion = add(reservation.ledgerVersion, 1);
      const rootRevision = add(reservation.rootRevision, 1);
      const movementByPlayer = new Map<string, number>();
      for (const refund of plan.refunds) {
        movementByPlayer.set(refund.playerId, add(movementByPlayer.get(refund.playerId) ?? 0, refund.amount_u));
      }
      for (const pot of plan.pots) {
        for (const payout of pot.payouts) movementByPlayer.set(payout.playerId,
          add(movementByPlayer.get(payout.playerId) ?? 0, payout.amount_u));
      }
      const accounts = Object.freeze(accountsBefore.map((account) => {
        const credit = movementByPlayer.get(account.playerId) ?? 0;
        return Object.freeze({ ...account, available_u: add(account.available_u, credit) });
      }));
      const escrow: HandEscrow & { readonly status: 'SETTLED' } = Object.freeze({ ...escrowBefore, status: 'SETTLED', held_u: 0 });
      requireValid(accounts.reduce((total, account) => add(total, account.available_u), 0) === base.snapshot.totalInjected_u,
        'FUNDING_INVARIANT');
      const source = plan.source;
      const entries: LedgerEntry[] = [];
      const escrowEndpoint = Object.freeze({ kind: 'ESCROW' as const, sessionKey: identity.sessionKey, handId: identity.handId });
      for (const refund of plan.refunds) {
        const account = accountsBefore.find(({ playerId }) => playerId === refund.playerId);
        if (!account || refund.amount_u === 0) return reject('FUNDING_INVARIANT');
        const sequence = entries.length;
        entries.push(Object.freeze({ type: 'REFUND', challengeId: identity.challengeId, sessionKey: identity.sessionKey,
          handId: identity.handId, openingKey: escrowBefore.openingKey, playerId: refund.playerId,
          physicalSeatId: account.physicalSeatId, amount_u: refund.amount_u, from: escrowEndpoint,
          to: Object.freeze({ kind: 'PLAYER' as const, playerId: refund.playerId }), planId: plan.planId,
          fromThreshold_u: refund.fromThreshold_u, throughThreshold_u: refund.throughThreshold_u,
          transactionId, sequence, ledgerVersion, rootRevision,
          entryId: JSON.stringify(['s2-06d-entry-v1', transactionId, sequence]) }));
      }
      for (const pot of plan.pots) {
        for (const payout of pot.payouts) {
          const account = accountsBefore.find(({ playerId }) => playerId === payout.playerId);
          if (!account || payout.amount_u === 0) return reject('FUNDING_INVARIANT');
          const sequence = entries.length;
          entries.push(Object.freeze({ type: 'PAYOUT', challengeId: identity.challengeId, sessionKey: identity.sessionKey,
            handId: identity.handId, openingKey: escrowBefore.openingKey, playerId: payout.playerId,
            physicalSeatId: account.physicalSeatId, amount_u: payout.amount_u, from: escrowEndpoint,
            to: Object.freeze({ kind: 'PLAYER' as const, playerId: payout.playerId }), planId: plan.planId,
            potIndex: pot.potIndex, transactionId, sequence, ledgerVersion, rootRevision,
            entryId: JSON.stringify(['s2-06d-entry-v1', transactionId, sequence]) }));
        }
      }
      if (entries.length === 0) return reject('FUNDING_INVARIANT');
      const outboxItem = makeHandSettledOutbox({ identity, plan, transactionId,
        committedLedgerVersion: ledgerVersion, committedRootRevision: rootRevision, finalAccounts: accounts });
      const receipt: SettlementFundingReceipt = Object.freeze({ identity, normalizedRequest,
        expectedLedgerVersion: reservation.ledgerVersion, expectedRootRevision: reservation.rootRevision,
        committedLedgerVersion: ledgerVersion, committedRootRevision: rootRevision, transactionId,
        entryIds: Object.freeze(entries.map(({ entryId }) => entryId)), accounts, escrow, planId: plan.planId,
        source, handSettledEventId: outboxItem.eventId });
      const transaction: FundingTransaction = Object.freeze({ transactionId, key, receipt });
      const evidence = buildTerminalFundingEvidence({ identity, plan, normalizedRequest, transaction, receipt,
        accountsBefore, escrowBefore, entriesBefore, transactionsBefore, idempotencyBefore, actionReceipts,
        openingReceipt, settlementEntries: entries, outboxItem });
      const nextSnapshot: LedgerRoot = freezeOwned({ ...base.snapshot, accounts, ledgerVersion, rootRevision,
        escrows: Object.freeze([escrow]), entries: Object.freeze([...base.snapshot.entries, ...entries]),
        receipts: Object.freeze([...base.snapshot.receipts, receipt]),
        transactions: Object.freeze([...base.snapshot.transactions, transaction]),
        idempotency: Object.freeze([...base.snapshot.idempotency, Object.freeze({ key, transactionId, identity, normalizedRequest })]),
        pendingEvents: Object.freeze([...base.snapshot.pendingEvents, outboxItem]) });
      const candidate = Object.freeze({}) as FundingCandidate;
      const success = Object.freeze({ ok: true as const, value: Object.freeze({ receipt, evidence }) });
      const write = Object.freeze({ reservation, originalPlan, success, next: base.withTransaction(nextSnapshot, transaction) });
      const preparedResult = Object.freeze({ candidate, originalPlan, transaction, receipt, evidence });
      const finalState = authority.isCurrent() && authority.port.read();
      if (!finalState || finalState.status !== 'READY' || finalState.plan !== originalPlan) return reject('STALE_SOURCE');
      if (!this.#hasSettlementReservation(binding, reservation)) return reject('STALE_ROOT_REVISION');
      this.#settlementCandidates.set(candidate, write);
      prepared = true;
      return { ok: true, value: preparedResult };
    } catch (error) {
      return error instanceof FundingFailure ? reject(error.code) : reject('FUNDING_INVARIANT');
    } finally {
      if (!prepared) this.#settlementReservation = undefined;
    }
  }

  validateSettlement(binding: SettlementBinding, candidate: FundingCandidate): boolean {
    const prepared = this.#settlementCandidates.get(candidate);
    const authority = this.#settlementBindings.get(binding);
    if (!prepared || !authority || !this.#hasSettlementReservation(binding, prepared.reservation)) return false;
    try {
      const state = authority.isCurrent() && authority.port.read();
      return !!state && state.status === 'READY' && state.plan === prepared.originalPlan &&
        this.#hasSettlementReservation(binding, prepared.reservation);
    } catch {
      return false;
    }
  }

  publishSettlement(binding: SettlementBinding, candidate: FundingCandidate):
    FundingResult<{ readonly receipt: SettlementFundingReceipt; readonly evidence: TerminalFundingEvidence }> {
    const prepared = this.#settlementCandidates.get(candidate);
    const authority = this.#settlementBindings.get(binding);
    if (!authority || !prepared?.success.ok || !this.#hasSettlementReservation(binding, prepared.reservation)) {
      return reject('STALE_ROOT_REVISION');
    }
    this.#cell.current = prepared.next;
    authority.committed = prepared.success.value.evidence;
    this.#settlementReservation = undefined;
    this.#settlementCandidates.delete(candidate);
    return prepared.success;
  }

  discardSettlement(binding: SettlementBinding, candidate: FundingCandidate): boolean {
    const prepared = this.#settlementCandidates.get(candidate);
    if (!prepared || !this.#hasSettlementReservation(binding, prepared.reservation)) return false;
    this.#settlementReservation = undefined;
    this.#settlementCandidates.delete(candidate);
    return true;
  }

  #hasSettlementReservation(binding: SettlementBinding, reservation: SettlementReservation): boolean {
    const root = this.#cell.current;
    return this.#settlementReservation === reservation && reservation.binding === binding && root === reservation.base &&
      reservation.identity === this.#settlementBindings.get(binding)?.identity &&
      root.snapshot.ledgerVersion === reservation.ledgerVersion && root.snapshot.rootRevision === reservation.rootRevision;
  }

  #validateCandidate(permit: FundingPermit, candidate: FundingCandidate): FundingResult<PreparedWrite> {
    if (this.#settlementReservation) return reject('TRANSACTION_CONFLICT');
    const prepared = this.#candidates.get(candidate);
    if (prepared?.permit !== permit || this.#permits.get(permit)?.kind !== 'EXECUTE') return reject('UNAUTHORIZED');
    const { ledgerVersion, rootRevision } = prepared.base.snapshot;
    const current = this.#cell.current;
    const failure = versionFailure(current.snapshot, ledgerVersion, rootRevision);
    if (failure) return reject(failure);
    if (current !== prepared.base) return reject('STALE_ROOT_REVISION');
    return { ok: true, value: prepared };
  }

  replay(permit: FundingPermit, request: FundingRequest): FundingResult<FundingReceipt> {
    const authorization = this.#permits.get(permit);
    if (authorization?.kind !== 'VERIFY') return reject('UNAUTHORIZED');
    try {
      const suppliedIdentity = request.identity;
      const scope = readScope(suppliedIdentity);
      if (scopeKey(scope) !== authorization.scopeKey) return reject('UNAUTHORIZED');
      const actionId = scope.type === 'ACTION' ? id((suppliedIdentity as ActionIdentity).actionId) : undefined;
      const copy = copyRequest(request, scope, actionId);
      const key = transactionKey(copy.identity);
      const canonical = normalize(copy, key).canonical;
      if (this.#permits.get(permit) !== authorization) return reject('UNAUTHORIZED');
      const original = this.#cell.current.readTransaction(key)?.receipt;
      if (original === undefined) return reject('NOT_FOUND');
      if (original.normalizedRequest.canonical !== canonical ||
          (scope.type === 'OPEN_HAND' && original.escrow?.sessionKey !== (copy as OpenHandRequest).sessionKey)) {
        return reject('TRANSACTION_CONFLICT');
      }
      return { ok: true, value: original };
    } catch (error) {
      return fromFailure(error);
    }
  }

  verifyReceipt(permit: FundingPermit, receipt: FundingReceipt): boolean {
    const authorization = this.#permits.get(permit);
    if (authorization?.kind !== 'VERIFY' || !this.#cell.current.snapshot.receipts.includes(receipt)) return false;
    const identity = receipt.identity;
    return identity.type !== 'SETTLE_HAND' && scopeKey(identity) === authorization.scopeKey;
  }
}
