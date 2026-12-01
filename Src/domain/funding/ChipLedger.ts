import { isPhysicalSeatId } from '../seat-map/PhysicalSeat';
import { isFundingAmount } from './FundingTypes';
import type {
  ActionIdentity, ActionRequest, AmountU, ChallengePlayer, FundingCandidate, FundingConfiguration, FundingErrorCode, FundingIdentity,
  FundingPermit, FundingReceipt, FundingRequest, FundingResult, FundingScope, FundingTransaction, FundingVersions,
  HandEscrow, HandFundingIdentity, InitializeRequest, LedgerEntry, LedgerRoot, NormalizedFundingPayload,
  NormalizedFundingRequest, OpenHandRequest, OpeningPlayer, PlayerAccount, PlayerPayment, ZeroAmountRecord,
} from './FundingTypes';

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
      const input = request as OpenHandRequest;
      requireValid(input.handBoundaryRef === undefined && input.buyIns === undefined);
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
      return {
        identity: scope, ...versions, sessionKey, ruleRevision, seatMapVersion: id(input.seatMapVersion),
        buttonSeatId, players: stablePlayers(input.players, copyOpeningPlayer), blinds,
      };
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
      const input = request as OpenHandRequest;
      // The session key is an opening result bound to the stored escrow.
      payload = [
        ...prefix, identity.openingKey, identity.handId, 'FIRST_HAND', input.buttonSeatId,
        input.ruleRevision, input.seatMapVersion,
        input.players.map(({ playerId, physicalSeatId, initial_u }) => [playerId, physicalSeatId, initial_u]),
        [], // No continuation buy-ins on the first hand.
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

function openHand(root: LedgerRoot, request: OpenHandRequest): PreparedMovement {
  requireValid(root.accounts.length > 0, 'STALE_SOURCE');
  requireValid(root.escrows.length === 0, 'TRANSACTION_CONFLICT');
  requireValid(root.configuration?.ruleRevision === request.ruleRevision, 'STALE_SOURCE');
  const { handId, openingKey } = request.identity;
  const { sessionKey, ruleRevision, seatMapVersion, buttonSeatId, players } = request;
  requireValid(players.some((player) => player.physicalSeatId === buttonSeatId) && players.length === root.accounts.length);
  for (const player of players) {
    const account = root.accounts.find(({ playerId }) => playerId === player.playerId);
    requireValid(account?.physicalSeatId === player.physicalSeatId, 'UNAUTHORIZED');
    requireValid(account.available_u === player.initial_u, 'STALE_SOURCE');
  }
  let held_u = 0;
  const hand = { challengeId: root.challengeId, sessionKey, handId, openingKey };
  const payments = new Map<string, AmountU>();
  const entries: EntryDraft[] = [];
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
  const accounts = root.accounts.map((account) => {
    const payment = payments.get(account.playerId);
    return payment === undefined ? account : { ...account, available_u: debit(account.available_u, payment) };
  });
  const escrow: HandEscrow = {
    ...hand, ruleRevision, seatMapVersion, buttonSeatId, players, paidByPlayer_u, held_u,
    initialTotal_u: root.totalInjected_u, status: 'OPEN',
  };
  return { accounts, totalInjected_u: root.totalInjected_u, escrow, entries };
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
      movement = openHand(original, request as OpenHandRequest);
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
  const { identity, expectedLedgerVersion, expectedRootRevision } = request;
  const receipt: FundingReceipt = {
    identity, normalizedRequest, expectedLedgerVersion, expectedRootRevision, transactionId, accounts,
    committedLedgerVersion: ledgerVersion, committedRootRevision: rootRevision,
    entryIds: newEntries.map(({ entryId }) => entryId),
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
    const validated = this.#validateCandidate(permit, candidate);
    if (!validated.ok) return validated;
    this.#cell.current = validated.value.next;
    return validated.value.success;
  }

  #validateCandidate(permit: FundingPermit, candidate: FundingCandidate): FundingResult<PreparedWrite> {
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
