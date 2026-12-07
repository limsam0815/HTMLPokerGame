import { expect, test, type Page } from '@playwright/test';
import type { ProductionChallenge } from '../../Src/app/production-challenge';
import type { WorkerDecisionRequest } from '../../Src/domain/hand/HandWorkerBridge';
import { readArchive, selectOpening } from './fixtures/w02-worker-observer';

interface HandAudit {
  phase: string;
  cursor: number;
  events: string[];
  transactions: string[];
  ledgerVersion: number;
  rootRevision: number;
  held_u: number;
  escrowStatus: string;
  balances: number[];
  pendingEvents: number;
}

interface TransportAudit {
  before?: HandAudit;
  requestId?: string;
  ownCardsBefore?: string[];
  nativeError?: string;
  normalReplies: number;
  ready: number;
  terminations: number;
  lateDeliveries: number;
}

declare global {
  interface Window {
    fix01ReadAudit(): HandAudit;
    fix01ReadView: ProductionChallenge['read'];
    fix01Transport: TransportAudit;
    fix01SendLate(): void;
  }
}

// Only the isolated test origin sees these export wrappers. Each forwards to the
// unmodified ES module, retaining the existing read capabilities for its own page.
async function observeAssembly(page: Page) {
  await page.route((url) => url.pathname === '/Src/app/challenge-funding.ts' && !url.searchParams.has('fix01-original'),
    (route) => route.fulfill({ contentType: 'text/javascript', body: `
      import { createPersistentChallengeFunding as create } from '/Src/app/challenge-funding.ts?fix01-original';
      export * from '/Src/app/challenge-funding.ts?fix01-original';
      export async function createPersistentChallengeFunding(options) {
        const funding = await create(options);
        window.fix01ReadAudit = () => {
          const root = funding.readFunding();
          const timeline = funding.facade.readEvents(null);
          if (!timeline.ok) throw new Error(timeline.code);
          return { phase: funding.facade.readStatus().phase, cursor: timeline.nextCursor.seq,
            events: timeline.events.map(event => event.type),
            transactions: root.transactions.map(tx => tx.receipt.identity.type), ledgerVersion: root.ledgerVersion,
            rootRevision: root.rootRevision, held_u: root.escrows[0].held_u, escrowStatus: root.escrows[0].status,
            balances: root.accounts.map(account => account.available_u), pendingEvents: root.pendingEvents.length };
        };
        return funding;
      }` }));
  await page.route((url) => url.pathname === '/Src/app/production-challenge.ts' && !url.searchParams.has('fix01-original'),
    (route) => route.fulfill({ contentType: 'text/javascript', body: `
      import { createProductionChallengeStarter as starter } from '/Src/app/production-challenge.ts?fix01-original';
      export * from '/Src/app/production-challenge.ts?fix01-original';
      export function createProductionChallengeStarter() {
        const { start } = starter();
        return { async start(selection) {
          const challenge = await start(selection);
          window.fix01ReadView = challenge.read;
          return challenge;
        } };
      }` }));
}

test.use({ launchOptions: { channel: 'msedge' } });

test('FIX01 rejects a corrupted private card on the native Worker without executing or funding any action', async ({
  page, browser,
}, info) => {
  await selectOpening(page, 'Q1');
  await observeAssembly(page);
  let closed = false;
  const urls: string[] = [];
  page.on('worker', (worker) => {
    urls.push(worker.url());
    worker.on('close', () => { closed = true; });
  });
  await page.addInitScript(() => {
    const transport: TransportAudit = { normalReplies: 0, ready: 0, terminations: 0, lateDeliveries: 0 };
    window.fix01Transport = transport;
    const post = Worker.prototype.postMessage;
    const terminate = Worker.prototype.terminate;
    Worker.prototype.terminate = function () {
      transport.terminations++;
      terminate.call(this);
    };
    Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, Transferable[]?]) {
      const message = args[0] as { type?: string } & WorkerDecisionRequest;
      if (message.type === 'init') {
        this.addEventListener('message', (event) => {
          if (!event.isTrusted) { transport.lateDeliveries++; return; }
          if (event.data.type === 'ready') transport.ready++;
          else transport.normalReplies++;
        });
        this.addEventListener('error', (event) => { if (event.isTrusted) transport.nativeError = event.message; });
      } else if (!transport.requestId && message.requestId) {
        transport.requestId = message.requestId;
        transport.before = window.fix01ReadAudit();
        const [first, second] = message.hand.ownHoleCards;
        transport.ownCardsBefore = [first.id, second.id];
        // Keep the real request ID, envelope, actor, amounts, and card count.
        args[0] = { ...message, hand: { ...message.hand, ownHoleCards: [first, first] } };
        window.fix01SendLate = () => this.dispatchEvent(new MessageEvent('message', {
          data: { requestId: message.requestId, selection: { actionType: 'call' } },
        }));
      }
      return Reflect.apply(post, this, args);
    } as Worker['postMessage'];
  });
  await page.goto('/');
  await page.getByRole('button', { name: '开始双人 D0 挑战' }).click();
  await expect(page.getByRole('status')).toHaveText('首手已暂停（INVALID_D0_CARD_MODEL）');
  await expect.poll(() => closed).toBe(true);
  const beforeLate = await page.evaluate(() => ({
    wire: window.fix01Transport, ledger: window.fix01ReadAudit(), view: window.fix01ReadView(),
  }));
  expect(urls).toHaveLength(1);
  expect(urls[0]).toContain('production-ai-worker');
  expect(beforeLate.wire).toMatchObject({ ready: 1, normalReplies: 0, terminations: 1, lateDeliveries: 0 });
  expect(beforeLate.wire.nativeError).toMatch(/\bINVALID_D0_CARD_MODEL$/);
  expect(new Set(beforeLate.wire.ownCardsBefore).size).toBe(2);
  expect(beforeLate.view).toMatchObject({ workerFailure: 'INVALID_D0_CARD_MODEL', phase: 'FROZEN',
    next: 'AwaitAction', held_u: 3, currentActorId: 'D00_N1_AI01', canFold: false });
  expect(beforeLate.ledger).toMatchObject({ phase: 'WAITING', escrowStatus: 'OPEN', held_u: 3, pendingEvents: 0,
    transactions: ['INITIALIZE', 'OPEN_HAND'], events: ['HoleCardsDealt'] });
  expect(beforeLate.ledger).toEqual(beforeLate.wire.before);
  expect([...beforeLate.ledger.balances].sort((a, b) => a - b)).toEqual([198, 199]);
  expect((await readArchive(page)).counts).toEqual([0, 0, 0, 0]);
  await page.evaluate(() => window.fix01SendLate());
  const afterLate = await page.evaluate(() => ({
    wire: window.fix01Transport, ledger: window.fix01ReadAudit(), view: window.fix01ReadView(),
  }));
  expect(afterLate.wire).toMatchObject({ normalReplies: 0, lateDeliveries: 1, terminations: 1 });
  expect(afterLate.ledger).toEqual(beforeLate.ledger);
  expect(afterLate.view).toEqual(beforeLate.view);
  const counts = (await readArchive(page)).counts;
  expect(counts).toEqual([0, 0, 0, 0]);
  const evidence = { browser: browser.version(), workerUrl: urls[0], closed, request: afterLate.wire,
    afterFailure: beforeLate.ledger, afterLate: afterLate.ledger, publicPhase: afterLate.view.phase, archiveCounts: counts };
  await info.attach('fix01-original-hand-and-ledger', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  console.log('FIX01 corrupt native Worker decision', JSON.stringify(evidence));
});
