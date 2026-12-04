import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type * as FundingBrowser from './fixtures/s2-06d-funding-browser';
import type {
  refuseUntrustedEvidence, runScenario, mutateDatabase, readRows,
  startContinuationScenario, verifyProbe,
} from './fixtures/s2-06d-funding-browser';
import type {
  changeAdmissionArchive, closeAdmissionChallenge, observeChallengeAdmission, readAdmissionArchive, readAdmissionLocks,
  settleAdmissionChallenge, startAdmissionChallenge,
} from './fixtures/s2-06d-funding-browser';

type Scenario = Awaited<ReturnType<typeof runScenario>>;
type Probe = NonNullable<Scenario['probe']>;

test.use({ launchOptions: { channel: 'msedge' } });

async function openOrigin(page: Page) {
  await page.route('**/d3-test', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>D3 native IndexedDB test</title>',
  }));
  await page.goto('/d3-test');
}

async function scenario(page: Page, info: TestInfo, vector: Parameters<typeof runScenario>[0],
  fault: Parameters<typeof runScenario>[1], retryAborted = false) {
  await openOrigin(page);
  const output: Scenario = await page.evaluate(async ({ vector, fault, retryAborted }) => {
    // The callback runs in the browser at the Vite origin.
    // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
    const fixture: { runScenario: typeof runScenario } = await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return fixture.runScenario(vector, fault, retryAborted);
  }, { vector, fault, retryAborted });
  await info.attach('native-indexeddb', { contentType: 'application/json', body: JSON.stringify(output, null, 2) });
  console.log('D3 native IndexedDB ' + JSON.stringify({
    vector, fault, browserVersion: page.context().browser()?.version(), ...output.browser,
    end: output.end, status: output.status?.status, verification: output.verification, timeline: output.timeline,
    receipt: output.probe?.evidence.evidence,
  }));
  expect(output.browser).toMatchObject({ isSecureContext: true, webLocks: true });
  return output;
}

function probeOf(output: Scenario): Probe {
  if (!output.probe) throw new Error('Expected exact original write batch.');
  return output.probe;
}

function expectBeforeCompletion(output: Scenario, end: 'complete' | 'abort') {
  expect(output.attempts).toEqual(['readwrite']);
  expect(output.end).toBe(end);
  expect(output.timeline).toContainEqual(expect.objectContaining({
    event: end, ledgerVersion: output.before.ledgerVersion, rootRevision: output.before.rootRevision,
    escrow: output.before.escrows[0].held_u,
  }));
  for (const observation of output.timeline.filter(({ event }) => event === 'request-success')) {
    expect(observation).toMatchObject({ ledgerVersion: output.before.ledgerVersion, rootRevision: output.before.rootRevision,
      escrow: output.before.escrows[0].held_u, receipt: 'PENDING' });
  }
}

function expectCommitted(output: Scenario) {
  expectBeforeCompletion(output, 'complete');
  expect(output.verification).toMatchObject({ status: 'COMMITTED', databaseInstanceId: probeOf(output).databaseInstanceId });
  expect(output.after).toMatchObject({ ledgerVersion: output.before.ledgerVersion + 1, rootRevision: output.before.rootRevision + 1,
    escrows: [{ held_u: 0, status: 'SETTLED' }] });
  expect(output.status).toMatchObject({ status: 'COMMITTED_UNPUBLISHED' });
  expect(output.ports.receipt).toBe('COMMITTED_UNPUBLISHED');
  expect(output.cStatus).toMatchObject({ phase: 'READY' });
  expect(output.continuation.ok).toBe(false);
  expect(output.repeated).toBe(true);
  expect(output.rows.settlementEvidence).toHaveLength(1);
  expect(output.rows.settlementOutbox).toHaveLength(1);
  expect(output.rows.handSettledPublications).toEqual([]);
  expect(output.rows.fundingTransactions.filter(({ kind }) => kind === 'SETTLE_HAND')).toHaveLength(1);
}

function balances(output: Scenario['after']) {
  return Object.fromEntries(output.accounts.map(({ playerId, available_u }) => [playerId, available_u]));
}

test('archives the official 170u vector atomically and leaves C READY', async ({ page }, info) => {
  const output = await scenario(page, info, '170', 'none');
  expectCommitted(output);
  const probe = probeOf(output);
  const { evidence, outbox } = probe;
  expect(output.ports).toMatchObject({ original: 'READY', copy: 'UNAUTHORIZED' });
  expect(output.authority.bridge).toContain('prepareAction');
  expect(output.authority.bridge).not.toContain('settlement');
  expect(output.authority.facade.sort()).toEqual(
    ['readEvents', 'readOwnHand', 'readPublic', 'readStatus', 'requestAction', 'requestContinue', 'requestOpenHand'],
  );
  expect(balances(output.before)).toEqual({ human: 10, 'ai-1': 0, 'ai-2': 0 });
  expect(balances(output.after)).toEqual({ human: 40, 'ai-1': 80, 'ai-2': 60 });
  expect(evidence.evidence.plan.contributions).toEqual([
    { playerId: 'human', handContribution_u: 90 }, { playerId: 'ai-1', handContribution_u: 60 },
    { playerId: 'ai-2', handContribution_u: 20 },
  ]);
  expect(evidence.evidence.plan.totals).toEqual({
    totalContributions_u: 170, totalPots_u: 140, totalRefunds_u: 30, totalPayouts_u: 140,
  });
  expect(evidence.evidence.entries.filter(({ type }) => type !== 'INITIALIZE')).toMatchObject([
    { type: 'BLIND', playerId: 'ai-1', amount_u: 1 }, { type: 'BLIND', playerId: 'ai-2', amount_u: 2 },
    { type: 'ACTION', playerId: 'human', amount_u: 90 }, { type: 'ACTION', playerId: 'ai-1', amount_u: 59 },
    { type: 'ACTION', playerId: 'ai-2', amount_u: 18 }, { type: 'REFUND', playerId: 'human', amount_u: 30,
      fromThreshold_u: 60, throughThreshold_u: 90 },
    { type: 'PAYOUT', potIndex: 0, playerId: 'ai-2', amount_u: 60 },
    { type: 'PAYOUT', potIndex: 1, playerId: 'ai-1', amount_u: 80 },
  ]);
  expect(evidence.evidence.transactions.map(({ receipt }) => receipt.identity.type))
    .toEqual(['INITIALIZE', 'OPEN_HAND', 'ACTION', 'ACTION', 'ACTION', 'SETTLE_HAND']);
  expect(evidence.evidence.idempotency.map(({ transactionId }) => transactionId))
    .toEqual(evidence.evidence.transactions.map(({ transactionId }) => transactionId));
  expect(evidence.evidence.actionReceipts).toHaveLength(3);
  for (const receipt of evidence.evidence.actionReceipts) {
    expect(receipt.ownerReceipt).toMatchObject({ commandId: receipt.identity.actionId, version: {
      sessionKey: output.hand.sessionKey, handId: output.hand.handId,
    } });
    expect(evidence.evidence.transactions.find((row) => row.transactionId === receipt.transactionId)?.receipt)
      .toMatchObject({ identity: receipt.identity, entryIds: receipt.entryIds, normalizedRequest: receipt.normalizedRequest });
  }
  expect(evidence.evidence.openingReceipt.openingReceipt).toMatchObject({ version: {
    sessionKey: output.hand.sessionKey, handId: output.hand.handId,
  } });
  expect(JSON.parse(outbox.normalizedEvent)).toEqual(outbox.event);
  expect(outbox.event).toMatchObject({
    type: 'HandSettled', schemaVersion: 1, eventId: probe.eventId, ...output.hand,
    fundingTransactionId: probe.settlementTransaction.transactionId,
    committedLedgerVersion: output.after.ledgerVersion, committedRootRevision: output.after.rootRevision,
    finalAccounts: output.after.accounts,
  });
});

for (const fault of ['abort', 'constraint', 'revoke-before-write'] as const) {
  test(`keeps the old ledger after native ${fault}`, async ({ page }, info) => {
    const output = await scenario(page, info, '170', fault);
    expectBeforeCompletion(output, 'abort');
    expect(output.after).toEqual(output.before);
    expect(output.rows.settlementEvidence).toEqual([]);
    expect(output.rows.settlementOutbox).toEqual([]);
    expect(output.rows.fundingTransactions).toEqual([]);
    expect(output.rows.handSettledPublications).toEqual([]);
    expect(output.continuation.ok).toBe(false);
    if (fault === 'revoke-before-write') {
      expect(output.timeline.some(({ event }) => event === 'add')).toBe(false);
      expect(output.timeline).toContainEqual(expect.objectContaining({ event: 'revoked-before-first-write' }));
    } else {
      expect(output.timeline).toContainEqual(expect.objectContaining({ event: 'request-success' }));
      expect(output.status.status).toBe('PENDING');
      expect(output.verification).toMatchObject({ status: 'UNKNOWN' });
      if (fault === 'constraint') {
        expect(output.timeline).toContainEqual(expect.objectContaining({ event: 'error', detail: 'ConstraintError' }));
      }
    }
  });
}

test('confirms NOT_COMMITTED by same-database readonly proof after the original native write ends', async ({ page }, info) => {
  const output = await scenario(page, info, '170', 'abort', true);
  const { retry, timeline, rows, status } = output;
  if (!retry) throw new Error('Expected the original C binding to retry.');
  expect(timeline.filter(({ event }) => ['abort', 'same-connection-readonly', 'same-connection-readonly-complete', 'complete'].includes(event))
    .map(({ event }) => event)).toEqual(['abort', 'same-connection-readonly', 'same-connection-readonly-complete', 'complete']);
  expect(status).toMatchObject({ status: 'PENDING' });
  expect(rows.fundingTransactions).toEqual([]);
  expect(rows.settlementEvidence).toEqual([]);
  expect(rows.settlementOutbox).toEqual([]);
  expect(retry).toMatchObject({ end: 'complete', originalRootPreserved: true, attempts: ['readwrite', 'readwrite'],
    status: { status: 'COMMITTED_UNPUBLISHED' } });
  expect(retry.probe).toEqual(probeOf(output));
  expect(retry.rows.fundingTransactions.filter(({ kind }) => kind === 'SETTLE_HAND')).toHaveLength(1);
  expect(retry.rows.settlementEvidence).toHaveLength(1);
  expect(retry.rows.settlementOutbox).toHaveLength(1);
  expect(retry.rows.handSettledPublications).toEqual([]);
  expect(retry.after.rootRevision).toBe(output.before.rootRevision + 1);
  console.log('D3 same-database ended attempt ' + JSON.stringify({ timeline, status, retryStatus: retry.status.status }));
});

test('refuses archive evidence and copied evidence before opening native writes', async ({ page }, info) => {
  const output = await scenario(page, info, '170', 'abort');
  const result = await page.evaluate(async (rawEvidence) => {
    const fixture: { refuseUntrustedEvidence: typeof refuseUntrustedEvidence } =
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return fixture.refuseUntrustedEvidence(JSON.parse(rawEvidence));
  }, JSON.stringify(probeOf(output).evidence.evidence));
  expect(result).toMatchObject({ copied: { status: 'UNAVAILABLE' }, archived: { status: 'UNAVAILABLE' }, writes: 0,
    rows: { fundingTransactions: [], settlementEvidence: [], settlementOutbox: [], handSettledPublications: [] } });
});

test('observes native complete after post-enqueue revocation and projects original money once', async ({ page }, info) => {
  const output = await scenario(page, info, '170', 'revoke-after-write');
  expectCommitted(output);
  expect(output.timeline).toContainEqual(expect.objectContaining({ event: 'revoked-after-first-write-success' }));
  expect(balances(output.after)).toEqual({ human: 40, 'ai-1': 80, 'ai-2': 60 });
});

async function checkFromPage(page: Page, probe: Probe, action?: Parameters<typeof mutateDatabase>[0]) {
  return page.evaluate(async ({ rawProbe, action }) => {
    const fixture: { verifyProbe: typeof verifyProbe; mutateDatabase: typeof mutateDatabase; readRows: typeof readRows } =
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    const probe: Parameters<typeof verifyProbe>[0] = JSON.parse(rawProbe);
    if (action) await fixture.mutateDatabase(action, probe);
    const result = await fixture.verifyProbe(probe);
    return { result, rows: action === 'delete' ? undefined : await fixture.readRows(), origin: location.origin };
  }, { rawProbe: JSON.stringify(probe), action });
}

test('verifies the original settlement after native complete, a lost callback and the same-origin refresh', async ({ page }, info) => {
  const output = await scenario(page, info, '170', 'drop-complete');
  expectBeforeCompletion(output, 'complete');
  expect(output.timeline).toContainEqual(expect.objectContaining({ event: 'dropped-complete-handler' }));
  expect(output.after).toEqual(output.before);
  expect(output.continuation.ok).toBe(false);
  expect(output.cStatus?.phase).toBe('READY');
  const probe = probeOf(output);
  await page.reload();
  const restored = await checkFromPage(page, probe);
  expect(restored.origin).toBe(output.browser.origin);
  expect(restored.result).toMatchObject({ status: 'COMMITTED', databaseInstanceId: probe.databaseInstanceId });
  expect(restored.rows).toEqual(output.rows);
  expect(restored.rows?.handSettledPublications).toEqual([]);
  await info.attach('reloaded-original-evidence', { contentType: 'application/json', body: JSON.stringify(restored, null, 2) });
  console.log('D3 same-origin reload ' + JSON.stringify({ origin: restored.origin, result: restored.result,
    transactionId: probe.settlementTransaction.transactionId, idempotencyKey: probe.idempotencyKey, eventId: probe.eventId }));
});

for (const action of ['partial', 'identity', 'delete'] as const) {
  test(`keeps a ${action} original database result unavailable across refresh`, async ({ page }, info) => {
    const output = await scenario(page, info, '170', action === 'identity' ? 'abort' : 'none');
    const probe = probeOf(output);
    await page.reload();
    const checked = await checkFromPage(page, probe, action);
    expect(checked.origin).toBe(output.browser.origin);
    expect(['UNKNOWN', 'UNAVAILABLE']).toContain(checked.result.status);
    if (action === 'partial') {
      expect(checked.rows?.settlementEvidence).toHaveLength(1);
      expect(checked.rows?.settlementOutbox).toEqual([]);
    }
    if (action === 'identity') expect(checked.rows?.fundingTransactions).toEqual([]);
    if (action === 'delete') expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
    await info.attach('unavailable-original-evidence', { contentType: 'application/json',
      body: JSON.stringify(checked, null, 2) });
    console.log('D3 unavailable original ' + JSON.stringify({ action, ...checked }));
  });
}

test('archives a zero-amount Fold and keeps the unmatched blind refund independent', async ({ page }, info) => {
  const output = await scenario(page, info, 'fold', 'none');
  expectCommitted(output);
  const { evidence } = probeOf(output);
  expect(evidence.evidence.actionReceipts).toMatchObject([{ zeroAmountRecord: { action: 'fold', amount_u: 0 } }]);
  expect(evidence.evidence.entries.filter(({ type }) => type === 'REFUND' || type === 'PAYOUT')).toMatchObject([
    { type: 'REFUND', playerId: 'ai-1', amount_u: 1 }, { type: 'PAYOUT', playerId: 'ai-1', amount_u: 2, potIndex: 0 },
  ]);
});

test('archives a tied pool and every zero-amount Check', async ({ page }, info) => {
  const output = await scenario(page, info, 'check', 'none');
  expectCommitted(output);
  const { evidence } = probeOf(output);
  expect(evidence.evidence.actionReceipts.flatMap(({ zeroAmountRecord }) => zeroAmountRecord ? [zeroAmountRecord.action] : []))
    .toEqual(Array(7).fill('check'));
  expect(evidence.evidence.plan.pots).toMatchObject([{ potIndex: 0, amount_u: 4,
    payouts: [{ amount_u: 2 }, { amount_u: 2 }] }]);
});

test('archives three independent pots and the original unmatched 300u refund', async ({ page }, info) => {
  const output = await scenario(page, info, 'four', 'none');
  expectCommitted(output);
  expect(balances(output.after)).toEqual({ human: 300, 'ai-1': 320, 'ai-2': 360, 'ai-3': 600 });
  expect(probeOf(output).evidence.evidence.entries.filter(({ type }) => type === 'REFUND' || type === 'PAYOUT')).toMatchObject([
    { type: 'REFUND', playerId: 'human', amount_u: 300 },
    { type: 'PAYOUT', playerId: 'ai-1', amount_u: 320, potIndex: 0 },
    { type: 'PAYOUT', playerId: 'ai-2', amount_u: 360, potIndex: 1 },
    { type: 'PAYOUT', playerId: 'ai-3', amount_u: 600, potIndex: 2 },
  ]);
});

test('archives separate odd-chip records for tied pots and retains the folded player contribution', async ({ page }, info) => {
  const output = await scenario(page, info, 'odd', 'none');
  expectCommitted(output);
  const { evidence } = probeOf(output).evidence;
  expect(evidence.plan.contributions).toContainEqual({ playerId: 'ai-1', handContribution_u: 6 });
  expect(evidence.plan.pots.map(({ amount_u, payouts }) =>
    [amount_u, Object.fromEntries(payouts.map(({ playerId, amount_u }) => [playerId, amount_u]))]))
    .toEqual([[15, { 'ai-2': 3, 'ai-4': 4, human: 4, 'ai-3': 4 }], [9, { 'ai-2': 4, human: 5 }]]);
  expect(evidence.entries.filter(({ type }) => type === 'PAYOUT')).toHaveLength(6);
});

async function admissionFixture(page: Page) {
  await openOrigin(page);
  return page.evaluateHandle(async () => {
    const fixture: {
      changeAdmissionArchive: typeof changeAdmissionArchive;
      closeAdmissionChallenge: typeof closeAdmissionChallenge;
      observeChallengeAdmission: typeof observeChallengeAdmission;
      readAdmissionArchive: typeof readAdmissionArchive;
      readAdmissionLocks: typeof readAdmissionLocks;
      readRows: typeof readRows;
      settleAdmissionChallenge: typeof settleAdmissionChallenge;
      startAdmissionChallenge: typeof startAdmissionChallenge;
    } =
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return fixture;
  });
}

type AdmissionResult = Awaited<ReturnType<typeof startAdmissionChallenge>>;
type AdmissionArchive = Awaited<ReturnType<typeof readAdmissionArchive>>;
type AdmissionSettlement = Awaited<ReturnType<typeof settleAdmissionChallenge>>;

function expectAdmitted(result: AdmissionResult) {
  expect(result).toMatchObject({ ok: true, assembly: [
    'readStartingStack:human', 'readStartingStack:ai-1', 'readStartingStack:ai-2', 'createLifecycle', 'registerChallenge',
  ] });
  if (!result.ok) throw new Error(`Unexpected admission refusal for ${result.challengeId}: ${result.code}`);
  expect(result.openingReceipt).toBeUndefined();
  return result;
}

function expectAdmissionRefused(result: AdmissionResult) {
  expect(result).toMatchObject({ ok: false, code: 'FUNDING_OWNERSHIP_UNAVAILABLE', assembly: [] });
}

function expectLocks(locks: Awaited<ReturnType<typeof readAdmissionLocks>>, databaseInstanceId: string, challengeIds: string[]) {
  const names = challengeIds.map((id) => JSON.stringify(['s2-06d-v1', 'challenge-lock', databaseInstanceId, id]));
  expect(locks.held.map(({ name }) => name).sort()).toEqual(names.sort());
  expect(locks.held.every(({ mode }) => mode === 'exclusive')).toBe(true);
  expect(locks.pending).toEqual([]);
}

function expectOriginalArchive(settlement: AdmissionSettlement, archive: AdmissionArchive) {
  const { hand, probe, verification, status } = settlement;
  expect(status).toBe('COMMITTED_UNPUBLISHED');
  expect(verification).toEqual({ status: 'COMMITTED', databaseInstanceId: probe.databaseInstanceId });
  expect(hand).toMatchObject({ challengeId: probe.challengeId, sessionKey: probe.sessionKey, handId: probe.handId });
  expect(archive.meta).toMatchObject({ databaseInstanceId: probe.databaseInstanceId, nextPublicationOrdinal: 1 });
  expect(archive.transactions).toEqual([...probe.transactions, probe.settlementTransaction]
    .map((row) => ({ primary: row, idempotency: row })));
  expect(archive.evidence).toEqual({ primary: probe.evidence, hand: probe.evidence });
  expect(archive.outbox).toEqual({ primary: probe.outbox, transaction: probe.outbox });
}

function readOriginalArchive(browser: Awaited<ReturnType<typeof admissionFixture>>, settlement: AdmissionSettlement) {
  return browser.evaluate((fixture, rawProbe) => fixture.readAdmissionArchive(JSON.parse(rawProbe)),
    JSON.stringify(settlement.probe));
}

function changeOriginalArchive(browser: Awaited<ReturnType<typeof admissionFixture>>, settlement: AdmissionSettlement,
  change: Parameters<typeof changeAdmissionArchive>[0]) {
  return browser.evaluate((fixture, { change, rawProbe }) => fixture.changeAdmissionArchive(change, JSON.parse(rawProbe)),
    { change, rawProbe: JSON.stringify(settlement.probe) });
}

async function attachAdmission(info: TestInfo, observation: unknown) {
  await info.attach('native-challenge-admission', { contentType: 'application/json', body: JSON.stringify(observation, null, 2) });
}

test('admits a distinct challenge after close and preserves both original archives and indexes', async ({ page }, info) => {
  const browser = await admissionFixture(page);
  const challengeA = 'd3-admission-sequential-a';
  const challengeB = 'd3-admission-sequential-b';
  const startA = expectAdmitted(await browser.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeA));
  const locksA = await browser.evaluate((fixture) => fixture.readAdmissionLocks());
  expectLocks(locksA, startA.databaseInstanceId, [challengeA]);
  const first = await browser.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeA);
  await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeA);
  const released = await browser.evaluate((fixture) => fixture.readAdmissionLocks());
  expectLocks(released, startA.databaseInstanceId, []);
  const beforeStart = await browser.evaluate((fixture) => fixture.readRows());
  const originalA = await readOriginalArchive(browser, first);
  expectOriginalArchive(first, originalA);

  const startB = expectAdmitted(await browser.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeB));
  expect(startB).toMatchObject({ origin: startA.origin, databaseInstanceId: startA.databaseInstanceId });
  const locksB = await browser.evaluate((fixture) => fixture.readAdmissionLocks());
  expectLocks(locksB, startA.databaseInstanceId, [challengeB]);
  const afterStart = await browser.evaluate((fixture) => fixture.readRows());
  expect(afterStart).toEqual(beforeStart);

  const second = await browser.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeB);
  const archiveA = await readOriginalArchive(browser, first);
  const archiveB = await readOriginalArchive(browser, second);
  expect(archiveA).toEqual(originalA);
  expectOriginalArchive(second, archiveB);
  const finalRows = await browser.evaluate((fixture) => fixture.readRows());
  expect(finalRows.meta).toEqual(beforeStart.meta);
  expect(finalRows.fundingTransactions).toHaveLength(12);
  expect(new Set(finalRows.fundingTransactions.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(12);
  expect(finalRows.settlementEvidence).toHaveLength(2);
  expect(finalRows.settlementOutbox).toHaveLength(2);
  expect(finalRows.handSettledPublications).toEqual([]);
  await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeB);
  await attachAdmission(info, { startA, startB, locksA, released, locksB, first, second, beforeStart, afterStart,
    archiveA, archiveB, finalRows });
});

test('rejects an archived challenge ID in a fresh tab after its native lock is released', async ({ page, context }, info) => {
  const challengeId = 'd3-admission-archived';
  const original = await admissionFixture(page);
  const started = expectAdmitted(await original.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeId));
  const settlement = await original.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeId);
  await original.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeId);
  const released = await original.evaluate((fixture) => fixture.readAdmissionLocks());
  expectLocks(released, started.databaseInstanceId, []);
  const before = await original.evaluate((fixture) => fixture.readRows());

  const fresh = await admissionFixture(await context.newPage());
  const refused = await fresh.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeId);
  expectAdmissionRefused(refused);
  expect(refused.origin).toBe(started.origin);
  const after = await fresh.evaluate((fixture) => fixture.readRows());
  const afterLocks = await fresh.evaluate((fixture) => fixture.readAdmissionLocks());
  expect(after).toEqual(before);
  expectLocks(afterLocks, started.databaseInstanceId, []);
  await attachAdmission(info, { started, settlement, refused, released, afterLocks, before, after });
});

test('holds distinct challenge locks in two tabs and settles isolated histories in the same database', async ({ page, context }, info) => {
  const challengeA = 'd3-admission-concurrent-a';
  const challengeB = 'd3-admission-concurrent-b';
  const [first, second] = await Promise.all([admissionFixture(page), context.newPage().then(admissionFixture)]);
  const starts = await Promise.all([
    first.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeA),
    second.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeB),
  ]);
  const [startA, startB] = starts.map(expectAdmitted);
  expect(startB).toMatchObject({ origin: startA.origin, databaseInstanceId: startA.databaseInstanceId });
  const held = await first.evaluate((fixture) => fixture.readAdmissionLocks());
  expectLocks(held, startA.databaseInstanceId, [challengeA, challengeB]);
  expect(new Set(held.held.map(({ clientId }) => clientId)).size).toBe(2);

  const [settlementA, settlementB] = await Promise.all([
    first.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeA),
    second.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeB),
  ]);
  const [archiveA, archiveB] = await Promise.all([
    readOriginalArchive(first, settlementA), readOriginalArchive(second, settlementB),
  ]);
  expectOriginalArchive(settlementA, archiveA);
  expectOriginalArchive(settlementB, archiveB);
  const rows = await first.evaluate((fixture) => fixture.readRows());
  for (const id of [challengeA, challengeB]) {
    expect(rows.fundingTransactions.filter(({ challengeId }) => challengeId === id)).toHaveLength(6);
    expect(rows.settlementOutbox.filter(({ challengeId }) => challengeId === id)).toHaveLength(1);
  }
  expect(rows.settlementEvidence).toHaveLength(2);
  expect(rows.handSettledPublications).toEqual([]);
  await Promise.all([
    first.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeA),
    second.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeB),
  ]);
  await attachAdmission(info, { startA, startB, held, settlementA, settlementB, archiveA, archiveB, rows });
});

test('admits exactly one tab in a same-ID race and refuses the loser before assembly', async ({ page, context }, info) => {
  const challengeId = 'd3-admission-race';
  const tabs = await Promise.all([admissionFixture(page), context.newPage().then(admissionFixture)]);
  const starts = await Promise.all(tabs.map((tab) =>
    tab.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeId)));
  const winners = starts.filter((result) => result.ok);
  const losers = starts.filter((result) => !result.ok);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  const admitted = expectAdmitted(winners[0]);
  expectAdmissionRefused(losers[0]);
  expect(losers[0].origin).toBe(admitted.origin);
  const winner = tabs[starts.indexOf(admitted)];
  const loser = tabs[starts.indexOf(losers[0])];
  const [winnerLocks, loserLocks, before] = await Promise.all([
    winner.evaluate((fixture) => fixture.readAdmissionLocks()),
    loser.evaluate((fixture) => fixture.readAdmissionLocks()),
    loser.evaluate((fixture) => fixture.readRows()),
  ]);
  expectLocks(winnerLocks, admitted.databaseInstanceId, [challengeId]);
  expect(loserLocks).toEqual(winnerLocks);
  expect(before).toMatchObject({ fundingTransactions: [], settlementEvidence: [], settlementOutbox: [],
    handSettledPublications: [] });
  const settlement = await winner.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeId);
  const archive = await readOriginalArchive(loser, settlement);
  expectOriginalArchive(settlement, archive);
  await winner.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeId);
  await attachAdmission(info, { admitted, refused: losers[0], winnerLocks, loserLocks, before, settlement, archive });
});

test('refuses a fresh challenge when original transaction identity is inconsistent', async ({ page }, info) => {
  const browser = await admissionFixture(page);
  const originalId = 'd3-admission-damaged-original';
  const starting = expectAdmitted(await browser.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), originalId));
  const original = await browser.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), originalId);
  await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), originalId);
  await changeOriginalArchive(browser, original, 'transaction-identity');
  const before = await browser.evaluate((fixture) => fixture.readRows());
  expect(before.fundingTransactions.find(({ kind }) => kind === 'SETTLE_HAND')?.challengeId).toBe('damaged-challenge');

  const refused = await browser.evaluate((fixture) => fixture.startAdmissionChallenge('d3-admission-fresh-after-damage'));
  expectAdmissionRefused(refused);
  const after = await browser.evaluate((fixture) => fixture.readRows());
  const locks = await browser.evaluate((fixture) => fixture.readAdmissionLocks());
  expect(after).toEqual(before);
  expectLocks(locks, starting.databaseInstanceId, []);
  await attachAdmission(info, { original, refused, locks, before, after });
});

test('preserves a valid test publication and refuses a fresh challenge after its database identity is damaged', async ({ page }, info) => {
  const browser = await admissionFixture(page);
  const originalId = 'd3-admission-published-original';
  const freshId = 'd3-admission-fresh-with-publication';
  const starting = expectAdmitted(await browser.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), originalId));
  const original = await browser.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), originalId);
  await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), originalId);
  const originalRows = await browser.evaluate((fixture) => fixture.readRows());
  expect(originalRows.handSettledPublications).toEqual([]);
  await changeOriginalArchive(browser, original, 'publish');
  const published = await browser.evaluate((fixture) => fixture.readRows());
  expect(published.handSettledPublications).toMatchObject([{ eventId: original.probe.eventId,
    databaseInstanceId: starting.databaseInstanceId, challengeId: originalId, publicationOrdinal: 1 }]);

  const admitted = expectAdmitted(await browser.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), freshId));
  expect(admitted.databaseInstanceId).toBe(starting.databaseInstanceId);
  const afterAccepted = await browser.evaluate((fixture) => fixture.readRows());
  expect(afterAccepted).toEqual(published);
  await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), freshId);
  await changeOriginalArchive(browser, original, 'publication-identity');
  const damaged = await browser.evaluate((fixture) => fixture.readRows());
  expect(damaged.handSettledPublications).toMatchObject([{ databaseInstanceId: 'damaged-database' }]);
  const refused = await browser.evaluate((fixture) => fixture.startAdmissionChallenge('d3-admission-fresh-after-bad-publication'));
  expectAdmissionRefused(refused);
  const afterRefused = await browser.evaluate((fixture) => fixture.readRows());
  const locks = await browser.evaluate((fixture) => fixture.readAdmissionLocks());
  expect(afterRefused).toEqual(damaged);
  expectLocks(locks, starting.databaseInstanceId, []);
  await attachAdmission(info, { originalRows, published, admitted, afterAccepted, damaged, refused, afterRefused, locks });
});

const publicationLogCases = [
  { name: 'admits a new challenge when the publication log contains ordinal 1 and next ordinal 2',
    publish: true, alteration: undefined, ordinals: [1], nextOrdinal: 2, admissible: true },
  { name: 'refuses a new challenge when the publication log loses ordinal 1 but still has next ordinal 2',
    publish: true, alteration: 'delete-publication', ordinals: [], nextOrdinal: 2, admissible: false },
  { name: 'refuses a new challenge when a row occupies the next ordinal in the publication log',
    publish: true, alteration: 'publication-ordinal', ordinals: [2], nextOrdinal: 2, admissible: false },
  { name: 'admits a new challenge when the publication log is empty and the D3 outbox is unpublished',
    publish: false, alteration: undefined, ordinals: [], nextOrdinal: 1, admissible: true },
] as const;

for (const { name, publish, alteration, ordinals, nextOrdinal, admissible } of publicationLogCases) {
  test(name, async ({ page, context }, info) => {
    const originalId = 'd3-fix01-publication-original';
    const freshId = 'd3-fix01-publication-candidate';
    const original = await admissionFixture(page);
    const initial = expectAdmitted(await original.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), originalId));
    const settlement = await original.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), originalId);
    await original.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), originalId);
    expectOriginalArchive(settlement, await readOriginalArchive(original, settlement));
    if (publish) await changeOriginalArchive(original, settlement, 'publish');
    const originalPublication = await original.evaluate((fixture) => fixture.readRows());
    if (publish) {
      expect(originalPublication.handSettledPublications).toMatchObject([{
        eventId: settlement.probe.eventId, publicationOrdinal: 1,
      }]);
    }
    if (alteration) await changeOriginalArchive(original, settlement, alteration);

    const fresh = await admissionFixture(await context.newPage());
    const before = await fresh.evaluate((fixture) => fixture.readRows());
    expect(before.meta).toMatchObject([{ databaseInstanceId: initial.databaseInstanceId, nextPublicationOrdinal: nextOrdinal }]);
    expect(before.handSettledPublications).toMatchObject(ordinals.map((publicationOrdinal) => ({
      eventId: settlement.probe.eventId, publicationOrdinal,
    })));
    expect(before.settlementOutbox).toEqual([settlement.probe.outbox]);

    const observed = await fresh.evaluate((fixture, id) => fixture.observeChallengeAdmission(id), freshId);
    const after = await fresh.evaluate((fixture) => fixture.readRows());
    expect(after).toEqual(before);
    expect(observed.transactions).toContainEqual({ mode: 'readonly', stores: [
      'fundingTransactions', 'handSettledPublications', 'meta', 'settlementEvidence', 'settlementOutbox',
    ] });
    expect(observed.transactions.every(({ mode }) => mode === 'readonly')).toBe(true);
    expect(observed.admitted).toBe(admissible);

    if (admissible) {
      expectAdmitted(observed.result);
    } else {
      expectAdmissionRefused(observed.result);
      await expect.poll(() => fresh.evaluate((fixture) => fixture.readAdmissionLocks()))
        .toEqual({ held: [], pending: [] });
    }
    const locks = await fresh.evaluate((fixture) => fixture.readAdmissionLocks());
    expectLocks(locks, initial.databaseInstanceId, admissible ? [freshId] : []);
    if (admissible) await fresh.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), freshId);
    await info.attach('publication-log-integrity', { contentType: 'application/json', body: JSON.stringify({
      browserVersion: page.context().browser()?.version(), initial, originalPublication, before, observed, after, locks,
    }, null, 2) });
  });
}

test('admits a new challenge when event IDs in the publication log sort in reverse ordinal order', async ({ page }, info) => {
  const browser = await admissionFixture(page);
  for (const challengeId of ['d3-fix01-publication-z', 'd3-fix01-publication-a']) {
    expectAdmitted(await browser.evaluate((fixture, id) => fixture.startAdmissionChallenge(id), challengeId));
    const settlement = await browser.evaluate((fixture, id) => fixture.settleAdmissionChallenge(id), challengeId);
    await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), challengeId);
    await changeOriginalArchive(browser, settlement, 'publish');
  }
  const before = await browser.evaluate((fixture) => fixture.readRows());
  expect(before.meta).toMatchObject([{ nextPublicationOrdinal: 3 }]);
  expect(before.handSettledPublications).toMatchObject([
    { challengeId: 'd3-fix01-publication-a', publicationOrdinal: 2 },
    { challengeId: 'd3-fix01-publication-z', publicationOrdinal: 1 },
  ]);

  const freshId = 'd3-fix01-publication-reverse-order';
  const observed = await browser.evaluate((fixture, id) => fixture.observeChallengeAdmission(id), freshId);
  const admitted = expectAdmitted(observed.result);
  const locks = await browser.evaluate((fixture) => fixture.readAdmissionLocks());
  expectLocks(locks, admitted.databaseInstanceId, [freshId]);
  const after = await browser.evaluate((fixture) => fixture.readRows());
  expect(after).toEqual(before);
  await browser.evaluate((fixture, id) => fixture.closeAdmissionChallenge(id), freshId);
  await info.attach('publication-log-integrity', { contentType: 'application/json', body: JSON.stringify({
    browserVersion: page.context().browser()?.version(), before, observed, after, locks,
  }, null, 2) });
});

async function publicationFixture(page: Page, navigate = true) {
  if (navigate) await openOrigin(page);
  return page.evaluateHandle(async () => {
    const fixture: typeof FundingBrowser =
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return fixture;
  });
}

type PublicationBrowser = Awaited<ReturnType<typeof publicationFixture>>;
type PublicationStart = Awaited<ReturnType<typeof FundingBrowser.startPublicationScenario>>;
type BrowserRows = PublicationStart['rows'];
type PublicationState = PublicationStart['state'];

async function startPublication(browser: PublicationBrowser, challengeId: string,
  fault: Parameters<typeof FundingBrowser.startPublicationScenario>[1] = 'none', dedicatedWorker = false) {
  const result = await browser.evaluate((fixture, input) =>
    fixture.startPublicationScenario(input.challengeId, input.fault, input.dedicatedWorker),
  { challengeId, fault, dedicatedWorker });
  expect(result.browser).toMatchObject({ secure: true, webLocks: true });
  expect(result.state.funding.escrows).toMatchObject([{ held_u: 0, status: 'SETTLED' }]);
  expect(result.state.continuation.ok).toBe(false);
  expect(result.rows.settlementOutbox).toContainEqual(result.probe.outbox);
  return result;
}

function recover(browser: PublicationBrowser, probe: PublicationStart['probe'], operation: 'read' | 'publish',
  fault?: Parameters<typeof FundingBrowser.recoverPublication>[3], concurrent = false) {
  return browser.evaluate((fixture, input) =>
    fixture.recoverPublication(input.databaseInstanceId, input.eventId, input.operation, input.fault, input.concurrent),
  { databaseInstanceId: probe.databaseInstanceId, eventId: probe.eventId, operation, fault, concurrent });
}

function closeLive(browser: PublicationBrowser, challengeId: string) {
  return browser.evaluate((fixture, id) => fixture.closeLivePublication(id), challengeId);
}

function retryLive(browser: PublicationBrowser, challengeId: string) {
  return browser.evaluate((fixture, id) => fixture.retryLivePublication(id), challengeId);
}

function expectFinancePreserved(before: BrowserRows, after: BrowserRows) {
  expect(after.fundingTransactions).toEqual(before.fundingTransactions);
  expect(after.settlementEvidence).toEqual(before.settlementEvidence);
  expect(after.settlementOutbox).toEqual(before.settlementOutbox);
}

function expectOriginalPublication(rows: BrowserRows, probe: PublicationStart['probe'], ordinal = 1) {
  const { challengeId, sessionKey, handId, eventId, planId, fundingTransactionId, event, normalizedEvent } = probe.outbox;
  const expected = {
    challengeId, sessionKey, handId, eventId, planId, fundingTransactionId, event, normalizedEvent,
    databaseInstanceId: probe.databaseInstanceId,
    committedLedgerVersion: probe.evidence.evidence.settlementReceipt.committedLedgerVersion,
    committedRootRevision: probe.evidence.evidence.settlementReceipt.committedRootRevision,
    authorityReference: JSON.stringify(['s2-06d-hand-settled-authority-v1', probe.databaseInstanceId,
      probe.settlementTransaction.transactionId, probe.eventId]),
    publicationOrdinal: ordinal,
  };
  const row = rows.handSettledPublications.find((publication) =>
    (publication as { eventId: string }).eventId === probe.eventId);
  expect(row).toMatchObject(expected);
  return row;
}

function expectAwaitingPublication(state: PublicationState) {
  expect(state.cStatus).toMatchObject({ phase: 'READY' });
  expect(state.ports.receipt).toBe('COMMITTED_UNPUBLISHED');
  expect(state.verifications).toEqual([]);
  expect(state.continuation.ok).toBe(false);
}

function expectDoubleVerification(state: PublicationState) {
  expect(state.cStatus).toMatchObject({ phase: 'SETTLED' });
  expect(state.ports.receipt).toBe('PUBLISHED');
  expect(state.verifications.slice(0, 2)).toEqual([{ kind: 'funding', valid: true }, { kind: 'publication', valid: true }]);
  expect(state.verifications.every(({ valid }) => valid)).toBe(true);
  expect(state.confirmation.filter(({ receipt, before }) => receipt === 'PUBLISHED' && before === 'READY')).toMatchObject([
    { receipt: 'PUBLISHED', before: 'READY', after: 'SETTLED' },
  ]);
}

async function attachPublication(info: TestInfo, page: Page, data: unknown) {
  await info.attach('native-hand-settled-publication', {
    contentType: 'application/json',
    body: JSON.stringify({ browserVersion: page.context().browser()?.version(), data }, null, 2),
  });
}

test('D4 A closes before publication and resumes only the original archived event', async ({ page, context }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-close-before', 'before-write');
  expectAwaitingPublication(started.state);
  expect(started.rows.handSettledPublications).toEqual([]);
  expect(started.rows.meta).toMatchObject([{ nextPublicationOrdinal: 1 }]);
  await page.close();

  const newPage = await context.newPage();
  const reloaded = await publicationFixture(newPage);
  await expect.poll(() => reloaded.evaluate((fixture) => fixture.readAdmissionLocks()))
    .toEqual({ held: [], pending: [] });
  const result = await recover(reloaded, started.probe, 'publish');
  const rows = await reloaded.evaluate((fixture) => fixture.readRows());
  expect(result).toMatchObject({ discovery: 'AVAILABLE', result: { status: 'PUBLISHED' }, oldLiveCount: 0 });
  expect(result.freshC).toBeUndefined();
  expect(result.copyResult?.status).toBe('UNAVAILABLE');
  expectOriginalPublication(rows, started.probe);
  expect(rows.meta).toMatchObject([{ nextPublicationOrdinal: 2 }]);
  expectFinancePreserved(started.rows, rows);
  await attachPublication(info, newPage, { started, result, rows });
});

test('D4 B/H preserves C acceptance when the outer notification fails and deduplicates repeated calls', async ({ page }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-notify-replay', 'drop-notify');
  expectDoubleVerification(started.state);
  expect(started.state.confirmation).toContainEqual({ receipt: 'COMMITTED_UNPUBLISHED', before: 'READY', after: 'READY' });
  expect(started.state.confirmation).toContainEqual(expect.objectContaining({ lost: true, after: 'SETTLED' }));
  expect(started.timeline).toContainEqual(expect.objectContaining({ event: 'complete', phase: 'READY' }));
  expectOriginalPublication(started.rows, started.probe);

  const retried = await retryLive(browser, started.probe.challengeId);
  expect(retried.results.map(({ status }) => status)).toEqual(['PUBLISHED', 'PUBLISHED']);
  expectDoubleVerification(retried.state);
  expect(retried.rows).toEqual(started.rows);
  const native = await browser.evaluate((fixture, probe) => fixture.readNativePublication(JSON.parse(probe)),
    JSON.stringify(started.probe));
  expect(native.event).toEqual(started.rows.handSettledPublications[0]);
  expect(native.transaction).toEqual(native.event);
  expect(native.reference).toEqual(native.event);
  expect(native.ordinal).toEqual(native.event);
  await attachPublication(info, page, { started, retried, native });
});

test('D4 C aborts native publication after request success and only then retries the original event', async ({ page }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-abort-publication', 'abort');
  expect(started.timeline.filter(({ event }) => event !== 'readonly-complete').map(({ event }) => event))
    .toEqual(['readwrite', 'publication-add-success', 'abort']);
  expectAwaitingPublication(started.state);
  expect(started.rows.handSettledPublications).toEqual([]);
  expect(started.rows.meta).toMatchObject([{ nextPublicationOrdinal: 1 }]);

  const retried = await retryLive(browser, started.probe.challengeId);
  expect(retried.results.map(({ status }) => status)).toEqual(['PUBLISHED', 'PUBLISHED']);
  expectDoubleVerification(retried.state);
  expectOriginalPublication(retried.rows, started.probe);
  expect(retried.rows.meta).toMatchObject([{ nextPublicationOrdinal: 2 }]);
  expectFinancePreserved(started.rows, retried.rows);
  expect(retried.state.funding).toEqual(started.state.funding);
  await attachPublication(info, page, { started, retried });
});

test('D4 D verifies the original publication when native complete never reaches the application', async ({ page }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-drop-complete', 'drop-complete');
  expect(started.timeline).toContainEqual(expect.objectContaining({ event: 'dropped-product-complete', phase: 'READY' }));
  expect(started.state.cStatus?.phase).toBe('READY');
  expectOriginalPublication(started.rows, started.probe);

  const retried = await retryLive(browser, started.probe.challengeId);
  expect(retried.results.map(({ status }) => status)).toEqual(['PUBLISHED', 'PUBLISHED']);
  expect(retried.timeline).toContainEqual(expect.objectContaining({ event: 'readonly-complete' }));
  expect(retried.timeline.map(({ event }) => event)).not.toContain('publication-add-success');
  expectDoubleVerification(retried.state);
  expect(retried.rows).toEqual(started.rows);
  await attachPublication(info, page, { started, retried });
});

for (const fault of ['none', 'drop-complete'] as const) {
  test(`D4 E reuses authoritative history after immediate refresh (${fault})`, async ({ page }, info) => {
    const browser = await publicationFixture(page);
    const started = await startPublication(browser, 'd4-refresh-published', fault);
    if (fault === 'none') expectDoubleVerification(started.state);
    else expect(started.state.cStatus?.phase).toBe('READY');
    expectOriginalPublication(started.rows, started.probe);
    await page.reload();

    const refreshed = await publicationFixture(page, false);
    const checked = await recover(refreshed, started.probe, 'read');
    const replayed = await recover(refreshed, started.probe, 'publish');
    const rows = await refreshed.evaluate((fixture) => fixture.readRows());
    expect(checked.result).toMatchObject({ status: 'PUBLISHED' });
    expect(replayed.result).toEqual(checked.result);
    expect(checked.freshC).toBeUndefined();
    expect(checked.oldLiveCount).toBe(0);
    expect(replayed.freshC).toBeUndefined();
    expect(rows).toEqual(started.rows);
    await attachPublication(info, page, { started, checked, replayed, rows });
  });
}

test('D4 F requires the original challenge lock and publishes a two-tab race only once', async ({ page, context }, info) => {
  const owner = await publicationFixture(page);
  const pending = await startPublication(owner, 'd4-race-same-event', 'before-write');
  const leftPage = await context.newPage();
  const rightPage = await context.newPage();
  const left = await publicationFixture(leftPage);
  const right = await publicationFixture(rightPage);
  const readWhileOwned = await recover(left, pending.probe, 'read');
  const writeWhileOwned = await recover(right, pending.probe, 'publish');
  expect(readWhileOwned.result?.status).toBe('COMMITTED_UNPUBLISHED');
  expect(writeWhileOwned.result?.status).toBe('COMMITTED_UNPUBLISHED');
  expect(writeWhileOwned.timeline.map(({ event }) => event)).not.toContain('readwrite');
  const pauseRequest = await owner.evaluate((fixture, id) => fixture.pauseLivePublication(id), pending.probe.challengeId);
  expect(pauseRequest.requests).toMatchObject([{ sessionKey: pending.probe.sessionKey, handId: pending.probe.handId }]);
  expectLocks(pauseRequest.locks, pending.probe.databaseInstanceId, [pending.probe.challengeId]);
  const afterPauseRequest = await recover(left, pending.probe, 'publish');
  expect(afterPauseRequest.result?.status).toBe('COMMITTED_UNPUBLISHED');
  expect(afterPauseRequest.timeline.map(({ event }) => event)).not.toContain('readwrite');
  await closeLive(owner, pending.probe.challengeId);
  await page.close();
  await expect.poll(() => left.evaluate((fixture) => fixture.readAdmissionLocks()))
    .toEqual({ held: [], pending: [] });

  const race = await Promise.all([recover(left, pending.probe, 'publish'), recover(right, pending.probe, 'publish')]);
  expect(race.some(({ result }) => result?.status === 'PUBLISHED')).toBe(true);
  const settled = await Promise.all([recover(left, pending.probe, 'read'), recover(right, pending.probe, 'read')]);
  expect(settled[0].result).toMatchObject({ status: 'PUBLISHED' });
  expect(settled[1].result).toEqual(settled[0].result);
  expect(race.flatMap(({ timeline }) => timeline).filter(({ event }) => event === 'publication-add-success')).toHaveLength(1);
  const rows = await left.evaluate((fixture) => fixture.readRows());
  expect(rows.handSettledPublications).toHaveLength(1);
  expectOriginalPublication(rows, pending.probe);
  expect(rows.meta).toMatchObject([{ nextPublicationOrdinal: 2 }]);
  expectFinancePreserved(pending.rows, rows);
  await attachPublication(info, leftPage, { pending, readWhileOwned, writeWhileOwned, pauseRequest, afterPauseRequest,
    race, settled, rows });
});

for (const fault of ['none', 'abort'] as const) {
  test(`D4 G allocates global ordinals to simultaneous independent challenges (${fault})`, async ({ page, context }, info) => {
    const rightPage = await context.newPage();
    const left = await publicationFixture(page);
    const right = await publicationFixture(rightPage);
    const first = await startPublication(left, 'd4-global-z', 'before-write');
    const second = await startPublication(right, 'd4-global-a', 'before-write');
    expect(first.probe.databaseInstanceId).toBe(second.probe.databaseInstanceId);
    expectLocks(second.locks, second.probe.databaseInstanceId, [first.probe.challengeId, second.probe.challengeId]);
    await Promise.all([closeLive(left, first.probe.challengeId), closeLive(right, second.probe.challengeId)]);

    let unblock!: () => void;
    const bothLeases = new Promise<void>((resolve) => { unblock = resolve; });
    let leases = 0;
    const awaitPeer = () => {
      if (++leases === 2) unblock();
      return bothLeases;
    };
    await Promise.all([page.exposeFunction('waitForD4ConcurrentLease', awaitPeer),
      rightPage.exposeFunction('waitForD4ConcurrentLease', awaitPeer)]);
    const race = await Promise.all([recover(left, first.probe, 'publish', fault, true),
      recover(right, second.probe, 'publish', 'none', true)]);
    for (const contender of race) {
      const release = contender.locks.find(({ event }) => event === 'released-by-test-barrier');
      expect(release?.held?.held).toHaveLength(2);
      expect(contender.timeline).toContainEqual(expect.objectContaining({
        event: 'readwrite', stores: expect.arrayContaining(['meta', 'handSettledPublications']),
      }));
    }

    const intermediate = await right.evaluate((fixture) => fixture.readRows());
    expectFinancePreserved(second.rows, intermediate);
    let retry;
    if (fault === 'abort') {
      expect(race[0].timeline).toContainEqual(expect.objectContaining({ event: 'abort' }));
      expect(race[0].result?.status).toBe('COMMITTED_UNPUBLISHED');
      expect(intermediate.handSettledPublications).toHaveLength(1);
      expect(intermediate.meta).toMatchObject([{ nextPublicationOrdinal: 2 }]);
      expectOriginalPublication(intermediate, second.probe);
      retry = await recover(left, first.probe, 'publish');
      expect(retry.result?.status).toBe('PUBLISHED');
    }
    const rows = await right.evaluate((fixture) => fixture.readRows());
    const ordinals = rows.handSettledPublications.map((row) => row as { eventId: string; publicationOrdinal: number });
    expect(ordinals.map(({ publicationOrdinal }) => publicationOrdinal).sort()).toEqual([1, 2]);
    expectOriginalPublication(rows, first.probe, ordinals.find(({ eventId }) => eventId === first.probe.eventId)?.publicationOrdinal);
    expectOriginalPublication(rows, second.probe, ordinals.find(({ eventId }) => eventId === second.probe.eventId)?.publicationOrdinal);
    expect(rows.meta).toMatchObject([{ nextPublicationOrdinal: 3 }]);
    expectFinancePreserved(second.rows, rows);
    expectAdmitted(await right.evaluate((fixture) => fixture.startAdmissionChallenge('d4-global-fresh')));
    await right.evaluate((fixture) => fixture.closeAdmissionChallenge('d4-global-fresh'));
    await attachPublication(info, page, { first, second, race, intermediate, retry, rows });
  });
}

for (const damage of ['outbox', 'receipt', 'database', 'event'] as const) {
  test(`D4 I refuses publication or confirmation after ${damage} inconsistency`, async ({ page, context }, info) => {
    const source = await publicationFixture(page);
    const started = await startPublication(source, 'd4-damaged-source', damage === 'event' ? 'none' : 'before-write');
    await closeLive(source, started.probe.challengeId);
    const checkPage = await context.newPage();
    const browser = await publicationFixture(checkPage);
    await browser.evaluate((fixture, input) => fixture.damagePublicationSource(input.damage, JSON.parse(input.probe)),
      { damage, probe: JSON.stringify(started.probe) });
    const before = await browser.evaluate((fixture) => fixture.readRows());
    const rejected = await recover(browser, started.probe, 'publish');
    const after = await browser.evaluate((fixture) => fixture.readRows());
    expect(['UNKNOWN', 'UNAVAILABLE']).toContain(rejected.result?.status ?? rejected.discovery);
    expect(rejected.timeline.map(({ event }) => event)).not.toContain('publication-add-success');
    expect(rejected.freshC).toBeUndefined();
    expect(after).toEqual(before);
    await attachPublication(info, checkPage, { started, before, rejected, after });
  });
}

for (const damage of ['partial', 'delete'] as const) {
  test(`D4 J freezes unresolved recovery in the original library (${damage})`, async ({ page }, info) => {
    const source = await publicationFixture(page);
    const started = await startPublication(source, 'd4-unknown-source', 'before-write');
    await closeLive(source, started.probe.challengeId);
    await page.reload();
    const browser = await publicationFixture(page, false);
    await browser.evaluate((fixture, input) => fixture.mutateDatabase(input.damage, JSON.parse(input.probe)),
      { damage, probe: JSON.stringify(started.probe) });
    const rejected = await recover(browser, started.probe, 'publish');
    expect(['UNKNOWN', 'UNAVAILABLE']).toContain(rejected.result?.status ?? rejected.discovery);
    expect(rejected.timeline.map(({ event }) => event)).not.toContain('readwrite');
    expect(rejected.freshC).toBeUndefined();
    const proof = damage === 'delete' ? await page.evaluate(async () => await indexedDB.databases()) :
      await browser.evaluate((fixture) => fixture.readRows());
    if (damage === 'delete') expect(proof).toEqual([]);
    else expect(proof).toMatchObject({ handSettledPublications: [], meta: [{ nextPublicationOrdinal: 1 }] });
    await attachPublication(info, page, { started, rejected, proof });
  });
}

test('D4 I preserves historical C acceptance and closes its receipt port after later corruption', async ({ page }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-lost-live-proof');
  expectDoubleVerification(started.state);
  await browser.evaluate((fixture, probe) => fixture.damagePublicationSource('event', JSON.parse(probe)),
    JSON.stringify(started.probe));
  const damaged = await browser.evaluate((fixture) => fixture.readRows());
  const retried = await retryLive(browser, started.probe.challengeId);
  expect(retried.results.map(({ status }) => status)).toEqual(['UNKNOWN', 'UNKNOWN']);
  expect(retried.state.ports.receipt).toBe('UNAVAILABLE');
  expect(retried.state.cStatus?.phase).toBe('SETTLED');
  expect(retried.state.continuation.ok).toBe(false);
  expect(retried.rows).toEqual(damaged);
  expectFinancePreserved(started.rows, retried.rows);
  expect(retried.timeline.map(({ event }) => event)).not.toContain('readwrite');
  await attachPublication(info, page, { started, damaged, retried });
});

test('D4 J keeps authorized historical reads when the Web Locks API is unavailable', async ({ page }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-missing-web-locks', 'before-write');
  await closeLive(browser, started.probe.challengeId);
  const result = await browser.evaluate((fixture, identity) => fixture.recoverPublication(
    identity.databaseInstanceId, identity.eventId, 'publish', 'none', false, true),
  { databaseInstanceId: started.probe.databaseInstanceId, eventId: started.probe.eventId });
  expect(result.discovery).toBe('AVAILABLE');
  expect(result.result?.status).toBe('COMMITTED_UNPUBLISHED');
  expect(result.timeline.map(({ event }) => event)).not.toContain('readwrite');
  const rows = await browser.evaluate((fixture) => fixture.readRows());
  expect(rows).toEqual(started.rows);
  await attachPublication(info, page, { started, result, rows });
});

test('D4 Worker drives original approved 170u money through production composition and C dual verification', async ({ page }, info) => {
  const browser = await publicationFixture(page);
  const started = await startPublication(browser, 'd4-worker-170', 'none', true);
  expectDoubleVerification(started.state);
  expectOriginalPublication(started.rows, started.probe);
  expect(started.rows.handSettledPublications).toHaveLength(1);
  const { entries } = started.probe.evidence.evidence;
  expect(entries.filter(({ type }) => type === 'ACTION')).toMatchObject([
    { playerId: 'human', amount_u: 90 }, { playerId: 'ai-1', amount_u: 59 }, { playerId: 'ai-2', amount_u: 18 },
  ]);
  expect(entries.filter(({ type }) => type === 'REFUND' || type === 'PAYOUT')).toMatchObject([
    { type: 'REFUND', playerId: 'human', amount_u: 30 },
    { type: 'PAYOUT', playerId: 'ai-2', amount_u: 60, potIndex: 0 },
    { type: 'PAYOUT', playerId: 'ai-1', amount_u: 80, potIndex: 1 },
  ]);
  expect(balances(started.state.funding)).toEqual({ human: 40, 'ai-1': 80, 'ai-2': 60 });
  const workers = page.workers().map((worker) => worker.url());
  expect(workers).toHaveLength(2);
  expect(workers.every((worker) => worker.endsWith('/tests/e2e/fixtures/hand-flow-test-worker.ts'))).toBe(true);
  expect(started.state.wire.filter(({ direction }) => direction === 'request').map(({ playerId }) => playerId))
    .toEqual(['ai-1', 'ai-2']);
  for (const playerId of ['ai-1', 'ai-2']) {
    const replies = started.state.wire.filter((message) => message.direction === 'reply' && message.playerId === playerId);
    expect(replies).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ actorId: 'human' }) }));
    expect(replies.filter(({ message }) => (message as { selection?: { actionType?: string } })
      .selection?.actionType === 'call')).toHaveLength(2);
  }
  await attachPublication(info, page, { started, workers });
});

async function continuationScenario(page: Page, info: TestInfo, id: string, failure: Parameters<typeof startContinuationScenario>[1],
  dedicatedWorker = false, scenarioOptions: Parameters<typeof startContinuationScenario>[3] = {}) {
  await openOrigin(page);
  const result = await page.evaluate(async ({ id, failure, dedicatedWorker, scenarioOptions }) => {
    // The fixture runs at the same origin as the native Edge IndexedDB database.
    const fixture: { startContinuationScenario: typeof startContinuationScenario } =
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return fixture.startContinuationScenario(id, failure, dedicatedWorker, scenarioOptions);
  }, { id, failure, dedicatedWorker, scenarioOptions });
  await info.attach('d2-04-continuation-native-edge', {
    contentType: 'application/json', body: JSON.stringify(result, null, 2),
  });
  console.log('D2-04 native Edge continuation ' + JSON.stringify({ id, failure, browser: result.browser,
    hand: result.hand, consumedRandomValues: result.consumedRandomValues, first: result.first,
    afterFirst: { ledgerVersion: result.afterFirst.ledgerVersion,
      rootRevision: result.afterFirst.rootRevision, unchanged: result.afterFirst.unchanged,
      cPhase: result.afterFirst.cStatus?.phase }, retry: result.retry,
    h1FinalAccounts: result.before.accounts.map(({ playerId, available_u, totalInjected_u }) =>
      ({ playerId, available_u, totalInjected_u })),
    h1Cards: { board: result.before.publicHand?.communityCards,
      revealed: result.before.publicHand?.revealedHoleCards, own: result.before.ownHand?.ownHoleCards,
      payouts: result.before.terminalEntries },
    accepted: result.accepted, replay: result.replay,
    evidence: { endpointsReused: result.evidence.continuationEndpointsReused,
      eventId: result.evidence.registration?.handBoundaryRef.handSettledEventId,
      openingKey: result.evidence.registration?.openingKey,
      openingTransactionId: result.evidence.registration?.openingTransactionId,
      buyIns: result.evidence.registration?.buyIns.map(({ aiId, amount_u, eventId }) => ({ aiId, amount_u, eventId })),
      ownerVersion: result.evidence.opening?.ownerReceipt.version,
      listenerCounts: result.evidence.endpointListenerCounts },
    h2Status: result.h2Status, h2: result.h2 && { version: result.h2.version, next: result.h2.next },
    root: { ledgerVersion: result.funding.ledgerVersion, rootRevision: result.funding.rootRevision,
      totalInjected_u: result.funding.totalInjected_u, accounts: result.funding.accounts,
      escrow: result.funding.escrows[0] && { sessionKey: result.funding.escrows[0].sessionKey,
        handId: result.funding.escrows[0].handId, held_u: result.funding.escrows[0].held_u,
        status: result.funding.escrows[0].status }, continuationCount: result.funding.continuations.length,
      continuationEntries: result.funding.entries.flatMap((entry) => entry.type === 'BUY_IN' ||
        (entry.type === 'BLIND' && entry.handId === result.h2?.version.handId)
        ? [{ type: entry.type, aiId: entry.type === 'BUY_IN' ? entry.playerId : undefined,
          blind: entry.type === 'BLIND' ? entry.blind : undefined,
          playerId: entry.playerId, amount_u: entry.amount_u, eventId: entry.type === 'BUY_IN' ? entry.eventId : undefined }]
        : []) },
    workerWire: result.workerWire.map(({ direction, playerId, message }) => ({ direction, playerId,
      requestId: (message as { requestId?: string }).requestId,
      selection: (message as { selection?: { actionType?: string } }).selection?.actionType })),
    staleReplySent: result.staleReplySent }));
  expect(result.browser).toMatchObject({ secure: true, webLocks: true });
  if (result.first.ok && result.h2?.next === 'AwaitAction') expect(result.h2ActionRequestAvailable).toBe(true);
  return result;
}

test('BUYIN-01 to BUYIN-04 commit multi-AI buy-in, unique H2, and both blinds after published H1', async ({ page }, info) => {
  const result = await continuationScenario(page, info, 'd2-04-buyin-success', 'none', false, {
    stacks: [100, 1, 2, 2], aiInitialStacks_u: { 'ai-1': 1, 'ai-2': 2, 'ai-3': 2 },
  });
  const registration = result.evidence.registration!;
  const openingEvidence = result.evidence.opening!;
  expect(result.h2Status).toMatchObject({ phase: 'WAITING' });
  expect(result.evidence.continuationEndpointsReused).toBe(true);
  expect(registration).toMatchObject({
    handBoundaryRef: { handSettledEventId: openingEvidence.handBoundaryRef?.handSettledEventId },
    openingKey: result.h2 && expect.any(String),
  });
  expect(registration.buyIns.length).toBeGreaterThanOrEqual(1);
  expect(openingEvidence.fundingReceipt).toMatchObject({
    identity: { type: 'OPEN_HAND', handId: result.h2?.version.handId },
    escrow: { status: 'OPEN', sessionKey: result.h2?.version.sessionKey, handId: result.h2?.version.handId },
  });
  expect(openingEvidence.fundingReceipt.buyIns!.length).toBe(registration.buyIns.length);
  expect(openingEvidence.ownerReceipt.version).toMatchObject({
    sessionKey: result.h2?.version.sessionKey, handId: result.h2?.version.handId,
  });
  expect(result.funding.entries.flatMap((entry) => entry.type === 'BLIND' && entry.handId === result.h2?.version.handId
    ? [[entry.blind, entry.playerId, entry.amount_u]] : [])).toEqual([
    ['SB', 'ai-1', 1], ['BB', 'ai-2', 2],
  ]);
  expect(result.funding.continuations).toHaveLength(1);
  expect(result.replays).toEqual([result.accepted, result.accepted]);
  expect(result.stale).toEqual(Array.from({ length: 3 }, () => ({ ok: false, code: 'STALE_PREVIOUS_HAND' })));
  expect(result.bypass?.ok).toBe(false);
  expect(result.ledgerReplay).toMatchObject({
    original: true, unchanged: true, alternate: { ok: false },
    variants: [{ ok: false, code: 'TRANSACTION_CONFLICT' }, { ok: false }, { ok: false }, { ok: false },
      { ok: false, code: 'TRANSACTION_CONFLICT' }],
  });
  expect(result.ledgerReplay?.oldHandPermit).toBeUndefined();
  expect(result.funding.totalInjected_u).toBe(result.before.accounts.reduce((sum, account) => sum + account.totalInjected_u, 0) +
    registration.buyIns.reduce((sum, item) => sum + item.amount_u, 0));
  expect(registration.buyIns).toMatchObject([
    { aiId: 'ai-1', amount_u: 1, openingTransactionId: registration.openingTransactionId },
    { aiId: 'ai-3', amount_u: 2, openingTransactionId: registration.openingTransactionId },
  ]);
  expect(result.funding.accounts.filter(({ playerKind }) => playerKind === 'ai')).toMatchObject([
    { playerId: 'ai-1', available_u: 0, totalInjected_u: 2, buyInCount: 1 },
    { playerId: 'ai-2', available_u: 3, totalInjected_u: 2, buyInCount: 0 },
    { playerId: 'ai-3', available_u: 2, totalInjected_u: 4, buyInCount: 1 },
  ]);
  expect(result.funding.accounts.find(({ playerId }) => playerId === 'human')).toMatchObject({
    available_u: 100, totalInjected_u: 100, buyInCount: 0,
  });
  expect(result.replaySameIdentity).toBe(true);
  expect(result.replayRootsUnchanged).toBe(true);
});

test('BUYIN-01 uses the 200u configuration for both depleted opponents', async ({ page }, info) => {
  const result = await continuationScenario(page, info, 'd2-04-buyin-200u', 'none', false, {
    stacks: [202, 200, 200, 200], h1RaiseTo_u: 200, h2Action: 'none',
  });
  expect(result.evidence.registration?.buyIns.map(({ aiId, amount_u }) => ({ aiId, amount_u }))).toEqual([
    { aiId: 'ai-1', amount_u: 200 }, { aiId: 'ai-3', amount_u: 200 },
  ]);
  expect(result.funding.totalInjected_u).toBe(1202);
  expect(result.funding.escrows[0]?.held_u).toBe(3);
});

test('HAND-05 and BUYIN-02 to BUYIN-03 prioritize elimination and completed target hands before AI Buy-in', async ({ page }, info) => {
  const eliminated = await continuationScenario(page, info, 'd2-04-player-eliminated', 'none', false, {
    stacks: [1, 2, 2, 2], targetHands: 1,
    cards: ['2c', 'As', '3c', '7s', '4c', 'Ah', '5c', '8s', '2d', '6h', '9d', 'Jh', '3d', 'Qd', '4d', 'Ks'],
  });
  expect(eliminated.before.publicHand!.revealedHoleCards.find(({ playerId }) => playerId === 'ai-1')?.cards.map(({ id }) => id))
    .toEqual(['14:spades', '14:hearts']);
  expect(eliminated.before.publicHand!.communityCards.map(({ id }) => id)).toEqual([
    '6:hearts', '9:diamonds', '11:hearts', '12:diamonds', '13:spades',
  ]);
  expect(eliminated.before.accounts.find(({ playerId }) => playerId === 'human')?.available_u).toBe(0);
  expect(eliminated.before.accounts.some(({ playerKind, available_u }) => playerKind === 'ai' && available_u === 0)).toBe(true);
  expect(eliminated.settledStatus).toMatchObject({ matchOutcome: 'PLAYER_ELIMINATED' });
  expect(eliminated.first).toMatchObject({ ok: false, code: 'PLAYER_ELIMINATED' });
  expect(eliminated.afterFirst).toMatchObject({ unchanged: true,
    cStatus: { phase: 'SETTLED', matchOutcome: 'PLAYER_ELIMINATED' } });
  expect(eliminated.funding.continuations).toHaveLength(0);
  expect(eliminated.funding.ledgerVersion).toBe(eliminated.before.ledgerVersion);

  const survived = await continuationScenario(page, info, 'd2-04-player-survived', 'none', false, { targetHands: 1 });
  expect(survived.before.accounts.find(({ playerId }) => playerId === 'human')?.available_u).toBeGreaterThan(0);
  expect(survived.before.accounts.some(({ playerKind, available_u }) => playerKind === 'ai' && available_u === 0)).toBe(true);
  expect(survived.settledStatus).toMatchObject({ matchOutcome: 'PLAYER_SURVIVED' });
  expect(survived.first).toMatchObject({ ok: false, code: 'PLAYER_SURVIVED' });
  expect(survived.afterFirst).toMatchObject({ unchanged: true,
    cStatus: { phase: 'SETTLED', matchOutcome: 'PLAYER_SURVIVED' } });
  expect(survived.funding.continuations).toHaveLength(0);
  expect(survived.funding.ledgerVersion).toBe(survived.before.ledgerVersion);
  await info.attach('d2-04-outcome-priority', { contentType: 'application/json',
    body: JSON.stringify({ eliminated: { first: eliminated.first, before: eliminated.before,
      after: eliminated.afterFirst, funding: eliminated.funding },
    survived: { first: survived.first, before: survived.before, after: survived.afterFirst,
      funding: survived.funding } }, null, 2) });
});

test('HAND-01 and U08 wait for publication after a temporary all-in zero balance', async ({ page }, info) => {
  const result = await continuationScenario(page, info, 'd2-04-all-in-wins', 'none', false, {
    stacks: [1, 2], targetHands: 2, pausePublication: true, pauseConfirmation: true,
    cards: ['2c', 'As', '3c', 'Ah', '2s', '4d', '5d', '7h', '3s', '9s', '6h', 'Jc'],
  });
  expect(result.beforeReady).toMatchObject({ humanAvailable_u: 0, unchanged: true, attempt: { ok: false } });
  expect(result.beforeReady.status?.matchOutcome).toBeUndefined();
  expect(result.beforePublication).toMatchObject({ status: { phase: 'READY' },
    unchanged: true, attempt: { ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' },
    archive: { handSettledPublications: [], settlementOutbox: [expect.any(Object)] } });
  expect(result.beforePublication?.status?.matchOutcome).toBeUndefined();
  expect(result.beforeConfirmation).toMatchObject({ status: { phase: 'READY' },
    attempt: { ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' }, unchanged: true,
    archive: { handSettledPublications: [expect.any(Object)] } });
  expect(result.beforeConfirmation?.verifications).toContainEqual({ kind: 'publication', valid: false });
  expect(result.verifications).toContainEqual({ kind: 'publication', valid: true });
  expect(result.settledStatus).toMatchObject({ phase: 'SETTLED', matchOutcome: 'MATCH_CONTINUES' });
  expect(balances(result.beforeRoots.funding)).toEqual({ 'ai-1': 1, human: 2 });
  expect(result.first.ok).toBe(true);
  expect(result.evidence.registration?.buyIns).toEqual([]);
  expect(result.h2Status?.phase).toBe('READY');
  expect(result.h3).toEqual({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
  expect(result.funding.entries.filter((entry) => entry.type === 'BLIND' && entry.handId === result.h2?.version.handId))
    .toMatchObject([{ blind: 'SB', playerId: 'ai-1', amount_u: 1 }, { blind: 'BB', playerId: 'human', amount_u: 2 }]);
});

for (const missing of ['permit', 'lock'] as const) {
  test(`U08 denies H2 after the H1 ${missing} is revoked`, async ({ page }, info) => {
    const result = await continuationScenario(page, info, `d2-04-missing-${missing}`, 'none', false,
      { denyContinuation: missing });
    expect(result.settledStatus).toMatchObject({ phase: 'SETTLED', matchOutcome: 'MATCH_CONTINUES' });
    expect(result.initialPermit).toBeDefined();
    expect(result.failurePermit).toBeUndefined();
    expect(result.first).toEqual({ ok: false, code: missing === 'permit' ? 'CONTINUATION_NOT_ALLOWED' : 'FUNDING_ADMISSION_FAILED' });
    expect(result.afterFirst.unchanged).toBe(true);
    expect(result.funding.continuations).toHaveLength(0);
    expect(result.archiveRows).toEqual(result.archiveBeforeContinuation);
    expect(result.locks.held).toHaveLength(1);
    expect(result.finalLocks.held).toHaveLength(missing === 'lock' ? 0 : 1);
  });
}

for (const failure of ['B1', 'B2', 'D', 'JOINT'] as const) {
  test(`HAND retry after ${failure} candidate failure preserves H1 and commits only one H2`, async ({ page }, info) => {
    const result = await continuationScenario(page, info, `d2-04-retry-${failure}`, failure, failure === 'JOINT');
    expect(result.first).toMatchObject({ ok: false });
    expect(result.afterFirst).toMatchObject({ unchanged: true, cStatus: { phase: 'SETTLED' } });
    expect(result.rootsAfterFirst.owner).toEqual(result.beforeRoots.owner);
    expect(result.rootsAfterFirst.coordinator).toBe(result.beforeRoots.coordinator);
    expect(result.rootsAfterFirst.wireCount).toBe(result.beforeRoots.wireCount);
    expect(result.failurePermit).toBe(result.initialPermit);
    expect(result.initialPermit).toBeDefined();
    for (const listener of Object.values(result.rootsAfterFirst.listeners)) expect(listener.active).toBe(1);
    if (failure === 'JOINT') expect(result.reentry).toEqual({ ok: false, code: 'OPENING_IN_PROGRESS' });
    expect(result.retry).toMatchObject({ ok: true });
    expect(result.afterRetry.unchanged).toBe(false);
    if (failure === 'B1') expect(result.consumedRandomValues).toBe(102);
    expect(result.funding.continuations).toHaveLength(1);
    expect(result.evidence.registration!.buyIns.length).toBeGreaterThanOrEqual(1);
    expect(result.replaySameIdentity).toBe(true);
  });
}

for (const fault of ['C_ACCEPT', 'UNKNOWN', 'LOST_OPEN_RESULT'] as const) {
test(`U06 freezes a committed H2 after ${fault} and retains all three roots`, async ({ page }, info) => {
  const result = await continuationScenario(page, info, `d2-04-post-commit-${fault}`, fault, true);
  expect(result.first).toMatchObject({ ok: false, code: 'FUNDING_ADMISSION_FAILED' });
  expect(result.afterFirst).toMatchObject({ unchanged: false, cStatus: { phase: 'FROZEN' } });
  expect(result.retry).toBeUndefined();
  expect(result.funding.continuations).toHaveLength(1);
  expect(result.evidence.opening!.fundingReceipt.escrow).toMatchObject({
    status: 'OPEN', handId: result.h2Status?.identity.handId,
  });
  expect(result.evidence.opening!.ownerReceipt.version.handId).toBe(result.h2Status?.identity.handId);
  expect(result.originalKeys).toEqual({ verified: result.evidence.opening });
  expect(result.originalKeys?.verified?.coordinatorReceipt).toMatchObject({
    handId: result.h2Status?.identity.handId, sessionKey: result.h2Status?.identity.sessionKey, revision: expect.any(Number),
  });
  expect(result.frozenReads).toEqual({
    events: { ok: false, code: 'SESSION_CLOSED' }, action: { ok: false, code: 'CONTINUATION_FROZEN' },
  });
  expect(result.workerWire.filter(({ direction, message }) => direction === 'request' &&
    (message as { requestId: string }).requestId.startsWith(`${result.h2Status?.identity.sessionKey}:`))).toEqual([]);
  expect(result.replay).toMatchObject({ ok: false, code: 'FUNDING_ADMISSION_FAILED' });
  expect(result.bypass?.ok).toBe(false);
});
}

test('U07 and U09 reject an old Edge Worker reply and discard H2 at actual page refresh', async ({ page }, info) => {
  const result = await continuationScenario(page, info, 'd2-04-edge-worker-refresh', 'none', true);
  expect(result.browser.dedicatedWorker).toBe(true);
  expect(result.evidence.continuationEndpointsReused).toBe(true);
  expect(result.workerWire.some(({ direction, playerId }) => direction === 'request' && playerId === 'ai-3')).toBe(true);
  expect(result.staleReplySent).toBe(true);
  const requestId = ({ message }: typeof result.workerWire[number]) => (message as { requestId?: string }).requestId;
  const h2Session = result.h2!.version.sessionKey;
  const firstH2Dispatch = result.workerWire.findIndex((item) => item.direction === 'request' &&
    requestId(item)?.startsWith(`${h2Session}:`));
  expect(firstH2Dispatch).toBeGreaterThan(0);
  expect(result.continuationDispatches.find(({ sessionKey }) => sessionKey === h2Session)).toMatchObject({
    phase: 'WAITING', ownerRootId: expect.any(Number), coordinatorRevision: expect.any(Number),
    ledgerVersion: expect.any(Number),
  });
  const h2Wire = result.workerWire.slice(firstH2Dispatch);
  const oldReplies = h2Wire.filter((item) => item.direction === 'reply' &&
    requestId(item)?.startsWith(`${result.hand.sessionKey}:`));
  expect(oldReplies).not.toHaveLength(0);
  const h2Actions = result.afterH2Action.receipts.filter(({ identity }) =>
    identity.type === 'ACTION' && identity.sessionKey === h2Session);
  const h2Decisions = h2Wire.filter((item) => item.direction === 'request');
  for (const decision of h2Decisions) {
    const actionId = JSON.stringify([h2Session, 'seat', decision.playerId, requestId(decision)]);
    expect(h2Actions.filter(({ identity }) => identity.type === 'ACTION' && identity.actionId === actionId))
      .toHaveLength(1);
  }
  for (const reply of oldReplies) {
    const actionId = JSON.stringify([h2Session, 'seat', reply.playerId, requestId(reply)]);
    expect(h2Actions.some(({ identity }) => identity.type === 'ACTION' && identity.actionId === actionId)).toBe(false);
  }
  expect(result.h2Status?.phase).toBe('READY');
  const workers = page.workers().map((worker) => worker.url());
  expect(workers).toHaveLength(3);
  expect(workers.every((url) => url.endsWith('/tests/e2e/fixtures/hand-flow-test-worker.ts'))).toBe(true);
  expect(result.locks.held).toHaveLength(1);
  expect(result.funding.escrows[0]).toMatchObject({ handId: result.h2?.version.handId, status: 'OPEN' });
  await page.reload();
  const rows = await page.evaluate(async () => {
    // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
    const fixture: { readRows: typeof readRows } = await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return fixture.readRows();
  });
  expect(rows.fundingTransactions.some(({ kind, handId }) => kind === 'OPEN_HAND' && handId === result.h2?.version.handId))
    .toBe(false);
  expect(rows.handSettledPublications).toHaveLength(1);
  expect(rows).toEqual(result.archiveBeforeContinuation);
  const reload = await page.evaluate(async () => {
    const fixture: Pick<typeof FundingBrowser, 'observeChallengeAdmission' | 'readAdmissionLocks' | 'readRows'> =
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
    return { locks: await fixture.readAdmissionLocks(),
      admission: await fixture.observeChallengeAdmission('d2-04-edge-worker-refresh'), rows: await fixture.readRows() };
  });
  expect(reload.locks.held).toHaveLength(0);
  expect(reload.admission).toMatchObject({ admitted: false, result: { ok: false, code: 'FUNDING_OWNERSHIP_UNAVAILABLE' } });
  expect(reload.admission.transactions.every(({ mode }) => mode === 'readonly')).toBe(true);
  expect(reload.rows).toEqual(rows);
  expect(page.workers()).toHaveLength(0);
  await info.attach('d2-04-edge-refresh-archive', { contentType: 'application/json',
    body: JSON.stringify({ before: result.archiveBeforeContinuation, workers, after: reload }, null, 2) });
});

for (const action of ['call', 'fold', 'none'] as const) {
  test(`U09 discards H2 after a same-page ${action}`, async ({ page }, info) => {
    const result = await continuationScenario(page, info, `d2-04-refresh-${action}`, 'none', false, { h2Action: action });
    expect(result.h2ActionRequestAvailable).toBe(true);
    const last = result.afterH2Action.receipts.at(-1);
    if (action === 'none') {
      expect(last?.identity).toMatchObject({ type: 'OPEN_HAND', handId: result.h2?.version.handId });
    } else {
      expect(last?.identity).toMatchObject({ type: 'ACTION', sessionKey: result.h2?.version.sessionKey, playerId: 'human' });
      if (action === 'fold') expect(last?.zeroAmountRecord).toMatchObject({ action: 'fold', amount_u: 0 });
      else expect(last?.entryIds).toHaveLength(1);
    }
    await page.reload();
    const rows = await page.evaluate(async () => {
      // @ts-expect-error TypeScript does not resolve Vite's root-relative module URLs.
      const fixture: Pick<typeof FundingBrowser, 'readRows'> = await import('/tests/e2e/fixtures/s2-06d-funding-browser.ts');
      return fixture.readRows();
    });
    expect(rows).toEqual(result.archiveBeforeContinuation);
    await info.attach('d2-04-edge-refresh-archive', { contentType: 'application/json', body: JSON.stringify(rows, null, 2) });
  });
}
type R03Options = NonNullable<Parameters<typeof FundingBrowser.playR03>[1]>;

async function r03(page: Page, info: TestInfo, id: string, options: R03Options = {}) {
  const browser = await publicationFixture(page);
  const data = await browser.evaluate((fixture, input) => fixture.playR03(input.id, input.options), { id, options });
  await info.attach('r03-native-edge', { contentType: 'application/json',
    body: JSON.stringify({ version: page.context().browser()?.version(), workers: page.workers().map((w) => w.url()), data }) });
  expect(data.original.phase).toMatchObject({ phase: 'SETTLED', matchOutcome: 'MATCH_CONTINUES' });
  expectOriginalPublication(data.original.rows, data.original.h1);
  expect(data.original.verifications).toContainEqual({ kind: 'funding', valid: true });
  expect(data.original.verifications).toContainEqual({ kind: 'publication', valid: true });
  expect(data.original.archive.transactions.every(({ primary, idempotency }) => primary && idempotency)).toBe(true);
  expectLocks(data.locks, data.databaseInstanceId, [id]);
  return { browser, data };
}

async function completedR03(page: Page, info: TestInfo, id: string, options: R03Options = {}) {
  const { data, browser } = await r03(page, info, id, options);
  if (!data.opened.ok || !('count' in data)) throw new Error('H2 did not complete the requested scenario.');
  const { original, h2, rows, beforeWrite, opened, archive } = data;
  const h1 = original.h1;
  expect(data.replay).toEqual(opened);
  expect(data.oldPermit).toBeUndefined();
  expect(data.old).toMatchObject({ oldFunding: false, oldPublication: false });
  expect(data.opening.opening).toMatchObject({ openingKey: JSON.stringify(['s2-06d-continuation-v1', id, h1.eventId]),
    handId: JSON.stringify(['s2-06d-hand-v1', id, h1.eventId]), handBoundaryRef: { ...original.hand,
      fundingTransactionId: h1.evidence.fundingTransactionId, handSettledEventId: h1.eventId } });
  expect(h2.sessionKey).not.toBe(h1.sessionKey);
  expect(h2.handKey).toBe(JSON.stringify([id, opened.identity.sessionKey, opened.identity.handId]));
  expect(h2.idempotencyKey).toBe(JSON.stringify(['SETTLE_HAND', id, h2.sessionKey, h2.handId]));
  expect(h2.eventId).toBe(JSON.stringify(['s2-06d-hand-settled-v1', id, h2.sessionKey, h2.handId]));
  expect(beforeWrite.settlementEvidence).toEqual(original.rows.settlementEvidence);
  for (const store of ['fundingTransactions', 'settlementEvidence', 'settlementOutbox', 'handSettledPublications'] as const) {
    expect(rows[store]).toEqual(expect.arrayContaining(original.rows[store]));
  }
  expect(rows.fundingTransactions.filter(({ kind }) => kind === 'INITIALIZE')).toHaveLength(1);
  expect(rows.settlementOutbox).toHaveLength(2);
  expect(rows.settlementEvidence).toHaveLength(2);
  expect(rows.fundingTransactions).toHaveLength(original.rows.fundingTransactions.length + h2.transactions.length);
  expect(h2.transactions.filter(({ kind }) => kind !== 'INITIALIZE').every((row) =>
    row.handId === h2.handId && row.sessionKey === h2.sessionKey)).toBe(true);
  expect(archive.transactions.map(({ primary }) => primary)).toEqual([...h2.transactions, h2.settlementTransaction]);
  expect(archive.transactions.map(({ idempotency }) => idempotency)).toEqual([...h2.transactions, h2.settlementTransaction]);
  expect(archive.evidence.primary).toEqual(archive.evidence.hand);
  expect(archive.outbox.primary).toEqual(archive.outbox.transaction);
  expect(data.wrongArchive.evidence.hand).toEqual(h1.evidence);
  expect(data.wrongArchive.evidence.primary).toEqual(h2.evidence);
  const evidence = h2.evidence.evidence;
  const prior = h1.evidence.evidence.settlementReceipt;
  expect(evidence.openingReceipt.expectedLedgerVersion).toBe(prior.committedLedgerVersion);
  expect(evidence.openingReceipt.expectedRootRevision).toBe(prior.committedRootRevision);
  const entries = evidence.entries;
  for (const end of evidence.settlementReceipt.accounts) {
    const start = prior.accounts.find(({ playerId }) => playerId === end.playerId)!;
    const personal = entries.filter((entry) => entry.playerId === end.playerId);
    const sum = (type: typeof entries[number]['type']) => personal.filter((entry) => entry.type === type)
      .reduce((total, entry) => total + entry.amount_u, 0);
    const paid = sum('BLIND') + sum('ACTION');
    expect(paid).toBe(evidence.escrowBefore.paidByPlayer_u.find(({ playerId }) => playerId === end.playerId)?.amount_u);
    expect(end.available_u).toBe(start.available_u + sum('BUY_IN') - paid + sum('PAYOUT') + sum('REFUND'));
    expect(end.totalInjected_u).toBe(start.totalInjected_u + sum('BUY_IN'));
    expect(end.buyInCount).toBe(start.buyInCount + Number(sum('BUY_IN') > 0));
  }
  expect(evidence.settlementReceipt.escrow).toMatchObject({ status: 'SETTLED', held_u: 0 });
  expect(data.finance.filter(({ event }) => event === 'complete')).toHaveLength(1);
  expect(data.publication.find(({ event }) => ['readwrite', 'blocked-before-write'].includes(event))?.phase).toBe('READY');
  return { browser, data, h1, h2, rows, count: data.count, after: data.after };
}

for (const zeroBuyIn of [false, true]) {
  test(`R03 A1-A5 B1 B5 E1 publishes both hands with ${zeroBuyIn ? 'zero' : 'multiple'} AI buy-ins`, async ({ page }, info) => {
    const id = 'r03-baseline-' + zeroBuyIn;
    const { data, h1, h2, rows, count, after } = await completedR03(page, info, id, { zeroBuyIn });
    expect(data.phase?.phase).toBe('SETTLED');
    expect(data.wire.some(({ direction }) => direction === 'reply') || zeroBuyIn).toBe(true);
    expect(h2.evidence.evidence.openingReceipt.buyIns.length).toBe(zeroBuyIn ? 0 : 2);
    if (!zeroBuyIn) {
      expect(h2.evidence.evidence.plan.pots.length).toBeGreaterThan(1);
      expect(h2.evidence.evidence.plan.refunds[0].amount_u).toBeGreaterThan(0);
      expect(data.phase?.matchOutcome).toBe('MATCH_CONTINUES');
      expect(data.h3).toEqual({ ok: false, code: 'CONTINUATION_NOT_ALLOWED' });
      expect(data.h1Replay).toEqual(data.opened);
      expect(after).toEqual({ ...count, rows });
    }
    expectOriginalPublication(rows, h2, 2);
    expect(data.confirmation).toContainEqual({ receipt: 'PUBLISHED', before: 'READY', after: 'SETTLED' });
    await page.reload();
    const fresh = await publicationFixture(page, false);
    const history = await fresh.evaluate((f, db) => f.readR03History(db), data.databaseInstanceId);
    expect(history.rows).toEqual(rows);
    expect(history.activeChallenges).toBe(0);
    expect(page.workers()).toEqual([]);
    expect(history.details).toHaveLength(2);
    for (const probe of [h1, h2]) {
      const detail = history.details.find(({ probe: candidate }) => candidate.eventId === probe.eventId)!;
      expect(detail.probe).toEqual(probe);
      expect(detail.verification.status).toBe('COMMITTED');
      expect(detail.publication.event).toEqual(detail.publication.ordinal);
      expect(detail.handle.result?.status).toBe('PUBLISHED');
    }
    await attachPublication(info, page, history);
  });
}

for (const finance of ['abort', 'drop-complete'] as const) {
  test(`R03 C1 C2 C6 distinguishes H2 finance ${finance} and projects once`, async ({ page }, info) => {
    const { data, h2 } = await completedR03(page, info, 'r03-' + finance, { finance });
    expect(data.interrupted!.atInterruption.funding.escrows[0].status).toBe('OPEN');
    if (finance === 'abort') {
      expect(data.interrupted!.rows).toEqual(data.original.rows);
      expect(data.interrupted!.mirror).toBe('PENDING');
      const absent = data.interrupted!.archive;
      const shared = data.original.h1.transactions.find(({ kind }) => kind === 'INITIALIZE')!;
      expect(absent.transactions.filter(({ primary, idempotency }) => primary || idempotency))
        .toEqual([{ primary: shared, idempotency: shared }]);
      for (const missing of [absent.evidence.primary, absent.evidence.hand, absent.outbox.primary, absent.outbox.transaction]) {
        expect(missing).toBeUndefined();
      }
      expect(data.interrupted!.verification.status).toBe('UNKNOWN'); // Independent reader has no live attempt.
      expect(data.finance.map(({ event }) => event)).toEqual(expect.arrayContaining(['request-success', 'abort', 'same-connection-readonly-complete']));
    } else {
      expect(data.interrupted!.verification.status).toBe('COMMITTED');
      expect(data.interrupted!.mirror).toBe('COMMITTED_UNPUBLISHED');
      expect(data.finance.map(({ event }) => event)).toContain('dropped-complete-handler');
    }
    expect(data.interrupted!.wrongInstance.status).toBe('UNAVAILABLE');
    expect(data.finance.filter(({ event }) => event === 'readwrite')).toHaveLength(finance === 'abort' ? 2 : 1);
    expect(data.finance.map(({ event }) => event)).toContain('repeated-ready-in-flight');
    expect(data.phase?.phase).toBe('SETTLED');
    expect(data.rows.settlementEvidence.filter((row) => row.handKey === h2.handKey)).toHaveLength(1);
  });
}

for (const damagedComplete of ['partial', 'identity', 'all-private-absent'] as const) {
  test(`R03 C2 C10 freezes H2 on lost complete with ${damagedComplete}`, async ({ page }, info) => {
    const { data } = await r03(page, info, 'r03-damage-' + damagedComplete, { finance: 'drop-complete', damagedComplete });
    if (!('interrupted' in data)) throw new Error('Missing native interruption.');
    expect(data.interrupted?.verification.status).toBe(damagedComplete === 'identity' ? 'UNAVAILABLE' : 'UNKNOWN');
    if (damagedComplete === 'all-private-absent') expect(data.rows).toEqual(data.original.rows);
    expect(data.interrupted?.mirror).toBe('UNAVAILABLE');
    expect(data.phase?.phase).toBe('READY');
    expect(data.rows).toEqual(data.interrupted?.rows);
    expect(data.finance.filter(({ event }) => event === 'readwrite')).toHaveLength(1);
  });
}

for (const predecessor of ['missing-initialize', 'missing-evidence', 'conflicting-initialize', 'missing-publication',
  'colliding-event', 'colliding-hand-key', 'colliding-settlement-key', 'colliding-funding-link'] as const) {
  test(`R03 C7 refuses H2 over ${predecessor}`, async ({ page }, info) => {
    const { data } = await r03(page, info, 'r03-' + predecessor, { predecessor });
    if (!('queried' in data)) throw new Error('Missing predecessor refusal.');
    expect(data.queried).toBe('UNAVAILABLE');
    expect(data.rows).toEqual(data.beforeWrite);
    expect(data.phase?.phase).toBe('READY');
    expect(data.finance.filter(({ event }) => event === 'add')).toEqual([]);
  });
}

for (const bind of ['missing', 'wrong-hand'] as const) {
  test(`R03 C9 freezes committed three-root opening on ${bind} H2 terminal port`, async ({ page }, info) => {
    const { data } = await r03(page, info, 'r03-bind-' + bind, { bind });
    if (!('originalOpen' in data)) throw new Error('Missing frozen opening.');
    expect(data.phase?.phase).toBe('FROZEN');
    expect(data.rows).toEqual(data.original.rows);
    expect(data.originalOpen).toBeDefined();
    expect(data.wrongOpen).toBeUndefined();
    expect(data.finance).toEqual([]);
    expect(data.dispatched.some(({ sessionKey }) => sessionKey === data.opening.opening!.fundingReceipt.escrow.sessionKey)).toBe(false);
  });
}

for (const confirmation of ['cross', 'before-consumption', 'after-consumption'] as const) {
  test(`R03 C4 C5 isolates H2 notification ${confirmation}`, async ({ page }, info) => {
    const id = 'r03-notify-' + confirmation;
    const { browser, data, h2, rows } = await completedR03(page, info, id, { confirmation });
    expectOriginalPublication(rows, h2, 2);
    expect(data.phase?.phase).toBe(confirmation === 'after-consumption' ? 'SETTLED' : 'READY');
    if (confirmation === 'cross') {
      expect(data.faults).toHaveLength(6);
      expect(data.faults.every(({ phase }) => phase === 'READY')).toBe(true);
      const accepted = await browser.evaluate((f, id) => f.confirmR03(id), id);
      expect(accepted.phase?.phase).toBe('SETTLED');
      expect(accepted.results[0]).toEqual(accepted.results[1]);
      expect(accepted.rows).toEqual(rows);
      await attachPublication(info, page, accepted);
    }
    await page.reload();
    const refreshed = await publicationFixture(page, false);
    const history = await refreshed.evaluate((f, db) => f.readR03History(db), data.databaseInstanceId);
    expect(history.rows).toEqual(rows);
    expect(history.activeChallenges).toBe(0);
    expect(history.locks.held).toEqual([]);
    expect(page.workers()).toEqual([]);
    await attachPublication(info, page, history);
  });
}

for (const publication of ['before-write', 'abort', 'drop-complete'] as const) {
  test(`R03 B3 B4 C3 recovers H2 publication ${publication}`, async ({ page, context }, info) => {
    const { browser, data, rows, h2 } = await completedR03(page, info, 'r03-publish-' + publication, { publication });
    expect(data.phase?.phase).toBe('READY');
    const peer = await context.newPage();
    const second = await publicationFixture(peer);
    const whileOwned = await recover(second, h2, 'publish');
    if (publication !== 'drop-complete') {
      expect(rows.handSettledPublications).toEqual(data.original.rows.handSettledPublications);
      expect(rows.meta).toEqual(data.original.rows.meta);
      expect(whileOwned.result?.status).not.toBe('PUBLISHED');
    } else {
      expectOriginalPublication(rows, h2, 2);
      const active = await browser.evaluate((f, id) => f.confirmR03(id), h2.challengeId);
      expect(active.phase?.phase).toBe('SETTLED');
      expect(active.rows).toEqual(rows);
    }
    await page.reload();
    const fresh = await publicationFixture(page, false);
    const history = await fresh.evaluate((f, db) => f.readR03History(db), data.databaseInstanceId);
    expect(history.details).toHaveLength(2);
    const attempts = await Promise.all([recover(fresh, h2, 'publish'), recover(second, h2, 'publish')]);
    const repeated = await recover(fresh, h2, 'publish');
    const final = await fresh.evaluate((f) => f.readRows());
    expectFinancePreserved(rows, final);
    expectOriginalPublication(final, h2, 2);
    expect(repeated.result?.status).toBe('PUBLISHED');
    expect(final.handSettledPublications).toHaveLength(2);
    expect(final.meta).toMatchObject([{ nextPublicationOrdinal: 3 }]);
    await attachPublication(info, page, { history, attempts, repeated, final });
  });
}

for (const fault of ['none', 'abort'] as const) {
  test(`R03 B2 races H2 publication with a separate challenge (${fault})`, async ({ page, context }, info) => {
    const { browser, data, h1, h2 } = await completedR03(page, info, 'r03-global-z', { publication: 'before-write' });
    const siblingPage = await context.newPage();
    const sibling = await publicationFixture(siblingPage);
    const other = await startPublication(sibling, 'r03-global-a', 'before-write', true);
    expect(other.probe.databaseInstanceId).toBe(data.databaseInstanceId);
    expect(other.rows.handSettledPublications).toEqual(data.original.rows.handSettledPublications);
    expectLocks(other.locks, data.databaseInstanceId, [h2.challengeId, other.probe.challengeId]);
    await Promise.all([closeLive(browser, h2.challengeId), closeLive(sibling, other.probe.challengeId)]);

    let release!: () => void;
    const bothLocked = new Promise<void>((resolve) => { release = resolve; });
    let acquired = 0;
    const barrier = () => {
      if (++acquired === 2) release();
      return bothLocked;
    };
    await Promise.all([page.exposeFunction('waitForD4ConcurrentLease', barrier),
      siblingPage.exposeFunction('waitForD4ConcurrentLease', barrier)]);
    const race = await Promise.all([recover(browser, h2, 'publish', fault, true),
      recover(sibling, other.probe, 'publish', 'none', true)]);
    for (const contender of race) {
      const simultaneous = contender.locks.find(({ event }) => event === 'released-by-test-barrier');
      expectLocks(simultaneous!.held!, data.databaseInstanceId, [h2.challengeId, other.probe.challengeId]);
      expect(contender.timeline.map(({ event }) => event)).toContain('publication-add-success');
    }
    expect(race[1].result?.status).toBe('PUBLISHED');
    const intermediate = await sibling.evaluate((fixture) => fixture.readRows());
    expectFinancePreserved(other.rows, intermediate);
    expect(expectOriginalPublication(intermediate, h1, 1)).toEqual(data.original.rows.handSettledPublications[0]);
    if (fault === 'abort') {
      expect(race[0].timeline.map(({ event }) => event)).toContain('abort');
      expect(race[0].result?.status).toBe('COMMITTED_UNPUBLISHED');
      expect(intermediate.handSettledPublications).toHaveLength(2);
      expectOriginalPublication(intermediate, other.probe, 2);
      expect(intermediate.meta).toMatchObject([{ nextPublicationOrdinal: 3 }]);
    } else {
      expect(race[0].result?.status).toBe('PUBLISHED');
      expect(intermediate.handSettledPublications).toHaveLength(3);
    }
    const retry = await recover(browser, h2, 'publish');
    expect(retry.result?.status).toBe('PUBLISHED');
    const final = await sibling.evaluate((fixture) => fixture.readRows());
    expectFinancePreserved(other.rows, final);
    const rows = final.handSettledPublications as { publicationOrdinal: number; eventId: string }[];
    expect(rows.map((row) => row.publicationOrdinal).sort()).toEqual([1, 2, 3]);
    expectOriginalPublication(final, h1, 1);
    for (const probe of [h2, other.probe]) {
      expectOriginalPublication(final, probe, rows.find((row) => row.eventId === probe.eventId)!.publicationOrdinal);
    }
    if (fault === 'abort') expectOriginalPublication(final, h2, 3);
    else expect(final).toEqual(intermediate);
    expect(final.meta).toMatchObject([{ nextPublicationOrdinal: 4 }]);
    await attachPublication(info, page, { other, race, intermediate, retry, final });
  });
}

test('R03 C5 C10 keeps the accepted H2 after subsequent publication corruption', async ({ page }, info) => {
  const { browser, data, rows, h1, h2 } = await completedR03(page, info, 'r03-damaged-published-h2');
  expect(data.phase?.phase).toBe('SETTLED');
  expectOriginalPublication(rows, h2, 2);
  await browser.evaluate((fixture, probe) => fixture.damagePublicationSource('event', JSON.parse(probe)), JSON.stringify(h2));
  const damaged = await browser.evaluate((fixture) => fixture.readRows());
  const retry = await retryLive(browser, h2.challengeId);
  expect(retry.results.map(({ status }) => status)).toEqual(['UNKNOWN', 'UNKNOWN']);
  expect(retry.state.ports.receipt).toBe('UNAVAILABLE');
  expect(retry.state.cStatus?.phase).toBe('SETTLED');
  expect(retry.state.continuation.ok).toBe(false);
  expect(retry.rows).toEqual(damaged);
  expectFinancePreserved(rows, retry.rows);
  expect(expectOriginalPublication(retry.rows, h1, 1)).toEqual(data.original.rows.handSettledPublications[0]);
  expect(retry.timeline.map(({ event }) => event)).not.toContain('readwrite');
  await attachPublication(info, page, { damaged, retry });
});

test('R03 C9 retries the H2 publisher binding after a temporary source failure', async ({ page }, info) => {
  const { data, h2, rows } = await completedR03(page, info, 'r03-publisher-binding', { publisherBindFault: true });
  const failed = data.publisherFailure!;
  expect(failed.phase?.phase).toBe('READY');
  expect(failed.roots.funding.escrows).toMatchObject([{ status: 'SETTLED', held_u: 0, handId: h2.handId }]);
  expect(failed.rows.handSettledPublications).toEqual(data.original.rows.handSettledPublications);
  expect(failed.writes).toBe(0);
  expectFinancePreserved(failed.rows, rows);
  expect(data.phase?.phase).toBe('SETTLED');
  expectOriginalPublication(rows, h2, 2);
  expect(data.after.roots.funding).toEqual(failed.roots.funding);
});

test('R03 A5 pays the predetermined H2 refund, main pot and both side pots to their owners', async ({ page }, info) => {
  const { h1, h2 } = await completedR03(page, info, 'r03-a5-known-payouts');
  const evidence = h2.evidence.evidence;
  const byPlayer = (rows: readonly { playerId: string; available_u: number }[]) =>
    Object.fromEntries(rows.map((row) => [row.playerId, row.available_u]));
  expect(byPlayer(h1.evidence.evidence.settlementReceipt.accounts)).toEqual({ human: 100, 'ai-1': 0, 'ai-2': 5, 'ai-3': 0 });
  expect(evidence.openingReceipt.buyIns.map((row) => [row.aiId, row.amount_u])).toEqual([['ai-1', 1], ['ai-3', 2]]);
  expect(Object.fromEntries(evidence.openingReceipt.escrow.players.map((p) => [p.playerId, p.initial_u])))
    .toEqual({ human: 100, 'ai-1': 1, 'ai-2': 5, 'ai-3': 2 });
  expect(evidence.entries.filter((e) => e.type === 'BLIND').map((e) => [e.blind, e.playerId, e.amount_u]))
    .toEqual([['SB', 'ai-1', 1], ['BB', 'ai-2', 2]]);
  expect(evidence.escrowBefore.held_u).toBe(48);
  expect(Object.fromEntries(evidence.escrowBefore.paidByPlayer_u.map((p) => [p.playerId, p.amount_u])))
    .toEqual({ human: 40, 'ai-1': 1, 'ai-2': 5, 'ai-3': 2 });
  expect(byPlayer(evidence.accountsBefore)).toEqual({ human: 60, 'ai-1': 0, 'ai-2': 0, 'ai-3': 0 });
  expect(evidence.plan.refunds).toEqual([{ playerId: 'human', amount_u: 35, fromThreshold_u: 5, throughThreshold_u: 40 }]);
  expect(evidence.plan.pots.map((p) => [p.potIndex, p.amount_u, p.eligiblePlayerIds, p.winnerIds, p.payouts])).toEqual([
    [0, 4, ['ai-3', 'ai-1', 'ai-2', 'human'], ['ai-3'], [{ playerId: 'ai-3', amount_u: 4 }]],
    [1, 3, ['ai-3', 'ai-2', 'human'], ['ai-3'], [{ playerId: 'ai-3', amount_u: 3 }]],
    [2, 6, ['ai-2', 'human'], ['human'], [{ playerId: 'human', amount_u: 6 }]],
  ]);
  expect(evidence.entries.filter((e) => e.type === 'REFUND' || e.type === 'PAYOUT')
    .map((e) => [e.type, e.playerId, e.amount_u])).toEqual([
    ['REFUND', 'human', 35], ['PAYOUT', 'ai-3', 4], ['PAYOUT', 'ai-3', 3], ['PAYOUT', 'human', 6],
  ]);
  expect(evidence.settlementReceipt.escrow.held_u).toBe(0);
  expect(byPlayer(evidence.settlementReceipt.accounts)).toEqual({ human: 101, 'ai-1': 0, 'ai-2': 0, 'ai-3': 7 });
});

test('R03 A5 refuses an H2 plan swapping two player contributions at the same 48u total', async ({ page }, info) => {
  const { data } = await r03(page, info, 'r03-a5-swapped-contributions', { swapH2Contributions: true });
  if (!('swapped' in data)) throw new Error('H2 never supplied the wrong plan.');
  const { original, supplied } = data.swapped;
  const amounts = (rows: typeof original.contributions) => Object.fromEntries(rows.map((r) => [r.playerId, r.handContribution_u]));
  expect(amounts(original.contributions)).toEqual({ human: 40, 'ai-1': 1, 'ai-2': 5, 'ai-3': 2 });
  expect(amounts(supplied.contributions)).toEqual({ human: 40, 'ai-1': 5, 'ai-2': 1, 'ai-3': 2 });
  for (const plan of [original, supplied]) expect(plan.contributions.reduce((sum, p) => sum + p.handContribution_u, 0)).toBe(48);
  expect(supplied).toEqual({ ...original, contributions: supplied.contributions });
  expect(data.mirror).toBe('STALE_SOURCE');
  expect(data.phase?.phase).toBe('READY');
  expect(data.roots.funding.escrows).toMatchObject([{ status: 'OPEN', held_u: 48, sessionKey: original.source.sessionKey }]);
  expect(data.finance).toEqual([]);
  expect(data.publication.every((sample) => sample.event === 'readonly-complete')).toBe(true);
  expect(data.beforeWrite).toEqual(data.original.rows);
  expect(data.rows).toEqual(data.original.rows);
});


test('R03 D3 reads the single-hand archive written by the v1 baseline in native Edge', async ({ page }, info) => {
  const { execFileSync } = await import('node:child_process');
  const path = await import('node:path');
  const { build } = await import('vite');
  const revision = '066056559155ace476e5cfb4c35b70f8e2a0b03a';
  const fixturePath = 'tests/e2e/fixtures/s2-06d-funding-browser.ts';
  // Produce the old writer in memory. The new reader opens its actual, completed native database after reload.
  const built = await build({
    configFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, target: 'es2022', lib: { entry: fixturePath, formats: ['es'] } },
    plugins: [{
      name: 'v1-original-sources', enforce: 'pre',
      load(id) {
        const name = path.relative(process.cwd(), id).split(path.sep).join('/');
        if (name === fixturePath || name.startsWith('Src/')) {
          return execFileSync('git', ['show', revision + ':' + name], { encoding: 'utf8' });
        }
      },
    }],
  });
  if ('on' in built) throw new Error('Expected one v1 browser module.');
  const output = (Array.isArray(built) ? built[0] : built).output;
  const entry = output.find((item) => item.type === 'chunk' && item.isEntry);
  if (!entry || entry.type !== 'chunk') throw new Error('Missing baseline writer.');
  await openOrigin(page);
  await page.route('**/tests/e2e/fixtures/s2-06d-funding-browser.ts', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: entry.code }), { times: 1 });
  const challengeId = 'r03-original-v1-single-hand';
  const baseline = await publicationFixture(page, false);
  const old = await baseline.evaluate(async (fixture, id) => {
    const result = await fixture.startPublicationScenario(id, 'none');
    await fixture.closeLivePublication(id);
    return result;
  }, challengeId);
  expectOriginalPublication(old.rows, old.probe, 1);
  await page.reload();
  const current = await publicationFixture(page, false);
  const history = await current.evaluate((f, db) => f.readR03History(db), old.probe.databaseInstanceId);
  expect(history.rows).toEqual(old.rows);
  expect(history.details).toHaveLength(1);
  expect(history.details[0].probe).toEqual(old.probe);
  expect(history.details[0].verification.status).toBe('COMMITTED');
  expect(history.details[0].handle.result?.status).toBe('PUBLISHED');
  const replay = await recover(current, old.probe, 'publish');
  expect(replay.result?.status).toBe('PUBLISHED');
  expect((await current.evaluate((f) => f.readRows()))).toEqual(old.rows);
  const denied = await current.evaluate((f, id) => f.startAdmissionChallenge(id), challengeId);
  expect(denied).toMatchObject({ ok: false, code: 'FUNDING_OWNERSHIP_UNAVAILABLE' });
  const admitted = await current.evaluate((f, id) => f.startAdmissionChallenge(id), challengeId + '-fresh');
  expectAdmitted(admitted);
  await current.evaluate((f, id) => f.closeAdmissionChallenge(id), challengeId + '-fresh');
  await info.attach('r03-v1-baseline-edge', { contentType: 'application/json', body: JSON.stringify({
    revision, browserVersion: page.context().browser()?.version(), old, history, replay, denied, admitted,
  }, null, 2) });
});

test('R03 C7 freezes swapped publication ordinals even when the global sequence has no gaps', async ({ page }, info) => {
  const { browser, data, h2 } = await completedR03(page, info, 'r03-swapped-ordinals');
  const h1 = data.original.h1;
  const result = await browser.evaluate((f, input) => f.reverseR03Ordinals(JSON.parse(input.h1), JSON.parse(input.h2)),
    { h1: JSON.stringify(h1), h2: JSON.stringify(h2) });
  expect(result.damaged.handSettledPublications).toContainEqual(expect.objectContaining({ eventId: h1.eventId, publicationOrdinal: 2 }));
  expect(result.damaged.handSettledPublications).toContainEqual(expect.objectContaining({ eventId: h2.eventId, publicationOrdinal: 1 }));
  expect(result.verification.status).toBe('UNKNOWN');
  expect(result.recovery.discovery).toBe('UNKNOWN');
  expect(result.after).toEqual(result.damaged);
  await attachPublication(info, page, result);
});

test('R03 C10 closes H2 authority after another tab acquires the live challenge lock', async ({ page, context }, info) => {
  const browser = await publicationFixture(page);
  const peer = await context.newPage();
  await openOrigin(peer);
  await page.exposeFunction('transferR03ChallengeLock', (name: string) =>
    peer.evaluate((key) => new Promise<void>((resolve, reject) => {
      void navigator.locks.request(key, { mode: 'exclusive', steal: true }, async (lock) => {
        if (!lock) throw new Error('Expected the independent tab to acquire the challenge lock.');
        resolve();
        await new Promise<void>(() => { /* Closing the independent tab releases its lock. */ });
      }).catch(reject);
    }), name));
  const id = 'r03-h2-live-lock-loss';
  const result = await browser.evaluate((fixture, name) => fixture.loseR03LiveLock(name), id);
  await attachPublication(info, page, result);
  expect(result.before.ports.original).toBe('WAITING');
  expect(result.before.roots.funding.escrows).toMatchObject([{ handId: result.opened.identity.handId, status: 'OPEN' }]);
  expectLocks(result.before.locks, result.databaseInstanceId, [id]);
  expectLocks(result.locks, result.databaseInstanceId, [id]);
  expect(result.before.locks.held[0].clientId).not.toBe(result.locks.held[0].clientId);
  expect(result.priorEpoch).toBeGreaterThan(0);
  expect(result.before.h2Epoch).toBeGreaterThan(0);
  expect(result.h2Epoch).toBeUndefined();
  expect(result.oldEpoch).toBeUndefined();
  expect(result.phase?.phase).toBe('FROZEN');
  expect(result.old).toMatchObject({ oldFunding: false, oldPublication: false });
  expect(result.staleAction).toBeUndefined();
  expect(result.actionError).toMatch(/Action rejected for human/);
  expect(result.reconciled).not.toBe('COMMITTED_UNPUBLISHED');
  expect(result.publish.status).toBe('UNAVAILABLE');
  expect(result.historical).toMatchObject({ status: 'PUBLISHED', publication: { handId: result.h1.handId } });
  expect(result.replay).toEqual(result.historical);
  expect(result.misuse.status).toBe('UNAVAILABLE');
  expect(result.fresh).toMatchObject({ status: 'AVAILABLE', events: [{ handId: result.h1.handId }] });
  expect(result.finance.map(({ event }) => event)).not.toContain('readwrite');
  expect(result.publication.map(({ event }) => event)).not.toContain('readwrite');
  expect(result.roots.funding).toEqual(result.before.roots.funding);
  expect(result.rows).toEqual(result.beforeRows);
  expect(result.rows.settlementEvidence).toHaveLength(1);
  await peer.close();
});
