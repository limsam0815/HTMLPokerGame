import { D0_BOARD_CARD_COUNT, INVALID_D0_CARD_MODEL } from '../domain/ai/d0-card-contract';
import {
  isProjectedWorkerDecisionRequest, parseWorkerActionReply, type WorkerActionSelection,
  type WorkerDecisionRequest, type WorkerLegalOptions,
} from '../domain/hand/HandWorkerBridge';
import { isOfficialChallengeConfig, type OfficialAIRosterEntry, type OfficialChallengeConfig } from './official-challenge-config';

type WorkerMessageListener = (event: MessageEvent<unknown>) => void;
type FailureCode = 'WORKER_ERROR' | 'WORKER_MESSAGE_ERROR' | 'WORKER_TIMEOUT' | 'WORKER_TERMINATED' | 'WORKER_POST_FAILED';
interface WorkerEndpointFailure {
  readonly endpoint: object; readonly code: FailureCode; readonly requestId?: string;
  readonly diagnostic?: typeof INVALID_D0_CARD_MODEL;
}
type WorkerEndpointFailureListener = (failure: WorkerEndpointFailure) => void;

interface ProductionAIEndpoint {
  readonly kind: 'ai';
  readonly playerId: string;
  readonly seatId: OfficialAIRosterEntry['seatId'];
  readonly endpoint: Worker;
  postMessage(request: unknown): void;
  addMessageListener(listener: WorkerMessageListener): void;
  removeMessageListener(listener: WorkerMessageListener): void;
  addFailureListener(listener: WorkerEndpointFailureListener): void;
  removeFailureListener(listener: WorkerEndpointFailureListener): void;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function offered(legal: WorkerLegalOptions, { actionType, targetTo_u }: WorkerActionSelection) {
  switch (actionType) {
    case 'fold': return legal.foldAvailable;
    case 'check': return legal.checkAvailable;
    case 'call': return legal.callAvailable;
    case 'bet':
    case 'raise': {
      const range = actionType === 'bet' ? legal.betTargetRange : legal.raiseTargetRange;
      const short = actionType === 'bet' ? legal.shortAllInBetTo_u : legal.shortAllInRaiseTo_u;
      return targetTo_u !== undefined && (targetTo_u === short ||
        (range !== null && targetTo_u >= range.minTo_u && targetTo_u <= range.maxTo_u));
    }
    // The approved D0 candidates use their effective action, including short all-ins.
    case 'all-in': return false;
  }
}

function startWorker(ai: OfficialAIRosterEntry, config: OfficialChallengeConfig, strategySamples?: readonly number[]) {
  const worker = strategySamples === undefined
    ? new Worker(new URL('../ai/production-ai-worker.ts', import.meta.url), { type: 'module' })
    : new Worker(new URL('../ai/production-ai-worker.ts', import.meta.url), { type: 'module', name: 'd5-acceptance-strategy' });
  const messages = new Set<WorkerMessageListener>();
  const failures = new Set<WorkerEndpointFailureListener>();
  let initialized = false;
  let stopped: WorkerEndpointFailure | undefined;
  let pending: WorkerDecisionRequest | undefined;
  const dispatched = new Set<string>();
  let timer: number | undefined;
  let confirmReady!: () => void;
  let rejectReady!: (reason: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { confirmReady = resolve; rejectReady = reject; });

  let retired = false;
  function stop(code: FailureCode, requestId?: string, detail?: string, diagnostic?: typeof INVALID_D0_CARD_MODEL): void {
    if (stopped) return;
    const failure = Object.freeze({ endpoint: worker, code, ...(requestId === undefined ? {} : { requestId }),
      ...(diagnostic === undefined ? {} : { diagnostic }) });
    stopped = failure;
    window.clearTimeout(timer);
    pending = undefined;
    worker.removeEventListener('message', receive);
    worker.removeEventListener('error', onError);
    worker.removeEventListener('messageerror', onMessageError);
    worker.terminate();
    const listeners = [...failures];
    failures.clear();
    messages.clear();
    const reason = new Error([code, ai.aiId, detail].filter(Boolean).join(': '));
    if (!initialized) rejectReady(reason);
    if (retired) return;
    for (const notify of listeners) {
      try { notify(failure); } catch (error) { globalThis.reportError(error); }
    }
  }

  function onError(event: ErrorEvent): void {
    if (!event.isTrusted || event.currentTarget !== worker) return;
    // Same-origin Worker ErrorEvent.message can include the browser's uncaught-exception prefix.
    const message = event.message?.replace(/^(?:Uncaught )?(?:(?:RangeError|Error): )?/, '');
    const diagnostic = pending && message === INVALID_D0_CARD_MODEL ? INVALID_D0_CARD_MODEL : undefined;
    stop('WORKER_ERROR', pending?.requestId, event.message, diagnostic);
  }
  function onMessageError(): void { stop('WORKER_MESSAGE_ERROR'); }

  function receive(event: MessageEvent<unknown>): void {
    if (stopped || !event.isTrusted || event.currentTarget !== worker) return;
    const data = event.data;
    if (!initialized) {
      if (!record(data) || Object.keys(data).length !== 5 || data.type !== 'ready' || data.protocol !== 1 ||
          data.playerId !== ai.aiId || data.seatId !== ai.seatId || data.profileKey !== ai.profile.key) {
        stop('WORKER_MESSAGE_ERROR');
        return;
      }
      window.clearTimeout(timer);
      initialized = true;
      confirmReady();
      return;
    }
    if (!pending) return;
    if (record(data) && typeof data.requestId === 'string' && data.requestId !== pending.requestId) return;
    const parsed = parseWorkerActionReply(pending.requestId, data);
    if (!parsed.ok || !offered(pending.legal, parsed.value.selection)) {
      stop('WORKER_MESSAGE_ERROR', pending.requestId);
      return;
    }
    window.clearTimeout(timer);
    pending = undefined;
    // B2 validates the native event's currentTarget during this same dispatch.
    for (const listener of [...messages]) listener(event);
  }

  const endpoint = Object.freeze<ProductionAIEndpoint>({
    kind: 'ai', playerId: ai.aiId, seatId: ai.seatId, endpoint: worker,
    postMessage(request) {
      if (stopped || !initialized) throw new Error(stopped?.diagnostic ?? stopped?.code ?? 'Worker is not ready.');
      if (!isProjectedWorkerDecisionRequest(request) || request.hand.viewerId !== ai.aiId ||
          request.betting.currentActorId !== ai.aiId || request.hand.revealedPlayerIds.length ||
          request.hand.revealedHoleCards.length) {
        stop('WORKER_POST_FAILED');
        throw new TypeError('Invalid private decision view.');
      }
      const requestId = request.requestId;
      if (!Array.isArray(request.hand.ownHoleCards) || request.hand.ownHoleCards.length !== 2 ||
          !Array.isArray(request.hand.communityCards) ||
          request.hand.communityCards.length !== D0_BOARD_CARD_COUNT[request.hand.street]) {
        stop('WORKER_POST_FAILED', requestId, undefined, INVALID_D0_CARD_MODEL);
        throw new RangeError(INVALID_D0_CARD_MODEL);
      }
      if (dispatched.has(requestId)) return;
      dispatched.add(requestId);
      window.clearTimeout(timer);
      pending = request;
      timer = window.setTimeout(() => {
        if (pending?.requestId === requestId) stop('WORKER_TIMEOUT', requestId);
      }, 5_000);
      try {
        worker.postMessage(request);
      } catch (error) {
        stop('WORKER_POST_FAILED', requestId);
        throw error;
      }
    },
    addMessageListener(listener) { if (!stopped) messages.add(listener); },
    removeMessageListener(listener) { messages.delete(listener); },
    addFailureListener(listener) {
      // A Worker may have died between ready and B2 subscribing for the next hand.
      if (retired) return;
      if (stopped) listener(stopped);
      else failures.add(listener);
    },
    removeFailureListener(listener) { failures.delete(listener); },
  });
  worker.addEventListener('message', receive);
  worker.addEventListener('error', onError);
  worker.addEventListener('messageerror', onMessageError);
  timer = window.setTimeout(() => stop('WORKER_TIMEOUT'), 10_000);
  const identity = { protocol: 1, difficultyLevel: config.difficultyLevel, playerId: ai.aiId, seatId: ai.seatId,
    profile: ai.profile, ability: ai.ability, bigBlind_u: config.economy.BB_u };
  try {
    worker.postMessage(strategySamples === undefined ? { type: 'init', ...identity } :
      { type: 'harness-init', ...identity, strategySamples: [...strategySamples] });
  } catch {
    stop('WORKER_POST_FAILED');
  }
  return { endpoint, ready, isReady: () => initialized && !stopped, dispose: () => stop('WORKER_TERMINATED'),
    retireAfterHand() {
      retired = true;
      stop('WORKER_TERMINATED');
    },
  };
}

async function startRoster(config: OfficialChallengeConfig, samples?: readonly number[]) {
  if (!isOfficialChallengeConfig(config)) throw new TypeError('Expected a configuration issued by the official loader.');
  const [ai] = config.roster;
  if (config.difficultyLevel !== 0 || config.playerCount !== 2 || config.roster.length !== 1 ||
      ai.role !== '独立竞争' || config.difficultyEnvironment.tactics_mode !== 'independent') {
    throw new TypeError('UNSUPPORTED_D0_ROSTER');
  }
  const worker = startWorker(ai, config, samples);
  try {
    await worker.ready;
    if (!worker.isReady()) throw new Error('Worker stopped during initialization.');
    return Object.freeze({ endpoints: Object.freeze([worker.endpoint]),
      dispose: worker.dispose, retireAfterHand: worker.retireAfterHand });
  } catch (error) {
    worker.dispose();
    throw error;
  }
}

export async function createProductionAiEndpoints(config: OfficialChallengeConfig) {
  if (arguments.length !== 1) throw new TypeError('INVALID_WORKER_INIT');
  return startRoster(config);
}

/** Internal acceptance entry for the dedicated E2E page. */
export function createProductionAiEndpointsForHarness(
  config: OfficialChallengeConfig, samplesByAi: ReadonlyMap<string, readonly number[]>,
) {
  if (!import.meta.env.DEV || location.pathname !== '/__d5-worker-harness') {
    throw new Error('Strategy sample injection requires the development acceptance harness.');
  }
  if (samplesByAi.size !== config.roster.length) throw new TypeError('Expected exactly one sample list per AI.');
  for (const ai of config.roster) {
    const samples = samplesByAi.get(ai.aiId);
    if (!Array.isArray(samples) || !samples.length || !samples.every((value: unknown) =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) {
      throw new TypeError('Invalid strategy sample list for ' + ai.aiId);
    }
  }
  return startRoster(config, samplesByAi.get(config.roster[0].aiId));
}
