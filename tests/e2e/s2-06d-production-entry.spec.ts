import { expect, test, type Page } from '@playwright/test';

interface TraceEvent {
  readonly event: 'post' | 'message' | 'error' | 'messageerror' | 'terminate';
  readonly worker: number;
  readonly elapsedMs: number;
  readonly data?: unknown;
}

declare global {
  interface Window { d5WorkerTrace: TraceEvent[] }
}

test.use({ launchOptions: { channel: 'msedge' } });

const workerUrls = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const urls: string[] = [];
  workerUrls.set(page, urls);
  page.on('worker', (worker) => urls.push(worker.url()));
  await page.addInitScript(() => {
    const trace: TraceEvent[] = [];
    window.d5WorkerTrace = trace;
    const record = (entry: Omit<TraceEvent, 'elapsedMs'>) => trace.push({ ...entry, elapsedMs: performance.now() });
    const ids = new WeakMap<Worker, number>();
    let next = 0;
    const send = Worker.prototype.postMessage;
    const terminate = Worker.prototype.terminate;
    // Observe the native transport. Neither requests nor responses are substituted.
    Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, Transferable[]?]) {
      if (!ids.has(this)) {
        const worker = ++next;
        ids.set(this, worker);
        this.addEventListener('message', (event) => record({ event: 'message', worker, data: event.data }));
        this.addEventListener('error', (event) => record({ event: 'error', worker, data: {
          message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno,
        } }));
        this.addEventListener('messageerror', () => record({ event: 'messageerror', worker }));
      }
      record({ event: 'post', worker: ids.get(this)!, data: structuredClone(args[0]) });
      return Reflect.apply(send, this, args);
    } as Worker['postMessage'];
    Worker.prototype.terminate = function (this: Worker) {
      record({ event: 'terminate', worker: ids.get(this) ?? 0 });
      terminate.call(this);
    };
  });
  await page.route('**/__d5-worker-harness', (route) => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>W1 Dedicated Worker acceptance</title>',
  }));
  await page.goto('/__d5-worker-harness');
});

test.afterEach(async ({ page, browser }, info) => {
  const evidence = { browser: browser.version(), page: page.url(), test: info.title, workerUrls: workerUrls.get(page),
    trace: await page.evaluate(() => window.d5WorkerTrace) };
  await info.attach('production-dedicated-worker', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  console.log('D5 W1 native Dedicated Worker ' + JSON.stringify(evidence));
});

test('D5-ENT-06 starts the production D0 Worker, observes Ready and obtains a rule-legal real decision', async ({ page }) => {
  const output = await page.evaluate(async () => {
    const { exerciseOfficialWorker } = await import('../../tests/e2e/fixtures/d0-worker-smoke');
    return exerciseOfficialWorker();
  });
  const urls = workerUrls.get(page)!;
  expect(urls).toHaveLength(1);
  expect(new URL(urls[0]).pathname).toMatch(/\/production-ai-worker\.ts$/);
  const trace = await page.evaluate(() => window.d5WorkerTrace);
  expect(trace.filter(({ event }) => event === 'message').map(({ data }) => data)).toEqual([
    { type: 'ready', protocol: 1, playerId: output.playerId, seatId: output.seatId, profileKey: '娱乐×菜鸟' },
    output.reply,
  ]);
  // The host's native listener can settle a Promise before this observer listener runs.
  expect(trace.map(({ event }) => event).sort()).toEqual(['message', 'message', 'post', 'post', 'terminate']);
  expect(output.reply.requestId).toBe(output.requestId);
  expect(output.profile).toBe('娱乐×菜鸟');
  expect(output.ruleAccepted).toBe(true);
});

for (const scenario of ['bad-init', 'decision-before-init'] as const) {
  test('D5-ENT-06 rejects ' + scenario + ' on the real Dedicated Worker', async ({ page }) => {
    const result = await page.evaluate(async (testCase) => {
      const worker = new Worker('/Src/ai/production-ai-worker.ts', { type: 'module' });
      try {
        return await new Promise<{ type: string; reason?: string }>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('The production Worker did not reject invalid input.')), 20_000);
          worker.addEventListener('error', (event) => {
            clearTimeout(timer);
            event.preventDefault();
            resolve({ type: event.type, reason: event.message });
          }, { once: true });
          worker.addEventListener('message', (event) => {
            clearTimeout(timer);
            resolve({ type: 'message', reason: JSON.stringify(event.data) });
          }, { once: true });
          worker.postMessage(testCase === 'bad-init' ? { type: 'init', protocol: -1 }
            : { requestId: 'no-init', hand: {}, betting: {}, legal: {}, history: [] });
        });
      } finally {
        worker.terminate();
      }
    }, scenario);
    expect(result.type, result.reason).toBe('error');
    expect(result.reason).toContain('INVALID_WORKER_INIT');
    const trace = await page.evaluate(() => window.d5WorkerTrace);
    expect(trace.map(({ event }) => event).sort()).toEqual(['error', 'post', 'terminate']);
  });
}
