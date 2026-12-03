import { createHandFlowRuntimeHost } from '../../../Src/domain/hand/HandFlowCoordinator';
import { createChallengeHandLifecycle } from '../../../Src/app/challenge-hand-lifecycle';
import { createPersistentChallengeFunding, openHandSettledRecovery } from '../../../Src/app/challenge-funding';
import {
  FUNDING_DATABASE_NAME, openFundingDatabase, type FundingSettlementProbe, type FundingTransactionRecord,
} from '../../../Src/app/funding-indexeddb';
import type { FundingPublicationRecord } from '../../../Src/app/hand-settled-publication';
import { createStandardCards } from '../../../Src/domain/cards';
import { getFundingCommitBridge } from '../../../Src/domain/funding/FundingCommitBridge';
import type { TerminalFundingEvidence } from '../../../Src/domain/funding/FundingTypes';
import { createPositionSnapshot } from '../../../Src/domain/positions';
import { SeatMap } from '../../../Src/domain/seat-map';

type Host = Parameters<typeof createChallengeHandLifecycle>[0];
type Coordinator = ReturnType<Host['createCoordinator']>;
type Lifecycle = ReturnType<typeof createChallengeHandLifecycle>;
type Binding = NonNullable<Parameters<Lifecycle['registerChallenge']>[0]['settlement']>;
type PlanPort = Parameters<Binding['bind']>[1];
type ReceiptPort = NonNullable<ReturnType<Binding['bind']>>;
type Endpoint = Parameters<Host['createCoordinator']>[0]['endpoints'][number];
type Selection = Parameters<Coordinator['submitHuman']>[2];
type Fault = 'none' | 'abort' | 'constraint' | 'revoke-before-write' | 'revoke-after-write' | 'drop-complete';
type PublicationFault = 'none' | 'before-write' | 'abort' | 'drop-complete' | 'drop-notify';
type Vector = '170' | 'fold' | 'check' | 'four' | 'odd';
type OutboxRecord = FundingSettlementProbe['outbox'];
type EvidenceRecord = Omit<FundingSettlementProbe['evidence'], 'evidence'> & { readonly evidence: TerminalFundingEvidence };
type ObservedProbe = Omit<FundingSettlementProbe, 'evidence'> & { readonly evidence: EvidenceRecord };
interface Observation {
  readonly event: string;
  readonly detail?: string;
  readonly ledgerVersion: number;
  readonly rootRevision: number;
  readonly escrow?: number;
  readonly receipt?: string;
  readonly at: number;
}

const stores = ['meta', 'fundingTransactions', 'settlementEvidence', 'settlementOutbox'] as const;
const allStores = [...stores, 'handSettledPublications'];
const fixedDeal = ['Jd', 'Qh', '9h', 'Js', 'Qs', '9d', '2d', '2c', '7d', '9s', '3d', 'Jh', '4d', 'Qc'];

function randomFor(faces: readonly string[]) {
  const standard = createStandardCards();
  const label = (card: (typeof standard)[number]) => `${'23456789TJQKA'[card.rank - 2]}${card.suit[0]}`;
  const prefix = faces.map((face) => {
    const found = standard.find((card) => label(card) === face);
    if (!found) throw new Error(`Invalid test card ${face}.`);
    return found;
  });
  const target = [...prefix, ...standard.filter((card) => !prefix.includes(card))];
  const current = [...standard];
  return {
    nextInt(maxExclusive: number) {
      const end = maxExclusive - 1;
      const index = current.indexOf(target[end]);
      if (index < 0 || index > end) throw new Error('Invalid deterministic shuffle vector.');
      [current[index], current[end]] = [current[end], current[index]];
      return index;
    },
  };
}

async function tableFor(vector: Vector, challengeId = `d3-browser-${vector}`, assembly?: string[],
  publication?: { fault: PublicationFault; dedicatedWorker: boolean }) {
  const players = vector === '170' ? 3 : vector === 'four' ? 4 : vector === 'odd' ? 5 : 2;
  const stacks = vector === '170' ? [100, 60, 20] : vector === 'four' ? [800, 80, 200, 500] :
    vector === 'odd' ? [7, 7, 7, 3, 3] : [100, 100];
  const seatMap = SeatMap.create(Array.from({ length: players }, (_, i) => i === 0
    ? { playerId: 'human', kind: 'human' }
    : { playerId: `ai-${i}`, kind: 'ai' }));
  const button = vector === 'odd' ? 'ai-2' : 'human';
  const position = createPositionSnapshot(seatMap, button);
  const startingStacks = Object.fromEntries(stacks.map((stack, i) => [i === 0 ? 'human' : `ai-${i}`, stack]));
  const deck = vector === '170' ? fixedDeal
    : vector === 'check' ? ['2d', '3d', '4d', '5d', '2h', 'Tc', 'Jc', 'Qc', '3h', 'Kc', '4h', 'Ac']
      : vector === 'four'
        ? ['Qh', 'Ah', 'Kh', 'Jh', 'Qd', 'Ad', 'Kd', 'Jd', '2d', 'Ac', 'Ks', 'Qc', '3d', '9s', '4d', '8s']
        : vector === 'odd'
          ? ['2d', '3d', '4d', '5d', '6d', '7d', '8d', '9d', 'Td', 'Jd', '2h', 'Tc', 'Jc', 'Qc', '3h', 'Kc', '4h', 'Ac']
          : [];
  const requests = new Map<string, string>();
  const channels = new Map<string, EventTarget>();
  const workers: Worker[] = [];
  const wire: { direction: 'request' | 'reply'; playerId: string; message: unknown }[] = [];
  const confirmation: { receipt: string | undefined; before: string | undefined; after?: string; lost?: boolean }[] = [];
  const verifications: { kind: 'funding' | 'publication'; valid: boolean }[] = [];
  const failures: unknown[] = [];
  const pauseRequests: unknown[] = [];
  let coordinator: Coordinator | undefined;
  let planPort: PlanPort | undefined;
  let receiptPort: ReceiptPort | undefined;
  let settlement: Binding | undefined;
  let adapter: object | undefined;
  let identity: Parameters<Binding['bind']>[0] | undefined;

  const endpoints = seatMap.assignments.map<Endpoint>(({ physicalSeatId: seatId, playerId, kind }) => {
    if (kind === 'human') return { seatId, playerId, kind, endpoint: Object.freeze({}), postHumanDecision(request) {
      requests.set(playerId, request.requestId);
    } };
    const worker = publication?.dedicatedWorker
      ? new Worker('/tests/e2e/fixtures/hand-flow-test-worker.ts', { type: 'module' })
      : undefined;
    if (worker) {
      workers.push(worker);
      worker.addEventListener('message', ({ data }) => wire.push({ direction: 'reply', playerId, message: data }));
    }
    const channel = worker ?? new EventTarget();
    channels.set(playerId, channel);
    return {
      seatId, playerId, kind, endpoint: channel,
      postMessage(message) {
        if (typeof message !== 'object' || !message || !('requestId' in message) || typeof message.requestId !== 'string') {
          throw new Error('The AI decision request lacks its original ID.');
        }
        if (worker) {
          wire.push({ direction: 'request', playerId, message });
          worker.postMessage(message);
        } else {
          requests.set(playerId, message.requestId);
        }
      },
      addMessageListener(listener) { channel.addEventListener('message', listener as EventListener); },
      removeMessageListener(listener) { channel.removeEventListener('message', listener as EventListener); },
    };
  });
  const funding = await createPersistentChallengeFunding({
    host: { createCoordinator(options: Parameters<Host['createCoordinator']>[0]) {
      assembly?.push('createCoordinator');
      adapter = options.funding;
      coordinator = createHandFlowRuntimeHost().createCoordinator({
        ...options,
        onFailure(failure) { failures.push(failure); options.onFailure?.(failure); },
        requestPause(request) {
          pauseRequests.push(request);
          options.requestPause?.(request);
        },
      });
      return coordinator;
    } },
    createLifecycle(host: Host) {
      assembly?.push('createLifecycle');
      const lifecycle = createChallengeHandLifecycle(host);
      return { ...lifecycle, registerChallenge(config) {
        assembly?.push('registerChallenge');
        settlement = config.settlement;
        if (!settlement) throw new Error('Missing real settlement configuration.');
        const registered = lifecycle.registerChallenge({ ...config, settlement: {
          ...settlement,
          verifyFunding(receipt) {
            const valid = settlement!.verifyFunding(receipt);
            if (publication) verifications.push({ kind: 'funding', valid });
            return valid;
          },
          verifyPublication(receipt) {
            const valid = settlement!.verifyPublication(receipt);
            if (publication) verifications.push({ kind: 'publication', valid });
            return valid;
          },
          bind(activeIdentity, activePort, notify) {
            planPort = activePort;
            identity = activeIdentity;
            receiptPort = settlement!.bind(activeIdentity, activePort, () => {
              if (!publication) {
                notify();
                return;
              }
              const sample: typeof confirmation[number] = {
                receipt: receiptPort?.read().status, before: registered.ok ? registered.facade.readStatus()?.phase : undefined,
              };
              confirmation.push(sample);
              notify();
              sample.after = registered.ok ? registered.facade.readStatus()?.phase : undefined;
              if (publication.fault === 'drop-notify' && sample.receipt === 'PUBLISHED' &&
                  confirmation.filter(({ receipt }) => receipt === 'PUBLISHED').length === 1) {
                sample.lost = true;
                throw new Error('Test caller lost confirmation after C processed the notification.');
              }
            });
            return receiptPort;
          },
        } });
        return registered;
      } };
    },
    challengeId, configurationId: 'd3-browser-fixture', configurationVersion: '1', ruleRevision: 'D01-V1.0',
    randomSource: randomFor(deck), seatMap, position, endpoints,
    startingStacks: assembly ? new Proxy(startingStacks, { get(target, key, receiver) {
      assembly.push(`readStartingStack:${String(key)}`);
      return Reflect.get(target, key, receiver);
    } }) : startingStacks,
    openingKey: `${challengeId}:opening`, handId: `${challengeId}:hand`,
  });
  function act(playerId: string, selection: Selection) {
    const requestId = requests.get(playerId);
    if (!requestId) throw new Error(`No action for ${playerId}: ${JSON.stringify({ status: coordinator?.getStatus(), failures })}`);
    requests.delete(playerId);
    if (playerId === 'human') {
      const result = funding.facade.requestAction(requestId, selection);
      if (!result.ok) throw new Error(`Action rejected for ${playerId}: ${result.code}`);
    } else {
      const before = coordinator?.getStatus().version.bettingRevision;
      channels.get(playerId)!.dispatchEvent(new MessageEvent('message', { data: { requestId, selection } }));
      if (coordinator?.getStatus().version.bettingRevision === before) {
        throw new Error(`Action rejected for ${playerId}: ${JSON.stringify(failures)}`);
      }
    }
  }

  return {
    funding, wire, confirmation, verifications, failures,
    open() {
      assembly?.push('requestOpenHand');
      const opened = funding.facade.requestOpenHand();
      if (!opened.ok) throw new Error(`Opening rejected: ${opened.code}`);
      return opened.identity;
    },
    finish() {
      if (vector === '170') {
        act('human', { actionType: 'raise', targetTo_u: 90 });
        if (publication?.dedicatedWorker) return;
        act('ai-1', { actionType: 'call' });
        act('ai-2', { actionType: 'call' });
      } else if (vector === 'fold') {
        act('human', { actionType: 'fold' });
      } else if (vector === 'check') {
        act('human', { actionType: 'call' });
        act('ai-1', { actionType: 'check' });
        for (const _ of ['flop', 'turn', 'river']) {
          act('ai-1', { actionType: 'check' });
          act('human', { actionType: 'check' });
        }
      } else if (vector === 'four') {
        act(position.preflopFirstActor, { actionType: 'all-in' });
        act('human', { actionType: 'all-in' });
        while (requests.size > 0) act(requests.keys().next().value!, { actionType: 'call' });
      } else {
        act('ai-3', { actionType: 'call' });
        act('ai-1', { actionType: 'raise', targetTo_u: 6 });
        act('ai-2', { actionType: 'call' });
        act('ai-4', { actionType: 'call' });
        act('human', { actionType: 'call' });
        act('ai-3', { actionType: 'call' });
        act('human', { actionType: 'check' });
        act('ai-1', { actionType: 'fold' });
        act('ai-2', { actionType: 'check' });
        for (const _ of ['turn', 'river']) {
          act('human', { actionType: 'check' });
          act('ai-2', { actionType: 'check' });
        }
      }
    },
    revoke() { coordinator!.lifecycle.revokeHand(); },
    requestPause() {
      coordinator?.requestPause();
      return { requests: [...pauseRequests], locks: readAdmissionLocks() };
    },
    async close() {
      try {
        await funding.close();
      } finally {
        for (const worker of workers) worker.terminate();
      }
    },
    readyAgain() { settlement?.onPlanReady?.(identity!); },
    ports() {
      const original = planPort?.read();
      const copy = planPort && { ...planPort }.read();
      return { original: original?.status, copy: copy?.status, receipt: receiptPort?.read().status };
    },
    authority() {
      const bridge = adapter && getFundingCommitBridge(adapter);
      return { bridge: Object.keys(bridge ?? {}), facade: Object.keys(funding.facade) };
    },
    continue() {
      const status = funding.facade.readStatus();
      return funding.facade.requestContinue(status?.expectedPrevious ?? identity!);
    },
  };
}

function watchWrite(fault: Fault, table: Awaited<ReturnType<typeof tableFor>>, suppressPublication = true) {
  const transaction = IDBDatabase.prototype.transaction;
  const add = IDBObjectStore.prototype.add;
  const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
  const attempts: string[] = [];
  const timeline: Observation[] = [];
  const capture = { rows: [] as FundingTransactionRecord[], evidence: undefined as EvidenceRecord | undefined,
    outbox: undefined as OutboxRecord | undefined };
  let active: IDBTransaction | undefined;
  let firstWrite = true;
  let aborted = false;
  let finishAbortProof: () => void;
  const abortProof = new Promise<void>((resolve) => { finishAbortProof = resolve; });
  let finishRetry: (outcome: 'complete' | 'abort') => void;
  const retryDone = new Promise<'complete' | 'abort'>((resolve) => { finishRetry = resolve; });
  let closeWindow: (outcome: 'complete' | 'abort') => void;
  const done = new Promise<'complete' | 'abort'>((resolve) => { closeWindow = resolve; });

  function observe(event: string, detail?: string) {
    const { ledgerVersion, rootRevision, escrows } = table.funding.readFunding();
    timeline.push({ event, detail, ledgerVersion, rootRevision, escrow: escrows[0]?.held_u,
      receipt: table.ports().receipt, at: performance.now() });
  }
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    if (suppressPublication && this.name === FUNDING_DATABASE_NAME && mode === 'readwrite' &&
        (typeof names === 'string' ? [names] : Array.from(names)).includes('handSettledPublications')) {
      // These D3 observations stop after the original finance complete.
      throw new DOMException('Publication paused for the D3 archive assertions.', 'InvalidStateError');
    }
    const opened = transaction.call(this, names, mode, options);
    if (this.name !== FUNDING_DATABASE_NAME ||
        !Array.isArray(names) || !stores.every((name) => names.includes(name))) return opened;
    if (mode === 'readonly' && aborted && this === active?.db && attempts.length === 1) {
      observe('same-connection-readonly');
      opened.addEventListener('complete', () => {
        observe('same-connection-readonly-complete');
        finishAbortProof();
      });
      return opened;
    }
    if (mode !== 'readwrite') return opened;
    active = opened;
    attempts.push(mode);
    const close = attempts.length === 1 ? closeWindow! : finishRetry!;
    if (attempts.length > 1) {
      capture.rows.length = 0;
      capture.evidence = undefined;
      capture.outbox = undefined;
    }
    observe('readwrite', opened.durability);
    opened.addEventListener('error', (event) => {
      observe('error', (event.target as IDBRequest | null)?.error?.name);
    });
    opened.addEventListener('abort', () => {
      aborted = true;
      observe('abort', opened.error?.name);
      close('abort');
    });
    opened.addEventListener('complete', () => {
      observe('complete');
      close('complete');
    });
    if (fault === 'drop-complete') {
      Object.defineProperty(opened, 'oncomplete', {
        configurable: true,
        get: () => complete.get!.call(opened),
        set(callback) {
          observe('intercepted-complete-handler');
          complete.set!.call(opened, (_event: Event) => {
            if (typeof callback === 'function') observe('dropped-complete-handler');
          });
        },
      });
    }
    if (fault === 'revoke-before-write') {
      table.revoke();
      observe('revoked-before-first-write');
    }
    return opened;
  };
  IDBObjectStore.prototype.add = function (value, key) {
    const request = add.call(this, value, key);
    if (this.transaction !== active) return request;
    if (this.name === 'fundingTransactions') capture.rows.push(structuredClone(value as FundingTransactionRecord));
    if (this.name === 'settlementEvidence') capture.evidence = structuredClone(value as EvidenceRecord);
    if (this.name === 'settlementOutbox') capture.outbox = structuredClone(value as OutboxRecord);
    observe('add', this.name);
    request.addEventListener('success', () => {
      observe('request-success', this.name);
      if (!firstWrite) return;
      firstWrite = false;
      if (fault === 'abort') {
        this.transaction.abort();
      } else if (fault === 'constraint') {
        add.call(this, value, key);
      } else if (fault === 'revoke-after-write') {
        table.revoke();
        observe('revoked-after-first-write-success');
      }
    });
    return request;
  };

  return {
    done, abortProof, retryDone, timeline, attempts,
    readProbe(): ObservedProbe | undefined {
      const { evidence, outbox, rows } = capture;
      const settlementTransaction = rows.find(({ kind }) => kind === 'SETTLE_HAND');
      if (!evidence || !outbox || !settlementTransaction) return;
      return { challengeId: outbox.challengeId, sessionKey: outbox.sessionKey, handId: outbox.handId, planId: outbox.planId,
        handKey: evidence.handKey, idempotencyKey: settlementTransaction.idempotencyKey, eventId: outbox.eventId,
        databaseInstanceId: table.funding.databaseInstanceId, transactions: rows.filter((row) => row !== settlementTransaction),
        settlementTransaction, evidence, outbox };
    },
    restore() {
      IDBDatabase.prototype.transaction = transaction;
      IDBObjectStore.prototype.add = add;
    },
  };
}

function databaseConnection() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(FUNDING_DATABASE_NAME);
    request.onupgradeneeded = () => request.transaction!.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

export async function readRows() {
  const db = await databaseConnection();
  try {
    return await new Promise<{
      meta: unknown[]; fundingTransactions: FundingTransactionRecord[]; settlementEvidence: EvidenceRecord[];
      settlementOutbox: OutboxRecord[]; handSettledPublications: unknown[];
    }>((resolve, reject) => {
      const transaction = db.transaction(allStores, 'readonly');
      const requests = allStores.map((name) => [name, transaction.objectStore(name).getAll()] as const);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve(Object.fromEntries(
        requests.map(([name, request]) => [name, request.result]),
      ) as Parameters<typeof resolve>[0] & Record<string, unknown>);
    });
  } finally { db.close(); }
}

const admittedChallenges = new Map<string, Awaited<ReturnType<typeof tableFor>>>();

export async function startAdmissionChallenge(challengeId: string) {
  const assembly: string[] = [];
  try {
    const table = await tableFor('170', challengeId, assembly);
    admittedChallenges.set(challengeId, table);
    return { ok: true, assembly, challengeId, origin: location.origin,
      databaseInstanceId: table.funding.databaseInstanceId, openingReceipt: table.funding.readOpeningReceipt() } as const;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ok: false, assembly, challengeId, origin: location.origin, code: error.message } as const;
  }
}

export async function observeChallengeAdmission(challengeId: string) {
  const nativeTransaction = IDBDatabase.prototype.transaction;
  const transactions: Array<{ mode: IDBTransactionMode; stores: string[] }> = [];
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    const transaction = nativeTransaction.call(this, names, mode, options);
    if (this.name === FUNDING_DATABASE_NAME) {
      transactions.push({ mode: transaction.mode, stores: Array.from(transaction.objectStoreNames) });
    }
    return transaction;
  };
  try {
    const result = await startAdmissionChallenge(challengeId);
    return { result, transactions, admitted: admittedChallenges.has(challengeId) };
  } finally {
    IDBDatabase.prototype.transaction = nativeTransaction;
  }
}

export async function settleAdmissionChallenge(challengeId: string) {
  const table = admittedChallenges.get(challengeId);
  if (!table) throw new Error(`Challenge ${challengeId} was not admitted in this tab.`);
  const watch = watchWrite('none', table);
  try {
    const hand = table.open();
    table.finish();
    const end = await watch.done;
    const probe = watch.readProbe();
    if (end !== 'complete' || !probe) throw new Error(`Challenge ${challengeId} did not finish its native write.`);
    const verification = await verifyProbe(probe);
    return { hand, probe, verification, status: table.funding.readSettlement().status, timeline: watch.timeline };
  } finally {
    watch.restore();
  }
}

export async function closeAdmissionChallenge(challengeId: string) {
  const table = admittedChallenges.get(challengeId);
  if (!table) throw new Error(`Challenge ${challengeId} was not admitted in this tab.`);
  await table.funding.close();
  admittedChallenges.delete(challengeId);
}

export async function readAdmissionLocks() {
  const { held = [], pending = [] } = await navigator.locks.query();
  return { held, pending };
}

export async function readAdmissionArchive(probe: FundingSettlementProbe) {
  const database = await databaseConnection();
  try {
    return await new Promise<{
      meta: unknown;
      transactions: { primary: FundingTransactionRecord; idempotency: FundingTransactionRecord }[];
      evidence: { primary: EvidenceRecord; hand: EvidenceRecord };
      outbox: { primary: OutboxRecord; transaction: OutboxRecord };
    }>((resolve, reject) => {
      const transaction = database.transaction(allStores, 'readonly');
      const transactions = transaction.objectStore('fundingTransactions');
      const idempotency = transactions.index('idempotencyKey');
      const evidence = transaction.objectStore('settlementEvidence');
      const outbox = transaction.objectStore('settlementOutbox');
      const requests = [...probe.transactions, probe.settlementTransaction].map((row) => ({
        primary: transactions.get(row.transactionId), idempotency: idempotency.get(row.idempotencyKey),
      }));
      const meta = transaction.objectStore('meta').get('database');
      const directEvidence = evidence.get(probe.settlementTransaction.transactionId);
      const handEvidence = evidence.index('handKey').get(probe.handKey);
      const directOutbox = outbox.get(probe.eventId);
      const linkedOutbox = outbox.index('fundingTransactionId').get(probe.settlementTransaction.transactionId);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve({ meta: meta.result,
        transactions: requests.map(({ primary, idempotency: indexed }) => ({ primary: primary.result, idempotency: indexed.result })),
        evidence: { primary: directEvidence.result, hand: handEvidence.result },
        outbox: { primary: directOutbox.result, transaction: linkedOutbox.result },
      });
    });
  } finally {
    database.close();
  }
}

export async function changeAdmissionArchive(
  change: 'transaction-identity' | 'publish' | 'publication-identity' | 'delete-publication' | 'publication-ordinal',
  probe: ObservedProbe,
) {
  const db = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(['meta', 'fundingTransactions', 'handSettledPublications'], 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve();
      if (change === 'transaction-identity') {
        transaction.objectStore('fundingTransactions').put({ ...probe.settlementTransaction, challengeId: 'damaged-challenge' });
        return;
      }
      const publications = transaction.objectStore('handSettledPublications');
      if (change === 'delete-publication') {
        publications.delete(probe.eventId);
        return;
      }
      if (change === 'publication-identity' || change === 'publication-ordinal') {
        const row = publications.get(probe.eventId);
        row.onsuccess = () => {
          const alteration = change === 'publication-identity'
            ? { databaseInstanceId: 'damaged-database' }
            : { publicationOrdinal: 2 };
          publications.put({ ...row.result, ...alteration });
        };
        return;
      }
      const { databaseInstanceId, outbox, evidence } = probe;
      const { fundingTransactionId, eventId, event } = outbox;
      const { committedLedgerVersion, committedRootRevision } = evidence.evidence.outboxItem.event;
      const authorityReference = JSON.stringify(['s2-06d-hand-settled-authority-v1', databaseInstanceId, fundingTransactionId, eventId]);
      const meta = transaction.objectStore('meta');
      const row = meta.get('database');
      row.onsuccess = () => {
        const publicationOrdinal = row.result.nextPublicationOrdinal;
        publications.add({ ...outbox, event, normalizedEvent: outbox.normalizedEvent, type: 'HandSettled', databaseInstanceId, committedLedgerVersion,
          committedRootRevision, authorityReference, publicationOrdinal });
        meta.put({ ...row.result, nextPublicationOrdinal: publicationOrdinal + 1 });
      };
    });
  } finally {
    db.close();
  }
}

export async function verifyProbe(probe: FundingSettlementProbe) {
  try {
    const database = await openFundingDatabase({ purpose: 'RECOVER', expectedDatabaseInstanceId: probe.databaseInstanceId });
    try { return await database.verifySettlement(probe); }
    finally { database.close(); }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      return { status: 'UNAVAILABLE', code: error.code } as const;
    }
    throw error;
  }
}

export async function refuseUntrustedEvidence(evidence: TerminalFundingEvidence) {
  const database = await openFundingDatabase({ purpose: 'CREATE' });
  const transaction = IDBDatabase.prototype.transaction;
  let writes = 0;
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    if (this.name === FUNDING_DATABASE_NAME && mode === 'readwrite') writes++;
    return transaction.call(this, names, mode, options);
  };
  try {
    const copied = await database.commitSettlement(structuredClone(evidence), () => true);
    const archived = await database.commitSettlement(evidence, () => true);
    return { copied, archived, writes, rows: await readRows() };
  } finally {
    IDBDatabase.prototype.transaction = transaction;
    database.close();
  }
}

export async function mutateDatabase(action: 'partial' | 'identity' | 'delete', probe: FundingSettlementProbe) {
  if (action === 'delete') {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(FUNDING_DATABASE_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Test database deletion was blocked.'));
    });
    return;
  }
  const db = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(['meta', 'settlementOutbox'], 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve();
      if (action === 'partial') transaction.objectStore('settlementOutbox').delete(probe.eventId);
      else {
        const meta = transaction.objectStore('meta');
        const read = meta.get('database');
        read.onsuccess = () => meta.put({ ...read.result, databaseInstanceId: 'displaced-test-database' });
      }
    });
  } finally { db.close(); }
}

export async function runScenario(vector: Vector, fault: Fault, retryAborted = false) {
  const table = await tableFor(vector);
  const watch = watchWrite(fault, table);
  const { funding } = table;
  try {
    const hand = table.open();
    table.finish();
    const before = funding.readFunding();
    const end = await watch.done;
    if (end === 'abort') await watch.abortProof;
    const rows = await readRows();
    const after = funding.readFunding();
    const status = funding.readSettlement();
    const ports = table.ports();
    const continuation = table.continue();
    const cStatus = funding.facade.readStatus();
    const authority = table.authority();
    if (end === 'complete') table.readyAgain();
    const probe = watch.readProbe();
    const verification = probe && await verifyProbe(probe);
    const repeated = funding.readFunding() === after;
    const attempts = [...watch.attempts];
    let retry;
    if (retryAborted) {
      if (end !== 'abort' || fault !== 'abort' || !probe) throw new Error('Retry requires the original aborted batch.');
      if (funding.readSettlement().status !== 'PENDING') throw new Error('The proven abort did not release the settlement.');
      table.readyAgain();
      const retryEnd = await watch.retryDone;
      const retryRows = await readRows();
      const originalRootPreserved = before === after;
      retry = { end: retryEnd, rows: retryRows, probe: watch.readProbe(), attempts: [...watch.attempts],
        originalRootPreserved, after: funding.readFunding(), status: funding.readSettlement() };
    }
    if (fault !== 'drop-complete') await funding.close();
    return { hand, before, after, end, status, ports, continuation, repeated, rows, probe, verification, authority,
      cStatus, timeline: watch.timeline, attempts, retry,
      browser: { userAgent: navigator.userAgent, platform: navigator.platform, origin: location.origin,
        isSecureContext, webLocks: !!navigator.locks } };
  } finally {
    watch.restore();
  }
}

function watchPublication(fault: PublicationFault, readPhase?: () => string | undefined) {
  const nativeTransaction = IDBDatabase.prototype.transaction;
  const nativeAdd = IDBObjectStore.prototype.add;
  const onComplete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
  const writes = new WeakSet<IDBTransaction>();
  const timeline: { event: string; at: number; phase?: string; stores?: string[]; durability?: string }[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const record = (event: string, transaction?: IDBTransaction) => {
    timeline.push({ event, at: performance.timeOrigin + performance.now(), phase: readPhase?.(),
      stores: transaction && Array.from(transaction.objectStoreNames), durability: transaction?.durability });
  };
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    const publication = this.name === FUNDING_DATABASE_NAME &&
      (typeof names === 'string' ? [names] : Array.from(names)).includes('handSettledPublications');
    if (publication && mode === 'readwrite' && fault === 'before-write') {
      record('blocked-before-write');
      finish();
      throw new DOMException('Test intercepted the start of publication.', 'InvalidStateError');
    }
    const native = nativeTransaction.call(this, names, mode, options);
    if (!publication) return native;
    if (mode === 'readonly') {
      native.addEventListener('complete', () => record('readonly-complete', native));
      return native;
    }
    if (mode !== 'readwrite') return native;
    writes.add(native);
    record('readwrite', native);
    native.addEventListener('complete', () => {
      record('complete', native);
      finish();
    });
    native.addEventListener('abort', () => {
      record('abort', native);
      finish();
    });
    if (fault === 'drop-complete') {
      Object.defineProperty(native, 'oncomplete', {
        configurable: true,
        get: () => onComplete.get!.call(native),
        set(callback) {
          onComplete.set!.call(native, () => {
            if (typeof callback === 'function') record('dropped-product-complete', native);
          });
        },
      });
    }
    return native;
  };
  IDBObjectStore.prototype.add = function (value, key) {
    const request = nativeAdd.call(this, value, key);
    if (this.name === 'handSettledPublications' && writes.has(this.transaction)) {
      request.addEventListener('success', () => {
        record('publication-add-success', this.transaction);
        if (fault === 'abort') this.transaction.abort();
      });
    }
    return request;
  };
  return { done, timeline, restore() {
    IDBDatabase.prototype.transaction = nativeTransaction;
    IDBObjectStore.prototype.add = nativeAdd;
  } };
}

const livePublications = new Map<string, Awaited<ReturnType<typeof tableFor>>>();

function liveState(table: Awaited<ReturnType<typeof tableFor>>) {
  return {
    cStatus: table.funding.facade.readStatus(), ports: table.ports(), funding: table.funding.readFunding(),
    continuation: table.continue(), confirmation: table.confirmation, verifications: table.verifications,
    wire: table.wire, failures: table.failures,
  };
}

export async function startPublicationScenario(challengeId: string, fault: PublicationFault, dedicatedWorker = false) {
  const table = await tableFor('170', challengeId, undefined, { fault, dedicatedWorker });
  livePublications.set(challengeId, table);
  const finance = watchWrite('none', table, false);
  const publication = watchPublication(fault, () => table.funding.facade.readStatus()?.phase);
  try {
    const hand = table.open();
    table.finish();
    const end = await finance.done;
    const probe = finance.readProbe();
    if (end !== 'complete' || !probe) throw new Error('Original D3 archive was not completed.');
    await publication.done;
    const rows = await readRows();
    return { hand, probe, rows, state: liveState(table), timeline: publication.timeline, finance: finance.timeline,
      browser: { userAgent: navigator.userAgent, platform: navigator.platform, origin: location.origin,
        secure: isSecureContext, webLocks: !!navigator.locks }, locks: await readAdmissionLocks() };
  } finally {
    publication.restore();
    finance.restore();
  }
}

export async function retryLivePublication(challengeId: string) {
  const table = livePublications.get(challengeId);
  if (!table) throw new Error('No active publication test challenge.');
  const watch = watchPublication('none', () => table.funding.facade.readStatus()?.phase);
  try {
    const results = await Promise.all([table.funding.reconcilePublication(), table.funding.reconcilePublication()]);
    const rows = await readRows();
    return { results, rows, state: liveState(table), timeline: watch.timeline };
  } finally {
    watch.restore();
  }
}

export async function closeLivePublication(challengeId: string) {
  const table = livePublications.get(challengeId);
  if (!table) throw new Error('No active publication test challenge.');
  await table.close();
  livePublications.delete(challengeId);
}

export async function pauseLivePublication(challengeId: string) {
  const table = livePublications.get(challengeId);
  if (!table) throw new Error('No active publication test challenge.');
  const { requests, locks } = table.requestPause();
  return { requests, locks: await locks };
}

export async function recoverPublication(databaseInstanceId: string, eventId: string, operation: 'read' | 'publish',
  fault: PublicationFault = 'none', concurrent = false, simulateMissingLocks = false) {
  const watch = watchPublication(fault);
  const lockManager = navigator.locks;
  const originalRequest = lockManager.request;
  const locks: { event: string; name: string; held?: Awaited<ReturnType<typeof readAdmissionLocks>>; at: number }[] = [];
  if (concurrent) {
    lockManager.request = (function (name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) {
      locks.push({ event: 'requested', name, at: performance.timeOrigin + performance.now() });
      return originalRequest.call(navigator.locks, name, options, async (lock) => {
        if (lock) {
          locks.push({ event: 'acquired', name, held: await readAdmissionLocks(), at: performance.timeOrigin + performance.now() });
          const barrier = (window as typeof window & { waitForD4ConcurrentLease(): Promise<void> }).waitForD4ConcurrentLease;
          await barrier();
          locks.push({ event: 'released-by-test-barrier', name, held: await readAdmissionLocks(),
            at: performance.timeOrigin + performance.now() });
        }
        return callback(lock);
      });
    }) as LockManager['request'];
  }
  if (simulateMissingLocks) Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  try {
    const recovery = await openHandSettledRecovery(databaseInstanceId);
    const freshC = createChallengeHandLifecycle(createHandFlowRuntimeHost()).facade;
    try {
      const discovery = await recovery.discover();
      const event = discovery.status === 'AVAILABLE' ? discovery.events.find((item) => item.eventId === eventId) : undefined;
      const result = operation === 'publish' ? await event?.publish() : await event?.read();
      const copyResult = event ? await { ...event }.publish() : undefined;
      return { discovery: discovery.status, result, copyResult, freshC: freshC.readStatus(), oldLiveCount: livePublications.size,
        timeline: watch.timeline, locks };
    } finally {
      await recovery.close();
    }
  } finally {
    if (simulateMissingLocks) Reflect.deleteProperty(navigator, 'locks');
    if (concurrent) lockManager.request = originalRequest;
    watch.restore();
  }
}

export async function readNativePublication(probe: FundingSettlementProbe) {
  const database = await databaseConnection();
  try {
    return await new Promise<{
      event?: FundingPublicationRecord; transaction?: FundingPublicationRecord; reference?: FundingPublicationRecord;
      ordinal?: FundingPublicationRecord;
    }>((resolve, reject) => {
      const transaction = database.transaction(allStores, 'readonly');
      const store = transaction.objectStore('handSettledPublications');
      const event = store.get(probe.eventId);
      const linked = store.index('fundingTransactionId').get(probe.settlementTransaction.transactionId);
      let reference: IDBRequest<FundingPublicationRecord> | undefined;
      let ordinal: IDBRequest<FundingPublicationRecord> | undefined;
      event.onsuccess = () => {
        if (event.result) {
          reference = store.index('authorityReference').get(event.result.authorityReference);
          ordinal = store.index('publicationOrdinal').get(event.result.publicationOrdinal);
        }
      };
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve({ event: event.result, transaction: linked.result,
        reference: reference?.result, ordinal: ordinal?.result });
    });
  } finally {
    database.close();
  }
}

export async function damagePublicationSource(kind: 'outbox' | 'receipt' | 'database' | 'event', probe: FundingSettlementProbe) {
  const database = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(allStores, 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve();
      if (kind === 'receipt') {
        transaction.objectStore('fundingTransactions').put({ ...probe.settlementTransaction, planId: 'wrong-plan' });
        return;
      }
      const [storeName, key] = kind === 'database' ? ['meta', 'database'] :
        kind === 'event' ? ['handSettledPublications', probe.eventId] : ['settlementOutbox', probe.eventId];
      const store = transaction.objectStore(storeName);
      const found = store.get(key);
      found.onsuccess = () => {
        const changed = kind === 'database' ? { databaseInstanceId: 'wrong-database' } :
          { normalizedEvent: JSON.stringify({ ...found.result.event, planId: 'wrong-plan' }) };
        store.put({ ...found.result, ...changed });
      };
    });
  } finally {
    database.close();
  }
}
