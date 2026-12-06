import { expect, test, type Page } from '@playwright/test';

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
  expect(['human', 'D00_N1_AI01']).toContain(actor);
  const button = actor === 'human' ? human : ai;
  const bigBlind = actor === 'human' ? ai : human;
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
  await expect(page.getByRole('status')).toHaveText(actor === 'human' ? '轮到你行动' : '等待正式 AI Worker 接入');
  const unfinishedRows = await financeCounts(page);
  expect(unfinishedRows).toEqual([0, 0, 0, 0]);
  expect(workers).toEqual([]);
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
  // Use native, unbiased initial buttons. Reload unfinished hands until the human is the first actor.
  await page.goto('/');
  for (let attempt = 0; attempt < 24; attempt++) {
    await start.click();
    await expect(hand).toBeVisible();
    if (await fold.isVisible()) break;
    await page.reload();
  }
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
