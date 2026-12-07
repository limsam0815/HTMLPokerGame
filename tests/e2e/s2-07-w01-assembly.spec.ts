import { expect, test } from '@playwright/test';

test.use({ launchOptions: { channel: 'msedge' } });

test('production assembly shares one in-flight and completed result, rejecting conflicting and seeded requests', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { createProductionChallengeStarter } = await import('../../Src/app/production-challenge');
    const { start } = createProductionChallengeStarter();
    const selection = { playerCount: 2, difficultyLevel: 0 };
    const first = start(selection);
    const concurrent = start({ difficultyLevel: 0, playerCount: 2 });
    const conflict = start({ playerCount: 3, difficultyLevel: 0 }).catch((error) => error.code);
    const seed = start({ ...selection, seed: 1 }).catch((error) => error.code);
    const challenge = await first;
    const replay = start(selection);
    const { identity, phase, next: nextAction, currentActorId, buttonPlayerId, seats, held_u,
      communityCards, ownHoleCards } = challenge.read();
    const next = await createProductionChallengeStarter().start(selection);
    return {
      samePending: first === concurrent, sameReplay: first === replay, sameCapability: challenge === await replay,
      conflict: await conflict, seed: await seed, freshIdentity: next.read().identity.challengeId !== identity.challengeId,
      phase, nextAction, currentActorId, buttonPlayerId, seats, held_u,
      boardCount: communityCards.length, ownCount: ownHoleCards.length,
      publicKeys: Object.keys(challenge.read()),
    };
  });
  expect(result).toMatchObject({ samePending: true, sameReplay: true, sameCapability: true, freshIdentity: true,
    conflict: 'CHALLENGE_START_CONFLICT', seed: 'INVALID_CHALLENGE_SELECTION',
    phase: 'WAITING', nextAction: 'AwaitAction', held_u: 3, boardCount: 0, ownCount: 2 });
  expect(result.currentActorId).toBe(result.buttonPlayerId);
  expect(result.publicKeys).not.toEqual(expect.arrayContaining(['targetHands']));
  const occupied = result.seats.flatMap(({ player }) => player ? [player] : []);
  expect(occupied.map(({ available_u }) => available_u).sort()).toEqual([198, 199]);
  expect(occupied.map(({ paid_u }) => paid_u).sort()).toEqual([1, 2]);
  console.log(JSON.stringify(result));
});
test('a shuffle error releases the failed opening and permits a fresh production retry', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { createProductionChallengeStarter } = await import('../../Src/app/production-challenge');
    const { start } = createProductionChallengeStarter();
    const selection = { playerCount: 2, difficultyLevel: 0 };
    const nativeGetRandomValues = Crypto.prototype.getRandomValues;
    let entropyRequests = 0;
    let deckEntropyFailure = false;
    Crypto.prototype.getRandomValues = function <T extends ArrayBufferView | null>(array: T): T {
      entropyRequests += 1;
      if (entropyRequests === 3) {
        deckEntropyFailure = true;
        throw new Error('Shuffle entropy unavailable');
      }
      return nativeGetRandomValues.call(this, array as ArrayBufferView<ArrayBuffer>) as T;
    };
    try {
      const failure = await start(selection).then(() => null, (error) => ({ code: error.code, retryable: error.retryable }));
      const heldLocks = (await navigator.locks.query()).held?.length;
      const entropyRequestsBeforeRetry = entropyRequests;
      Crypto.prototype.getRandomValues = nativeGetRandomValues;
      const retry = await start(selection);
      const { held_u, next, seats } = retry.read();
      return { failure, heldLocks, held_u, next, deckEntropyFailure, entropyRequestsBeforeRetry,
        available: seats.flatMap(({ player }) => player ? [player.available_u] : []).sort(),
      };
    } finally {
      Crypto.prototype.getRandomValues = nativeGetRandomValues;
    }
  });
  expect(result.failure, JSON.stringify(result)).toMatchObject({ retryable: true });
  expect(result).toMatchObject({ heldLocks: 0, held_u: 3, next: 'AwaitAction', deckEntropyFailure: true,
    entropyRequestsBeforeRetry: 3, available: [198, 199] });
  console.log(JSON.stringify(result));
});
