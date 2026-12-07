import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrdinaryNlhePolicy } from '../../Src/ai/d0-policy-factory';
import { createProductionAiEndpoints } from '../../Src/app/production-ai-endpoints';
import { loadOfficialChallengeConfig, type OfficialChallengeConfig } from '../../Src/app/official-challenge-config';
import { createBettingRound, legalEnvelopeFor } from '../../Src/domain/betting';
import { Card } from '../../Src/domain/cards';
import { createWorkerDecisionRequest, type WorkerDecisionRequest } from '../../Src/domain/hand/HandWorkerBridge';
import { createPositionSnapshot } from '../../Src/domain/positions';

let config: OfficialChallengeConfig;
let unsupported: OfficialChallengeConfig;

beforeAll(async () => {
  const dir = resolve('Docs', '2.正式开发直接看的策划资料', '04_AI与难度正式参数', '数据');
  vi.stubGlobal('fetch', async (url: string) => {
    const name = decodeURI(String(url)).split('/').pop()!;
    return new Response(readFileSync(resolve(dir, name)));
  });
  try {
    config = await loadOfficialChallengeConfig({ playerCount: 2, difficultyLevel: 0 });
    unsupported = await loadOfficialChallengeConfig({ playerCount: 2, difficultyLevel: 1 });
  } finally { vi.unstubAllGlobals(); }
});

function selectedSeat() {
  const [ai] = config.roster;
  return { difficultyLevel: config.difficultyLevel, playerId: ai.aiId, seatId: ai.seatId, bigBlind_u: config.economy.BB_u,
    profile: ai.profile, ability: ai.ability };
}

// The same projection accepts the public history argument in installations exposing public history.
const project: (id: string, view: Parameters<typeof createWorkerDecisionRequest>[1],
  legal: Parameters<typeof createWorkerDecisionRequest>[2], betting: Parameters<typeof createWorkerDecisionRequest>[3],
  events: readonly never[]) => WorkerDecisionRequest = createWorkerDecisionRequest;

function request(id: string, withReveals = false, cards: Partial<Pick<Parameters<typeof project>[1],
  'ownHoleCards' | 'communityCards'>> = {}) {
  const { playerId } = selectedSeat();
  const positionSnapshot = createPositionSnapshot(config.seatMap, playerId);
  const handId = 'factory-hand';
  const state = createBettingRound({ handId, street: 'preflop', bigBlind_u: 2, currentBetTo_u: 2,
    positionSnapshot, ruleRevision: config.ruleProfile.ruleRevision, players: [
      { playerId, remainingStack_u: 199, streetContribution_u: 1 },
      { playerId: 'human', remainingStack_u: 198, streetContribution_u: 2 },
    ] });
  const opponent = [new Card(2, 'hearts'), new Card(5, 'spades')] as const;
  return project(id, { handId, revision: 1, street: 'preflop', positionSnapshot,
    participantIds: positionSnapshot.clockwisePlayerIds, communityCards: [], viewerId: playerId,
    ownHoleCards: [new Card(14, 'spades'), new Card(14, 'hearts')], revealedPlayerIds: withReveals ? ['human'] : [],
    revealedHoleCards: withReveals ? [{ playerId: 'human', cards: opponent }] : [], ...cards,
  }, legalEnvelopeFor(state, playerId)!, state, []);
}

describe('D0 policy binding to the signed official sources', () => {
  it('binds the official D0 model and makes a guard-admissible AA decision', async () => {
    const bound = await createOrdinaryNlhePolicy(selectedSeat());
    expect(bound.profileKey).toBe('娱乐×菜鸟');
    expect([{ actionType: 'call' }, { actionType: 'raise', targetTo_u: 4 }]).toContainEqual(bound.decide(request('aa')));
  });

  it('rejects altered identities, personalities, vectors, ability budgets and rules at binding', async () => {
    const seat = selectedSeat();
    const { ability, profile } = seat;
    for (const invalid of [
      { ...seat, difficultyLevel: 1 }, { ...seat, playerId: 'human' }, { ...seat, seatId: 'P0' },
      { ...seat, bigBlind_u: 20 }, { ...seat, profile: { ...profile, personality: '疯狂' } },
      { ...seat, profile: { ...profile, intelligence: '普通' } },
      { ...seat, profile: { ...profile, vector: profile.vector.map(() => 0) } },
      { ...seat, ability: { ...ability, model: 'basic_v1' } }, { ...seat, ability: { ...ability, samples_min: 1 } },
      { ...seat, ability: { ...ability, temp: 0.5 } }, { ...seat, profile: { ...profile, rules: [] } },
      { ...seat, profile: { ...profile, rules: [{ ...profile.rules[0], mode: 'policy_mix' }] } },
      { ...seat, seed: 0 }, { ...seat, ability: undefined },
    ]) await expect(createOrdinaryNlhePolicy(invalid)).rejects.toThrow('INVALID_WORKER_PROFILE');
    await expect(Reflect.apply(createOrdinaryNlhePolicy, undefined, [seat, { nextInt: () => 0 }]))
      .rejects.toThrow('INVALID_WORKER_INIT');
  });
});

type TransportListener = (event: { data?: unknown; message?: string; currentTarget: MockTransport; isTrusted: boolean }) => void;
class MockTransport {
  static latest: MockTransport;
  readonly posts: unknown[] = [];
  readonly listeners = new Map<string, TransportListener>();
  terminated = false;
  constructor() { MockTransport.latest = this; }
  postMessage(data: unknown) { this.posts.push(data); }
  addEventListener(type: string, cb: TransportListener) { this.listeners.set(type, cb); }
  removeEventListener(type: string) { this.listeners.delete(type); }
  terminate() { this.terminated = true; }
  emit(type: string, data?: unknown, isTrusted = true) {
    const message = type === 'error' && typeof data === 'string' ? data : undefined;
    this.listeners.get(type)?.({ data, message, isTrusted, currentTarget: this });
  }
}
const timers = new Map<number, { cb: () => void; ms: number }>();
let timerId = 0;
const ready = { type: 'ready', protocol: 1, playerId: 'D00_N1_AI01', seatId: 'P4', profileKey: '娱乐×菜鸟' };
async function connect() {
  const connecting = createProductionAiEndpoints(config);
  MockTransport.latest.emit('message', ready);
  return connecting;
}
function expire(ms: number) {
  const scheduled = [...timers.values()];
  expect(scheduled.map((timer) => timer.ms)).toEqual([ms]);
  scheduled[0].cb();
}

describe('production endpoint protocol with simulated transport events', () => {
  beforeEach(() => {
    timers.clear();
    vi.stubGlobal('Worker', MockTransport);
    vi.stubGlobal('window', {
      setTimeout(cb: () => void, ms: number) { timers.set(++timerId, { cb, ms }); return timerId; },
      clearTimeout(id: number) { timers.delete(id); },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('admits only an authentic supported configuration and forbids production randomness injection', async () => {
    await expect(createProductionAiEndpoints({ ...config })).rejects.toThrow('official loader');
    await expect(createProductionAiEndpoints(unsupported)).rejects.toThrow('UNSUPPORTED_D0_ROSTER');
    await expect(Reflect.apply(createProductionAiEndpoints, undefined, [config, [0]])).rejects.toThrow('INVALID_WORKER_INIT');
  });

  it('rejects a wrong seat Ready and expires a missing Ready', async () => {
    const wrong = createProductionAiEndpoints(config);
    MockTransport.latest.emit('message', { ...ready, seatId: 'P1' });
    await expect(wrong).rejects.toThrow('WORKER_MESSAGE_ERROR');
    expect(MockTransport.latest.terminated).toBe(true);
    const missing = createProductionAiEndpoints(config);
    expire(10_000);
    await expect(missing).rejects.toThrow('WORKER_TIMEOUT');
  });

  it('delivers one current reply, ignores stale, duplicate and synthetic replies, and retires normally', async () => {
    const group = await connect();
    const [endpoint] = group.endpoints;
    const received = vi.fn();
    const failure = vi.fn();
    endpoint.addMessageListener(received);
    endpoint.addFailureListener(failure);
    const req = request('only-this');
    endpoint.postMessage(req);
    endpoint.postMessage(req);
    const reply = { requestId: req.requestId, selection: { actionType: 'call' } };
    const worker = MockTransport.latest;
    worker.emit('message', { ...reply, requestId: 'expired' });
    worker.emit('message', reply, false);
    expect(received).not.toHaveBeenCalled();
    worker.emit('message', reply);
    worker.emit('message', reply);
    endpoint.postMessage(req);
    expect(worker.posts).toEqual([{ type: 'init', protocol: 1, ...selectedSeat() }, req]);
    expect(received).toHaveBeenCalledTimes(1);
    group.retireAfterHand();
    group.dispose();
    expect(failure).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
    expect(timers.size).toBe(0);
  });

  it.each(['timeout', 'error', 'messageerror', 'illegal', 'malformed', 'dispose'] as const)(
    'fails a current request exactly once on %s', async (scenario) => {
      const group = await connect();
      const [endpoint] = group.endpoints;
      const worker = MockTransport.latest;
      const failure = vi.fn();
      const received = vi.fn();
      endpoint.addFailureListener(failure);
      endpoint.addMessageListener(received);
      endpoint.postMessage(request('awaited'));
      const reply = { requestId: 'awaited', selection: { actionType: 'raise', targetTo_u: 999 } };
      switch (scenario) {
        case 'timeout': expire(5000); break;
        case 'error': case 'messageerror': worker.emit(scenario); break;
        case 'illegal': worker.emit('message', reply); break;
        case 'malformed': worker.emit('message', { ...reply, hidden: true }); break;
        case 'dispose': group.dispose(); break;
      }
      group.dispose();
      const expected = { timeout: 'WORKER_TIMEOUT', error: 'WORKER_ERROR', messageerror: 'WORKER_MESSAGE_ERROR',
        illegal: 'WORKER_MESSAGE_ERROR', malformed: 'WORKER_MESSAGE_ERROR', dispose: 'WORKER_TERMINATED' }[scenario];
      expect(worker.terminated).toBe(true);
      expect(failure).toHaveBeenCalledTimes(1);
      expect(failure.mock.calls[0][0]).toMatchObject({ endpoint: worker, code: expected });
      expect(received).not.toHaveBeenCalled();
      expect(timers.size).toBe(0);
    });

  it.each(['copied', 'revealed'] as const)('blocks %s private data before crossing transport', async (scenario) => {
    const group = await connect();
    const [endpoint] = group.endpoints;
    const dto = request('private-boundary', scenario === 'revealed');
    const invalid = scenario === 'copied' ? { ...dto, hand: { ...dto.hand, targetHands: 66 } } : dto;
    expect(() => endpoint.postMessage(invalid)).toThrow('Invalid private decision view');
    expect(MockTransport.latest.posts).toHaveLength(1);
    expect(MockTransport.latest.terminated).toBe(true);
  });

  it('rejects malformed hole cards and future public cards before creating a transport DTO', async () => {
    const group = await connect();
    const [endpoint] = group.endpoints;
    const a = new Card(14, 'spades'), b = new Card(14, 'hearts'), c = new Card(8, 'spades');
    for (const invalid of [[a], [a, b, c], [a, null]]) {
      const ownHoleCards = invalid as unknown as Parameters<typeof project>[1]['ownHoleCards'];
      expect(() => endpoint.postMessage(request('invalid-hole', false, { ownHoleCards })))
        .toThrow('INVALID_D0_CARD_MODEL');
    }
    expect(() => endpoint.postMessage(request('future', false, { communityCards: [c] })))
      .toThrow('INVALID_D0_CARD_MODEL');
    expect(MockTransport.latest.posts).toHaveLength(1);
    group.dispose();
  });

  it('retains the card failure from a native Worker error and ignores later replies', async () => {
    const group = await connect();
    const [endpoint] = group.endpoints;
    const failed = vi.fn();
    const received = vi.fn();
    endpoint.addFailureListener(failed);
    endpoint.addMessageListener(received);
    endpoint.postMessage(request('bad-model'));
    const message = 'Uncaught RangeError: INVALID_D0_CARD_MODEL';
    MockTransport.latest.emit('error', message, false);
    expect(failed).not.toHaveBeenCalled();
    MockTransport.latest.emit('error', message);
    MockTransport.latest.emit('message', { requestId: 'bad-model', selection: { actionType: 'call' } });
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0]).toMatchObject({ code: 'WORKER_ERROR', diagnostic: 'INVALID_D0_CARD_MODEL',
      requestId: 'bad-model' });
    const late = vi.fn();
    endpoint.addFailureListener(late);
    expect(late.mock.calls).toEqual(failed.mock.calls);
    expect(received).not.toHaveBeenCalled();
    expect(timers.size).toBe(0);
  });
});
