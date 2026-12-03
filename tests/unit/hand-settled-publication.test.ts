import { globSync, readFileSync } from 'node:fs';
import { normalizePath, parseSync, Visitor } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import {
  authorizesPublicationWrite, createHandSettledPublisher, createHandSettledRecovery,
  type FundingPublicationRecord, type FundingPublicationResult, type VerifiedPublicationSource,
} from '../../Src/app/hand-settled-publication';
import { handSettledEventId, type HandSettledEvent, type TerminalFundingEvidence } from '../../Src/domain/funding/FundingTypes';

describe('D4 publication authority boundary', () => {
  it('limits application access to the D4 publisher to the trusted funding modules', () => {
    const allowedImporters = ['Src/app/challenge-funding.ts', 'Src/app/funding-indexeddb.ts'];
    const importers = new Set<string>();
    const publicationModule = /(?:^|\/)hand-settled-publication(?:\.tsx?)?(?:[?#].*)?$/i;

    for (const file of globSync('Src/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}').map(normalizePath)) {
      const { program, errors } = parseSync(file, readFileSync(file, 'utf8'));
      expect(errors, file).toEqual([]);
      const verifyReference = (value: string) => {
        if (publicationModule.test(normalizePath(value))) importers.add(file);
      };
      new Visitor({
        Literal(node) {
          if (typeof node.value === 'string') verifyReference(node.value);
        },
        TemplateLiteral(node) {
          if (node.expressions.length === 0) verifyReference(node.quasis[0].value.cooked ?? '');
        },
      }).visit(program);
    }

    expect([...importers].sort()).toEqual(allowedImporters);
  });
});

function originalPublication(challengeId = 'd4-contract', databaseInstanceId = 'd4-original-database') {
  const identity = Object.freeze({ challengeId, sessionKey: 'hand-1', handId: `${challengeId}:hand` });
  const source = Object.freeze({
    ...identity, handRevision: 1, bettingRevision: 3, ruleRevision: 'D01-V1.0', seatMapVersion: 'D03-B-V1.0',
    handoffId: 'hand-1:terminal:8', cursor: Object.freeze({ sessionKey: identity.sessionKey, seq: 8 }),
  });
  const planId = 'd4-original-plan';
  const fundingTransactionId = JSON.stringify(['SETTLE_HAND', challengeId, identity.sessionKey, identity.handId]);
  const eventId = handSettledEventId(identity);
  const event: HandSettledEvent = Object.freeze({
    schemaVersion: 1, ...identity, type: 'HandSettled', eventId, planId, source, fundingTransactionId,
    committedLedgerVersion: 5, committedRootRevision: 6,
    finalAccounts: Object.freeze([Object.freeze({
      playerId: 'human', playerKind: 'human', physicalSeatId: 'P0',
      initial_u: 100, available_u: 120, totalInjected_u: 100, buyInCount: 0,
    })]),
  });
  const normalizedEvent = JSON.stringify(event);
  const receipt = Object.freeze({
    ...identity, planId, source, fundingTransactionId, committedLedgerVersion: event.committedLedgerVersion,
    handSettledEventId: eventId,
  });
  const outboxItem = Object.freeze({ ...identity, eventId, fundingTransactionId, normalizedEvent, event });
  // These tests inject the storage boundary after the D3 archive has been verified.
  const evidence = Object.freeze({
    schemaVersion: 1,
    identity: Object.freeze({ ...identity, type: 'SETTLE_HAND' }),
    plan: Object.freeze({ planId, source }),
    settlementReceipt: Object.freeze({
      ...receipt, transactionId: fundingTransactionId, committedRootRevision: event.committedRootRevision,
      accounts: event.finalAccounts, escrow: Object.freeze({ ...identity, status: 'SETTLED', held_u: 0 }),
    }),
    outboxItem,
  }) as unknown as TerminalFundingEvidence;
  const archive: VerifiedPublicationSource = Object.freeze({ databaseInstanceId, evidence });
  const publication: FundingPublicationRecord = Object.freeze({
    ...identity, planId, eventId, fundingTransactionId, event, normalizedEvent, databaseInstanceId,
    committedLedgerVersion: event.committedLedgerVersion, committedRootRevision: event.committedRootRevision,
    authorityReference: JSON.stringify(['s2-06d-hand-settled-authority-v1', databaseInstanceId, fundingTransactionId, eventId]),
    publicationOrdinal: 1,
  });
  return { archive, receipt, publication };
}

type PublisherOptions = Parameters<typeof createHandSettledPublisher>[0];
type Storage = PublisherOptions['storage'];
type RecoveryStorage = NonNullable<Parameters<typeof createHandSettledRecovery>[0]>;

const unpublished = { status: 'COMMITTED_UNPUBLISHED' } as const;
const unknown = { status: 'UNKNOWN' } as const;
const unavailable = { status: 'UNAVAILABLE' } as const;

function publicationFixture() {
  const { archive, receipt, publication } = originalPublication();
  const published = { status: 'PUBLISHED', publication } as const;
  const readPublication = vi.fn<Storage['readPublication']>().mockResolvedValue(unpublished);
  const commitPublication = vi.fn<Storage['commitPublication']>().mockImplementation(async (source, validate) => {
    if (!authorizesPublicationWrite(source, archive.databaseInstanceId, validate)) return unavailable;
    readPublication.mockResolvedValue(published);
    return published;
  });
  const isCurrent = vi.fn(() => true);
  const verifyFunding = vi.fn<PublisherOptions['verifyFunding']>().mockImplementation((confirmation) => confirmation === receipt);
  const notify = vi.fn<() => void>();
  const storage = { readPublication, commitPublication };
  const publisher = createHandSettledPublisher({ source: archive, receipt, isCurrent, verifyFunding, notify, storage });
  return { archive, receipt, publication, published, storage, isCurrent, verifyFunding, notify, publisher };
}

function deferredPublication() {
  let complete!: (result: FundingPublicationResult) => void;
  const acknowledgment = new Promise<FundingPublicationResult>((resolve) => { complete = resolve; });
  return { acknowledgment, complete };
}

describe('D4 same-hand publication', () => {
  it('publishes the complete original event once and exposes independently verified original receipts', async () => {
    const { archive, receipt, publisher, published, publication, notify, verifyFunding, storage } = publicationFixture();
    expect(publisher.read()).toEqual(unpublished);
    expect(publisher.verifyPublication({ ...publication, type: 'HandSettled' })).toBe(false);
    const noticeStates: string[] = [];
    notify.mockImplementation(() => { noticeStates.push(publisher.read().status); });

    expect(await publisher.publish()).toEqual(published);
    expect(noticeStates).toEqual(['PUBLISHED']);
    expect(notify.mock.calls).toEqual([[]]);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
    expect(storage.commitPublication.mock.calls[0][0]).toBe(archive);
    expect(publication.event).toBe(archive.evidence.outboxItem.event);
    expect(publication.normalizedEvent).toBe(archive.evidence.outboxItem.normalizedEvent);
    const confirmed = publisher.read();
    expect(confirmed.status).toBe('PUBLISHED');
    if (confirmed.status !== 'PUBLISHED') throw new Error('Expected the synchronous C receipt.');
    expect(confirmed.receipt).toBe(receipt);
    expect(confirmed.publication).toMatchObject({
      eventId: publication.eventId, authorityReference: publication.authorityReference,
      committedLedgerVersion: publication.committedLedgerVersion,
    });
    expect(Object.isFrozen(confirmed.publication)).toBe(true);
    expect(publisher.verifyFunding(confirmed.receipt)).toBe(true);
    expect(publisher.verifyFunding({ ...confirmed.receipt })).toBe(false);
    verifyFunding.mockReturnValue(false);
    expect(publisher.verifyFunding(confirmed.receipt)).toBe(false);
    expect(publisher.verifyPublication(confirmed.publication)).toBe(true);
    expect(publisher.verifyPublication({ ...confirmed.publication })).toBe(false);
    expect(publisher.verifyPublication.call({ ...publisher }, confirmed.publication)).toBe(false);
    expect(await publisher.publish()).toEqual(published);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
  });

  it('merges in-flight requests and reconciles a missing native acknowledgement independently', async () => {
    const { publisher, storage, published, notify } = publicationFixture();
    const { acknowledgment, complete } = deferredPublication();
    storage.commitPublication.mockImplementation(async () => acknowledgment);
    const first = publisher.publish();
    const duplicate = publisher.publish();
    await vi.waitFor(() => expect(storage.commitPublication).toHaveBeenCalledTimes(1));
    expect(publisher.read()).toEqual(unpublished);
    expect(notify).not.toHaveBeenCalled();

    storage.readPublication.mockResolvedValue(published);
    expect(await publisher.reconcile()).toEqual(published);
    expect(publisher.read().status).toBe('PUBLISHED');
    complete(published);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([published, published]);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await publisher.publish()).toEqual(published);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
  });

  it('keeps the original archive pending until an independent read proves a retry is safe', async () => {
    const { archive, publisher, published, storage, notify } = publicationFixture();
    storage.commitPublication.mockResolvedValueOnce(unknown);
    expect(await publisher.publish()).toEqual(unknown);
    expect(publisher.read()).toEqual(unavailable);
    expect(notify).not.toHaveBeenCalled();

    storage.readPublication.mockResolvedValue(unknown);
    expect(await publisher.reconcile()).toEqual(unknown);
    expect(await publisher.publish()).toEqual(unknown);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);

    storage.readPublication.mockResolvedValueOnce(unpublished).mockResolvedValue(published);
    storage.commitPublication.mockImplementationOnce(() => deferredPublication().acknowledgment);
    expect(await publisher.reconcile()).toEqual(published);
    expect(storage.commitPublication.mock.calls.map(([source]) => source)).toEqual([archive, archive]);
    expect(storage.commitPublication.mock.calls[1][0]).toBe(archive);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not turn a notification failure into a second published event', async () => {
    const { publisher, published, storage, notify } = publicationFixture();
    notify.mockImplementationOnce(() => { throw new Error('acknowledgment recipient interrupted'); });
    expect(await publisher.publish()).toEqual(published);
    expect(publisher.read().status).toBe('PUBLISHED');
    expect(await publisher.reconcile()).toEqual(published);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('requires the original source, database, validation callback and active write permission', async () => {
    const { publisher, archive, isCurrent, storage, notify } = publicationFixture();
    const checkedPermissions: boolean[] = [];
    storage.commitPublication.mockImplementation(async (source, validate) => {
      checkedPermissions.push(
        authorizesPublicationWrite(source, archive.databaseInstanceId, validate),
        authorizesPublicationWrite({ ...source }, archive.databaseInstanceId, validate),
        authorizesPublicationWrite(source, 'other-database', validate),
        authorizesPublicationWrite(source, archive.databaseInstanceId, () => true),
      );
      isCurrent.mockReturnValue(false);
      checkedPermissions.push(authorizesPublicationWrite(source, archive.databaseInstanceId, validate));
      return unavailable;
    });
    await publisher.publish();
    expect(checkedPermissions).toEqual([true, false, false, false, false]);
    expect(publisher.read().status).not.toBe('PUBLISHED');
    expect(notify).not.toHaveBeenCalled();
    const [[source, validate]] = storage.commitPublication.mock.calls;
    isCurrent.mockReturnValue(true);
    expect(authorizesPublicationWrite(source, archive.databaseInstanceId, validate)).toBe(false);
    expect(await publisher.publish.call({ ...publisher })).toEqual(unavailable);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['event ID', (row: FundingPublicationRecord) => ({ ...row, eventId: 'different-event' })],
    ['funding transaction', (row: FundingPublicationRecord) => ({ ...row, fundingTransactionId: 'different-transaction' })],
    ['challenge', (row: FundingPublicationRecord) => ({ ...row, challengeId: 'different-challenge' })],
    ['database', (row: FundingPublicationRecord) => ({ ...row, databaseInstanceId: 'different-database' })],
    ['authority reference', (row: FundingPublicationRecord) => ({ ...row, authorityReference: 'forged' })],
    ['ordinal', (row: FundingPublicationRecord) => ({ ...row, publicationOrdinal: 0 })],
    ['ledger version', (row: FundingPublicationRecord) => ({ ...row, committedLedgerVersion: 4 })],
    ['root version', (row: FundingPublicationRecord) => ({ ...row, committedRootRevision: 5 })],
    ['canonical payload', (row: FundingPublicationRecord) => ({ ...row, normalizedEvent: '{}' })],
    ['event payload', (row: FundingPublicationRecord) => ({ ...row, event: { ...row.event, finalAccounts: [] } })],
  ])('rejects a returned record with a different %s', async (_field, wrongRecord) => {
    const { publisher, publication, storage, notify } = publicationFixture();
    storage.readPublication.mockResolvedValue({ status: 'PUBLISHED', publication: wrongRecord(publication) });
    expect(await publisher.reconcile()).toEqual(unknown);
    expect(publisher.read().status).not.toBe('PUBLISHED');
    expect(storage.commitPublication).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps a known original publication from being replaced by a different ordinal or a missing row', async () => {
    const { publisher, publication, published, storage, notify } = publicationFixture();
    expect(await publisher.publish()).toEqual(published);
    storage.readPublication.mockResolvedValue({
      status: 'PUBLISHED', publication: { ...publication, publicationOrdinal: publication.publicationOrdinal + 1 },
    });
    expect(await publisher.reconcile()).toEqual(unknown);
    expect(publisher.read().status).not.toBe('PUBLISHED');

    storage.readPublication.mockResolvedValue(unpublished);
    expect(await publisher.publish()).toEqual(unknown);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls).toEqual([[]]);
  });
});

function lockFixture() {
  let held = false;
  let available = true;
  const requests = vi.fn<(name: string, options: LockOptions) => void>();
  const locks: Pick<LockManager, 'request'> = {
    async request<T>(name: string, options: LockOptions | LockGrantedCallback<T>, callback?: LockGrantedCallback<T>) {
      if (typeof options === 'function' || callback === undefined) throw new Error('Expected a scoped lock request.');
      requests(name, options);
      if (!available) return callback(null);
      held = true;
      try {
        return await callback({ name, mode: 'exclusive' });
      } finally {
        held = false;
      }
    },
  };
  return {
    locks, requests,
    isHeld: () => held,
    setAvailable(value: boolean) { available = value; },
  };
}

function recoveryFixture() {
  const { archive, publication } = originalPublication();
  const { databaseInstanceId } = archive;
  const lock = lockFixture();
  const published = { status: 'PUBLISHED', publication } as const;
  const readPublication = vi.fn<RecoveryStorage['readPublication']>().mockResolvedValue(unpublished);
  const storage = {
    databaseInstanceId,
    readPublication,
    verifyDatabaseIdentity: vi.fn<RecoveryStorage['verifyDatabaseIdentity']>().mockResolvedValue(true),
    discoverPublications: vi.fn<RecoveryStorage['discoverPublications']>()
      .mockResolvedValue({ status: 'AVAILABLE', sources: [archive] }),
    commitPublication: vi.fn<RecoveryStorage['commitPublication']>().mockImplementation(async (source, validate) => {
      if (!lock.isHeld() || !authorizesPublicationWrite(source, databaseInstanceId, validate)) return unavailable;
      readPublication.mockResolvedValue(published);
      return published;
    }),
    close: vi.fn<RecoveryStorage['close']>(),
    drain: vi.fn<RecoveryStorage['drain']>().mockResolvedValue(undefined),
  } satisfies RecoveryStorage;
  return { archive, publication, published, storage, lock };
}

type Recovery = ReturnType<typeof createHandSettledRecovery>;

async function recoveredEvent(recovery: Recovery) {
  const found = await recovery.discover();
  expect(found.status).toBe('AVAILABLE');
  if (found.status !== 'AVAILABLE') throw new Error('Expected recovery to discover the original archive.');
  expect(found.events).toHaveLength(1);
  return found.events[0];
}

describe('D4 historical recovery authority', () => {
  it('exposes only the discovered event and allows historical reads without a write lock', async () => {
    const { published, publication, storage } = recoveryFixture();
    const recovery = createHandSettledRecovery(storage);
    const event = await recoveredEvent(recovery);
    expect(Object.keys(event).sort()).toEqual([
      'challengeId', 'eventId', 'fundingTransactionId', 'handId', 'publish', 'read', 'sessionKey',
    ]);
    expect(Object.isFrozen(event)).toBe(true);
    expect(event.eventId).toBe(publication.eventId);
    expect(event.fundingTransactionId).toBe(publication.fundingTransactionId);
    expect(await event.read()).toEqual(unpublished);
    expect(await event.publish()).toEqual(unpublished);
    storage.readPublication.mockResolvedValue(published);
    expect(await event.read()).toEqual(published);
    expect(storage.commitPublication).not.toHaveBeenCalled();
    await recovery.close();
    expect(storage.close).toHaveBeenCalledTimes(1);
    expect(await event.read()).toEqual(unavailable);
  });

  it('requires the original discovery capability and scoped exclusive lock for a recovery write', async () => {
    const { archive, lock, publication, published, storage } = recoveryFixture();
    const recovery = createHandSettledRecovery(storage, lock.locks);
    const event = await recoveredEvent(recovery);
    const { challengeId } = publication;
    const { databaseInstanceId } = archive;

    const cloned = { ...event };
    expect(await cloned.read()).toEqual(unavailable);
    expect(await cloned.publish()).toEqual(unavailable);
    expect(await event.publish.call(new Proxy(event, {}))).toEqual(unavailable);
    expect(storage.commitPublication).not.toHaveBeenCalled();
    expect(lock.requests).not.toHaveBeenCalled();

    lock.setAvailable(false);
    expect(await event.read()).toEqual(unpublished);
    expect(await event.publish()).toEqual(unpublished);
    expect(storage.commitPublication).not.toHaveBeenCalled();

    lock.setAvailable(true);
    expect(await event.publish()).toEqual(published);
    expect(lock.requests).toHaveBeenLastCalledWith(
      JSON.stringify(['s2-06d-v1', 'challenge-lock', databaseInstanceId, challengeId]),
      expect.objectContaining({ mode: 'exclusive' }),
    );
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
    expect(storage.commitPublication.mock.calls[0][0]).toBe(archive);
    expect(lock.isHeld()).toBe(false);
    expect(await event.read()).toEqual(published);
    expect(await event.publish()).toEqual(published);
    expect(storage.commitPublication).toHaveBeenCalledTimes(1);
  });

  it('rejects changed database identity under the lock and an outbox from another database', async () => {
    const { archive, lock, storage } = recoveryFixture();
    const recovery = createHandSettledRecovery(storage, lock.locks);
    const event = await recoveredEvent(recovery);
    storage.verifyDatabaseIdentity.mockImplementation(async () => !lock.isHeld());
    expect(await event.publish()).toEqual(unavailable);
    expect(storage.commitPublication).not.toHaveBeenCalled();
    expect(lock.isHeld()).toBe(false);

    storage.discoverPublications.mockResolvedValue({
      status: 'AVAILABLE', sources: [{ ...archive, databaseInstanceId: 'replacement-database' }],
    });
    expect((await recovery.discover()).status).not.toBe('AVAILABLE');
    expect(storage.commitPublication).not.toHaveBeenCalled();
  });
});
