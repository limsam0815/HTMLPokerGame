import { authorizesTerminalFundingWrite } from '../domain/funding/SettlementExecutor';
import { handSettledEventId, type TerminalFundingEvidence } from '../domain/funding/FundingTypes';
import {
  authorizesPublicationWrite, type FundingPublicationDiscovery, type FundingPublicationRecord,
  type FundingPublicationResult, type VerifiedPublicationSource,
} from './hand-settled-publication';

export const FUNDING_DATABASE_NAME = 'project01-s2-06d-finance';
export const FUNDING_DATABASE_VERSION = 1;

const STORE_META = 'meta';
const STORE_TRANSACTIONS = 'fundingTransactions';
const STORE_EVIDENCE = 'settlementEvidence';
const STORE_OUTBOX = 'settlementOutbox';
const STORE_PUBLICATIONS = 'handSettledPublications';
const META_KEY = 'database';
const FINANCE_STORES = [STORE_META, STORE_TRANSACTIONS, STORE_EVIDENCE, STORE_OUTBOX];

export interface FundingDatabaseMeta {
  readonly key: typeof META_KEY;
  readonly databaseInstanceId: string;
  readonly schemaVersion: number;
  readonly nextPublicationOrdinal: number;
}

export interface FundingTransactionRecord {
  readonly transactionId: string;
  readonly idempotencyKey: string;
  readonly challengeId: string;
  readonly sessionKey?: string;
  readonly handId?: string;
  readonly kind: string;
  readonly normalizedPayload: unknown;
  readonly transaction: unknown;
  readonly entries: readonly unknown[];
  readonly zeroAmountRecord?: unknown;
  readonly buyIns?: readonly unknown[];
}

export interface FundingSettlementProbe {
  readonly challengeId: string;
  readonly sessionKey: string;
  readonly handId: string;
  readonly planId: string;
  readonly handKey: string;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly databaseInstanceId: string;
  readonly transactions: readonly FundingTransactionRecord[];
  readonly settlementTransaction: FundingTransactionRecord;
  readonly evidence: { readonly fundingTransactionId: string; readonly handKey: string; readonly evidence: unknown };
  readonly outbox: {
    readonly eventId: string;
    readonly fundingTransactionId: string;
    readonly challengeId: string;
    readonly sessionKey: string;
    readonly handId: string;
    readonly planId: string;
    readonly normalizedEvent: string;
    readonly event: unknown;
  };
}

type StoredSettlementEvidence = Omit<FundingSettlementProbe['evidence'], 'evidence'> & {
  readonly evidence: TerminalFundingEvidence;
};

type StoredPublication = Omit<FundingPublicationRecord, 'normalizedEvent'> & { readonly normalizedEvent?: string };

export function createFundingSettlementProbe(databaseInstanceId: string, evidence: TerminalFundingEvidence): FundingSettlementProbe {
  const { identity: { challengeId, sessionKey, handId }, settlementReceipt, outboxItem } = evidence;
  const { planId, transactionId } = settlementReceipt;
  const handKey = JSON.stringify([challengeId, sessionKey, handId]);
  const rows = evidence.transactions.map((transaction): FundingTransactionRecord => {
    const { receipt } = transaction;
    return {
      challengeId, ...('sessionKey' in receipt.identity || receipt.identity.type === 'OPEN_HAND' ? { sessionKey, handId } : {}),
      transactionId: transaction.transactionId, idempotencyKey: transaction.key, kind: receipt.identity.type,
      normalizedPayload: receipt.normalizedRequest, transaction,
      entries: evidence.entries.filter((entry) => entry.transactionId === transaction.transactionId),
      ...(receipt.zeroAmountRecord && { zeroAmountRecord: receipt.zeroAmountRecord }),
      ...(receipt.identity.type === 'OPEN_HAND' && { buyIns: evidence.openingReceipt.buyIns }),
    };
  });
  const settlementTransaction = rows.at(-1);
  if (!settlementTransaction || settlementTransaction.transactionId !== transactionId) {
    throw new Error('Incomplete settlement transaction.');
  }
  return { databaseInstanceId, challengeId, sessionKey, handId, planId, handKey,
    eventId: outboxItem.eventId, idempotencyKey: settlementTransaction.idempotencyKey,
    settlementTransaction, transactions: rows.slice(0, -1),
    evidence: { fundingTransactionId: transactionId, handKey, evidence },
    outbox: { ...outboxItem, planId },
  };
}

export type SettlementVerificationResult =
  | { readonly status: 'COMMITTED'; readonly databaseInstanceId: string }
  | { readonly status: 'NOT_COMMITTED' }
  | { readonly status: 'UNKNOWN' }
  | { readonly status: 'UNAVAILABLE' };

export type SettlementCommitResult = SettlementVerificationResult;

export class FundingDatabaseError extends Error {
  constructor(readonly code: 'UNAVAILABLE' | 'BLOCKED' | 'IDENTITY_MISMATCH' | 'CORRUPT' | 'VERSION_MISMATCH') {
    super(code);
    this.name = 'FundingDatabaseError';
  }
}

export interface FundingDatabaseReader {
  readonly databaseInstanceId: string;
  verifyDatabaseIdentity(): Promise<boolean>;
  verifySettlement(probe: FundingSettlementProbe): Promise<SettlementVerificationResult>;
  readPublication(source: VerifiedPublicationSource): Promise<FundingPublicationResult>;
  discoverPublications(): Promise<FundingPublicationDiscovery>;
  close(): void;
}

export interface FundingPublicationDatabase extends FundingDatabaseReader {
  commitPublication(source: VerifiedPublicationSource, validate: () => boolean): Promise<FundingPublicationResult>;
  drain(): Promise<void>;
}

export interface FundingDatabase extends FundingPublicationDatabase {
  canStartChallenge(challengeId: string): Promise<boolean>;
  commitSettlement(evidence: TerminalFundingEvidence, isCurrent: () => boolean): Promise<SettlementCommitResult>;
}

export interface OpenFundingDatabaseOptions {
  readonly onUnavailable?: () => void;
}

type CreateDatabaseOptions = OpenFundingDatabaseOptions & { readonly purpose: 'CREATE' };
type RecoverDatabaseOptions = OpenFundingDatabaseOptions & {
  readonly purpose: 'RECOVER'; readonly expectedDatabaseInstanceId: string;
};
type DiscoverDatabaseOptions = OpenFundingDatabaseOptions & {
  readonly purpose: 'DISCOVER'; readonly expectedDatabaseInstanceId?: string;
};

function requireId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function createDatabaseInstanceId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Persisted funding data contains a non-finite number.');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) {
      throw new TypeError('Persisted funding data contains an invalid array.');
    }
    return `[${value.map(canonical).join(',')}]`;
  }
  if (typeof value !== 'object') throw new TypeError('Persisted funding data is not structured-clone JSON data.');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('Persisted funding data contains a non-plain object.');
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function exact(left: unknown, right: unknown): boolean {
  try {
    return canonical(left) === canonical(right);
  } catch {
    return false;
  }
}

function installSchema(db: IDBDatabase, instanceId: string): void {
  const meta = db.createObjectStore(STORE_META, { keyPath: 'key' });
  const transactions = db.createObjectStore(STORE_TRANSACTIONS, { keyPath: 'transactionId' });
  transactions.createIndex('idempotencyKey', 'idempotencyKey', { unique: true });
  const evidence = db.createObjectStore(STORE_EVIDENCE, { keyPath: 'fundingTransactionId' });
  evidence.createIndex('handKey', 'handKey', { unique: true });
  const outbox = db.createObjectStore(STORE_OUTBOX, { keyPath: 'eventId' });
  outbox.createIndex('fundingTransactionId', 'fundingTransactionId', { unique: true });
  const publications = db.createObjectStore(STORE_PUBLICATIONS, { keyPath: 'eventId' });
  publications.createIndex('fundingTransactionId', 'fundingTransactionId', { unique: true });
  publications.createIndex('authorityReference', 'authorityReference', { unique: true });
  publications.createIndex('publicationOrdinal', 'publicationOrdinal', { unique: true });
  meta.add({ key: META_KEY, databaseInstanceId: instanceId, schemaVersion: FUNDING_DATABASE_VERSION,
    nextPublicationOrdinal: 1 } satisfies FundingDatabaseMeta);
}

function validSchema(transaction: IDBTransaction): boolean {
  const schema = [
    { name: STORE_META, key: 'key', indexes: [] },
    { name: STORE_TRANSACTIONS, key: 'transactionId', indexes: ['idempotencyKey'] },
    { name: STORE_EVIDENCE, key: 'fundingTransactionId', indexes: ['handKey'] },
    { name: STORE_OUTBOX, key: 'eventId', indexes: ['fundingTransactionId'] },
    { name: STORE_PUBLICATIONS, key: 'eventId', indexes: ['fundingTransactionId', 'authorityReference', 'publicationOrdinal'] },
  ];
  return schema.every(({ name, key, indexes }) => {
    const store = transaction.objectStore(name);
    return store.keyPath === key && !store.autoIncrement && indexes.every((field) => {
      if (!store.indexNames.contains(field)) return false;
      const index = store.index(field);
      return index.keyPath === field && index.unique && !index.multiEntry;
    });
  });
}

function validMeta(value: FundingDatabaseMeta | undefined): value is FundingDatabaseMeta {
  return !!value && value.key === META_KEY && value.schemaVersion === FUNDING_DATABASE_VERSION &&
    requireId(value.databaseInstanceId) && Number.isSafeInteger(value.nextPublicationOrdinal) &&
    value.nextPublicationOrdinal >= 1;
}

function exactBatchIdentity(batch: FundingSettlementProbe, databaseInstanceId: string): boolean {
  const { challengeId, sessionKey, handId, settlementTransaction: settled, evidence, outbox } = batch;
  if (![challengeId, sessionKey, handId, batch.planId, batch.idempotencyKey, batch.eventId]
      .every(requireId) || batch.databaseInstanceId !== databaseInstanceId || !requireId(settled.transactionId) ||
      batch.handKey !== JSON.stringify([challengeId, sessionKey, handId]) ||
      settled.challengeId !== challengeId || settled.sessionKey !== sessionKey || settled.handId !== handId ||
      settled.kind !== 'SETTLE_HAND' || settled.idempotencyKey !== batch.idempotencyKey ||
      evidence.fundingTransactionId !== settled.transactionId || evidence.handKey !== batch.handKey ||
      outbox.eventId !== batch.eventId || outbox.fundingTransactionId !== settled.transactionId ||
      outbox.challengeId !== challengeId || outbox.sessionKey !== sessionKey || outbox.handId !== handId ||
      outbox.planId !== batch.planId) return false;
  const ids = new Set([settled.transactionId]);
  const keys = new Set([batch.idempotencyKey]);
  for (const row of batch.transactions) {
    if (!requireId(row.transactionId) || !requireId(row.idempotencyKey) || row.challengeId !== challengeId ||
        (row.sessionKey !== undefined && row.sessionKey !== sessionKey) ||
        (row.handId !== undefined && row.handId !== handId) || ids.has(row.transactionId) ||
        keys.has(row.idempotencyKey)) return false;
    ids.add(row.transactionId);
    keys.add(row.idempotencyKey);
  }
  return true;
}

function validOriginalTransaction(
  row: FundingTransactionRecord, evidence: TerminalFundingEvidence, entryIds: readonly string[], index: number,
): boolean {
  const { identity, normalizedRequest, transactionId, escrow } = evidence.transactions[index].receipt;
  const { challengeId, sessionKey, handId } = evidence.identity;
  const keyParts = [identity.type, challengeId];
  switch (identity.type) {
    case 'INITIALIZE':
      if (index !== 0 || escrow !== undefined) return false;
      break;
    case 'OPEN_HAND':
      if (index !== 1 || !requireId(identity.openingKey) || identity.handId !== handId ||
          escrow?.challengeId !== challengeId || escrow.sessionKey !== sessionKey || escrow.handId !== handId ||
          escrow.openingKey !== identity.openingKey || escrow.status !== 'OPEN') return false;
      keyParts.push(identity.openingKey, handId);
      break;
    case 'ACTION':
      if (identity.sessionKey !== sessionKey || identity.handId !== handId || !requireId(identity.actionId)) return false;
      keyParts.push(sessionKey, handId, identity.actionId);
      break;
    case 'SETTLE_HAND':
      if (identity.sessionKey !== sessionKey || identity.handId !== handId) return false;
      keyParts.push(sessionKey, handId);
      break;
    default: return false;
  }
  const key = JSON.stringify(keyParts);
  return identity.challengeId === challengeId && transactionId === row.transactionId && row.idempotencyKey === key &&
    transactionId === JSON.stringify(['s2-06d-transaction-v1', key]) &&
    normalizedRequest.canonical === JSON.stringify(normalizedRequest.payload) &&
    normalizedRequest.payload[0] === 's2-06d-funding-v1' && normalizedRequest.payload[1] === identity.type &&
    normalizedRequest.payload[2] === key && normalizedRequest.payload[3] === challengeId &&
    exact(entryIds, evidence.transactions[index].receipt.entryIds) &&
    row.entries.every((entry) => (entry as { challengeId: string }).challengeId === challengeId) &&
    exact(evidence.idempotency[index], { key, transactionId, identity, normalizedRequest });
}

function validArchivedHand(evidence: TerminalFundingEvidence): boolean {
  const { transactions, openingReceipt, actionReceipts, identity, accountsBefore, escrowBefore, plan } = evidence;
  const { challengeId, sessionKey, handId } = identity;
  const { openingReceipt: openingOwner, buyIns, ...opening } = openingReceipt;
  if (transactions[0]?.receipt.identity.type !== 'INITIALIZE' || transactions[1]?.receipt.identity.type !== 'OPEN_HAND' ||
      transactions.length !== actionReceipts.length + 3 || !exact(opening, transactions[1].receipt) ||
      !requireId(openingOwner?.commandId) || !Array.isArray(buyIns) || !Array.isArray(accountsBefore) ||
      escrowBefore.status !== 'OPEN' || escrowBefore.challengeId !== challengeId ||
      escrowBefore.sessionKey !== sessionKey || escrowBefore.handId !== handId ||
      plan.schemaVersion !== 1 || plan.source.challengeId !== challengeId ||
      plan.source.sessionKey !== sessionKey || plan.source.handId !== handId) return false;
  return actionReceipts.every(({ ownerReceipt, ...action }, index) =>
    action.identity.type === 'ACTION' && ownerReceipt?.commandId === action.identity.actionId &&
    ownerReceipt.version.sessionKey === sessionKey && ownerReceipt.version.handId === handId &&
    exact(action, transactions[index + 2].receipt));
}

function authorityReference(databaseInstanceId: string, fundingTransactionId: string, eventId: string): string {
  return JSON.stringify(['s2-06d-hand-settled-authority-v1', databaseInstanceId, fundingTransactionId, eventId]);
}

function validArchive(
  meta: FundingDatabaseMeta,
  transactions: readonly FundingTransactionRecord[],
  evidenceRows: readonly StoredSettlementEvidence[],
  outboxRows: readonly FundingSettlementProbe['outbox'][],
  publications: readonly StoredPublication[],
): boolean {
  if (publications.length !== meta.nextPublicationOrdinal - 1) return false;
  const publicationOrdinals = new Set<number>();
  for (const { publicationOrdinal } of publications) {
    // Unique ordinals in this range cover every sequence number, regardless of event ID order.
    if (!Number.isSafeInteger(publicationOrdinal) || publicationOrdinal < 1 ||
        publicationOrdinal >= meta.nextPublicationOrdinal || publicationOrdinals.has(publicationOrdinal)) return false;
    publicationOrdinals.add(publicationOrdinal);
  }

  const transactionsById = new Map(transactions.map((row) => [row.transactionId, row]));
  const outboxById = new Map(outboxRows.map((row) => [row.eventId, row]));
  const verifiedTransactions = new Set<string>();
  const verifiedEvents = new Map<string, TerminalFundingEvidence['outboxItem']['event']>();
  for (const stored of evidenceRows) {
    const { evidence } = stored;
    if (evidence.schemaVersion !== 1 || evidence.identity.type !== 'SETTLE_HAND' ||
        !validArchivedHand(evidence)) return false;
    const probe = createFundingSettlementProbe(meta.databaseInstanceId, evidence);
    const { settlementReceipt: receipt, outboxItem: outbox } = evidence;
    const event = outbox.event;
    if (!exactBatchIdentity(probe, meta.databaseInstanceId) || !exact(probe.evidence, stored) ||
        !exact(probe.outbox, outboxById.get(probe.eventId)) || verifiedEvents.has(probe.eventId) ||
        !exact(receipt, evidence.transactions.at(-1)?.receipt) || !exact(receipt.identity, evidence.identity) ||
        !exact(receipt.source, evidence.plan.source) || receipt.planId !== evidence.plan.planId ||
        receipt.handSettledEventId !== handSettledEventId(evidence.identity) || probe.eventId !== receipt.handSettledEventId ||
        outbox.normalizedEvent !== JSON.stringify(event) || event.schemaVersion !== 1 || event.type !== 'HandSettled' ||
        event.eventId !== probe.eventId || event.fundingTransactionId !== receipt.transactionId ||
        event.challengeId !== probe.challengeId || event.sessionKey !== probe.sessionKey || event.handId !== probe.handId ||
        event.planId !== receipt.planId || !exact(event.source, receipt.source) || !exact(event.finalAccounts, receipt.accounts) ||
        receipt.escrow.status !== 'SETTLED' || receipt.escrow.held_u !== 0 ||
        event.committedLedgerVersion !== receipt.committedLedgerVersion || event.committedRootRevision !== receipt.committedRootRevision ||
        evidence.transactions.length !== evidence.idempotency.length) return false;

    const originalTransactions = [...probe.transactions, probe.settlementTransaction];
    const entryIds = originalTransactions.map((row) => row.entries.map((entry) => (entry as { entryId: string }).entryId));
    if (!exact(entryIds.flat(), evidence.entries.map(({ entryId }) => entryId)) ||
        !originalTransactions.every((row, index) => validOriginalTransaction(row, evidence, entryIds[index], index) &&
        exact(row, transactionsById.get(row.transactionId)))) return false;
    for (const row of originalTransactions) verifiedTransactions.add(row.transactionId);
    verifiedEvents.set(event.eventId, event);
  }

  if (verifiedTransactions.size !== transactions.length || verifiedEvents.size !== outboxRows.length) return false;
  return publications.every((row) => {
    const event = verifiedEvents.get(row.eventId);
    return !!event && exact(row.event, event) && row.databaseInstanceId === meta.databaseInstanceId &&
      row.fundingTransactionId === event.fundingTransactionId && row.challengeId === event.challengeId &&
      row.sessionKey === event.sessionKey && row.handId === event.handId && row.planId === event.planId &&
      row.committedLedgerVersion === event.committedLedgerVersion && row.committedRootRevision === event.committedRootRevision &&
      row.authorityReference === authorityReference(meta.databaseInstanceId, event.fundingTransactionId, event.eventId);
  });
}

function freezeOriginal<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const field of Object.values(value)) freezeOriginal(field);
    Object.freeze(value);
  }
  return value;
}

function readArchive(transaction: IDBTransaction) {
  const fundingTransactions = transaction.objectStore(STORE_TRANSACTIONS);
  const settlementEvidence = transaction.objectStore(STORE_EVIDENCE);
  const settlementOutbox = transaction.objectStore(STORE_OUTBOX);
  const publicationLog = transaction.objectStore(STORE_PUBLICATIONS);
  const meta = transaction.objectStore(STORE_META).get(META_KEY) as IDBRequest<FundingDatabaseMeta | undefined>;
  const transactions = fundingTransactions.getAll() as IDBRequest<FundingTransactionRecord[]>;
  const evidence = settlementEvidence.getAll() as IDBRequest<StoredSettlementEvidence[]>;
  const outbox = settlementOutbox.getAll() as IDBRequest<FundingSettlementProbe['outbox'][]>;
  const publications = publicationLog.getAll() as IDBRequest<StoredPublication[]>;
  return { meta, transactions, evidence, outbox, publications, fundingTransactions, settlementEvidence,
    settlementOutbox, publicationLog };
}

function checkIndexKeys<T>(
  keys: IDBValidKey[], rows: T[], indexKey: (row: T) => IDBValidKey, primaryKey: (row: T) => string,
): boolean {
  // A unique index returns its primary keys in index-key order.
  const expected = [...rows].sort((left, right) => indexedDB.cmp(indexKey(left), indexKey(right)));
  return keys.length === rows.length && expected.every((row, offset) => keys[offset] === primaryKey(row));
}

function readPublicationArchive(transaction: IDBTransaction, databaseInstanceId: string) {
  const { meta, transactions, evidence, outbox, publications, fundingTransactions, settlementEvidence,
    settlementOutbox, publicationLog } = readArchive(transaction);
  const transactionKeys = fundingTransactions.index('idempotencyKey').getAllKeys();
  const handKeys = settlementEvidence.index('handKey').getAllKeys();
  const outboxKeys = settlementOutbox.index('fundingTransactionId').getAllKeys();
  const publicationFundingKeys = publicationLog.index('fundingTransactionId').getAllKeys();
  const publicationReferenceKeys = publicationLog.index('authorityReference').getAllKeys();
  const publicationOrdinalKeys = publicationLog.index('publicationOrdinal').getAllKeys();

  function verifiedArchive() {
    const current = meta.result;
    if (!validMeta(current) || current.databaseInstanceId !== databaseInstanceId) {
      return { status: 'UNAVAILABLE' as const };
    }
    const publicationRows = publications.result;
    const outboxRows = outbox.result;
    const originalEventBodies = new Map(outboxRows.map(({ eventId, normalizedEvent }) => [eventId, normalizedEvent]));
    if (!validArchive(current, transactions.result, evidence.result, outboxRows, publicationRows) ||
        !checkIndexKeys(transactionKeys.result, transactions.result, (row) => row.idempotencyKey, (row) => row.transactionId) ||
        !checkIndexKeys(handKeys.result, evidence.result, (row) => row.handKey, (row) => row.fundingTransactionId) ||
        !checkIndexKeys(outboxKeys.result, outbox.result, (row) => row.fundingTransactionId, (row) => row.eventId) ||
        !checkIndexKeys(publicationFundingKeys.result, publicationRows, (row) => row.fundingTransactionId, (row) => row.eventId) ||
        !checkIndexKeys(publicationReferenceKeys.result, publicationRows, (row) => row.authorityReference, (row) => row.eventId) ||
        !checkIndexKeys(publicationOrdinalKeys.result, publicationRows, (row) => row.publicationOrdinal, (row) => row.eventId) ||
        !publicationRows.every((row): row is FundingPublicationRecord => completePublication(row, originalEventBodies))) {
      return { status: 'UNKNOWN' as const };
    }
    return { status: 'AVAILABLE' as const, meta: current, evidence: evidence.result, publications: publicationRows };
  }
  return { verifiedArchive, last: publicationOrdinalKeys };
}

type PublicationArchive = ReturnType<ReturnType<typeof readPublicationArchive>['verifiedArchive']>;

function publicationInArchive(archive: PublicationArchive, source: VerifiedPublicationSource):
  | { readonly status: 'COMMITTED_UNPUBLISHED'; readonly original: TerminalFundingEvidence }
  | Extract<FundingPublicationResult, { readonly status: 'PUBLISHED' }>
  | { readonly status: 'UNKNOWN' | 'UNAVAILABLE' } {
  if (archive.status !== 'AVAILABLE') return archive;
  if (archive.meta.databaseInstanceId !== source.databaseInstanceId) return { status: 'UNAVAILABLE' };
  const receipt = source.evidence.settlementReceipt;
  const original = archive.evidence.find(({ fundingTransactionId }) => fundingTransactionId === receipt.transactionId);
  if (!original || !exact(original.evidence, source.evidence)) return { status: 'UNKNOWN' };
  const publication = archive.publications.find(({ eventId }) => eventId === receipt.handSettledEventId);
  return publication
    ? { status: 'PUBLISHED', publication: freezeOriginal(publication) }
    : { status: 'COMMITTED_UNPUBLISHED', original: original.evidence };
}

function completePublication(
  publication: StoredPublication, originalEventBodies: ReadonlyMap<string, string>,
): publication is FundingPublicationRecord {
  return typeof publication.normalizedEvent === 'string' &&
    publication.normalizedEvent === originalEventBodies.get(publication.eventId) &&
    publication.normalizedEvent === JSON.stringify(publication.event);
}

function readBatch(transaction: IDBTransaction, batch: FundingSettlementProbe) {
  const meta = transaction.objectStore(STORE_META).get(META_KEY) as IDBRequest<FundingDatabaseMeta | undefined>;
  const transactions = transaction.objectStore(STORE_TRANSACTIONS);
  const byIdempotencyKey = transactions.index('idempotencyKey');
  const evidence = transaction.objectStore(STORE_EVIDENCE);
  const outbox = transaction.objectStore(STORE_OUTBOX);
  const transactionId = batch.settlementTransaction.transactionId;
  const history = batch.transactions.map((record) => ({
    record,
    primary: transactions.get(record.transactionId),
    indexed: byIdempotencyKey.get(record.idempotencyKey),
  }));
  const terminal = [
    { record: batch.settlementTransaction, primary: transactions.get(transactionId),
      indexed: byIdempotencyKey.get(batch.idempotencyKey) },
    { record: batch.evidence, primary: evidence.get(transactionId), indexed: evidence.index('handKey').get(batch.handKey) },
    { record: batch.outbox, primary: outbox.get(batch.eventId), indexed: outbox.index('fundingTransactionId').get(transactionId) },
  ];
  return { meta, history, terminal, last: terminal[terminal.length - 1].indexed };
}

function rowState({ record, primary, indexed }: { record: unknown; primary: IDBRequest; indexed: IDBRequest }) {
  if (primary.result === undefined && indexed.result === undefined) return 'ABSENT';
  return exact(record, primary.result) && exact(record, indexed.result) ? 'EXACT' : 'MISMATCH';
}

function readSharedInitialization(
  transaction: IDBTransaction,
  batch: FundingSettlementProbe,
  initialization: FundingTransactionRecord,
  finish: (matches: boolean) => void,
): void {
  const prefix = `${JSON.stringify([batch.challengeId]).slice(0, -1)},`;
  const cursorRequest = transaction.objectStore(STORE_EVIDENCE).index('handKey')
    .openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) {
      finish(false);
      return;
    }
    const row = cursor.value as FundingSettlementProbe['evidence'];
    const original = row.evidence as { readonly transactions?: readonly unknown[]; readonly outboxItem?: unknown } | undefined;
    if (row.handKey === batch.handKey || !Array.isArray(original?.transactions) ||
        !original.transactions.some((record) => exact(record, initialization.transaction))) {
      cursor.continue();
      return;
    }
    const transactionId = row.fundingTransactionId;
    const settlement = transaction.objectStore(STORE_TRANSACTIONS).get(transactionId);
    const outbox = transaction.objectStore(STORE_OUTBOX).index('fundingTransactionId').get(transactionId);
    outbox.onsuccess = () => {
      const settled = settlement.result as FundingTransactionRecord | undefined;
      const event = outbox.result as FundingSettlementProbe['outbox'] | undefined;
      if (settled?.kind === 'SETTLE_HAND' && settled.challengeId === initialization.challengeId &&
          JSON.stringify([settled.challengeId, settled.sessionKey, settled.handId]) === row.handKey &&
          event?.fundingTransactionId === transactionId && event.challengeId === settled.challengeId &&
          event.sessionKey === settled.sessionKey && event.handId === settled.handId &&
          original.transactions?.some((record) => exact(record, settled.transaction))) {
        const { planId: _planId, ...outboxItem } = event;
        if (exact(original.outboxItem, outboxItem)) {
          finish(true);
          return;
        }
      }
      cursor.continue();
    };
  };
}

function strictWrite(db: IDBDatabase, stores: string[]): IDBTransaction {
  try {
    return db.transaction(stores, 'readwrite', { durability: 'strict' });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return db.transaction(stores, 'readwrite');
  }
}

export function openFundingDatabase(options: CreateDatabaseOptions): Promise<FundingDatabase>;
export function openFundingDatabase(options: RecoverDatabaseOptions): Promise<FundingDatabaseReader>;
export function openFundingDatabase(options: DiscoverDatabaseOptions): Promise<FundingPublicationDatabase>;
export async function openFundingDatabase(
  options: CreateDatabaseOptions | RecoverDatabaseOptions | DiscoverDatabaseOptions,
): Promise<FundingDatabaseReader> {
  if (!globalThis.indexedDB) throw new FundingDatabaseError('UNAVAILABLE');
  const expectedId = options.purpose === 'CREATE' ? undefined : options.expectedDatabaseInstanceId;
  if ((options.purpose === 'RECOVER' || expectedId !== undefined) && !requireId(expectedId)) {
    throw new FundingDatabaseError('IDENTITY_MISMATCH');
  }
  let createdId: string | undefined;
  let request: IDBOpenDBRequest;
  try {
    request = indexedDB.open(FUNDING_DATABASE_NAME, FUNDING_DATABASE_VERSION);
  } catch {
    throw new FundingDatabaseError('UNAVAILABLE');
  }

  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request.onupgradeneeded = (event) => {
      const transaction = request.transaction;
      if (!transaction) {
        fail(new FundingDatabaseError('CORRUPT'));
        return;
      }
      if (settled || options.purpose !== 'CREATE' || event.oldVersion !== 0) {
        fail(new FundingDatabaseError('UNAVAILABLE'));
        transaction.abort();
        return;
      }
      try {
        createdId = createDatabaseInstanceId();
        installSchema(request.result, createdId);
      } catch (error) {
        fail(error);
        transaction.abort();
      }
    };
    request.onblocked = () => fail(new FundingDatabaseError('BLOCKED'));
    request.onerror = () => fail(new FundingDatabaseError(request.error?.name === 'VersionError' ? 'VERSION_MISMATCH' : 'UNAVAILABLE'));
    request.onsuccess = () => {
      const opened = request.result;
      if (settled) {
        opened.close();
        return;
      }
      settled = true;
      resolve(opened);
    };
  }).catch((error: unknown) => {
    if (error instanceof FundingDatabaseError) throw error;
    throw new FundingDatabaseError('UNAVAILABLE');
  });

  const stores = [...FINANCE_STORES, STORE_PUBLICATIONS];
  if (db.version !== FUNDING_DATABASE_VERSION || !stores.every((name) => db.objectStoreNames.contains(name))) {
    db.close();
    throw new FundingDatabaseError('VERSION_MISMATCH');
  }

  let closed = false;
  function invalidate(): void {
    if (closed) return;
    closed = true;
    options.onUnavailable?.();
  }
  db.onversionchange = () => {
    db.close();
    invalidate();
  };
  db.onclose = invalidate;

  function readDatabaseMeta(checkSchema = false): Promise<FundingDatabaseMeta | undefined> {
    if (closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      try {
        const transaction = db.transaction(checkSchema ? stores : STORE_META, 'readonly');
        transaction.onabort = () => resolve(undefined);
        const get = transaction.objectStore(STORE_META).get(META_KEY) as IDBRequest<FundingDatabaseMeta | undefined>;
        transaction.oncomplete = () => resolve(get.result);
        if (checkSchema && !validSchema(transaction)) {
          transaction.abort();
        }
      } catch {
        resolve(undefined);
      }
    });
  }

  const meta = await readDatabaseMeta(true);
  if (closed || !validMeta(meta) || (expectedId ?? createdId ?? meta.databaseInstanceId) !== meta.databaseInstanceId) {
    db.close();
    throw new FundingDatabaseError(closed ? 'UNAVAILABLE' : expectedId ? 'IDENTITY_MISMATCH' : 'CORRUPT');
  }
  const databaseInstanceId = meta.databaseInstanceId;
  const activeWrites = new Set<Promise<void>>();
  const originalAttempts = new Map<string, string>();

  async function verifyDatabaseIdentity(): Promise<boolean> {
    const current = await readDatabaseMeta();
    return !closed && validMeta(current) && current.databaseInstanceId === databaseInstanceId;
  }

  function verifySettlement(probe: FundingSettlementProbe, endedWrite = false): Promise<SettlementVerificationResult> {
    return new Promise((resolve) => {
      try {
        if (closed || !exactBatchIdentity(probe, databaseInstanceId)) {
          resolve({ status: 'UNAVAILABLE' });
          return;
        }
        const previous = originalAttempts.get(probe.settlementTransaction.transactionId);
        const canConfirmAbsence = endedWrite || (previous !== undefined && previous === canonical(probe));
        // The overlapping readonly transaction starts after previously created writes finish.
        const transaction = db.transaction(FINANCE_STORES, 'readonly');
        transaction.onabort = () => resolve({ status: 'UNAVAILABLE' });
        const { meta: request, history, terminal } = readBatch(transaction, probe);
        transaction.oncomplete = () => {
          const current = request.result;
          if (!validMeta(current) || current.databaseInstanceId !== databaseInstanceId) {
            resolve({ status: 'UNAVAILABLE' });
            return;
          }
          const states = [...history, ...terminal].map(rowState);
          if (states.every((state) => state === 'EXACT')) {
            resolve({ status: 'COMMITTED', databaseInstanceId });
          } else if (canConfirmAbsence && states.every((state) => state === 'ABSENT')) {
            resolve({ status: 'NOT_COMMITTED' });
          } else {
            resolve({ status: 'UNKNOWN' });
          }
        };
      } catch {
        resolve({ status: 'UNAVAILABLE' });
      }
    });
  }

  function canStartChallenge(challengeId: string): Promise<boolean> {
    if (closed || !requireId(challengeId)) return Promise.resolve(false);
    return new Promise((resolve) => {
      try {
        // An overlapping snapshot sees the end of earlier archive and publication writes.
        const transaction = db.transaction(stores, 'readonly');
        transaction.onabort = () => resolve(false);
        const { meta: metaRequest, transactions, evidence, outbox, publications } = readArchive(transaction);
        transaction.oncomplete = () => {
          try {
            const current = metaRequest.result;
            resolve(!closed && validMeta(current) && current.databaseInstanceId === databaseInstanceId &&
              !evidence.result.some(({ evidence: row }) => row.identity.challengeId === challengeId) &&
              validArchive(current, transactions.result, evidence.result, outbox.result, publications.result));
          } catch {
            resolve(false);
          }
        };
      } catch {
        resolve(false);
      }
    });
  }

  function readPublicationState<T>(
    read: (archive: PublicationArchive) => T,
  ): Promise<T | { readonly status: 'UNKNOWN' | 'UNAVAILABLE' }> {
    return new Promise((resolve) => {
      try {
        if (closed) {
          resolve({ status: 'UNAVAILABLE' });
          return;
        }
        // This overlaps a previously queued publication on every store, even when its callback was lost.
        const transaction = db.transaction(stores, 'readonly');
        transaction.onabort = () => resolve({ status: 'UNAVAILABLE' });
        const { verifiedArchive } = readPublicationArchive(transaction, databaseInstanceId);
        transaction.oncomplete = () => {
          if (closed) {
            resolve({ status: 'UNAVAILABLE' });
            return;
          }
          try {
            resolve(read(verifiedArchive()));
          } catch {
            resolve({ status: 'UNKNOWN' });
          }
        };
      } catch {
        resolve({ status: 'UNAVAILABLE' });
      }
    });
  }

  function readPublication(source: VerifiedPublicationSource): Promise<FundingPublicationResult> {
    return readPublicationState((archive): FundingPublicationResult => {
      const result = publicationInArchive(archive, source);
      return result.status === 'COMMITTED_UNPUBLISHED' ? { status: result.status } : result;
    });
  }

  function discoverPublications(): Promise<FundingPublicationDiscovery> {
    return readPublicationState((archive): FundingPublicationDiscovery => {
      if (archive.status !== 'AVAILABLE') return archive;
      const sources = archive.evidence.map(({ evidence }) => freezeOriginal({ databaseInstanceId, evidence }));
      return { status: 'AVAILABLE', sources: Object.freeze(sources) };
    });
  }

  function commitPublication(
    source: VerifiedPublicationSource, validate: () => boolean,
  ): Promise<FundingPublicationResult> {
    return new Promise((resolve) => {
      let transaction: IDBTransaction;
      try {
        if (closed || !authorizesPublicationWrite(source, databaseInstanceId, validate)) {
          resolve({ status: 'UNAVAILABLE' });
          return;
        }
        // All writers overlap on meta and the log, so each allocation reads the prior committed counter.
        transaction = strictWrite(db, stores);
      } catch {
        resolve({ status: 'UNAVAILABLE' });
        return;
      }

      const finished = new Promise<void>((resolveEnd) => {
        transaction.addEventListener('complete', () => resolveEnd(), { once: true });
        transaction.addEventListener('abort', () => resolveEnd(), { once: true });
      });
      activeWrites.add(finished);
      void finished.then(() => activeWrites.delete(finished));

      let outcome: FundingPublicationResult = { status: 'UNKNOWN' };
      transaction.oncomplete = () => resolve(outcome);
      transaction.onabort = () => { void readPublication(source).then(resolve); };
      try {
        const { verifiedArchive, last } = readPublicationArchive(transaction, databaseInstanceId);
        last.onsuccess = () => {
          try {
            const archive = verifiedArchive();
            if (archive.status !== 'AVAILABLE') {
              outcome = archive;
              return;
            }
            const current = publicationInArchive(archive, source);
            if (current.status !== 'COMMITTED_UNPUBLISHED') {
              outcome = current;
              return;
            }
            const publicationOrdinal = archive.meta.nextPublicationOrdinal;
            const nextPublicationOrdinal = publicationOrdinal + 1;
            if (!Number.isSafeInteger(nextPublicationOrdinal)) return;
            if (closed || !authorizesPublicationWrite(source, databaseInstanceId, validate)) {
              outcome = { status: 'UNAVAILABLE' };
              return;
            }

            const { event, normalizedEvent } = current.original.outboxItem;
            const { eventId, fundingTransactionId, challengeId, sessionKey, handId, planId,
              committedLedgerVersion, committedRootRevision } = event;
            const publication = freezeOriginal({
              eventId, fundingTransactionId, challengeId, sessionKey, handId, planId, event, normalizedEvent,
              committedLedgerVersion, committedRootRevision, databaseInstanceId, publicationOrdinal,
              authorityReference: authorityReference(databaseInstanceId, fundingTransactionId, eventId),
            } satisfies FundingPublicationRecord);
            transaction.objectStore(STORE_PUBLICATIONS).add(publication);
            transaction.objectStore(STORE_META).put({ ...archive.meta, nextPublicationOrdinal });
            outcome = { status: 'PUBLISHED', publication };
          } catch {
            transaction.abort();
          }
        };
      } catch {
        transaction.abort();
      }
    });
  }

  function commitSettlement(evidence: TerminalFundingEvidence, isCurrent: () => boolean): Promise<SettlementCommitResult> {
    return new Promise((resolve) => {
      let probe: FundingSettlementProbe;
      let transaction: IDBTransaction;
      try {
        if (closed || !authorizesTerminalFundingWrite(evidence, databaseInstanceId, isCurrent)) {
          resolve({ status: 'UNAVAILABLE' });
          return;
        }
        probe = createFundingSettlementProbe(databaseInstanceId, evidence);
        if (!exactBatchIdentity(probe, databaseInstanceId)) {
          resolve({ status: 'UNAVAILABLE' });
          return;
        }
        const transactionId = probe.settlementTransaction.transactionId;
        const payload = canonical(probe);
        const original = originalAttempts.get(transactionId);
        if (original !== undefined && original !== payload) {
          resolve({ status: 'UNKNOWN' });
          return;
        }
        transaction = strictWrite(db, FINANCE_STORES);
        originalAttempts.set(transactionId, payload);
      } catch {
        resolve({ status: 'UNAVAILABLE' });
        return;
      }

      let writeQueued = false;
      const finished = new Promise<void>((finished) => {
        transaction.addEventListener('complete', () => finished(), { once: true });
        transaction.addEventListener('abort', () => finished(), { once: true });
      });
      activeWrites.add(finished);
      void finished.then(() => activeWrites.delete(finished));
      transaction.oncomplete = () => {
        if (writeQueued) resolve({ status: 'COMMITTED', databaseInstanceId });
        else void verifySettlement(probe, true).then(resolve);
      };
      transaction.onabort = () => { void verifySettlement(probe, true).then(resolve); };
      try {
        const { meta: request, history, terminal, last } = readBatch(transaction, probe);
        last.onsuccess = () => {
          try {
            const current = request.result;
            const histories = history.map(rowState);
            const end = terminal.map(rowState);
            if (!validMeta(current) || current.databaseInstanceId !== databaseInstanceId ||
                histories.includes('MISMATCH') || end.some((state) => state !== 'ABSENT')) {
              transaction.abort();
              return;
            }

            const write = (historyValid: boolean) => {
              try {
                if (!historyValid || !isCurrent()) {
                  transaction.abort();
                  return;
                }
                const transactions = transaction.objectStore(STORE_TRANSACTIONS);
                for (const [index, row] of history.entries()) {
                  if (histories[index] === 'ABSENT') transactions.add(row.record);
                }
                transactions.add(probe.settlementTransaction);
                transaction.objectStore(STORE_EVIDENCE).add(probe.evidence);
                transaction.objectStore(STORE_OUTBOX).add(probe.outbox);
                writeQueued = true;
              } catch {
                transaction.abort();
              }
            };
            const existing = history.filter((_, index) => histories[index] === 'EXACT');
            if (!existing.length) write(true);
            else if (existing.length === 1 && existing[0].record.kind === 'INITIALIZE' &&
                existing[0].record.sessionKey === undefined && existing[0].record.handId === undefined) {
              readSharedInitialization(transaction, probe, existing[0].record, write);
            } else write(false);
          } catch {
            transaction.abort();
          }
        };
      } catch {
        transaction.abort();
      }
    });
  }

  const reader: FundingDatabaseReader = {
    databaseInstanceId,
    verifyDatabaseIdentity,
    verifySettlement: (probe) => verifySettlement(probe),
    readPublication,
    discoverPublications,
    close() {
      closed = true;
      db.close();
    },
  };
  if (options.purpose === 'RECOVER') return Object.freeze(reader);
  const publisher = Object.freeze({
    ...reader, commitPublication,
    async drain() { await Promise.all(activeWrites); },
  });
  if (options.purpose === 'DISCOVER') return publisher;
  return Object.freeze({ ...publisher, canStartChallenge, commitSettlement });
}
