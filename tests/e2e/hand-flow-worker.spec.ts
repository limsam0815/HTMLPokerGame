import { expect, test } from '@playwright/test';
import type { HandFlowCoordinatorOptions } from '../../Src/domain/hand/HandFlowCoordinator';

type FundingAdapter = HandFlowCoordinatorOptions['funding'];
type OpeningFacts = Extract<ReturnType<FundingAdapter['readCommittedBlinds']>, { ok: true }>['value'];
type FundingCheck = Parameters<FundingAdapter['prepareActionCheck']>[0];
type Coordinator = ReturnType<ReturnType<
  typeof import('../../Src/domain/hand/HandFlowCoordinator')['createHandFlowRuntimeHost']
>['createCoordinator']>;

test.use({ launchOptions: { channel: 'msedge' } });

test('isolates active coordinators and rebinds a real Edge Dedicated Worker after revocation', async ({ browser, page }) => {
  await page.route('/', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Hand flow Worker test</title>',
  }));
  await page.goto('/');

  const result = await page.evaluate(async () => {
    const [{ createHandFlowRuntimeHost }, { SeatMap }, { createPositionSnapshot }] = await Promise.all([
      import('../../Src/domain/hand/HandFlowCoordinator'),
      import('../../Src/domain/seat-map'),
      import('../../Src/domain/positions'),
    ]);
    const host = createHandFlowRuntimeHost();
    const challengeId = 'browser-worker-challenge';
    const grants = new WeakMap<object, Omit<OpeningFacts, 'factoryScope'>>();
    const proofs = new WeakMap<object, FundingCheck>();
    const funding: FundingAdapter = {
      readCommittedBlinds(grant, factoryScope) {
        const facts = grants.get(grant);
        return facts
          ? { ok: true, value: Object.freeze({ ...facts, factoryScope }) }
          : { ok: false, code: 'INVALID_FUNDING_STATE' };
      },
      prepareActionCheck(input) {
        const proof = Object.freeze({});
        proofs.set(proof, input);
        return { ok: true, value: proof };
      },
      verifyActionCheck(proof, input) {
        return proofs.get(proof) === input
          ? { ok: true, value: true }
          : { ok: false, code: 'INVALID_FUNDING_STATE' };
      },
    };
    const randomSource = { nextInt: (maxExclusive: number) => maxExclusive - 1 };
    const workers: Worker[] = [];

    function createWorker(): Worker {
      const worker = new Worker('/tests/e2e/fixtures/hand-flow-test-worker.ts', { type: 'module' });
      workers.push(worker);
      return worker;
    }

    function createTable(name: string, worker: Worker) {
      const aiId = `${name}-ai`;
      const humanEndpoint = Object.freeze({});
      const seatMap = SeatMap.create([
        { playerId: `${name}-human`, kind: 'human' },
        { playerId: aiId, kind: 'ai' },
      ]);
      const position = createPositionSnapshot(seatMap, aiId);
      const openingKey = `${name}-opening`;
      const grant = Object.freeze({});
      grants.set(grant, Object.freeze({
        challengeId,
        openingKey,
        handId: `${name}-hand`,
        seatMap,
        position,
        playersAfterBlinds: Object.freeze(position.assignments.map(({ playerId, isBigBlind }) => {
          const streetContribution_u = isBigBlind ? 2 : 1;
          return Object.freeze({ playerId, streetContribution_u, remainingStack_u: 200 - streetContribution_u });
        })),
        committedFundingVersion: 'browser-funding-v1',
      }));

      const listeners = new Map<(event: MessageEvent<unknown>) => void, (event: MessageEvent<unknown>) => void>();
      let installs = 0;
      let removals = 0;
      let deliveries = 0;
      let posts = 0;
      const endpoints = seatMap.assignments.map<HandFlowCoordinatorOptions['endpoints'][number]>((seat) => {
        const { physicalSeatId: seatId, playerId, kind } = seat;
        if (kind === 'human') {
          return { seatId, playerId, kind, endpoint: humanEndpoint, postHumanDecision: () => {} };
        }
        return {
          seatId,
          playerId,
          kind,
          endpoint: worker,
          postMessage(message) {
            posts++;
            worker.postMessage(message);
          },
          addMessageListener(listener) {
            installs++;
            const observed = (event: MessageEvent<unknown>) => {
              deliveries++;
              listener(event);
            };
            listeners.set(listener, observed);
            worker.addEventListener('message', observed);
          },
          removeMessageListener(listener) {
            removals++;
            const observed = listeners.get(listener);
            if (!observed) throw new Error('Removal did not match an installed listener.');
            worker.removeEventListener('message', observed);
            listeners.delete(listener);
          },
        };
      });
      const coordinator = host.createCoordinator({
        challengeId, openingKey, ruleRevision: 'D01-V1.0', randomSource, funding, seatMap, endpoints,
        smallBlind_u: 1, bigBlind_u: 2,
      });
      coordinator.lifecycle.beginOpening();
      return {
        coordinator,
        grant,
        aiId,
        humanEndpoint,
        stats: () => ({ installs, removals, deliveries, posts, active: listeners.size }),
      };
    }

    function openTable({ coordinator, grant }: ReturnType<typeof createTable>) {
      const opened = coordinator.open(grant);
      if (!opened.ok) throw new Error(`Open failed with ${opened.code}.`);
      coordinator.lifecycle.beginHand();
      if (!coordinator.markPresentationReady(opened.status.cursor)) {
        throw new Error('The opening batch was not accepted for presentation.');
      }
      return opened.status;
    }

    function readActions(coordinator: Coordinator) {
      const result = coordinator.readEvents(null);
      if (!result.ok) return { ok: false, code: result.code, actions: [] };
      return {
        ok: true,
        actions: result.events.flatMap((event) => event.type === 'ActionCommitted'
          ? [{ handId: event.handId, actorId: event.action.actorId, actionType: event.action.actionType }]
          : []),
      };
    }

    function requestDecision(worker: Worker, coordinator: Coordinator, send: () => void) {
      const observations: Array<{ requestId: string; viewerId: string; data: unknown }> = [];
      const replies: Array<{ requestId: string; revision: number; fromWorker: boolean; sourceWasNull: boolean }> = [];
      return new Promise<{ observations: typeof observations; replies: typeof replies }>((resolve, reject) => {
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error('Worker barrier was not received.'));
        }, 5000);
        function cleanup() {
          clearTimeout(timeout);
          worker.removeEventListener('message', onMessage);
          worker.removeEventListener('error', onError);
        }
        function onError(event: ErrorEvent) {
          cleanup();
          reject(new Error(`Worker error: ${event.message}`));
        }
        function onMessage(event: MessageEvent) {
          const data = event.data;
          if (data.workerBarrier === true) {
            cleanup();
            resolve({ observations, replies });
          } else if (data.workerProbe === true) {
            observations.push({ requestId: data.data.requestId, viewerId: data.data.hand.viewerId, data: data.data });
          } else {
            replies.push({
              requestId: data.requestId,
              revision: coordinator.getStatus().version.bettingRevision,
              fromWorker: event.currentTarget === worker,
              sourceWasNull: event.source === null,
            });
          }
        }
        // The coordinator's earlier listener handles each reply before this observer samples the revision.
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        send();
        // The same Worker channel orders this marker after all earlier posted decisions.
        worker.postMessage({ workerBarrier: true });
      });
    }

    try {
      const shared = createWorker();
      const a = createTable('a', shared);
      const b = createTable('b', shared);
      const aOpened = openTable(a);
      const blocked = b.coordinator.open(b.grant);
      const oldUi = a.coordinator.uiAccess(a.humanEndpoint);
      const aUi = {
        keys: oldUi && Object.keys(oldUi).sort(),
        humanOwnCards: oldUi?.ownHand.read().ok,
        publicBoardLength: (() => {
          const read = oldUi?.publicAccess.read();
          return read?.ok ? read.value.hand.communityCards.length : undefined;
        })(),
      };
      const first = await requestDecision(shared, a.coordinator, () => {
        b.coordinator.requestDecision(b.aiId);
        a.coordinator.requestDecision(a.aiId);
      });
      const contested = {
        firstOpened: aOpened.version.handId,
        secondOpened: blocked.ok,
        secondFailure: blocked.ok ? undefined : blocked.code,
        secondStats: b.stats(),
        firstEvents: readActions(a.coordinator),
        secondEvents: readActions(b.coordinator),
        first,
        aUi,
      };

      const revoked = a.coordinator.revoke();
      const oldStats = a.stats();
      const oldPublic = oldUi?.publicAccess.read();
      const oldOwnHand = oldUi?.ownHand.read();
      const bOpened = openTable(b);
      const second = await requestDecision(shared, b.coordinator, () => {
        a.coordinator.requestDecision(a.aiId);
        b.coordinator.requestDecision(b.aiId);
      });
      const rebound = {
        revoked,
        opened: bOpened.version.handId,
        oldStats,
        oldStatsAfterReply: a.stats(),
        oldPublicOk: oldPublic?.ok,
        oldOwnHandOk: oldOwnHand?.ok,
        oldEvents: readActions(a.coordinator),
        newEvents: readActions(b.coordinator),
        second,
      };
      b.coordinator.revoke();

      const leftWorker = createWorker();
      const rightWorker = createWorker();
      const left = createTable('left', leftWorker);
      const right = createTable('right', rightWorker);
      const leftOpened = openTable(left);
      const rightOpened = openTable(right);
      const [leftExchange, rightExchange] = await Promise.all([
        requestDecision(leftWorker, left.coordinator, () => left.coordinator.requestDecision(left.aiId)),
        requestDecision(rightWorker, right.coordinator, () => right.coordinator.requestDecision(right.aiId)),
      ]);
      const parallel = {
        left: { opened: leftOpened.version.handId, events: readActions(left.coordinator), exchange: leftExchange },
        right: { opened: rightOpened.version.handId, events: readActions(right.coordinator), exchange: rightExchange },
      };
      left.coordinator.revoke();
      right.coordinator.revoke();
      return { contested, rebound, parallel };
    } finally {
      for (const worker of workers) worker.terminate();
    }
  });

  const { contested, rebound, parallel } = result;
  function exchangeEvidence(exchange: typeof contested.first) {
    return {
      dtoCount: exchange.observations.length,
      viewers: exchange.observations.map((observation) => observation.viewerId),
      replyCount: exchange.replies.length,
      revisions: exchange.replies.map((reply) => reply.revision),
    };
  }
  console.log('EDGE_WORKER_EVIDENCE ' + JSON.stringify({
    browser: 'msedge',
    browserVersion: browser.version(),
    contested: {
      firstOpened: contested.firstOpened,
      blocked: contested.secondFailure,
      blockedStats: contested.secondStats,
      firstEvents: contested.firstEvents,
      secondEvents: contested.secondEvents,
      sharedWorker: exchangeEvidence(contested.first),
    },
    rebound: {
      revoked: rebound.revoked,
      opened: rebound.opened,
      oldListenerStats: rebound.oldStats,
      oldListenerStatsAfterReply: rebound.oldStatsAfterReply,
      oldPublicOk: rebound.oldPublicOk,
      oldOwnHandOk: rebound.oldOwnHandOk,
      events: rebound.newEvents,
      sharedWorker: exchangeEvidence(rebound.second),
    },
    parallel: {
      left: { opened: parallel.left.opened, events: parallel.left.events, worker: exchangeEvidence(parallel.left.exchange) },
      right: { opened: parallel.right.opened, events: parallel.right.events, worker: exchangeEvidence(parallel.right.exchange) },
    },
  }));

  expect(contested.firstOpened).toBe('a-hand');
  expect(contested.secondOpened).toBe(false);
  expect(contested.secondFailure).toBe('ENDPOINT_IN_USE');
  expect(contested.secondStats).toEqual({ installs: 0, removals: 0, deliveries: 0, posts: 0, active: 0 });
  expect(contested.secondEvents).toEqual({ ok: false, code: 'SESSION_CLOSED', actions: [] });
  expect(contested.firstEvents).toEqual({ ok: true, actions: [{ handId: 'a-hand', actorId: 'a-ai', actionType: 'call' }] });
  expect(contested.aUi).toEqual({ keys: ['ownHand', 'publicAccess'], humanOwnCards: true, publicBoardLength: 0 });
  expect(exchangeEvidence(contested.first)).toEqual({ dtoCount: 1, viewers: ['a-ai'], replyCount: 3, revisions: [0, 1, 1] });

  expect(rebound.revoked).toBe(true);
  expect(rebound.opened).toBe('b-hand');
  expect(rebound.oldStats).toMatchObject({ installs: 1, removals: 1, posts: 1, active: 0 });
  expect(rebound.oldStatsAfterReply).toEqual(rebound.oldStats);
  expect(rebound.oldPublicOk).toBe(false);
  expect(rebound.oldOwnHandOk).toBe(false);
  expect(rebound.oldEvents).toEqual({ ok: false, code: 'SESSION_CLOSED', actions: [] });
  expect(rebound.second.replies[0]?.requestId).toBe(contested.first.observations[0]?.requestId);
  expect(rebound.second.replies[0]?.requestId).not.toBe(rebound.second.observations[0]?.requestId);
  expect(rebound.newEvents).toEqual({ ok: true, actions: [{ handId: 'b-hand', actorId: 'b-ai', actionType: 'call' }] });
  expect(exchangeEvidence(rebound.second)).toEqual({ dtoCount: 1, viewers: ['b-ai'], replyCount: 4, revisions: [0, 0, 1, 1] });

  for (const [name, table] of Object.entries(parallel)) {
    expect(table.opened).toBe(`${name}-hand`);
    expect(table.events).toEqual({
      ok: true,
      actions: [{ handId: `${name}-hand`, actorId: `${name}-ai`, actionType: 'call' }],
    });
    expect(exchangeEvidence(table.exchange)).toEqual({
      dtoCount: 1, viewers: [`${name}-ai`], replyCount: 3, revisions: [0, 1, 1],
    });
  }
  for (const exchange of [contested.first, rebound.second, parallel.left.exchange, parallel.right.exchange]) {
    expect(exchange.replies.every((reply) => reply.fromWorker && reply.sourceWasNull)).toBe(true);
    expect(exchange.observations[0]?.requestId).toEqual(expect.any(String));
    const dto = JSON.stringify(exchange.observations[0]?.data);
    for (const forbidden of ['decisionToken', 'executionEpoch', 'permit', 'factory', 'endpointGrant',
      'deck', 'burnedCards', 'HandFlowAccess', 'BoundSeatPort']) {
      expect(dto).not.toContain(`"${forbidden}"`);
    }
  }
});
