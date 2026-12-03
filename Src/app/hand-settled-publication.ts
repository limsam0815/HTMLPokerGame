import type { HandFundingIdentity, HandSettledEvent, TerminalFundingEvidence } from '../domain/funding/FundingTypes';

export interface VerifiedPublicationSource {
  readonly databaseInstanceId: string;
  readonly evidence: TerminalFundingEvidence;
}

export interface FundingPublicationRecord extends HandFundingIdentity {
  readonly eventId: string;
  readonly fundingTransactionId: string;
  readonly planId: string;
  readonly event: HandSettledEvent;
  readonly normalizedEvent: string;
  readonly committedLedgerVersion: number;
  readonly committedRootRevision: number;
  readonly databaseInstanceId: string;
  readonly authorityReference: string;
  readonly publicationOrdinal: number;
}

export type FundingPublicationResult =
  | { readonly status: 'PUBLISHED'; readonly publication: FundingPublicationRecord }
  | { readonly status: 'COMMITTED_UNPUBLISHED' | 'UNKNOWN' | 'UNAVAILABLE' };

export type FundingPublicationDiscovery =
  | { readonly status: 'AVAILABLE'; readonly sources: readonly VerifiedPublicationSource[] }
  | { readonly status: 'UNKNOWN' | 'UNAVAILABLE' };

interface PublicationStorage {
  readPublication(source: VerifiedPublicationSource): Promise<FundingPublicationResult>;
  commitPublication(source: VerifiedPublicationSource, validate: () => boolean): Promise<FundingPublicationResult>;
}

interface RecoveryStorage extends PublicationStorage {
  readonly databaseInstanceId: string;
  verifyDatabaseIdentity(): Promise<boolean>;
  discoverPublications(): Promise<FundingPublicationDiscovery>;
  drain(): Promise<void>;
  close(): void;
}

export interface FundingConfirmation extends HandFundingIdentity {
  readonly planId: string;
  readonly source: TerminalFundingEvidence['settlementReceipt']['source'];
  readonly fundingTransactionId: string;
  readonly committedLedgerVersion: number;
  readonly handSettledEventId: string;
}

export interface PublicationConfirmation extends HandFundingIdentity {
  readonly planId: string;
  readonly fundingTransactionId: string;
  readonly committedLedgerVersion: number;
  readonly type: 'HandSettled';
  readonly eventId: string;
  readonly authorityReference: string;
}

export type PublishedSettlement = {
  readonly status: 'PUBLISHED';
  readonly receipt: FundingConfirmation;
  readonly publication: PublicationConfirmation;
};

const unavailable = Object.freeze({ status: 'UNAVAILABLE' as const });
const unknown = Object.freeze({ status: 'UNKNOWN' as const });
const unpublished = Object.freeze({ status: 'COMMITTED_UNPUBLISHED' as const });
const unauthorized = Object.freeze({ status: 'UNAUTHORIZED' as const });

const activeWrites = new WeakMap<() => boolean, VerifiedPublicationSource>();

export function authorizesPublicationWrite(
  source: VerifiedPublicationSource,
  databaseInstanceId: string,
  validate: () => boolean,
): boolean {
  return activeWrites.get(validate) === source && source.databaseInstanceId === databaseInstanceId && validate();
}

function commitOriginal(
  storage: PublicationStorage,
  source: VerifiedPublicationSource,
  isCurrent: () => boolean,
): Promise<FundingPublicationResult> {
  if (!isCurrent()) return Promise.resolve(unavailable);
  const validate = () => isCurrent();
  activeWrites.set(validate, source);
  try {
    return storage.commitPublication(source, validate).catch(() => unknown)
      .finally(() => activeWrites.delete(validate));
  } catch {
    activeWrites.delete(validate);
    return Promise.resolve(unknown);
  }
}

function matchesOriginal(record: FundingPublicationRecord, source: VerifiedPublicationSource): boolean {
  const { databaseInstanceId, evidence } = source;
  const { event, normalizedEvent } = evidence.outboxItem;
  return record.databaseInstanceId === databaseInstanceId &&
    record.eventId === event.eventId &&
    record.fundingTransactionId === event.fundingTransactionId &&
    record.challengeId === event.challengeId &&
    record.sessionKey === event.sessionKey &&
    record.handId === event.handId &&
    record.planId === event.planId &&
    record.committedLedgerVersion === event.committedLedgerVersion &&
    record.committedRootRevision === event.committedRootRevision &&
    record.normalizedEvent === normalizedEvent &&
    JSON.stringify(record.event) === normalizedEvent &&
    record.authorityReference === JSON.stringify([
      's2-06d-hand-settled-authority-v1', databaseInstanceId, event.fundingTransactionId, event.eventId,
    ]) &&
    Number.isSafeInteger(record.publicationOrdinal) && record.publicationOrdinal >= 1;
}

function checkedResult(result: FundingPublicationResult, source: VerifiedPublicationSource): FundingPublicationResult {
  return result.status === 'PUBLISHED' && !matchesOriginal(result.publication, source) ? unknown : result;
}

async function readOriginal(storage: PublicationStorage, source: VerifiedPublicationSource): Promise<FundingPublicationResult> {
  try {
    return checkedResult(await storage.readPublication(source), source);
  } catch {
    return unavailable;
  }
}

export function createHandSettledPublisher(options: {
  readonly source: VerifiedPublicationSource;
  readonly receipt: FundingConfirmation;
  readonly isCurrent: () => boolean;
  readonly verifyFunding: (receipt: FundingConfirmation) => boolean;
  readonly notify: () => void;
  readonly storage: PublicationStorage;
}) {
  const { source, receipt, isCurrent, verifyFunding, notify, storage } = options;
  let mirror: PublishedSettlement | undefined;
  let unconfirmed: typeof unpublished | typeof unavailable = unpublished;
  let record: FundingPublicationRecord | undefined;
  let inFlight: Promise<FundingPublicationResult> | undefined;
  let writeGeneration = 0;

  function project(result: FundingPublicationResult, notifyAgain = false): FundingPublicationResult {
    const checked = checkedResult(result, source);
    if (checked.status !== 'PUBLISHED') {
      mirror = undefined;
      unconfirmed = checked.status === 'COMMITTED_UNPUBLISHED' ? unpublished : unavailable;
      return checked;
    }
    if (!isCurrent() || !verifyFunding(receipt)) {
      mirror = undefined;
      unconfirmed = unavailable;
      return checked;
    }

    const row = checked.publication;
    if (record && (record.publicationOrdinal !== row.publicationOrdinal ||
        record.authorityReference !== row.authorityReference)) {
      mirror = undefined;
      unconfirmed = unavailable;
      return unknown;
    }
    const firstProjection = !mirror;
    if (!mirror) {
      const { challengeId, sessionKey, handId, planId, fundingTransactionId, committedLedgerVersion,
        eventId, authorityReference } = row;
      const publication = Object.freeze({ type: 'HandSettled' as const, challengeId, sessionKey, handId, planId,
        fundingTransactionId, committedLedgerVersion, eventId, authorityReference });
      record = row;
      mirror = Object.freeze({ status: 'PUBLISHED', receipt, publication });
    }
    if (firstProjection || notifyAgain) {
      try { notify(); } catch { /* The durable row remains available for independent reconciliation. */ }
    }
    return checked;
  }

  function startWrite(verifyIndependently = false): Promise<FundingPublicationResult> {
    writeGeneration += 1;
    const write = commitOriginal(storage, source, isCurrent);
    const confirmed = verifyIndependently ? Promise.race([write, readOriginal(storage, source)]) : write;
    const operation: Promise<FundingPublicationResult> = confirmed
      .then((result) => result.status === 'UNAVAILABLE' ? readOriginal(storage, source) : result)
      .then((result) => inFlight === operation ? project(result) : checkedResult(result, source))
      .finally(() => {
        if (inFlight === operation) inFlight = undefined;
      });
    inFlight = operation;
    return operation;
  }

  async function reconcile(): Promise<FundingPublicationResult> {
    const generation = writeGeneration;
    const result = await readOriginal(storage, source);
    // An absence observed before a newer attempt cannot authorize another write.
    if (generation !== writeGeneration && result.status !== 'PUBLISHED') {
      return inFlight ?? readOriginal(storage, source);
    }
    if (result.status === 'PUBLISHED' || result.status === 'COMMITTED_UNPUBLISHED') inFlight = undefined;
    if (result.status !== 'COMMITTED_UNPUBLISHED' || !isCurrent()) return project(result, true);
    if (record) return project(unknown);
    return startWrite(true);
  }

  const port = Object.freeze({
    publish(): Promise<FundingPublicationResult> {
      if (this !== port || !isCurrent()) return Promise.resolve(unavailable);
      return inFlight ?? (writeGeneration ? reconcile() : startWrite());
    },
    reconcile(): Promise<FundingPublicationResult> {
      return this === port ? reconcile() : Promise.resolve(unavailable);
    },
    read(): PublishedSettlement | typeof unpublished | typeof unauthorized | typeof unavailable {
      return this !== port ? unauthorized : !isCurrent() ? unavailable : mirror ?? unconfirmed;
    },
    verifyFunding(candidate: FundingConfirmation): boolean {
      return this === port && isCurrent() && mirror?.receipt === candidate && verifyFunding(candidate);
    },
    verifyPublication(candidate: PublicationConfirmation): boolean {
      return this === port && isCurrent() && mirror?.publication === candidate;
    },
  });
  return port;
}

export function fundingChallengeLockName(databaseInstanceId: string, challengeId: string): string {
  return JSON.stringify(['s2-06d-v1', 'challenge-lock', databaseInstanceId, challengeId]);
}

interface RecoveryEvent extends HandFundingIdentity {
  readonly eventId: string;
  readonly fundingTransactionId: string;
  read(): Promise<FundingPublicationResult>;
  publish(): Promise<FundingPublicationResult>;
}

type RecoveryDiscovery =
  | { readonly status: 'AVAILABLE'; readonly events: readonly RecoveryEvent[] }
  | { readonly status: 'UNKNOWN' | 'UNAVAILABLE' };

export function createHandSettledRecovery(storage?: RecoveryStorage, locks?: Pick<LockManager, 'request'>) {
  let closed = false;
  let closing: Promise<void> | undefined;

  function grant(source: VerifiedPublicationSource): RecoveryEvent {
    const { challengeId, sessionKey, handId, eventId, fundingTransactionId } = source.evidence.outboxItem;
    const lockName = fundingChallengeLockName(source.databaseInstanceId, challengeId);
    const event = Object.freeze({
      challengeId, sessionKey, handId, eventId, fundingTransactionId,
      read(): Promise<FundingPublicationResult> {
        return this === event && arguments.length === 0 && storage && !closed
          ? readOriginal(storage, source) : Promise.resolve(unavailable);
      },
      async publish(): Promise<FundingPublicationResult> {
        if (this !== event || arguments.length !== 0 || !storage || closed) return unavailable;
        const existing = await readOriginal(storage, source);
        if (existing.status !== 'COMMITTED_UNPUBLISHED' || !locks) return existing;
        try {
          return await locks.request(lockName, { mode: 'exclusive', ifAvailable: true },
            async (lock): Promise<FundingPublicationResult> => {
              if (!lock || lock.name !== lockName || lock.mode !== 'exclusive') return readOriginal(storage, source);
              if (closed || !await storage.verifyDatabaseIdentity() || closed) return unavailable;
              try {
                const write = commitOriginal(storage, source, () => !closed);
                // The overlapping read queues after the native write, including when its result callback is lost.
                const result = await Promise.race([write, readOriginal(storage, source)]);
                return result.status === 'PUBLISHED' ? checkedResult(result, source) : await readOriginal(storage, source);
              } finally {
                await storage.drain();
              }
            });
        } catch {
          return unavailable;
        }
      },
    });
    return event;
  }

  const recovery = Object.freeze({
    async discover(): Promise<RecoveryDiscovery> {
      if (this !== recovery || !storage || closed) return unavailable;
      try {
        const result = await storage.discoverPublications();
        if (closed) return unavailable;
        if (result.status !== 'AVAILABLE') return result;
        if (result.sources.some(({ databaseInstanceId }) => databaseInstanceId !== storage.databaseInstanceId)) return unknown;
        return Object.freeze({ status: 'AVAILABLE', events: Object.freeze(result.sources.map(grant)) });
      } catch {
        return unavailable;
      }
    },
    close(): Promise<void> {
      if (this !== recovery || !storage) return Promise.resolve();
      if (!closing) {
        closed = true;
        closing = storage.drain().finally(() => storage.close());
      }
      return closing;
    },
  });
  return recovery;
}
