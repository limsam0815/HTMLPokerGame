import { expect, type Page } from '@playwright/test';
import type { TerminalFundingEvidence } from '../../../Src/domain/funding/FundingTypes';
import type { WorkerActionReply, WorkerDecisionRequest } from '../../../Src/domain/hand/HandWorkerBridge';

interface WireTrace {
  init: Record<string, unknown>[];
  ready: Record<string, unknown>[];
  requests: WorkerDecisionRequest[];
  replies: WorkerActionReply[];
  repeated: string[];
  errors: string[];
}

declare global {
  interface Window { w02Wire: WireTrace }
}

export async function observeNativeWorker(page: Page, repeatFirstRequest = false) {
  await page.addInitScript((repeat) => {
    const wire: WireTrace = { init: [], ready: [], requests: [], replies: [], repeated: [], errors: [] };
    window.w02Wire = wire;
    const observed = new WeakSet<Worker>();
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, ...args: [Record<string, unknown>, Transferable[]?]) {
      if (!observed.has(this)) {
        observed.add(this);
        this.addEventListener('error', (event) => wire.errors.push(event.message));
        this.addEventListener('messageerror', () => wire.errors.push('messageerror'));
        this.addEventListener('message', (event) => {
          if (!event.isTrusted) throw new Error('Expected a native Worker message.');
          if (event.data.type === 'ready') wire.ready.push(event.data);
          else wire.replies.push(event.data);
        });
      }
      const data = structuredClone(args[0]);
      if (data.type) wire.init.push(data);
      else wire.requests.push(data as unknown as WorkerDecisionRequest);
      Reflect.apply(send, this, args);
      if (repeat && !data.type && !wire.repeated.length) {
        wire.repeated.push(String(data.requestId));
        Reflect.apply(send, this, args);
      }
    } as Worker['postMessage'];
  }, repeatFirstRequest);
}

// The host selects the opening fixture. The native Worker has its own crypto realm.
// Q1 uses two aces in button/SB slots 1 and 3 of the round-robin deal.
export async function selectOpening(page: Page, scenario: 'human-button' | 'Q1') {
  await page.addInitScript((opening) => {
    const original = Crypto.prototype.getRandomValues;
    let index = 0;
    Crypto.prototype.getRandomValues = function <T extends ArrayBufferView | null>(value: T): T {
      const result = original.call(this, value as ArrayBufferView<ArrayBuffer>) as T;
      if (!(value instanceof Uint32Array) || value.length !== 1) return result;
      index++;
      if (index === 2) value[0] = opening === 'human-button' ? 0 : 1;
      if (opening === 'Q1' && index >= 3 && index <= 53) {
        const slot = 54 - index;
        value[0] = slot === 25 ? 3 : slot === 12 ? 1 : slot;
      }
      return result;
    };
  }, scenario);
}

export async function readArchive(page: Page) {
  return page.evaluate(async () => new Promise<{
    evidence: TerminalFundingEvidence; counts: number[]; transactionIds: string[];
  }>((resolve, reject) => {
    const open = indexedDB.open('project01-s2-06d-finance');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const stores = ['fundingTransactions', 'settlementEvidence', 'settlementOutbox', 'handSettledPublications'];
      const tx = db.transaction(stores, 'readonly');
      const counts = stores.map((store) => tx.objectStore(store).count());
      const evidence = tx.objectStore('settlementEvidence').getAll();
      const ids = tx.objectStore('fundingTransactions').getAllKeys();
      tx.oncomplete = () => {
        db.close();
        resolve({ evidence: evidence.result[0]?.evidence, counts: counts.map((request) => request.result),
          transactionIds: ids.result.map(String) });
      };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
}

export function matchWorkerActions(wire: WireTrace, archive: Awaited<ReturnType<typeof readArchive>>) {
  const ai = 'D00_N1_AI01';
  const { evidence } = archive;
  expect(wire.errors).toEqual([]);
  expect(wire.init).toHaveLength(1);
  expect(wire.init[0]).toMatchObject({ type: 'init', playerId: ai, seatId: 'P4', bigBlind_u: 2,
    difficultyLevel: 0, profile: { key: '娱乐×菜鸟' }, ability: { model: 'coarse_v1' } });
  expect(Object.keys(wire.init[0]).sort()).toEqual(
    ['type', 'protocol', 'playerId', 'seatId', 'profile', 'ability', 'bigBlind_u', 'difficultyLevel'].sort());
  expect(wire.ready).toEqual([{ type: 'ready', protocol: 1, playerId: ai, seatId: 'P4', profileKey: '娱乐×菜鸟' }]);
  expect(wire.requests.length).toBeGreaterThan(0);
  expect(wire.replies.map((reply) => reply.requestId)).toEqual(wire.requests.map((request) => request.requestId));
  expect(new Set(wire.requests.map((request) => request.requestId)).size).toBe(wire.requests.length);
  const aiReceipts = evidence.actionReceipts.filter(({ identity }) => identity.playerId === ai);
  expect(aiReceipts).toHaveLength(wire.requests.length);
  expect(archive.counts).toEqual([evidence.actionReceipts.length + 3, 1, 1, 1]);
  expect(new Set(archive.transactionIds)).toEqual(new Set(evidence.transactions.map((row) => row.transactionId)));
  return wire.requests.map((request, index) => {
    const { selection } = wire.replies[index];
    const { legal } = request;
    const receipt = aiReceipts[index];
    const action = selection.actionType;
    expect(['fold', 'call', 'check', 'bet', 'raise']).toContain(action);
    expect(legal[(action + 'Available') as keyof typeof legal]).toBe(true);
    const payment = action === 'call' ? legal.callPayment_u
      : selection.targetTo_u === undefined ? 0 : selection.targetTo_u - legal.playerContribution_u;
    const actionId = JSON.stringify([receipt.identity.sessionKey, 'seat', ai, request.requestId]);
    expect(receipt.identity.actionId).toBe(actionId);
    expect(receipt.ownerReceipt.commandId).toBe(actionId);
    const entry = evidence.entries.filter((row) => row.transactionId === receipt.transactionId);
    if (payment) {
      expect(entry).toHaveLength(1);
      expect(entry[0]).toMatchObject({ type: 'ACTION', playerId: ai, amount_u: payment });
    } else {
      expect(entry).toEqual([]);
      expect(receipt.zeroAmountRecord).toMatchObject({ action, amount_u: 0 });
    }
    return { requestId: request.requestId, street: request.hand.street, selection, payment_u: payment,
      handRevision: receipt.ownerReceipt.version.handRevision, ledgerVersion: receipt.committedLedgerVersion,
      rootRevision: receipt.committedRootRevision };
  });
}
