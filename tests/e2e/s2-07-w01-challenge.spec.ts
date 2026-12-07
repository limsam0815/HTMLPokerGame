import { expect, test, type Page } from '@playwright/test';
import { matchWorkerActions, observeNativeWorker, readArchive, selectOpening } from './fixtures/w02-worker-observer';

test.use({ launchOptions: { channel: 'msedge' } });

const startName = '开始双人 D0 挑战';
const handName = '双人 D0 · 首手';

async function financeCounts(page: Page) {
  return page.evaluate(async () => {
    const name = 'project01-s2-06d-finance';
    if (!(await indexedDB.databases()).some((db) => db.name === name)) return null;
    return await new Promise<number[]>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const stores = ['fundingTransactions', 'settlementEvidence', 'settlementOutbox', 'handSettledPublications'];
        const transaction = db.transaction(stores, 'readonly');
        const counts = stores.map((store) => transaction.objectStore(store).count());
        transaction.oncomplete = () => {
          db.close();
          resolve(counts.map(({ result }) => result));
        };
        transaction.onabort = () => {
          db.close();
          reject(transaction.error);
        };
      };
    });
  });
}

test('built app opens the real D0 hand and reloads without restoring or archiving unfinished play', async ({ page, browser }, info) => {
  await selectOpening(page, 'human-button');
  const pageErrors: string[] = [];
  const workers: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('worker', (worker) => workers.push(worker.url()));
  await page.goto('/');
  const start = page.getByRole('button', { name: startName });
  await start.dblclick();
  const hand = page.getByRole('heading', { name: handName });
  await expect(hand).toHaveAttribute('data-street', 'preflop');
  const challengeId = await hand.getAttribute('data-challenge-id');
  expect(challengeId).toMatch(/^[\da-f-]{36}$/i);
  await expect(hand).toHaveAttribute('data-hand-id', challengeId + '/hand/1');
  await expect(page.getByRole('list', { name: '九个固定座位' }).getByRole('listitem')).toHaveCount(9);
  await expect(page.locator('[data-escrow-u="3"]')).toHaveText('30');
  await expect(page.getByText('盲注 10 / 20 · 整局固定', { exact: false })).toBeVisible();
  const human = page.locator('[data-seat="P0"][data-player="human"]');
  const ai = page.locator('[data-seat="P4"][data-player="D00_N1_AI01"]');
  await expect(ai).toContainText('娱乐×菜鸟');
  const actor = await hand.getAttribute('data-actor');
  expect(actor).toBe('human');
  const button = human;
  const bigBlind = ai;
  await expect(button).toContainText('BTN/SB');
  await expect(button).toHaveAttribute('data-initial-u', '200');
  await expect(button).toHaveAttribute('data-paid-u', '1');
  await expect(button).toHaveAttribute('data-available-u', '199');
  await expect(bigBlind).toContainText('BB');
  await expect(bigBlind).toHaveAttribute('data-initial-u', '200');
  await expect(bigBlind).toHaveAttribute('data-paid-u', '2');
  await expect(bigBlind).toHaveAttribute('data-available-u', '198');
  const cards = await page.locator('[data-card]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-card')));
  expect(cards).toHaveLength(2);
  expect(new Set(cards).size).toBe(2);
  await expect(page.getByRole('status')).toHaveText('轮到你行动');
  const unfinishedRows = await financeCounts(page);
  expect(unfinishedRows).toEqual([0, 0, 0, 0]);
  expect(workers).toHaveLength(1);
  expect(workers[0]).toContain('production-ai-worker');
  expect(pageErrors).toEqual([]);
  await info.attach('first-hand', { body: await page.screenshot(), contentType: 'image/png' });
  console.log(JSON.stringify({ browser: browser.version(), url: page.url(), challengeId, actor, unfinishedRows, workers }));

  await page.reload();
  await expect(start).toBeEnabled();
  await expect(hand).toHaveCount(0);
  expect(await financeCounts(page)).toEqual([0, 0, 0, 0]);
  await start.click();
  await expect(hand).toHaveAttribute('data-challenge-id', /.+/);
  expect(await hand.getAttribute('data-challenge-id')).not.toBe(challengeId);
  await expect(page.locator('[data-escrow-u="3"]')).toBeVisible();
});

test('built app reports a missing signed source then retries through the same entry', async ({ page }) => {
  await selectOpening(page, 'human-button');
  await page.route(/96.*\.json$/, (route) => route.abort(), { times: 1 });
  await page.goto('/');
  const start = page.getByRole('button', { name: startName });
  await start.click();
  await expect(page.getByRole('alert')).toContainText('OFFICIAL_CONFIG_UNAVAILABLE');
  expect(await financeCounts(page)).toBeNull();
  await start.click();
  await expect(page.getByRole('heading', { name: handName })).toBeVisible();
  await expect(page.locator('[data-escrow-u="3"]')).toBeVisible();
  expect(await financeCounts(page)).toEqual([0, 0, 0, 0]);
});

test('built app archives and publishes one settled hand after a genuine human fold', async ({ page, browser }, info) => {
  const start = page.getByRole('button', { name: startName });
  const fold = page.getByRole('button', { name: '弃牌' });
  const hand = page.getByRole('heading', { name: handName });
  await selectOpening(page, 'human-button');
  await page.goto('/');
  await start.click();
  await expect(hand).toBeVisible();
  await expect(fold).toBeVisible();
  const challengeId = await hand.getAttribute('data-challenge-id');
  await fold.click();
  await expect(page.getByRole('status')).toHaveText('首手已结算并归档');
  await expect(page.locator('[data-escrow-u="0"]')).toHaveText('0');
  await expect(page.locator('[data-seat="P0"]')).toHaveAttribute('data-available-u', '199');
  await expect(page.locator('[data-seat="P4"]')).toHaveAttribute('data-available-u', '201');
  const settledRows = await financeCounts(page);
  if (!settledRows) throw new Error('The production finance database disappeared after settlement.');
  expect(settledRows[0]).toBeGreaterThanOrEqual(1);
  expect(settledRows.slice(1)).toEqual([1, 1, 1]);
  await info.attach('settled-hand', { body: await page.screenshot(), contentType: 'image/png' });
  await page.reload();
  await expect(start).toBeEnabled();
  await expect(hand).toHaveCount(0);
  expect(await financeCounts(page)).toEqual(settledRows);
  console.log(JSON.stringify({ browser: browser.version(), challengeId, settledRows, afterReload: await financeCounts(page) }));
});

test('built Q1 Worker decision moves chips exactly once and the human can finish the hand', async ({ page, browser }) => {
  await selectOpening(page, 'Q1');
  await observeNativeWorker(page, true);
  const urls: string[] = [];
  page.on('worker', (worker) => urls.push(worker.url()));
  await page.goto('/');
  await page.getByRole('button', { name: startName }).click();
  await expect(page.getByRole('status')).toHaveText('轮到你行动');
  const wire = await page.evaluate(() => window.w02Wire);
  expect(wire.requests).toHaveLength(1);
  const [request] = wire.requests;
  expect(request.hand.positionSnapshot.buttonPlayerId).toBe('D00_N1_AI01');
  expect(request.hand.ownHoleCards.map(({ rank }) => rank)).toEqual([14, 14]);
  const { actionType, targetTo_u } = wire.replies[0].selection;
  expect(['call', 'raise']).toContain(actionType);
  if (actionType === 'raise') expect(targetTo_u).toBe(4);
  const payment = actionType === 'raise' ? 3 : 1;
  await expect(page.locator('[data-escrow-u]')).toHaveAttribute('data-escrow-u', String(3 + payment));
  await expect(page.locator('[data-seat="P4"]')).toHaveAttribute('data-available-u', String(199 - payment));
  await page.getByRole('button', { name: '弃牌' }).click();
  await expect(page.getByRole('status')).toHaveText('首手已结算并归档');
  await expect(page.locator('[data-escrow-u]')).toHaveAttribute('data-escrow-u', '0');
  const archive = await readArchive(page);
  const finalWire = await page.evaluate(() => window.w02Wire);
  const actions = matchWorkerActions(finalWire, archive);
  expect(finalWire.repeated).toEqual([request.requestId]);
  expect(actions[0].payment_u).toBe(payment);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toContain('production-ai-worker');
  console.log('W02 Q1', JSON.stringify({ browser: browser.version(), worker: urls[0], ready: finalWire.ready,
    duplicateRequest: finalWire.repeated, actions, counts: archive.counts, totals: archive.evidence.plan.totals,
    accounts: archive.evidence.settlementReceipt.accounts }));
});
