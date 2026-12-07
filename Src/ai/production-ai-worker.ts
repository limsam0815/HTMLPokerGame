import { createHarnessOrdinaryNlhePolicy, createOrdinaryNlhePolicy } from './d0-policy-factory';
import { parseWorkerActionReply, type WorkerDecisionRequest } from '../domain/hand/HandWorkerBridge';

// The policy can only return selections. It has no IndexedDB capability in this realm.
for (let object: object | null = globalThis; object; object = Object.getPrototypeOf(object)) {
  if (object === globalThis || Object.hasOwn(object, 'indexedDB')) {
    Object.defineProperty(object, 'indexedDB', { value: undefined, configurable: false, writable: false });
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function initialize(init: Record<string, unknown>) {
  const harness = import.meta.env.DEV && self.name === 'd5-acceptance-strategy' && init.type === 'harness-init';
  const keys = ['type', 'protocol', 'difficultyLevel', 'playerId', 'seatId', 'profile', 'ability', 'bigBlind_u'];
  if (harness) keys.push('strategySamples');
  if ((!harness && init.type !== 'init') || !hasKeys(init, keys) || init.protocol !== 1) {
    throw new Error('INVALID_WORKER_INIT');
  }
  const { difficultyLevel, playerId, seatId, profile, ability, bigBlind_u } = init;
  const seat = { difficultyLevel, playerId, seatId, profile, ability, bigBlind_u };
  return harness ? createHarnessOrdinaryNlhePolicy(seat, init.strategySamples) : createOrdinaryNlhePolicy(seat);
}

let active: Awaited<ReturnType<typeof initialize>> | undefined;
let initializing = false;
let failed = false;
// An endpoint lives for this challenge's first hand. Never resample a replayed request.
const answered = new Set<string>();

async function receive(event: MessageEvent<unknown>) {
  if (failed) return;
  const data = event.data;
  if (!isRecord(data) || event.ports.length) throw new Error('INVALID_WORKER_MESSAGE');
  if (!active) {
    if (initializing) throw new Error('INVALID_WORKER_INIT');
    initializing = true;
    const policy = await initialize(data);
    if (failed) return;
    active = policy;
    const { playerId, seatId, profileKey } = policy;
    self.postMessage({ type: 'ready', protocol: 1, playerId, seatId, profileKey });
    return;
  }
  const keys = ['requestId', 'hand', 'betting', 'legal'];
  if (Object.hasOwn(data, 'history')) {
    if (!Array.isArray(data.history)) throw new Error('INVALID_WORKER_REQUEST');
    keys.push('history');
  }
  if (!hasKeys(data, keys) || typeof data.requestId !== 'string' || !data.requestId.trim() ||
      !isRecord(data.hand) || !isRecord(data.betting) || !isRecord(data.legal) ||
      data.hand.viewerId !== active.playerId || data.betting.currentActorId !== active.playerId) {
    throw new Error('INVALID_WORKER_REQUEST');
  }
  if (answered.has(data.requestId)) return;
  const selection = active.decide(data as unknown as WorkerDecisionRequest);
  const reply = parseWorkerActionReply(data.requestId, { requestId: data.requestId, selection });
  if (!reply.ok) throw new Error('INVALID_POLICY_RESULT');
  answered.add(data.requestId);
  self.postMessage(reply.value);
}

function fail(error: unknown) {
  if (failed) return;
  failed = true;
  active = undefined;
  // Surface asynchronous configuration and decision errors through the native Worker error event.
  queueMicrotask(() => { throw error; });
}

self.addEventListener('message', (event: MessageEvent<unknown>) => { void receive(event).catch(fail); });
self.addEventListener('messageerror', () => fail(new Error('WORKER_MESSAGE_ERROR')));
