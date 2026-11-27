import { expect, test } from '@playwright/test';

test.use({ launchOptions: { channel: 'msedge' } });

test('routes an identity-free decision over a real browser Worker channel', async ({ page }) => {
  await page.route('/', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Hand flow Worker test</title>',
  }));
  await page.goto('/');

  const result = await page.evaluate(async () => {
    const [{ createHandFlowCoordinator }, { SeatMap }, { createPositionSnapshot }] = await Promise.all([
      import('../../Src/domain/hand/HandFlowCoordinator'),
      import('../../Src/domain/seat-map'),
      import('../../Src/domain/positions'),
    ]);
    const seatMap = SeatMap.create([
      { playerId: 'human', kind: 'human' },
      { playerId: 'ai-1', kind: 'ai' },
    ]);
    const position = createPositionSnapshot(seatMap, 'ai-1');
    const openingGrant = Object.freeze({});
    const endpoints = seatMap.assignments.map(({ physicalSeatId, playerId, kind }) => {
      if (playerId === 'ai-1') {
        const worker = new Worker('/tests/e2e/fixtures/hand-flow-test-worker.ts', { type: 'module' });
        return {
          seatId: physicalSeatId,
          playerId,
          kind,
          endpoint: worker,
          postMessage: (message: unknown) => worker.postMessage(message),
          addMessageListener: (listener: (event: MessageEvent<unknown>) => void) =>
            worker.addEventListener('message', listener),
          removeMessageListener: (listener: (event: MessageEvent<unknown>) => void) =>
            worker.removeEventListener('message', listener),
          cleanup: () => worker.terminate(),
        };
      }
      return { seatId: physicalSeatId, playerId, kind, endpoint: Object.freeze({}) };
    });
    let observation: { readonly data: Record<string, unknown>; readonly sourceWasNull: boolean } | undefined;
    const worker = endpoints.find(({ playerId }) => playerId === 'ai-1')!.endpoint as Worker;

    const openingFacts = {
      challengeId: 'browser-worker-challenge',
      openingKey: 'browser-worker-opening',
      handId: 'browser-worker-hand',
      seatMap,
      position,
      playersAfterBlinds: Object.freeze(position.assignments.map(({ playerId, isSmallBlind, isBigBlind }) => {
        const streetContribution_u = isSmallBlind ? 1 : isBigBlind ? 2 : 0;
        return Object.freeze({ playerId, streetContribution_u, remainingStack_u: 200 - streetContribution_u });
      })),
      committedFundingVersion: 'browser-funding-v1',
    };
    const proofs = new WeakMap<object, unknown>();
    const funding = {
      readCommittedBlinds: (grant: object, factoryScope: object) => grant === openingGrant
        ? { ok: true as const, value: { ...openingFacts, factoryScope } }
        : { ok: false as const, code: 'INVALID_FUNDING_STATE' as const },
      prepareActionCheck: (input: object) => {
        const proof = Object.freeze({});
        proofs.set(proof, input);
        return { ok: true as const, value: proof };
      },
      verifyActionCheck: (proof: object, input: object) => proofs.get(proof) === input
        ? { ok: true as const, value: true as const }
        : { ok: false as const, code: 'INVALID_FUNDING_STATE' as const },
    };
    const coordinator = createHandFlowCoordinator({
      challengeId: 'browser-worker-challenge',
      openingKey: 'browser-worker-opening',
      ruleRevision: 'D01-V1.0',
      randomSource: { nextInt: (maxExclusive: number) => maxExclusive - 1 },
      funding,
      smallBlind_u: 1,
      bigBlind_u: 2,
      seatMap,
      endpoints,
    });

    coordinator.lifecycle.beginOpening();
    const opened = coordinator.open(openingGrant);
    if (!opened.ok) {
      throw new Error(`open failed: ${opened.code}; ${JSON.stringify({
        assignments: position.assignments,
        playersAfterBlinds: openingFacts.playersAfterBlinds,
        openingKey: openingFacts.openingKey,
      })}`);
    }
    coordinator.lifecycle.beginHand();
    if (!coordinator.markPresentationReady(opened.status.cursor)) {
      throw new Error('The committed opening batch was not accepted for presentation.');
    }
    const beforeRevision = coordinator.getStatus().version.bettingRevision;
    const replyRevisions: number[] = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Worker replies were not received.')), 5000);
      worker.addEventListener('message', (event) => {
        const data = event.data as Record<string, unknown>;
        if (data.workerProbe === true) {
          observation = { data: data.data as Record<string, unknown>, sourceWasNull: event.source === null };
          return;
        }
        // The coordinator listener was registered first and handles each reply synchronously.
        replyRevisions.push(coordinator.getStatus().version.bettingRevision);
        if (replyRevisions.length === 3) {
          clearTimeout(timeout);
          resolve();
        }
      });
      worker.addEventListener('error', (event) => {
        clearTimeout(timeout);
        reject(new Error(`Worker error: ${event.message}`));
      }, { once: true });
      coordinator.requestDecision('ai-1');
    });
    const after = coordinator.getStatus();
    const actionRead = coordinator.readEvents(opened.status.cursor);
    const ui = coordinator.uiAccess(endpoints.find(({ kind }) => kind === 'human')!.endpoint);
    const humanHand = ui?.ownHand.read();
    const publicRead = ui?.publicAccess.read();
    const result = {
      beforeRevision,
      afterRevision: after.version.bettingRevision,
      replyRevisions,
      actions: actionRead.ok && actionRead.events.flatMap((event) => event.type === 'ActionCommitted'
        ? [{ actorId: event.action.actorId, actionType: event.action.actionType }]
        : []),
      observation,
      uiAccessKeys: ui && Object.keys(ui).sort(),
      humanOwnCardsAvailable: humanHand?.ok ?? false,
      publicBoardLength: publicRead && publicRead.ok
        ? publicRead.value.hand.communityCards.length
        : undefined,
    };
    coordinator.revoke();
    for (const endpoint of endpoints as Array<{ readonly cleanup?: () => void }>) endpoint.cleanup?.();
    return result;
  });

  expect(result.afterRevision).toBe(result.beforeRevision + 1);
  expect(result.replyRevisions).toEqual([result.beforeRevision, result.beforeRevision + 1, result.beforeRevision + 1]);
  expect(result.actions).toEqual([{ actorId: 'ai-1', actionType: 'call' }]);
  expect(result.observation?.sourceWasNull).toBe(true);
  expect(result.observation?.data).toMatchObject({ requestId: expect.any(String) });
  const workerDto = JSON.stringify(result.observation?.data);
  for (const forbidden of ['decisionToken', 'executionEpoch', 'permit', 'factory', 'endpointGrant',
    'deck', 'burnedCards', 'HandFlowAccess', 'BoundSeatPort']) {
    expect(workerDto).not.toContain(`"${forbidden}"`);
  }
  expect(result.uiAccessKeys).toEqual(['ownHand', 'publicAccess']);
  expect(result.humanOwnCardsAvailable).toBe(true);
  expect(result.publicBoardLength).toBe(0);
});
