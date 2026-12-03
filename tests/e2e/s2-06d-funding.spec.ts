import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { refuseUntrustedEvidence, runScenario, mutateDatabase, readRows, verifyProbe } from './fixtures/s2-06d-funding-browser';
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
