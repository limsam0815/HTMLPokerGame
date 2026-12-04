import { isFundingAmount, handSettledEventId } from './FundingTypes';
import { createPositionSnapshot } from '../positions';
import { D03_AI_SEAT_ORDER, SeatMap } from '../seat-map';
import { allocatePotPayouts, calculatePotStructure } from '../settlement/SettlementCalculator';
import type {
  ActionFundingReceipt, FundingErrorCode, FundingIdempotencyRecord, FundingReceipt, FundingResult, FundingTransaction,
  HandCommandReceipt, HandEscrow, HandFundingIdentity, HandSettledEvent,
  HandSettledOutboxItem, LedgerEntry, LedgerRoot, NormalizedFundingRequest, NormalizedSettlementPayload,
  OpeningFundingReceipt, PlayerAccount, SettlementFundingReceipt, SettleHandIdentity, TerminalFundingEvidence,
  TerminalFundingPlan,
} from './FundingTypes';

const settlementWrites = new WeakMap<TerminalFundingEvidence, {
  readonly databaseInstanceId: string;
  readonly validate: () => boolean;
}>();

export function attestTerminalFundingWrite(
  evidence: TerminalFundingEvidence, databaseInstanceId: string, validate: () => boolean,
): () => void {
  const write = Object.freeze({ databaseInstanceId, validate });
  settlementWrites.set(evidence, write);
  return () => { if (settlementWrites.get(evidence) === write) settlementWrites.delete(evidence); };
}

export function authorizesTerminalFundingWrite(
  evidence: TerminalFundingEvidence, databaseInstanceId: string, validate: () => boolean,
): boolean {
  const write = settlementWrites.get(evidence);
  return write?.databaseInstanceId === databaseInstanceId && write.validate === validate;
}

export interface ValidatedSettlementPlan {
  readonly identity: SettleHandIdentity;
  readonly key: string;
  readonly plan: TerminalFundingPlan;
  readonly normalizedRequest: NormalizedFundingRequest & { readonly payload: NormalizedSettlementPayload };
  readonly openingReceipt: OpeningFundingReceipt;
  readonly actionReceipts: readonly ActionFundingReceipt[];
  readonly entriesBefore: readonly LedgerEntry[];
  readonly transactionsBefore: readonly FundingTransaction[];
  readonly idempotencyBefore: readonly FundingIdempotencyRecord[];
  readonly accountsBefore: readonly PlayerAccount[];
  readonly escrowBefore: HandEscrow & { readonly status: 'OPEN' };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function frozenData(value: unknown, keys: readonly string[]): boolean {
  return record(value) && Object.isFrozen(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field !== undefined && 'value' in field;
    });
}

function frozenList<T>(list: readonly T[]): boolean {
  return Array.isArray(list) && Object.isFrozen(list) && Object.keys(list).length === list.length &&
    Array.from({ length: list.length }, (_, index) => Object.getOwnPropertyDescriptor(list, index))
      .every((field) => field !== undefined && 'value' in field);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: FundingErrorCode): { readonly ok: false; readonly code: FundingErrorCode } {
  return { ok: false, code };
}

function sumAmounts(values: readonly number[]): number | undefined {
  let total = 0;
  for (const value of values) {
    if (!isFundingAmount(value)) return;
    total += value;
    if (!Number.isSafeInteger(total)) return;
  }
  return total;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validPlan(plan: TerminalFundingPlan): boolean {
  if (!frozenData(plan, ['schemaVersion', 'planId', 'source', 'contributions', 'refunds', 'pots', 'totals', 'audit']) ||
      plan.schemaVersion !== 1 || !validId(plan.planId) ||
      !frozenList(plan.contributions) || !frozenList(plan.refunds) || !frozenList(plan.pots)) return false;
  const source = plan.source;
  if (!frozenData(source, ['challengeId', 'sessionKey', 'handId', 'handRevision', 'bettingRevision', 'ruleRevision',
    'seatMapVersion', 'handoffId', 'cursor']) ||
      !validId(source.challengeId) || !validId(source.sessionKey) || !validId(source.handId) ||
      !Number.isSafeInteger(source.handRevision) || source.handRevision < 0 ||
      !Number.isSafeInteger(source.bettingRevision) || source.bettingRevision < 0 || !validId(source.ruleRevision) ||
      !validId(source.seatMapVersion) || !validId(source.handoffId) || !frozenData(source.cursor, ['sessionKey', 'seq']) ||
      source.cursor.sessionKey !== source.sessionKey || !Number.isSafeInteger(source.cursor.seq) || source.cursor.seq < 1 ||
      source.handoffId !== `${source.sessionKey}:terminal:${source.cursor.seq}`) return false;
  const { contributions, refunds, pots, totals, audit } = plan;
  if (!contributions.every((row) => frozenData(row, ['playerId', 'handContribution_u']) &&
      validId(row.playerId) && isFundingAmount(row.handContribution_u)) ||
      new Set(contributions.map(({ playerId }) => playerId)).size !== contributions.length) return false;
  if (!refunds.every((row) => frozenData(row, ['playerId', 'amount_u', 'fromThreshold_u', 'throughThreshold_u']) &&
      validId(row.playerId) && isFundingAmount(row.amount_u) && row.amount_u > 0 &&
      isFundingAmount(row.fromThreshold_u) && isFundingAmount(row.throughThreshold_u) &&
      row.throughThreshold_u - row.fromThreshold_u === row.amount_u) ||
      new Set(refunds.map(({ playerId }) => playerId)).size !== refunds.length) return false;
  if (pots.length === 0 || !pots.every((pot, index) => {
    if (!frozenData(pot, ['potIndex', 'amount_u', 'eligiblePlayerIds', 'winnerIds', 'payouts']) ||
        pot.potIndex !== index || !isFundingAmount(pot.amount_u) || pot.amount_u === 0 ||
        !frozenList(pot.eligiblePlayerIds) || !frozenList(pot.winnerIds) || !frozenList(pot.payouts)) return false;
    const { eligiblePlayerIds, winnerIds, payouts } = pot;
    if (!eligiblePlayerIds.every(validId) || !winnerIds.every(validId) ||
        new Set(eligiblePlayerIds).size !== eligiblePlayerIds.length || new Set(winnerIds).size !== winnerIds.length ||
        winnerIds.length === 0 || winnerIds.some((id) => !eligiblePlayerIds.includes(id))) return false;
    return payouts.every((payout) => frozenData(payout, ['playerId', 'amount_u']) &&
      validId(payout.playerId) && isFundingAmount(payout.amount_u) && payout.amount_u > 0) &&
      sameIds(winnerIds, payouts.map(({ playerId }) => playerId));
  })) return false;
  return frozenData(totals, ['totalContributions_u', 'totalRefunds_u', 'totalPots_u', 'totalPayouts_u']) &&
    isFundingAmount(totals.totalContributions_u) && isFundingAmount(totals.totalRefunds_u) &&
    isFundingAmount(totals.totalPots_u) && isFundingAmount(totals.totalPayouts_u) &&
    frozenData(audit, ['contributionConserved', 'payoutConserved', 'everyPotConserved', 'noSingleContributorPot']) &&
    audit.contributionConserved === true && audit.payoutConserved === true && audit.everyPotConserved === true &&
    audit.noSingleContributorPot === true;
}

function sameHand(left: HandFundingIdentity, right: HandFundingIdentity): boolean {
  return left.challengeId === right.challengeId && left.sessionKey === right.sessionKey && left.handId === right.handId;
}

function continuationPotsMatch(
  plan: TerminalFundingPlan, escrow: HandEscrow, accounts: readonly PlayerAccount[], folded: ReadonlySet<string>,
): boolean {
  const button = accounts.find((account) => account.physicalSeatId === escrow.buttonSeatId);
  if (!button) return false;
  const seats = SeatMap.create(accounts.map((a) => ({ playerId: a.playerId, kind: a.playerKind,
    seatBinding: a.physicalSeatId, rosterSlot: D03_AI_SEAT_ORDER.indexOf(a.physicalSeatId) + 1 })));
  const positionSnapshot = createPositionSnapshot(seats, button.playerId);
  if (positionSnapshot.seatMapVersion !== escrow.seatMapVersion) return false;
  const structure = calculatePotStructure({ positionSnapshot, players: plan.contributions.map((row) => ({
    ...row, status: folded.has(row.playerId) ? 'folded' : 'active',
  })) });
  return structure.refunds.length === plan.refunds.length && structure.refunds.every((expected) =>
    plan.refunds.some((refund) => refund.playerId === expected.playerId && refund.amount_u === expected.amount_u &&
      refund.fromThreshold_u === expected.fromThreshold_u && refund.throughThreshold_u === expected.throughThreshold_u)) &&
    structure.pots.length === plan.pots.length && structure.pots.every((expected) => {
      const pot = plan.pots[expected.potIndex];
      if (pot.amount_u !== expected.amount_u || pot.eligiblePlayerIds.length !== expected.eligiblePlayerIds.length ||
          pot.eligiblePlayerIds.some((id) => !expected.eligiblePlayerIds.includes(id))) return false;
      return allocatePotPayouts(pot.amount_u, pot.winnerIds, positionSnapshot)
        .every((payout, i) => payout.amount_u === pot.payouts[i].amount_u);
    });
}

// A continuation may only advance the exact H1 candidate previously projected by this ledger.
// Its already-verified prefix stays in the root. Only INITIALIZE is shared by the two archives.
function continuationHistory(root: LedgerRoot, identity: SettleHandIdentity, prior: TerminalFundingEvidence) {
  const registration = root.continuations[0];
  if (root.continuations.length !== 1 || !registration) return;
  const boundary = registration.handBoundaryRef;
  const receipt = prior.settlementReceipt;
  const { eventId, event } = prior.outboxItem;
  const authority = JSON.parse(boundary.authorityReference);
  if (!sameHand(prior.identity, boundary) || identity.challengeId !== boundary.challengeId ||
      identity.sessionKey === boundary.sessionKey || identity.handId !==
        JSON.stringify(['s2-06d-hand-v1', boundary.challengeId, eventId]) ||
      registration.openingKey !== JSON.stringify(['s2-06d-continuation-v1', boundary.challengeId, eventId]) ||
      !Array.isArray(authority) || !validId(authority[1]) || boundary.authorityReference !== JSON.stringify([
        's2-06d-hand-settled-authority-v1', authority[1], receipt.transactionId, eventId,
      ]) || receipt.transactionId !== boundary.fundingTransactionId || eventId !== boundary.handSettledEventId ||
      eventId !== handSettledEventId(boundary) || receipt.handSettledEventId !== eventId ||
      receipt.escrow.status !== 'SETTLED' || receipt.escrow.held_u !== 0 ||
      receipt.source.ruleRevision !== boundary.ruleRevision || event.finalAccounts !== receipt.accounts ||
      event.committedLedgerVersion !== receipt.committedLedgerVersion ||
      event.committedRootRevision !== receipt.committedRootRevision ||
      root.pendingEvents.length !== 1 || root.pendingEvents[0] !== prior.outboxItem) return;

  const end = prior.transactions.length;
  if (end !== receipt.committedRootRevision || prior.transactions.at(-1)?.receipt !== receipt ||
      prior.transactions.some((row, index) => root.transactions[index] !== row || root.receipts[index] !== row.receipt) ||
      prior.entries.some((entry, index) => root.entries[index] !== entry) ||
      prior.idempotency.some((row, index) => {
        const original = root.idempotency[index];
        return !original || original.transactionId !== row.transactionId || original.key !== row.key ||
          original.identity !== row.identity || original.normalizedRequest !== row.normalizedRequest;
      })) return;
  const opening = root.transactions.find((row) => row.transactionId === registration.openingTransactionId);
  const open = opening?.receipt;
  if (!open || root.transactions[end] !== opening || open.identity.type !== 'OPEN_HAND' ||
      open.identity.openingKey !== registration.openingKey || open.identity.handId !== identity.handId ||
      open.buyIns !== registration.buyIns || open.escrow?.status !== 'OPEN' || !sameHand(open.escrow, identity)) return;
  const init = prior.transactions.find((tx) => tx.receipt.identity.type === 'INITIALIZE');
  if (!init || prior.transactions[0] !== init) return;
  const transactions = [init, ...root.transactions.slice(end)];
  const entries = [...prior.entries.filter((row) => row.transactionId === init.transactionId),
    ...root.entries.slice(prior.entries.length)];
  const idempotency = [root.idempotency[0], ...root.idempotency.slice(end)];
  const receipts = [init.receipt, ...root.receipts.slice(end)];

  const eligible = receipt.accounts.filter((row) => row.playerKind === 'ai' && row.available_u === 0)
    .sort((a, b) => a.playerId < b.playerId ? -1 : Number(a.playerId > b.playerId));
  if (open.buyIns.length !== eligible.length || eligible.some((account, i) => {
    const buy = registration.buyIns[i];
    return buy.type !== 'BuyInApplied' || buy.aiId !== account.playerId || buy.physicalSeatId !== account.physicalSeatId ||
      buy.amount_u !== account.initial_u || buy.amount_u <= 0 || buy.challengeId !== identity.challengeId ||
      buy.handBoundaryRef !== boundary || buy.openingTransactionId !== open.transactionId ||
      buy.ledgerVersion !== open.committedLedgerVersion || buy.rootRevision !== open.committedRootRevision ||
      buy.stateRevision !== receipt.committedLedgerVersion ||
      buy.eventId !== JSON.stringify(['s2-06d-buy-in-v1', boundary.challengeId, boundary.sessionKey,
        boundary.handId, account.playerId]);
  })) return;
  const openingAccounts = new Map(receipt.accounts.map((account) => {
    const buy = registration.buyIns.find((row) => row.aiId === account.playerId);
    const amount = buy?.amount_u ?? 0;
    return [account.playerId, { ...account, available_u: account.available_u + amount,
      totalInjected_u: account.totalInjected_u + amount, buyInCount: account.buyInCount + Number(!!buy) }] as const;
  }));
  return { transactions, entries, idempotency, receipts, openingAccounts, registration, prior: receipt };
}

function verifyHistory(
  root: LedgerRoot,
  escrow: HandEscrow & { readonly status: 'OPEN' },
  identity: SettleHandIdentity,
  source: TerminalFundingPlan['source'],
  readOwnerReceipt: (receipt: FundingReceipt) => HandCommandReceipt | undefined,
  predecessor?: TerminalFundingEvidence,
) {
  const continuation = predecessor && continuationHistory(root, identity, predecessor);
  if (predecessor ? !continuation : root.continuations.length !== 0) return;
  const { accounts, configuration } = root;
  const { transactions, idempotency, receipts, entries } = continuation ?? root;
  if (transactions.length < 2 || transactions.length !== receipts.length || transactions.length !== idempotency.length ||
      configuration?.ruleRevision !== source.ruleRevision || escrow.initialTotal_u !== root.totalInjected_u) return;
  const originalOpening = receipts[1];
  const openIdentity = originalOpening.identity;
  const openingEscrow = originalOpening.escrow;
  const openingOwner = readOwnerReceipt(originalOpening);
  if (openIdentity.type !== 'OPEN_HAND' || openIdentity.handId !== escrow.handId ||
      openIdentity.openingKey !== escrow.openingKey || openingEscrow?.status !== 'OPEN' ||
      !openingOwner || openingOwner.commandId !== openIdentity.openingKey ||
      openingOwner.firstSeq !== 1 || openingOwner.lastSeq !== 1) return;
  const openingReceipt: OpeningFundingReceipt = Object.freeze({ ...originalOpening, identity: openIdentity,
    escrow: openingEscrow, openingReceipt: openingOwner, buyIns: originalOpening.buyIns ?? Object.freeze([]) });
  const actionReceipts: ActionFundingReceipt[] = [];
  const folded = new Set<string>();
  const starting = new Map(accounts.map((account) => [account.playerId, account]));
  const available = new Map<string, number>();
  const paid = new Map(accounts.map(({ playerId }) => [playerId, 0]));
  const blindKinds = new Set<string>();
  let held_u = 0;
  let entryIndex = 0;
  let ledgerVersion = 0;
  let rootRevision = 0;
  let previousOwner: HandCommandReceipt | undefined;
  for (const [index, transaction] of transactions.entries()) {
    const { receipt, key, transactionId } = transaction;
    const scope = receipt.identity;
    const replay = idempotency[index];
    const { canonical, payload } = receipt.normalizedRequest;
    const expectedVersions = payload[4];
    const entryCount = receipt.entryIds.length;
    const expectedType = index === 0 ? 'INITIALIZE' : index === 1 ? 'OPEN_HAND' : 'ACTION';
    if (continuation && index === 1) {
      ledgerVersion = continuation.prior.committedLedgerVersion;
      rootRevision = continuation.prior.committedRootRevision;
      for (const account of continuation.openingAccounts.values()) available.set(account.playerId, account.available_u);
    }
    if (scope.type !== expectedType || scope.challengeId !== identity.challengeId ||
        receipt !== receipts[index] || receipt.transactionId !== transactionId ||
        replay.key !== key || replay.transactionId !== transactionId || replay.identity !== scope ||
        replay.normalizedRequest !== receipt.normalizedRequest || canonical !== JSON.stringify(payload) ||
        payload[0] !== 's2-06d-funding-v1' || payload[1] !== scope.type ||
        payload[2] !== key || payload[3] !== identity.challengeId ||
        !Array.isArray(expectedVersions) || expectedVersions.length !== 2 ||
        expectedVersions[0] !== ledgerVersion || expectedVersions[1] !== rootRevision ||
        receipt.expectedLedgerVersion !== ledgerVersion || receipt.expectedRootRevision !== rootRevision ||
        receipt.committedLedgerVersion !== ledgerVersion + Number(entryCount > 0) ||
        receipt.committedRootRevision !== rootRevision + 1) return;
    ledgerVersion = receipt.committedLedgerVersion;
    rootRevision = receipt.committedRootRevision;
    if (scope.type === 'INITIALIZE') {
      if (entryCount !== accounts.length || receipt.escrow || receipt.zeroAmountRecord || payload.length !== 9 ||
          payload[5] !== configuration.configurationId || payload[6] !== configuration.configurationVersion ||
          payload[7] !== configuration.ruleRevision) return;
    } else if (scope.type === 'OPEN_HAND') {
      const openingPlayers = openingEscrow.players.map(({ playerId, physicalSeatId, initial_u }) => [
        playerId, physicalSeatId, initial_u,
      ]);
      const boundary = continuation?.registration.handBoundaryRef;
      const origin = boundary ? ['CONTINUATION', boundary.challengeId, boundary.sessionKey, boundary.handId,
        boundary.fundingTransactionId, boundary.handSettledEventId, boundary.authorityReference, boundary.ruleRevision] : ['FIRST_HAND'];
      const buyIns = openingReceipt.buyIns.map((buy) => [buy.aiId, buy.physicalSeatId, buy.amount_u]);
      if (entryCount !== buyIns.length + 2 || receipt.zeroAmountRecord || payload.length !== 13 + origin.length ||
          JSON.stringify(payload.slice(5, -1)) !== JSON.stringify([escrow.openingKey, identity.handId, ...origin,
            escrow.buttonSeatId, source.ruleRevision, source.seatMapVersion, openingPlayers, buyIns])) return;
    }
    if (scope.type !== 'INITIALIZE') {
      const owner = scope.type === 'OPEN_HAND' ? openingOwner : readOwnerReceipt(receipt);
      if (!owner || !Object.isFrozen(owner) || !Object.isFrozen(owner.version) ||
          owner.version.sessionKey !== identity.sessionKey || owner.version.handId !== identity.handId ||
          owner.version.ruleRevision !== source.ruleRevision || owner.batchId !== `${identity.sessionKey}:${owner.firstSeq}` ||
          !Number.isSafeInteger(owner.firstSeq) || owner.firstSeq <= (previousOwner?.lastSeq ?? 0) ||
          owner.lastSeq !== owner.firstSeq || owner.lastSeq > source.cursor.seq ||
          !isFundingAmount(owner.version.handRevision) || owner.version.handRevision > source.handRevision ||
          !isFundingAmount(owner.version.bettingRevision) || owner.version.bettingRevision > source.bettingRevision) return;
      if (scope.type === 'ACTION') {
        const zero = receipt.zeroAmountRecord;
        const action = payload[11];
        const amount_u = payload[13];
        if (payload.length !== 20 || !sameHand(scope, identity) || owner.commandId !== scope.actionId || payload[5] !== identity.sessionKey ||
            payload[6] !== identity.handId || payload[7] !== scope.actionId || payload[8] !== scope.playerId ||
            payload[9] !== scope.physicalSeatId || payload[10] !== scope.generation ||
            payload[15] !== owner.version.handRevision || payload[17] !== owner.version.bettingRevision ||
            payload[18] !== source.ruleRevision || payload[19] !== source.seatMapVersion ||
            !previousOwner || !isFundingAmount(payload[14]) || payload[14] < previousOwner.version.handRevision ||
            payload[14] > owner.version.handRevision || !isFundingAmount(payload[16]) ||
            payload[16] < previousOwner.version.bettingRevision || payload[16] + 1 !== owner.version.bettingRevision ||
            starting.get(scope.playerId)?.physicalSeatId !== scope.physicalSeatId || folded.has(scope.playerId) ||
            !isFundingAmount(amount_u)) return;
        if (action === 'fold' || action === 'check') {
          if (amount_u !== 0 || entryCount !== 0 || zero?.identity !== scope || zero.action !== action ||
              zero.amount_u !== 0 || zero.recordId !== JSON.stringify(['s2-06d-zero-v1', transactionId])) return;
          if (action === 'fold') folded.add(scope.playerId);
        } else if ((action !== 'call' && action !== 'bet' && action !== 'raise') ||
                   amount_u <= 0 || entryCount !== 1 || zero) {
          return;
        }
        actionReceipts.push(Object.freeze({ ...receipt, identity: scope, ownerReceipt: owner }));
      }
      previousOwner = owner;
    }
    for (const [sequence, entryId] of receipt.entryIds.entries()) {
      const entry = entries[entryIndex++];
      if (!entry || starting.get(entry.playerId)?.physicalSeatId !== entry.physicalSeatId ||
          entry.entryId !== entryId || entry.transactionId !== transactionId || entry.sequence !== sequence ||
          entry.ledgerVersion !== ledgerVersion || entry.rootRevision !== receipt.committedRootRevision ||
          entry.challengeId !== identity.challengeId || !isFundingAmount(entry.amount_u) || entry.amount_u <= 0) return;
      if (entry.type === 'INITIALIZE') {
        if (scope.type !== 'INITIALIZE' || entry.from.kind !== 'CHALLENGE_INITIALIZATION' ||
            entry.to.kind !== 'PLAYER' || entry.to.playerId !== entry.playerId ||
            entry.amount_u !== starting.get(entry.playerId)?.initial_u || available.has(entry.playerId)) return;
        const initialized = payload[8];
        const account = starting.get(entry.playerId);
        if (!Array.isArray(initialized) || initialized.length !== entryCount ||
            JSON.stringify(initialized[sequence]) !== JSON.stringify([
              entry.playerId, entry.physicalSeatId, account?.playerKind, entry.amount_u,
            ])) return;
        available.set(entry.playerId, entry.amount_u);
        continue;
      }
      if (entry.sessionKey !== identity.sessionKey || entry.handId !== identity.handId || entry.openingKey !== escrow.openingKey) return;
      if (entry.type === 'BUY_IN') {
        const buy = continuation?.registration.buyIns[sequence];
        if (!buy || scope.type !== 'OPEN_HAND' || entry.playerId !== buy.aiId || entry.amount_u !== buy.amount_u ||
            entry.eventId !== buy.eventId || entry.handBoundaryRef !== buy.handBoundaryRef ||
            entry.from.kind !== 'CHALLENGE_BUY_IN' || entry.to.kind !== 'PLAYER' || entry.to.playerId !== buy.aiId) return;
        continue;
      }
      if ((entry.type !== 'BLIND' && entry.type !== 'ACTION') ||
          entry.from.kind !== 'PLAYER' || entry.from.playerId !== entry.playerId || entry.to.kind !== 'ESCROW' ||
          entry.to.sessionKey !== identity.sessionKey || entry.to.handId !== identity.handId) return;
      if (entry.type === 'BLIND') {
        if (scope.type !== 'OPEN_HAND' || (entry.blind !== 'SB' && entry.blind !== 'BB') ||
            blindKinds.has(entry.blind) || paid.get(entry.playerId) !== 0) return;
        const blinds = payload.at(-1);
        if (!Array.isArray(blinds) || blinds.length !== 2 ||
            JSON.stringify(blinds[sequence - openingReceipt.buyIns.length]) !== JSON.stringify([entry.blind, entry.playerId, entry.physicalSeatId,
              entry.amount_u, ['PLAYER', entry.playerId], ['ESCROW', identity.handId]])) return;
        blindKinds.add(entry.blind);
      } else if (scope.type !== 'ACTION' || entry.playerId !== scope.playerId ||
                 entry.actionId !== scope.actionId || entry.amount_u !== payload[13]) {
        return;
      }
      const balance = available.get(entry.playerId);
      const prevPaid = paid.get(entry.playerId);
      if (balance === undefined || balance < entry.amount_u || prevPaid === undefined) return;
      const nextPaid = prevPaid + entry.amount_u;
      held_u += entry.amount_u;
      if (!isFundingAmount(nextPaid) || !isFundingAmount(held_u)) return;
      available.set(entry.playerId, balance - entry.amount_u);
      paid.set(entry.playerId, nextPaid);
    }
    if (receipt.accounts.length !== accounts.length || receipt.accounts.some((account) => {
      const finalAccount = starting.get(account.playerId);
      const carried = scope.type === 'INITIALIZE' ? undefined : continuation?.openingAccounts.get(account.playerId);
      return !finalAccount || account.physicalSeatId !== finalAccount.physicalSeatId ||
        account.playerKind !== finalAccount.playerKind || account.initial_u !== finalAccount.initial_u ||
        account.totalInjected_u !== (carried?.totalInjected_u ?? account.initial_u) || account.buyInCount !== (carried?.buyInCount ?? 0) ||
        account.available_u !== available.get(account.playerId);
    }) || new Set(receipt.accounts.map(({ playerId }) => playerId)).size !== accounts.length) return;
    if (scope.type !== 'INITIALIZE') {
      const snapshot = receipt.escrow;
      if (!snapshot || snapshot.status !== 'OPEN' || !sameHand(snapshot, identity) || snapshot.openingKey !== escrow.openingKey ||
          snapshot.ruleRevision !== source.ruleRevision || snapshot.seatMapVersion !== source.seatMapVersion ||
          snapshot.buttonSeatId !== escrow.buttonSeatId || snapshot.held_u !== held_u || snapshot.initialTotal_u !== root.totalInjected_u ||
          snapshot.players !== openingEscrow.players || snapshot.paidByPlayer_u.length !== paid.size ||
          new Set(snapshot.paidByPlayer_u.map(({ playerId }) => playerId)).size !== paid.size ||
          snapshot.paidByPlayer_u.some(({ playerId, amount_u }) => amount_u !== paid.get(playerId))) return;
    }
  }
  const startingTotal = sumAmounts(accounts.map(({ totalInjected_u }) => totalInjected_u));
  const availableTotal = sumAmounts(accounts.map(({ available_u }) => available_u));
  if (entryIndex !== entries.length || ledgerVersion !== root.ledgerVersion || rootRevision !== root.rootRevision || blindKinds.size !== 2 ||
      receipts.at(-1)?.accounts !== accounts || receipts.at(-1)?.escrow !== escrow ||
      held_u !== escrow.held_u || startingTotal !== root.totalInjected_u || availableTotal === undefined ||
      availableTotal + held_u !== root.totalInjected_u || escrow.players.length !== accounts.length ||
      new Set(escrow.players.map(({ playerId }) => playerId)).size !== accounts.length ||
      escrow.players.some(({ playerId, physicalSeatId, initial_u }) =>
        starting.get(playerId)?.physicalSeatId !== physicalSeatId ||
        (continuation?.openingAccounts.get(playerId)?.available_u ?? starting.get(playerId)?.initial_u) !== initial_u)) return;
  return { openingReceipt, actionReceipts: Object.freeze(actionReceipts), paid, folded, entries, transactions, idempotency };
}

export function validateSettlementPlan(
  root: LedgerRoot,
  plan: TerminalFundingPlan,
  identity: SettleHandIdentity,
  key: string,
  readOwnerReceipt: (receipt: FundingReceipt) => HandCommandReceipt | undefined,
  predecessor?: TerminalFundingEvidence,
): FundingResult<ValidatedSettlementPlan> {
  try {
    if (!validPlan(plan)) return fail('INVALID_REQUEST');
    const source = plan.source;
    const [escrow] = root.escrows;
    if (!sameHand(source, identity) || identity.challengeId !== root.challengeId || root.escrows.length !== 1 ||
        escrow?.status !== 'OPEN' || !sameHand(escrow, identity)) return fail('STALE_SOURCE');
    const history = verifyHistory(root, escrow, identity, source, readOwnerReceipt, predecessor);
    if (!history || history.paid.size !== plan.contributions.length ||
        (predecessor && !continuationPotsMatch(plan, escrow, root.accounts, history.folded)) ||
        plan.contributions.some(({ playerId, handContribution_u }) => handContribution_u !== history.paid.get(playerId))) {
      return fail('FUNDING_INVARIANT');
    }
    const contributionTotal = sumAmounts(plan.contributions.map((row) => row.handContribution_u));
    const refundTotal = sumAmounts(plan.refunds.map((row) => row.amount_u));
    const potTotal = sumAmounts(plan.pots.map((pot) => pot.amount_u));
    const payoutTotal = sumAmounts(plan.pots.flatMap((pot) => pot.payouts.map((payout) => payout.amount_u)));
    if (contributionTotal === undefined || refundTotal === undefined || potTotal === undefined || payoutTotal === undefined) {
      return fail('INVALID_AMOUNT');
    }
    const { totals } = plan;
    if (totals.totalContributions_u !== contributionTotal || totals.totalRefunds_u !== refundTotal ||
        totals.totalPots_u !== potTotal || totals.totalPayouts_u !== payoutTotal ||
        contributionTotal !== escrow.held_u || contributionTotal !== refundTotal + potTotal || potTotal !== payoutTotal ||
        plan.refunds.some(({ playerId, fromThreshold_u, throughThreshold_u }) =>
          throughThreshold_u !== history.paid.get(playerId) ||
          plan.contributions.some((row) => row.playerId !== playerId && row.handContribution_u > fromThreshold_u)) ||
        plan.pots.some((pot) => pot.eligiblePlayerIds.some((playerId) => !history.paid.get(playerId) || history.folded.has(playerId)) ||
          sumAmounts(pot.payouts.map((payout) => payout.amount_u)) !== pot.amount_u)) return fail('FUNDING_INVARIANT');
    const normalizedPayload: NormalizedSettlementPayload = Object.freeze([
      's2-06d-funding-v1', 'SETTLE_HAND', key, identity.challengeId,
      Object.freeze([root.ledgerVersion, root.rootRevision]), 1, plan.planId,
      Object.freeze([source.sessionKey, source.handId, source.handRevision, source.bettingRevision, source.ruleRevision,
        source.seatMapVersion, source.handoffId, source.cursor.sessionKey, source.cursor.seq]),
      Object.freeze(plan.contributions.map(({ playerId, handContribution_u }) => Object.freeze([playerId, handContribution_u]))),
      Object.freeze(plan.refunds.map(({ playerId, amount_u, fromThreshold_u, throughThreshold_u }) =>
        Object.freeze([playerId, amount_u, fromThreshold_u, throughThreshold_u]))),
      Object.freeze(plan.pots.map(({ potIndex, amount_u, eligiblePlayerIds, winnerIds, payouts }) => Object.freeze([
        potIndex, amount_u, Object.freeze([...eligiblePlayerIds]), Object.freeze([...winnerIds]),
        Object.freeze(payouts.map(({ playerId, amount_u: payout }) => Object.freeze([playerId, payout]))),
      ]))),
      Object.freeze([totals.totalContributions_u, totals.totalRefunds_u, totals.totalPots_u, totals.totalPayouts_u]),
      Object.freeze([true, true, true, true]),
    ] as unknown as NormalizedSettlementPayload);
    const normalizedRequest = Object.freeze({ payload: normalizedPayload, canonical: JSON.stringify(normalizedPayload) });
    return { ok: true, value: Object.freeze({ identity, key, plan, normalizedRequest,
      openingReceipt: history.openingReceipt, actionReceipts: history.actionReceipts,
      entriesBefore: history.entries, transactionsBefore: history.transactions, idempotencyBefore: history.idempotency,
      accountsBefore: root.accounts, escrowBefore: escrow,
    }) };
  } catch {
    return fail('INVALID_REQUEST');
  }
}

export function buildTerminalFundingEvidence(input: {
  readonly identity: SettleHandIdentity;
  readonly plan: TerminalFundingPlan;
  readonly normalizedRequest: NormalizedFundingRequest & { readonly payload: NormalizedSettlementPayload };
  readonly transaction: FundingTransaction;
  readonly receipt: SettlementFundingReceipt;
  readonly accountsBefore: readonly PlayerAccount[];
  readonly escrowBefore: HandEscrow & { readonly status: 'OPEN' };
  readonly entriesBefore: readonly LedgerEntry[];
  readonly transactionsBefore: readonly FundingTransaction[];
  readonly idempotencyBefore: readonly FundingIdempotencyRecord[];
  readonly actionReceipts: readonly ActionFundingReceipt[];
  readonly openingReceipt: OpeningFundingReceipt;
  readonly settlementEntries: readonly LedgerEntry[];
  readonly outboxItem: HandSettledOutboxItem;
}): TerminalFundingEvidence {
  return Object.freeze({
    schemaVersion: 1,
    identity: input.identity,
    plan: input.plan,
    openingReceipt: input.openingReceipt,
    actionReceipts: input.actionReceipts,
    entries: Object.freeze([...input.entriesBefore, ...input.settlementEntries]),
    transactions: Object.freeze([...input.transactionsBefore, input.transaction]),
    idempotency: Object.freeze([...input.idempotencyBefore, Object.freeze({
      key: input.transaction.key, transactionId: input.transaction.transactionId,
      identity: input.identity, normalizedRequest: input.normalizedRequest,
    })]),
    accountsBefore: input.accountsBefore,
    escrowBefore: input.escrowBefore,
    settlementReceipt: input.receipt,
    outboxItem: input.outboxItem,
  });
}

export function makeHandSettledOutbox(input: {
  readonly identity: SettleHandIdentity;
  readonly plan: TerminalFundingPlan;
  readonly transactionId: string;
  readonly committedLedgerVersion: number;
  readonly committedRootRevision: number;
  readonly finalAccounts: readonly PlayerAccount[];
}): HandSettledOutboxItem {
  const eventId = handSettledEventId(input.identity);
  const event: HandSettledEvent = Object.freeze({ schemaVersion: 1, ...input.identity, type: 'HandSettled', eventId,
    planId: input.plan.planId, source: input.plan.source,
    fundingTransactionId: input.transactionId, committedLedgerVersion: input.committedLedgerVersion,
    committedRootRevision: input.committedRootRevision, finalAccounts: input.finalAccounts });
  return Object.freeze({ ...input.identity, eventId, fundingTransactionId: input.transactionId,
    normalizedEvent: JSON.stringify(event), event });
}
