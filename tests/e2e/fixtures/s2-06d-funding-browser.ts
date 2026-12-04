import { createHandFlowRuntimeHost } from '../../../Src/domain/hand/HandFlowCoordinator';
import { createChallengeHandLifecycle } from '../../../Src/app/challenge-hand-lifecycle';
import { createPersistentChallengeFunding, openHandSettledRecovery } from '../../../Src/app/challenge-funding';
import {
  createFundingSettlementProbe, FUNDING_DATABASE_NAME, openFundingDatabase, type FundingSettlementProbe, type FundingTransactionRecord,
} from '../../../Src/app/funding-indexeddb';
import type { FundingPublicationRecord } from '../../../Src/app/hand-settled-publication';
import { createStandardCards } from '../../../Src/domain/cards';
import { getFundingCommitBridge } from '../../../Src/domain/funding/FundingCommitBridge';
import { ChipLedger } from '../../../Src/domain/funding/ChipLedger';
import type { ContinuationOpenHandRequest, TerminalFundingEvidence } from '../../../Src/domain/funding/FundingTypes';
import { createPositionSnapshot } from '../../../Src/domain/positions';
import { SeatMap } from '../../../Src/domain/seat-map';

type Host = Parameters<typeof createChallengeHandLifecycle>[0];
type Coordinator = ReturnType<Host['createCoordinator']>;
type Lifecycle = ReturnType<typeof createChallengeHandLifecycle>;
type Binding = NonNullable<Parameters<Lifecycle['registerChallenge']>[0]['settlement']>;
type PlanPort = Parameters<Binding['bind']>[1];
type ReceiptPort = NonNullable<ReturnType<Binding['bind']>>;
type Endpoint = Parameters<Host['createCoordinator']>[0]['endpoints'][number];
type Selection = Parameters<Coordinator['submitHuman']>[2];
type Fault = 'none' | 'abort' | 'constraint' | 'revoke-before-write' | 'revoke-after-write' | 'drop-complete';
type PublicationFault = 'none' | 'before-write' | 'abort' | 'drop-complete' | 'drop-notify';
type Vector = '170' | 'fold' | 'check' | 'four' | 'odd' | 'continuation';
interface ContinuationFixtureOptions {
  readonly stacks?: readonly number[];
  readonly cards?: readonly string[];
  readonly aiInitialStacks_u?: Readonly<Record<string, number>>;
  readonly targetHands?: number;
  readonly dedicatedWorker?: boolean;
  readonly failAt?: 'B1' | 'B2' | 'D' | 'JOINT' | 'C_ACCEPT' | 'UNKNOWN' | 'LOST_OPEN_RESULT' | 'none';
  readonly pausePublication?: boolean;
  readonly pauseConfirmation?: boolean;
  readonly denyContinuation?: 'permit' | 'lock';
  readonly h1RaiseTo_u?: number;
  readonly h2Action?: 'call' | 'fold' | 'none';
  readonly r03?: boolean;
  readonly swapH2Contributions?: boolean;
  readonly bindFault?: 'missing' | 'wrong-hand';
  readonly publisherBindFault?: boolean;
  readonly confirmationFault?: 'cross' | 'after-consumption' | 'before-consumption';
}
type OutboxRecord = FundingSettlementProbe['outbox'];
type EvidenceRecord = Omit<FundingSettlementProbe['evidence'], 'evidence'> & { readonly evidence: TerminalFundingEvidence };
type ObservedProbe = Omit<FundingSettlementProbe, 'evidence'> & { readonly evidence: EvidenceRecord };
interface Observation {
  readonly event: string;
  readonly detail?: string;
  readonly ledgerVersion: number;
  readonly rootRevision: number;
  readonly escrow?: number;
  readonly receipt?: string;
  readonly at: number;
}

const stores = ['meta', 'fundingTransactions', 'settlementEvidence', 'settlementOutbox'] as const;
const allStores = [...stores, 'handSettledPublications'];
const fixedDeal = ['Jd', 'Qh', '9h', 'Js', 'Qs', '9d', '2d', '2c', '7d', '9s', '3d', 'Jh', '4d', 'Qc'];

function randomFor(faces: readonly string[]) {
  const standard = createStandardCards();
  const label = (card: (typeof standard)[number]) => `${'23456789TJQKA'[card.rank - 2]}${card.suit[0]}`;
  const prefix = faces.map((face) => {
    const found = standard.find((card) => label(card) === face);
    if (!found) throw new Error(`Invalid test card ${face}.`);
    return found;
  });
  const target = [...prefix, ...standard.filter((card) => !prefix.includes(card))];
  const current = [...standard];
  return {
    nextInt(maxExclusive: number) {
      const end = maxExclusive - 1;
      const index = current.indexOf(target[end]);
      if (index < 0 || index > end) throw new Error('Invalid deterministic shuffle vector.');
      [current[index], current[end]] = [current[end], current[index]];
      return index;
    },
  };
}

async function tableFor(vector: Vector, challengeId = `d3-browser-${vector}`, assembly?: string[],
  publication?: { fault: PublicationFault; dedicatedWorker: boolean }, continuation?: ContinuationFixtureOptions) {
  const players = continuation?.stacks?.length ?? (vector === 'continuation' ? 4 :
    vector === '170' ? 3 : vector === 'four' ? 4 : vector === 'odd' ? 5 : 2);
  const stacks = continuation?.stacks ? [...continuation.stacks] : vector === 'continuation' ? [100, 2, 2, 2] :
    vector === '170' ? [100, 60, 20] : vector === 'four' ? [800, 80, 200, 500] :
    vector === 'odd' ? [7, 7, 7, 3, 3] : [100, 100];
  const seatMap = SeatMap.create(Array.from({ length: players }, (_, i) => i === 0
    ? { playerId: 'human', kind: 'human' }
    : { playerId: `ai-${i}`, kind: 'ai' }));
  const button = vector === 'odd' ? 'ai-2' : 'human';
  const position = createPositionSnapshot(seatMap, button);
  const startingStacks = Object.fromEntries(stacks.map((stack, i) => [i === 0 ? 'human' : `ai-${i}`, stack]));
  const deck = vector === 'continuation' && continuation?.cards ? continuation.cards : vector === '170' ? fixedDeal
    : vector === 'check' ? ['2d', '3d', '4d', '5d', '2h', 'Tc', 'Jc', 'Qc', '3h', 'Kc', '4h', 'Ac']
      : vector === 'four'
        ? ['Qh', 'Ah', 'Kh', 'Jh', 'Qd', 'Ad', 'Kd', 'Jd', '2d', 'Ac', 'Ks', 'Qc', '3d', '9s', '4d', '8s']
        : vector === 'odd'
          ? ['2d', '3d', '4d', '5d', '6d', '7d', '8d', '9d', 'Td', 'Jd', '2h', 'Tc', 'Jc', 'Qc', '3h', 'Kc', '4h', 'Ac']
          : [];
  const requests = new Map<string, string>();
  const channels = new Map<string, EventTarget>();
  const workers: Worker[] = [];
  const wire: { direction: 'request' | 'reply'; playerId: string; message: unknown }[] = [];
  const confirmation: { receipt: string | undefined; before: string | undefined; after?: string; lost?: boolean }[] = [];
  const verifications: { kind: 'funding' | 'publication'; valid: boolean }[] = [];
  const failures: unknown[] = [];
  const pauseRequests: unknown[] = [];
  let failListenerAfter: number | undefined;
  let failRandomAfter: number | undefined;
  let consumedRandomValues = 0;
  let failCAdmission = false;
  let failRootRead = false;
  let pauseConfirmation = continuation?.pauseConfirmation;
  let onJointValidation: (() => void) | undefined;
  const endpointListenerCounts = new Map<string, { active: number; total: number }>();
  let continuationEndpointsReused = true;
  const continuationDispatches: { requestId: string; phase?: string; sessionKey?: string;
    ownerRootId?: number; coordinatorRevision?: number; ledgerVersion: number }[] = [];
  const challengeHost = createHandFlowRuntimeHost();
  const baseRandom = randomFor(deck);
  const challengeRandom = { nextInt(maxExclusive: number) {
    if (failRandomAfter !== undefined) {
      if (failRandomAfter === 0) {
        failRandomAfter = undefined;
        throw new Error('D2-04 injected B1 candidate failure.');
      }
      failRandomAfter -= 1;
    }
    consumedRandomValues += 1;
    return baseRandom.nextInt(maxExclusive);
  } };
  let coordinator: Coordinator | undefined;
  let planPort: PlanPort | undefined;
  let receiptPort: ReceiptPort | undefined;
  let settlement: Binding | undefined;
  let adapter: object | undefined;
  let identity: Parameters<Binding['bind']>[0] | undefined;
  let h1Published: Extract<ReturnType<ReceiptPort['read']>, { status: 'PUBLISHED' }> | undefined;
  let h1Notify: (() => void) | undefined;
  let h1Identity: Parameters<Binding['bind']>[0] | undefined;
  let readOriginalPort: ReceiptPort | undefined;
  let injectedRead: ReturnType<ReceiptPort['read']> | undefined;
  let allowConfirmation = false;
  let losePublisherHandoff = false;
  let publisherHandoffFailures = 0;
  const confirmationFaults: { sample: string; phase?: string }[] = [];
  const readySignals: { sessionKey: string; forwarded: boolean }[] = [];
  type ReadyPlan = Extract<ReturnType<PlanPort['read']>, { status: 'READY' }>['plan'];
  let swappedPlans: { original: ReadyPlan; supplied: ReadyPlan } | undefined;

  const endpoints = seatMap.assignments.map<Endpoint>(({ physicalSeatId: seatId, playerId, kind }) => {
    if (kind === 'human') return { seatId, playerId, kind, endpoint: Object.freeze({}), postHumanDecision(request) {
      requests.set(playerId, request.requestId);
    } };
    const worker = (publication?.dedicatedWorker || continuation?.dedicatedWorker)
      ? new Worker('/tests/e2e/fixtures/hand-flow-test-worker.ts', { type: 'module' })
      : undefined;
    if (worker) {
      workers.push(worker);
      worker.addEventListener('message', ({ data }) => wire.push({ direction: 'reply', playerId, message: data }));
    }
    const channel = worker ?? new EventTarget();
    channels.set(playerId, channel);
    const attachedListeners = new Set<object>();
    endpointListenerCounts.set(playerId, { active: 0, total: 0 });
    return {
      seatId, playerId, kind, endpoint: channel,
      postMessage(message) {
        if (typeof message !== 'object' || !message || !('requestId' in message) || typeof message.requestId !== 'string') {
          throw new Error('The AI decision request lacks its original ID.');
        }
        if (worker) {
          if (continuation) {
            const status = funding.facade.readStatus();
            continuationDispatches.push({ requestId: message.requestId, phase: status?.phase,
              sessionKey: status?.identity.sessionKey, ownerRootId: funding.readOwnerRevision()?.rootId,
              coordinatorRevision: funding.readCoordinatorRevision(), ledgerVersion: funding.readFunding().ledgerVersion });
          }
          wire.push({ direction: 'request', playerId, message });
          worker.postMessage(message);
        } else {
          requests.set(playerId, message.requestId);
        }
      },
      addMessageListener(listener) {
        if (failListenerAfter !== undefined) {
          if (failListenerAfter === 0) {
            failListenerAfter = undefined;
            throw new Error('D2-04 injected B2 listener candidate failure.');
          }
          failListenerAfter -= 1;
        }
        channel.addEventListener('message', listener as EventListener);
        attachedListeners.add(listener);
        const counts = endpointListenerCounts.get(playerId)!;
        counts.active = attachedListeners.size;
        counts.total += 1;
      },
      removeMessageListener(listener) {
        channel.removeEventListener('message', listener as EventListener);
        attachedListeners.delete(listener);
        endpointListenerCounts.get(playerId)!.active = attachedListeners.size;
      },
    };
  });
  const createJointLedger = ChipLedger.createForJointCommit;
  if (continuation?.failAt === 'JOINT') {
    ChipLedger.createForJointCommit = function (id, adapter) {
      const authority = createJointLedger.call(this, id, adapter);
      return { ...authority, validateForJointCommit(...args) {
        const result = authority.validateForJointCommit(...args);
        const identity = args[3];
        if (result.ok && identity.type === 'OPEN_HAND' && identity.openingKey !== `${challengeId}:opening`) {
          onJointValidation?.();
        }
        return result;
      } };
    };
  }
  const funding = await createPersistentChallengeFunding({
    host: { createCoordinator(options: Parameters<Host['createCoordinator']>[0]) {
      assembly?.push('createCoordinator');
      adapter = options.funding;
      if (options.openingKey !== `${challengeId}:opening` && !options.endpoints.every((candidate) =>
          endpoints.find(({ playerId }) => playerId === candidate.playerId)?.endpoint === candidate.endpoint)) {
        continuationEndpointsReused = false;
      }
      const created = challengeHost.createCoordinator({
        ...options,
        onFailure(failure) { failures.push(failure); options.onFailure?.(failure); },
        requestPause(request) {
          pauseRequests.push(request);
          options.requestPause?.(request);
        },
      });
      const isContinuation = options.openingKey !== `${challengeId}:opening`;
      coordinator = failCAdmission || (isContinuation &&
        (continuation?.failAt === 'UNKNOWN' || continuation?.failAt === 'LOST_OPEN_RESULT')) ? {
        ...created,
        ...(failCAdmission ? {
          lifecycle: { ...created.lifecycle, beginHand() { throw new Error('D2-04 injected C admission failure.'); } },
        } : {}),
        getStatus() {
          if (failRootRead) {
            failRootRead = false;
            throw new Error('D2-04 injected uncertainty during H2 B2 root verification.');
          }
          return created.getStatus();
        },
        open(grant) {
          const result = created.open(grant);
          if (result.ok && continuation?.failAt === 'LOST_OPEN_RESULT') {
            throw new Error('D2-04 injected lost H2 opening result after the three roots committed.');
          }
          return result;
        },
      } : created;
      if (isContinuation && continuation?.publisherBindFault) {
        coordinator = { ...coordinator, getTerminalHandoff() {
          if (losePublisherHandoff) {
            publisherHandoffFailures += 1;
            throw new Error('R03 lost the source while constructing the H2 publisher.');
          }
          return created.getTerminalHandoff();
        } };
      }
      failCAdmission = false;
      return coordinator;
    } },
    createLifecycle(host: Host) {
      assembly?.push('createLifecycle');
      const lifecycle = createChallengeHandLifecycle(host);
      return { ...lifecycle, registerChallenge(config) {
        assembly?.push('registerChallenge');
        settlement = config.settlement;
        if (!settlement) throw new Error('Missing real settlement configuration.');
        const registered = lifecycle.registerChallenge({ ...config, settlement: {
          ...settlement,
          onPlanReady(hand) {
            const forwarded = !continuation || continuation.r03 === true || hand.handId === `${challengeId}:hand`;
            readySignals.push({ sessionKey: hand.sessionKey, forwarded });
            if (forwarded) settlement!.onPlanReady?.(hand);
          },
          verifyFunding(receipt) {
            const valid = settlement!.verifyFunding(receipt);
            if (publication || continuation) verifications.push({ kind: 'funding', valid });
            return valid;
          },
          verifyPublication(receipt) {
            const valid = !pauseConfirmation && settlement!.verifyPublication(receipt);
            if (publication || continuation) verifications.push({ kind: 'publication', valid });
            return valid;
          },
          bind(activeIdentity, activePort, notify) {
            const isH2 = activeIdentity.handId !== `${challengeId}:hand`;
            planPort = activePort;
            identity = activeIdentity;
            if (isH2 && continuation?.bindFault === 'missing') return;
            if (!isH2) {
              h1Notify = notify;
              h1Identity = activeIdentity;
            }
            const suppliedPort: PlanPort = isH2 && continuation?.swapH2Contributions ? Object.freeze({
              read() {
                const state = activePort.read();
                if (state.status !== 'READY') return state;
                if (swappedPlans?.original !== state.plan) {
                  const amounts = new Map(state.plan.contributions.map((row) => [row.playerId, row.handContribution_u]));
                  const contributions = state.plan.contributions.map((row) => {
                    const other = row.playerId === 'ai-1' ? 'ai-2' : row.playerId === 'ai-2' ? 'ai-1' : row.playerId;
                    return Object.freeze({ ...row, handContribution_u: amounts.get(other)! });
                  });
                  swappedPlans = { original: state.plan, supplied: Object.freeze({ ...state.plan,
                    contributions: Object.freeze(contributions) }) };
                }
                return { status: 'READY' as const, plan: swappedPlans.supplied };
              },
            }) : activePort;
            const port = settlement!.bind(isH2 && continuation?.bindFault === 'wrong-hand'
              ? { ...activeIdentity, handId: 'wrong-hand' } : activeIdentity, suppliedPort, () => {
              const result = port?.read();
              if (!isH2 && result?.status === 'PUBLISHED') h1Published = result;
              if (continuation?.r03 && result) {
                const phase = () => registered.ok ? registered.facade.readStatus()?.phase : undefined;
                const observation: typeof confirmation[number] = { receipt: result.status, before: phase() };
                confirmation.push(observation);
                if (isH2 && result.status === 'PUBLISHED' && !allowConfirmation) {
                  if (continuation.confirmationFault === 'before-consumption') return;
                  if (continuation.confirmationFault === 'cross' && h1Published) {
                    for (const [sample, credentials] of [
                      ['H1 funding and H2 publication', { ...result, receipt: h1Published.receipt }],
                      ['H2 funding and H1 publication', { ...result, publication: h1Published.publication }],
                      ['copied funding', { ...result, receipt: { ...result.receipt } }],
                      ['copied publication', { ...result, publication: { ...result.publication } }],
                      ['wrong source', { ...result, receipt: { ...result.receipt, source: h1Published.receipt.source } }],
                      ['wrong version', { ...result, receipt: { ...result.receipt, committedLedgerVersion: 1 } }],
                    ] as const) {
                      injectedRead = credentials;
                      notify();
                      confirmationFaults.push({ sample, phase: phase() });
                    }
                    injectedRead = undefined;
                    return;
                  }
                }
                notify();
                observation.after = phase();
                if (isH2 && result.status === 'COMMITTED_UNPUBLISHED' && continuation.publisherBindFault) {
                  losePublisherHandoff = true;
                }
                if (isH2 && result.status === 'PUBLISHED' && continuation.confirmationFault === 'after-consumption') {
                  observation.lost = true;
                  throw new Error('R03 observer lost the H2 notification after C consumed it.');
                }
                return;
              }
              if (!publication) {
                notify();
                return;
              }
              const sample: typeof confirmation[number] = {
                receipt: receiptPort?.read().status, before: registered.ok ? registered.facade.readStatus()?.phase : undefined,
              };
              confirmation.push(sample);
              notify();
              sample.after = registered.ok ? registered.facade.readStatus()?.phase : undefined;
              if (publication.fault === 'drop-notify' && sample.receipt === 'PUBLISHED' &&
                  confirmation.filter(({ receipt }) => receipt === 'PUBLISHED').length === 1) {
                sample.lost = true;
                throw new Error('Test caller lost confirmation after C processed the notification.');
              }
            });
            readOriginalPort ??= port;
            receiptPort = port;
            if (isH2 && port && continuation?.confirmationFault === 'cross') {
              return Object.freeze({ read: () => injectedRead ?? port.read() });
            }
            return port;
          },
        } });
        if (continuation?.failAt !== 'UNKNOWN' || !registered.ok) return registered;
        return { ...registered, facade: { ...registered.facade, requestContinue(expected) {
          const result = registered.facade.requestContinue(expected);
          if (result.ok) failRootRead = true;
          return result;
        } } };
      } };
    },
    challengeId, configurationId: 'd3-browser-fixture', configurationVersion: '1', ruleRevision: 'D01-V1.0',
    randomSource: challengeRandom, seatMap, position, endpoints,
    startingStacks: assembly ? new Proxy(startingStacks, { get(target, key, receiver) {
      assembly.push(`readStartingStack:${String(key)}`);
      return Reflect.get(target, key, receiver);
    } }) : startingStacks,
    ...(continuation ? {
      aiInitialStacks_u: continuation.aiInitialStacks_u ?? Object.freeze(Object.fromEntries(
        seatMap.assignments.filter(({ kind }) => kind === 'ai').map(({ playerId }) => [playerId, startingStacks[playerId]]))),
      targetHands: continuation.targetHands ?? 3,
    } : {}),
    openingKey: `${challengeId}:opening`, handId: `${challengeId}:hand`,
  }).finally(() => { ChipLedger.createForJointCommit = createJointLedger; });
  function act(playerId: string, selection: Selection) {
    const requestId = requests.get(playerId);
    if (!requestId) throw new Error(`No action for ${playerId}: ${JSON.stringify({ status: coordinator?.getStatus(), failures })}`);
    requests.delete(playerId);
    if (playerId === 'human') {
      const result = funding.facade.requestAction(requestId, selection);
      if (!result.ok) throw new Error(`Action rejected for ${playerId}: ${result.code}`);
    } else {
      const before = coordinator?.getStatus().version.bettingRevision;
      channels.get(playerId)!.dispatchEvent(new MessageEvent('message', { data: { requestId, selection } }));
      if (coordinator?.getStatus().version.bettingRevision === before) {
        throw new Error(`Action rejected for ${playerId}: ${JSON.stringify(failures)}`);
      }
    }
  }

  return {
    funding, wire, confirmation, verifications, failures, continuationDispatches,
    swappedPlans: () => swappedPlans,
    publisherHandoffFailures: () => publisherHandoffFailures,
    restorePublisherHandoff() { losePublisherHandoff = false; },
    open() {
      assembly?.push('requestOpenHand');
      const opened = funding.facade.requestOpenHand();
      if (!opened.ok) throw new Error(`Opening rejected: ${opened.code}`);
      return opened.identity;
    },
    finish() {
      if (vector === '170') {
        act('human', { actionType: 'raise', targetTo_u: 90 });
        if (publication?.dedicatedWorker) return;
        act('ai-1', { actionType: 'call' });
        act('ai-2', { actionType: 'call' });
      } else if (vector === 'fold') {
        act('human', { actionType: 'fold' });
      } else if (vector === 'check') {
        act('human', { actionType: 'call' });
        act('ai-1', { actionType: 'check' });
        for (const _ of ['flop', 'turn', 'river']) {
          act('ai-1', { actionType: 'check' });
          act('human', { actionType: 'check' });
        }
      } else if (vector === 'four') {
        act(position.preflopFirstActor, { actionType: 'all-in' });
        act('human', { actionType: 'all-in' });
        while (requests.size > 0) act(requests.keys().next().value!, { actionType: 'call' });
      } else if (vector === 'continuation') {
        if (continuation?.dedicatedWorker || stacks.length === 2) return;
        if (continuation?.h1RaiseTo_u !== undefined) {
          act('ai-2', { actionType: 'raise', targetTo_u: continuation.h1RaiseTo_u });
          act('human', { actionType: 'fold' });
          while (requests.size > 0) act(requests.keys().next().value!, { actionType: 'call' });
          return;
        }
        act('ai-2', { actionType: 'call' });
        act('human', { actionType: stacks[0] === 1 ? 'call' : 'fold' });
        if (requests.has('ai-3')) act('ai-3', { actionType: 'call' });
      } else {
        act('ai-3', { actionType: 'call' });
        act('ai-1', { actionType: 'raise', targetTo_u: 6 });
        act('ai-2', { actionType: 'call' });
        act('ai-4', { actionType: 'call' });
        act('human', { actionType: 'call' });
        act('ai-3', { actionType: 'call' });
        act('human', { actionType: 'check' });
        act('ai-1', { actionType: 'fold' });
        act('ai-2', { actionType: 'check' });
        for (const _ of ['turn', 'river']) {
          act('human', { actionType: 'check' });
          act('ai-2', { actionType: 'check' });
        }
      }
    },
    revoke() { coordinator!.lifecycle.revokeHand(); },
    requestPause() {
      coordinator?.requestPause();
      return { requests: [...pauseRequests], locks: readAdmissionLocks() };
    },
    async close() {
      try {
        await funding.close();
      } finally {
        for (const worker of workers) worker.terminate();
      }
    },
    readyAgain() { settlement?.onPlanReady?.(identity!); },
    readySignals, confirmationFaults,
    enableH2Confirmation() { allowConfirmation = true; },
    deliverOldHand() {
      h1Notify?.();
      if (h1Identity) settlement?.onPlanReady?.(h1Identity);
      return { oldRead: readOriginalPort?.read().status, current: receiptPort?.read().status,
        oldFunding: !!h1Published && settlement?.verifyFunding(h1Published.receipt),
        oldPublication: !!h1Published && settlement?.verifyPublication(h1Published.publication) };
    },
    ports() {
      const original = planPort?.read();
      const copy = planPort && { ...planPort }.read();
      return { original: original?.status, copy: copy?.status, receipt: receiptPort?.read().status };
    },
    authority() {
      const bridge = adapter && getFundingCommitBridge(adapter);
      return { bridge: Object.keys(bridge ?? {}), facade: Object.keys(funding.facade) };
    },
    continue(expected?: Parameters<typeof funding.facade.requestContinue>[0]) {
      const status = funding.facade.readStatus();
      return funding.facade.requestContinue(expected ?? status?.expectedPrevious ?? identity!);
    },
    act,
    readCoordinatorStatus() { return coordinator?.getStatus(); },
    readPublic() { return funding.facade.readPublic(); },
    readOwnHand() { return funding.facade.readOwnHand(); },
    hasHumanActionRequest() { return requests.has('human'); },
    workerWire() { return wire; },
    postStaleWorkerReply() {
      const requestId = wire.find(({ direction }) => direction === 'request')?.message as { requestId?: string } | undefined;
      if (!requestId?.requestId) return false;
      for (const worker of workers) worker.postMessage({ requestId: requestId.requestId });
      return true;
    },
    readCoordinator() { return coordinator!; },
    releaseConfirmation() { pauseConfirmation = false; },
    readRoots() {
      return { funding: funding.readFunding(), owner: funding.readOwnerRevision(),
        coordinator: funding.readCoordinatorRevision(), listeners: structuredClone(Object.fromEntries(endpointListenerCounts)),
        wireCount: wire.length };
    },
    failJointValidation(reenter: () => void) {
      onJointValidation = () => {
        onJointValidation = undefined;
        reenter();
        coordinator!.lifecycle.revokeOpening();
      };
    },
    injectContinuationFailure(kind: ContinuationFixtureOptions['failAt']) {
      if (kind === 'B1') failRandomAfter = 6;
      if (kind === 'B2') failListenerAfter = 1;
      if (kind === 'C_ACCEPT') failCAdmission = true;
    },
    consumedRandomValues() { return consumedRandomValues; },
    continuationEvidence() {
      const registration = funding.readFunding().continuations.at(-1);
      const opening = registration && getFundingCommitBridge(adapter!)?.readContinuationEvidence(
        registration.openingKey, funding.readFunding().escrows[0]?.handId ?? '');
      return { registration, opening, endpointListenerCounts: Object.fromEntries(endpointListenerCounts),
        continuationEndpointsReused };
    },
    watchContinuationLedger(fail: boolean) {
      const original = ChipLedger.prototype.prepare;
      let armed = fail;
      let opening: { ledger: ChipLedger; request: ContinuationOpenHandRequest } | undefined;
      ChipLedger.prototype.prepare = function (permit, request) {
        if (request.identity.type === 'OPEN_HAND' && 'handBoundaryRef' in request && request.handBoundaryRef) {
          if (armed) {
            armed = false;
            throw new Error('D2-04 injected D opening candidate failure.');
          }
          opening = { ledger: this, request: request as ContinuationOpenHandRequest };
        }
        return original.call(this, permit, request);
      };
      return {
        restore() { ChipLedger.prototype.prepare = original; },
        verifyReplay(beforeCoordinator: Coordinator | undefined) {
          if (!opening) return;
          const { ledger, request } = opening;
          const before = ledger.snapshot();
          const permit = ledger.issuePermit(request.identity, 'VERIFY');
          try {
            const exact = ledger.replay(permit, { ...request, buyIns: [...request.buyIns].reverse() });
            const variants = [
              { ...request, buyIns: request.buyIns.map((item) => ({ ...item, amount_u: item.amount_u + 1 })) },
              { ...request, buyIns: [...request.buyIns, ...request.buyIns] },
              { ...request, sessionKey: request.handBoundaryRef.sessionKey },
              { ...request, handBoundaryRef: { ...request.handBoundaryRef, handSettledEventId: 'wrong-event' } },
              { ...request, expectedRootRevision: request.expectedRootRevision + 1 },
            ].map((candidate) => ledger.replay(permit, candidate));
            const different = { ...request, identity: { ...request.identity, openingKey: 'alternate-opening' } };
            const execute = ledger.issuePermit(different.identity, 'EXECUTE');
            let alternate;
            try {
              alternate = ledger.prepare(execute, { ...different, expectedLedgerVersion: before.ledgerVersion,
                expectedRootRevision: before.rootRevision });
            } finally {
              ledger.retirePermit(execute);
            }
            return { original: exact.ok && exact.value === before.receipts.at(-1), variants, alternate,
              unchanged: before === ledger.snapshot(), oldHandPermit: beforeCoordinator?.lifecycle.requestHandPermit() };
          } finally {
            ledger.retirePermit(permit);
          }
        },
      };
    },
  };
}

function watchWrite(fault: Fault, table: Awaited<ReturnType<typeof tableFor>>, suppressPublication = true, repeatReady = false) {
  const transaction = IDBDatabase.prototype.transaction;
  const add = IDBObjectStore.prototype.add;
  const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
  const attempts: string[] = [];
  const timeline: Observation[] = [];
  const capture = { rows: [] as FundingTransactionRecord[], evidence: undefined as EvidenceRecord | undefined,
    outbox: undefined as OutboxRecord | undefined };
  let active: IDBTransaction | undefined;
  let firstWrite = true;
  let aborted = false;
  let finishAbortProof: () => void;
  const abortProof = new Promise<void>((resolve) => { finishAbortProof = resolve; });
  let finishRetry: (outcome: 'complete' | 'abort') => void;
  const retryDone = new Promise<'complete' | 'abort'>((resolve) => { finishRetry = resolve; });
  let closeWindow: (outcome: 'complete' | 'abort') => void;
  const done = new Promise<'complete' | 'abort'>((resolve) => { closeWindow = resolve; });

  function observe(event: string, detail?: string) {
    const { ledgerVersion, rootRevision, escrows } = table.funding.readFunding();
    timeline.push({ event, detail, ledgerVersion, rootRevision, escrow: escrows[0]?.held_u,
      receipt: table.ports().receipt, at: performance.now() });
  }
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    if (suppressPublication && this.name === FUNDING_DATABASE_NAME && mode === 'readwrite' &&
        (typeof names === 'string' ? [names] : Array.from(names)).includes('handSettledPublications')) {
      // These D3 observations stop after the original finance complete.
      throw new DOMException('Publication paused for the D3 archive assertions.', 'InvalidStateError');
    }
    const opened = transaction.call(this, names, mode, options);
    if (this.name !== FUNDING_DATABASE_NAME ||
        !Array.isArray(names) || !stores.every((name) => names.includes(name))) return opened;
    if (mode === 'readonly' && aborted && this === active?.db && attempts.length === 1) {
      observe('same-connection-readonly');
      opened.addEventListener('complete', () => {
        observe('same-connection-readonly-complete');
        finishAbortProof();
      });
      return opened;
    }
    if (mode !== 'readwrite' || names.length !== stores.length) return opened;
    active = opened;
    attempts.push(mode);
    const close = attempts.length === 1 ? closeWindow! : finishRetry!;
    if (attempts.length > 1) {
      capture.rows.length = 0;
      capture.evidence = undefined;
      capture.outbox = undefined;
    }
    observe('readwrite', opened.durability);
    opened.addEventListener('error', (event) => {
      observe('error', (event.target as IDBRequest | null)?.error?.name);
    });
    opened.addEventListener('abort', () => {
      aborted = true;
      observe('abort', opened.error?.name);
      close('abort');
    });
    opened.addEventListener('complete', () => {
      observe('complete');
      close('complete');
    });
    if (fault === 'drop-complete') {
      Object.defineProperty(opened, 'oncomplete', {
        configurable: true,
        get: () => complete.get!.call(opened),
        set(callback) {
          observe('intercepted-complete-handler');
          complete.set!.call(opened, (_event: Event) => {
            if (typeof callback === 'function') observe('dropped-complete-handler');
          });
        },
      });
    }
    if (fault === 'revoke-before-write') {
      table.revoke();
      observe('revoked-before-first-write');
    }
    return opened;
  };
  IDBObjectStore.prototype.add = function (value, key) {
    const request = add.call(this, value, key);
    if (this.transaction !== active) return request;
    if (this.name === 'fundingTransactions') capture.rows.push(structuredClone(value as FundingTransactionRecord));
    if (this.name === 'settlementEvidence') capture.evidence = structuredClone(value as EvidenceRecord);
    if (this.name === 'settlementOutbox') capture.outbox = structuredClone(value as OutboxRecord);
    observe('add', this.name);
    request.addEventListener('success', () => {
      observe('request-success', this.name);
      if (!firstWrite) return;
      firstWrite = false;
      if (repeatReady) {
        table.readyAgain();
        table.readyAgain();
        observe('repeated-ready-in-flight');
      }
      if (fault === 'abort') {
        this.transaction.abort();
      } else if (fault === 'constraint') {
        add.call(this, value, key);
      } else if (fault === 'revoke-after-write') {
        table.revoke();
        observe('revoked-after-first-write-success');
      }
    });
    return request;
  };

  return {
    done, abortProof, retryDone, timeline, attempts,
    readProbe(): ObservedProbe | undefined {
      const { evidence, outbox, rows } = capture;
      const settlementTransaction = rows.find(({ kind }) => kind === 'SETTLE_HAND');
      if (!evidence || !outbox || !settlementTransaction) return;
      return { challengeId: outbox.challengeId, sessionKey: outbox.sessionKey, handId: outbox.handId, planId: outbox.planId,
        handKey: evidence.handKey, idempotencyKey: settlementTransaction.idempotencyKey, eventId: outbox.eventId,
        databaseInstanceId: table.funding.databaseInstanceId, transactions: rows.filter((row) => row !== settlementTransaction),
        settlementTransaction, evidence, outbox };
    },
    restore() {
      IDBDatabase.prototype.transaction = transaction;
      IDBObjectStore.prototype.add = add;
    },
  };
}

function databaseConnection() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(FUNDING_DATABASE_NAME);
    request.onupgradeneeded = () => request.transaction!.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

export async function readRows() {
  const db = await databaseConnection();
  try {
    return await new Promise<{
      meta: unknown[]; fundingTransactions: FundingTransactionRecord[]; settlementEvidence: EvidenceRecord[];
      settlementOutbox: OutboxRecord[]; handSettledPublications: unknown[];
    }>((resolve, reject) => {
      const transaction = db.transaction(allStores, 'readonly');
      const requests = allStores.map((name) => [name, transaction.objectStore(name).getAll()] as const);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve(Object.fromEntries(
        requests.map(([name, request]) => [name, request.result]),
      ) as Parameters<typeof resolve>[0] & Record<string, unknown>);
    });
  } finally { db.close(); }
}

const admittedChallenges = new Map<string, Awaited<ReturnType<typeof tableFor>>>();

export async function startAdmissionChallenge(challengeId: string) {
  const assembly: string[] = [];
  try {
    const table = await tableFor('170', challengeId, assembly);
    admittedChallenges.set(challengeId, table);
    return { ok: true, assembly, challengeId, origin: location.origin,
      databaseInstanceId: table.funding.databaseInstanceId, openingReceipt: table.funding.readOpeningReceipt() } as const;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ok: false, assembly, challengeId, origin: location.origin, code: error.message } as const;
  }
}

export async function observeChallengeAdmission(challengeId: string) {
  const nativeTransaction = IDBDatabase.prototype.transaction;
  const transactions: Array<{ mode: IDBTransactionMode; stores: string[] }> = [];
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    const transaction = nativeTransaction.call(this, names, mode, options);
    if (this.name === FUNDING_DATABASE_NAME) {
      transactions.push({ mode: transaction.mode, stores: Array.from(transaction.objectStoreNames) });
    }
    return transaction;
  };
  try {
    const result = await startAdmissionChallenge(challengeId);
    return { result, transactions, admitted: admittedChallenges.has(challengeId) };
  } finally {
    IDBDatabase.prototype.transaction = nativeTransaction;
  }
}

export async function settleAdmissionChallenge(challengeId: string) {
  const table = admittedChallenges.get(challengeId);
  if (!table) throw new Error(`Challenge ${challengeId} was not admitted in this tab.`);
  const watch = watchWrite('none', table);
  try {
    const hand = table.open();
    table.finish();
    const end = await watch.done;
    const probe = watch.readProbe();
    if (end !== 'complete' || !probe) throw new Error(`Challenge ${challengeId} did not finish its native write.`);
    const verification = await verifyProbe(probe);
    return { hand, probe, verification, status: table.funding.readSettlement().status, timeline: watch.timeline };
  } finally {
    watch.restore();
  }
}

export async function closeAdmissionChallenge(challengeId: string) {
  const table = admittedChallenges.get(challengeId);
  if (!table) throw new Error(`Challenge ${challengeId} was not admitted in this tab.`);
  await table.funding.close();
  admittedChallenges.delete(challengeId);
}

export async function readAdmissionLocks() {
  const { held = [], pending = [] } = await navigator.locks.query();
  return { held, pending };
}

export async function readAdmissionArchive(probe: FundingSettlementProbe) {
  const database = await databaseConnection();
  try {
    return await new Promise<{
      meta: unknown;
      transactions: { primary: FundingTransactionRecord; idempotency: FundingTransactionRecord }[];
      evidence: { primary: EvidenceRecord; hand: EvidenceRecord };
      outbox: { primary: OutboxRecord; transaction: OutboxRecord };
    }>((resolve, reject) => {
      const transaction = database.transaction(allStores, 'readonly');
      const transactions = transaction.objectStore('fundingTransactions');
      const idempotency = transactions.index('idempotencyKey');
      const evidence = transaction.objectStore('settlementEvidence');
      const outbox = transaction.objectStore('settlementOutbox');
      const requests = [...probe.transactions, probe.settlementTransaction].map((row) => ({
        primary: transactions.get(row.transactionId), idempotency: idempotency.get(row.idempotencyKey),
      }));
      const meta = transaction.objectStore('meta').get('database');
      const directEvidence = evidence.get(probe.settlementTransaction.transactionId);
      const handEvidence = evidence.index('handKey').get(probe.handKey);
      const directOutbox = outbox.get(probe.eventId);
      const linkedOutbox = outbox.index('fundingTransactionId').get(probe.settlementTransaction.transactionId);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve({ meta: meta.result,
        transactions: requests.map(({ primary, idempotency: indexed }) => ({ primary: primary.result, idempotency: indexed.result })),
        evidence: { primary: directEvidence.result, hand: handEvidence.result },
        outbox: { primary: directOutbox.result, transaction: linkedOutbox.result },
      });
    });
  } finally {
    database.close();
  }
}

export async function changeAdmissionArchive(
  change: 'transaction-identity' | 'publish' | 'publication-identity' | 'delete-publication' | 'publication-ordinal',
  probe: ObservedProbe,
) {
  const db = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(['meta', 'fundingTransactions', 'handSettledPublications'], 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve();
      if (change === 'transaction-identity') {
        transaction.objectStore('fundingTransactions').put({ ...probe.settlementTransaction, challengeId: 'damaged-challenge' });
        return;
      }
      const publications = transaction.objectStore('handSettledPublications');
      if (change === 'delete-publication') {
        publications.delete(probe.eventId);
        return;
      }
      if (change === 'publication-identity' || change === 'publication-ordinal') {
        const row = publications.get(probe.eventId);
        row.onsuccess = () => {
          const alteration = change === 'publication-identity'
            ? { databaseInstanceId: 'damaged-database' }
            : { publicationOrdinal: 2 };
          publications.put({ ...row.result, ...alteration });
        };
        return;
      }
      const { databaseInstanceId, outbox, evidence } = probe;
      const { fundingTransactionId, eventId, event } = outbox;
      const { committedLedgerVersion, committedRootRevision } = evidence.evidence.outboxItem.event;
      const authorityReference = JSON.stringify(['s2-06d-hand-settled-authority-v1', databaseInstanceId, fundingTransactionId, eventId]);
      const meta = transaction.objectStore('meta');
      const row = meta.get('database');
      row.onsuccess = () => {
        const publicationOrdinal = row.result.nextPublicationOrdinal;
        publications.add({ ...outbox, event, normalizedEvent: outbox.normalizedEvent, type: 'HandSettled', databaseInstanceId, committedLedgerVersion,
          committedRootRevision, authorityReference, publicationOrdinal });
        meta.put({ ...row.result, nextPublicationOrdinal: publicationOrdinal + 1 });
      };
    });
  } finally {
    db.close();
  }
}

export async function verifyProbe(probe: FundingSettlementProbe) {
  try {
    const database = await openFundingDatabase({ purpose: 'RECOVER', expectedDatabaseInstanceId: probe.databaseInstanceId });
    try { return await database.verifySettlement(probe); }
    finally { database.close(); }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      return { status: 'UNAVAILABLE', code: error.code } as const;
    }
    throw error;
  }
}

export async function refuseUntrustedEvidence(evidence: TerminalFundingEvidence) {
  const database = await openFundingDatabase({ purpose: 'CREATE' });
  const transaction = IDBDatabase.prototype.transaction;
  let writes = 0;
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    if (this.name === FUNDING_DATABASE_NAME && mode === 'readwrite') writes++;
    return transaction.call(this, names, mode, options);
  };
  try {
    const copied = await database.commitSettlement(structuredClone(evidence), () => true);
    const archived = await database.commitSettlement(evidence, () => true);
    return { copied, archived, writes, rows: await readRows() };
  } finally {
    IDBDatabase.prototype.transaction = transaction;
    database.close();
  }
}

export async function mutateDatabase(action: 'partial' | 'identity' | 'delete', probe: FundingSettlementProbe) {
  if (action === 'delete') {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(FUNDING_DATABASE_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Test database deletion was blocked.'));
    });
    return;
  }
  const db = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(['meta', 'settlementOutbox'], 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve();
      if (action === 'partial') transaction.objectStore('settlementOutbox').delete(probe.eventId);
      else {
        const meta = transaction.objectStore('meta');
        const read = meta.get('database');
        read.onsuccess = () => meta.put({ ...read.result, databaseInstanceId: 'displaced-test-database' });
      }
    });
  } finally { db.close(); }
}

export async function runScenario(vector: Vector, fault: Fault, retryAborted = false) {
  const table = await tableFor(vector);
  const watch = watchWrite(fault, table);
  const { funding } = table;
  try {
    const hand = table.open();
    table.finish();
    const before = funding.readFunding();
    const end = await watch.done;
    if (end === 'abort') await watch.abortProof;
    const rows = await readRows();
    const after = funding.readFunding();
    const status = funding.readSettlement();
    const ports = table.ports();
    const continuation = table.continue();
    const cStatus = funding.facade.readStatus();
    const authority = table.authority();
    if (end === 'complete') table.readyAgain();
    const probe = watch.readProbe();
    const verification = probe && await verifyProbe(probe);
    const repeated = funding.readFunding() === after;
    const attempts = [...watch.attempts];
    let retry;
    if (retryAborted) {
      if (end !== 'abort' || fault !== 'abort' || !probe) throw new Error('Retry requires the original aborted batch.');
      if (funding.readSettlement().status !== 'PENDING') throw new Error('The proven abort did not release the settlement.');
      table.readyAgain();
      const retryEnd = await watch.retryDone;
      const retryRows = await readRows();
      const originalRootPreserved = before === after;
      retry = { end: retryEnd, rows: retryRows, probe: watch.readProbe(), attempts: [...watch.attempts],
        originalRootPreserved, after: funding.readFunding(), status: funding.readSettlement() };
    }
    if (fault !== 'drop-complete') await funding.close();
    return { hand, before, after, end, status, ports, continuation, repeated, rows, probe, verification, authority,
      cStatus, timeline: watch.timeline, attempts, retry,
      browser: { userAgent: navigator.userAgent, platform: navigator.platform, origin: location.origin,
        isSecureContext, webLocks: !!navigator.locks } };
  } finally {
    watch.restore();
  }
}

function watchPublication(fault: PublicationFault, readPhase?: () => string | undefined) {
  const nativeTransaction = IDBDatabase.prototype.transaction;
  const nativeAdd = IDBObjectStore.prototype.add;
  const onComplete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
  const writes = new WeakSet<IDBTransaction>();
  const timeline: { event: string; at: number; phase?: string; stores?: string[]; durability?: string }[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const record = (event: string, transaction?: IDBTransaction) => {
    timeline.push({ event, at: performance.timeOrigin + performance.now(), phase: readPhase?.(),
      stores: transaction && Array.from(transaction.objectStoreNames), durability: transaction?.durability });
  };
  IDBDatabase.prototype.transaction = function (names, mode, options) {
    const publication = this.name === FUNDING_DATABASE_NAME &&
      (typeof names === 'string' ? [names] : Array.from(names)).includes('handSettledPublications');
    if (publication && mode === 'readwrite' && fault === 'before-write') {
      record('blocked-before-write');
      finish();
      throw new DOMException('Test intercepted the start of publication.', 'InvalidStateError');
    }
    const native = nativeTransaction.call(this, names, mode, options);
    if (!publication) return native;
    if (mode === 'readonly') {
      native.addEventListener('complete', () => record('readonly-complete', native));
      return native;
    }
    if (mode !== 'readwrite') return native;
    writes.add(native);
    record('readwrite', native);
    native.addEventListener('complete', () => {
      record('complete', native);
      finish();
    });
    native.addEventListener('abort', () => {
      record('abort', native);
      finish();
    });
    if (fault === 'drop-complete') {
      Object.defineProperty(native, 'oncomplete', {
        configurable: true,
        get: () => onComplete.get!.call(native),
        set(callback) {
          onComplete.set!.call(native, () => {
            if (typeof callback === 'function') record('dropped-product-complete', native);
          });
        },
      });
    }
    return native;
  };
  IDBObjectStore.prototype.add = function (value, key) {
    const request = nativeAdd.call(this, value, key);
    if (this.name === 'handSettledPublications' && writes.has(this.transaction)) {
      request.addEventListener('success', () => {
        record('publication-add-success', this.transaction);
        if (fault === 'abort') this.transaction.abort();
      });
    }
    return request;
  };
  return { done, timeline, restore() {
    IDBDatabase.prototype.transaction = nativeTransaction;
    IDBObjectStore.prototype.add = nativeAdd;
  } };
}

const livePublications = new Map<string, Awaited<ReturnType<typeof tableFor>>>();

function liveState(table: Awaited<ReturnType<typeof tableFor>>) {
  return {
    cStatus: table.funding.facade.readStatus(), ports: table.ports(), funding: table.funding.readFunding(),
    continuation: table.continue(), confirmation: table.confirmation, verifications: table.verifications,
    wire: table.wire, failures: table.failures,
  };
}

export async function startPublicationScenario(challengeId: string, fault: PublicationFault, dedicatedWorker = false) {
  const table = await tableFor('170', challengeId, undefined, { fault, dedicatedWorker });
  livePublications.set(challengeId, table);
  const finance = watchWrite('none', table, false);
  const publication = watchPublication(fault, () => table.funding.facade.readStatus()?.phase);
  try {
    const hand = table.open();
    table.finish();
    const end = await finance.done;
    const probe = finance.readProbe();
    if (end !== 'complete' || !probe) throw new Error('Original D3 archive was not completed.');
    await publication.done;
    const rows = await readRows();
    return { hand, probe, rows, state: liveState(table), timeline: publication.timeline, finance: finance.timeline,
      browser: { userAgent: navigator.userAgent, platform: navigator.platform, origin: location.origin,
        secure: isSecureContext, webLocks: !!navigator.locks }, locks: await readAdmissionLocks() };
  } finally {
    publication.restore();
    finance.restore();
  }
}

async function waitForSettled(table: Awaited<ReturnType<typeof tableFor>>) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (table.funding.facade.readStatus()?.phase === 'SETTLED') return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`H1 did not reach C SETTLED: ${JSON.stringify({ c: table.funding.facade.readStatus(),
    flow: table.readCoordinatorStatus(), failures: table.failures })}`);
}

export async function startContinuationScenario(challengeId: string, failAt: ContinuationFixtureOptions['failAt'] = 'none',
  dedicatedWorker = false, scenarioOptions: Pick<ContinuationFixtureOptions,
    'stacks' | 'cards' | 'targetHands' | 'pausePublication' | 'pauseConfirmation' | 'denyContinuation' |
    'h1RaiseTo_u' | 'h2Action' | 'aiInitialStacks_u'> = {}) {
  const table = await tableFor('continuation', challengeId, undefined, undefined,
    { failAt, dedicatedWorker, ...scenarioOptions });
  const publication = watchPublication(scenarioOptions.pausePublication ? 'before-write' : 'none',
    () => table.funding.facade.readStatus()?.phase);
  const ledger = table.watchContinuationLedger(failAt === 'D');
  try {
    const hand = table.open();
    const h1Coordinator = table.readCoordinator();
    const afterOpen = table.funding.readFunding();
    const beforeReady = { status: table.funding.facade.readStatus(), attempt: table.continue(hand),
      unchanged: afterOpen === table.funding.readFunding(),
      humanAvailable_u: afterOpen.accounts.find(({ playerKind }) => playerKind === 'human')?.available_u };
    table.finish();
    if (dedicatedWorker) {
      for (let attempt = 0; attempt < 300 && table.funding.facade.readStatus()?.phase !== 'SETTLED'; attempt += 1) {
        if (table.hasHumanActionRequest()) {
          table.act('human', { actionType: 'fold' });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    await publication.done;
    let beforePublication;
    if (scenarioOptions.pausePublication) {
      const paused = table.funding.readFunding();
      const status = table.funding.facade.readStatus();
      const attempt = table.continue(status?.expectedPrevious ?? hand);
      beforePublication = { status, attempt, unchanged: table.funding.readFunding() === paused,
        archive: await readRows() };
      publication.restore();
      await table.funding.reconcilePublication();
    }
    let beforeConfirmation;
    if (scenarioOptions.pauseConfirmation) {
      await table.funding.reconcilePublication();
      const status = table.funding.facade.readStatus();
      const root = table.funding.readFunding();
      const attempt = table.continue(status?.expectedPrevious ?? hand);
      beforeConfirmation = { status, attempt, unchanged: root === table.funding.readFunding(),
        archive: await readRows(), verifications: [...table.verifications] };
      table.releaseConfirmation();
      await table.funding.reconcilePublication();
    }
    await waitForSettled(table);
    const settledStatus = table.funding.facade.readStatus();
    const previous = settledStatus?.expectedPrevious;
    if (!previous) throw new Error('The settled H1 lacks its exact continuation permission.');
    const beforeRoots = table.readRoots();
    const before = beforeRoots.funding;
    const beforePublicHand = table.readPublic();
    const beforeOwnHand = table.readOwnHand();
    const initialPermit = h1Coordinator.lifecycle.requestHandPermit();
    const archiveBeforeContinuation = await readRows();
    const locks = await readAdmissionLocks();
    if (scenarioOptions.denyContinuation === 'permit') h1Coordinator.lifecycle.revokeHand();
    if (scenarioOptions.denyContinuation === 'lock') await table.close();
    let reentry;
    if (failAt === 'JOINT') table.failJointValidation(() => { reentry = table.continue(previous); });
    if (failAt === 'B1' || failAt === 'B2' || failAt === 'C_ACCEPT') table.injectContinuationFailure(failAt);
    const first = table.continue(previous);
    const rootsAfterFirst = table.readRoots();
    const afterFirst = rootsAfterFirst.funding;
    const statusAfterFirst = table.funding.facade.readStatus();
    const failurePermit = h1Coordinator.lifecycle.requestHandPermit();
    const frozen = failAt === 'C_ACCEPT' || failAt === 'UNKNOWN' || failAt === 'LOST_OPEN_RESULT';
    const retry = first.ok || frozen || scenarioOptions.denyContinuation ? undefined : table.continue(previous);
    const afterRetry = table.funding.readFunding();
    const accepted = retry?.ok ? retry : first.ok ? first : undefined;
    const evidence = table.continuationEvidence();
    const beforeReplay = table.readRoots();
    const replays = accepted || frozen ? await Promise.all([previous, previous].map((request) =>
      Promise.resolve().then(() => table.continue(request)))) : [];
    const [replay] = replays;
    const afterReplay = table.funding.readFunding();
    const afterReplayRoots = table.readRoots();
    const receipt = evidence.opening;
    const originalKeys = receipt ? {
      verified: table.funding.readCommittedContinuation(receipt.openingKey, receipt.fundingReceipt.escrow.sessionKey),
      staleSession: table.funding.readCommittedContinuation(receipt.openingKey, hand.sessionKey),
      wrongOpening: table.funding.readCommittedContinuation('wrong-opening', receipt.fundingReceipt.escrow.sessionKey),
    } : undefined;
    const stale = accepted ? [
      table.continue({ ...previous, sessionKey: 'stale-session' }),
      table.continue({ ...previous, planId: 'stale-plan' }),
      table.continue({ ...previous, handId: 'alternate-hand' }),
    ] : [];
    const ledgerReplay = accepted ? ledger.verifyReplay(h1Coordinator) : undefined;
    const bypass = accepted || frozen ? table.funding.facade.requestOpenHand({ seatIds: [] }) : undefined;
    const h2 = accepted && table.readCoordinatorStatus();
    const h2BeforeAction = table.funding.readFunding();
    const h2HumanRequest = table.hasHumanActionRequest();
    if (accepted && h2HumanRequest && scenarioOptions.h2Action !== 'none') {
      table.act('human', { actionType: scenarioOptions.h2Action ?? 'fold' });
    }
    const frozenReads = frozen ? {
      publicHand: table.readPublic(), ownHand: table.readOwnHand(), events: table.funding.facade.readEvents(null),
      action: table.funding.facade.requestAction('no-permit', { actionType: 'fold' }),
    } : undefined;
    const archiveRows = await readRows();
    const h2Status = table.funding.facade.readStatus();
    const h3 = accepted && h2Status?.expectedPrevious ? table.continue(h2Status.expectedPrevious) : undefined;
    return {
      hand, previous, beforeReady, beforePublication, beforeConfirmation, settledStatus, archiveBeforeContinuation, locks,
      finalLocks: await readAdmissionLocks(), verifications: table.verifications,
      publicationTimeline: publication.timeline, readySignals: table.readySignals, beforeRoots, rootsAfterFirst, beforeReplay, afterReplayRoots,
      initialPermit, failurePermit, reentry, replays, originalKeys, stale, ledgerReplay, bypass, frozenReads,
      before: { ledgerVersion: before.ledgerVersion, rootRevision: before.rootRevision,
        accounts: before.accounts, escrow: before.escrows[0],
        publicHand: beforePublicHand, ownHand: beforeOwnHand,
        terminalEntries: before.entries.filter(({ type }) => type === 'PAYOUT' || type === 'REFUND') },
      first, afterFirst: { ledgerVersion: afterFirst.ledgerVersion, rootRevision: afterFirst.rootRevision,
        unchanged: afterFirst === before, cStatus: statusAfterFirst },
      retry, afterRetry: { ledgerVersion: afterRetry.ledgerVersion, rootRevision: afterRetry.rootRevision,
        unchanged: afterRetry === before },
      accepted, replay, replaySameIdentity: !!accepted && !!replay?.ok &&
        replay.identity.sessionKey === accepted.identity.sessionKey && replay.identity.handId === accepted.identity.handId,
      replayRootsUnchanged: afterReplay === beforeReplay.funding && afterReplay === h2BeforeAction &&
        beforeReplay.owner?.rootId === afterReplayRoots.owner?.rootId &&
        beforeReplay.coordinator === afterReplayRoots.coordinator,
      h2: h2 && { version: h2.version, cursor: h2.cursor, hand: h2.hand, next: h2.next },
      h2Status, h3, funding: afterReplay,
      evidence, h2ActionRequestAvailable: !!h2HumanRequest, archiveRows, afterH2Action: table.funding.readFunding(),
      continuationDispatches: table.continuationDispatches,
      workerWire: table.workerWire(), staleReplySent: dedicatedWorker ? table.postStaleWorkerReply() : false,
      consumedRandomValues: table.consumedRandomValues(),
      browser: { userAgent: navigator.userAgent, platform: navigator.platform, origin: location.origin,
        secure: isSecureContext, webLocks: !!navigator.locks, dedicatedWorker },
    };
  } finally {
    ledger.restore();
    publication.restore();
  }
}

export async function retryLivePublication(challengeId: string) {
  const table = livePublications.get(challengeId);
  if (!table) throw new Error('No active publication test challenge.');
  const watch = watchPublication('none', () => table.funding.facade.readStatus()?.phase);
  try {
    const results = await Promise.all([table.funding.reconcilePublication(), table.funding.reconcilePublication()]);
    const rows = await readRows();
    return { results, rows, state: liveState(table), timeline: watch.timeline };
  } finally {
    watch.restore();
  }
}

export async function closeLivePublication(challengeId: string) {
  const table = livePublications.get(challengeId);
  if (!table) throw new Error('No active publication test challenge.');
  await table.close();
  livePublications.delete(challengeId);
}

export async function pauseLivePublication(challengeId: string) {
  const table = livePublications.get(challengeId);
  if (!table) throw new Error('No active publication test challenge.');
  const { requests, locks } = table.requestPause();
  return { requests, locks: await locks };
}

export async function recoverPublication(databaseInstanceId: string, eventId: string, operation: 'read' | 'publish',
  fault: PublicationFault = 'none', concurrent = false, simulateMissingLocks = false) {
  const watch = watchPublication(fault);
  const lockManager = navigator.locks;
  const originalRequest = lockManager.request;
  const locks: { event: string; name: string; held?: Awaited<ReturnType<typeof readAdmissionLocks>>; at: number }[] = [];
  if (concurrent) {
    lockManager.request = (function (name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) {
      locks.push({ event: 'requested', name, at: performance.timeOrigin + performance.now() });
      return originalRequest.call(navigator.locks, name, options, async (lock) => {
        if (lock) {
          locks.push({ event: 'acquired', name, held: await readAdmissionLocks(), at: performance.timeOrigin + performance.now() });
          const barrier = (window as typeof window & { waitForD4ConcurrentLease(): Promise<void> }).waitForD4ConcurrentLease;
          await barrier();
          locks.push({ event: 'released-by-test-barrier', name, held: await readAdmissionLocks(),
            at: performance.timeOrigin + performance.now() });
        }
        return callback(lock);
      });
    }) as LockManager['request'];
  }
  if (simulateMissingLocks) Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  try {
    const recovery = await openHandSettledRecovery(databaseInstanceId);
    const freshC = createChallengeHandLifecycle(createHandFlowRuntimeHost()).facade;
    try {
      const discovery = await recovery.discover();
      const event = discovery.status === 'AVAILABLE' ? discovery.events.find((item) => item.eventId === eventId) : undefined;
      const result = operation === 'publish' ? await event?.publish() : await event?.read();
      const copyResult = event ? await { ...event }.publish() : undefined;
      return { discovery: discovery.status, result, copyResult, freshC: freshC.readStatus(), oldLiveCount: livePublications.size,
        timeline: watch.timeline, locks };
    } finally {
      await recovery.close();
    }
  } finally {
    if (simulateMissingLocks) Reflect.deleteProperty(navigator, 'locks');
    if (concurrent) lockManager.request = originalRequest;
    watch.restore();
  }
}

export async function readNativePublication(probe: FundingSettlementProbe) {
  const database = await databaseConnection();
  try {
    return await new Promise<{
      event?: FundingPublicationRecord; transaction?: FundingPublicationRecord; reference?: FundingPublicationRecord;
      ordinal?: FundingPublicationRecord;
    }>((resolve, reject) => {
      const transaction = database.transaction(allStores, 'readonly');
      const store = transaction.objectStore('handSettledPublications');
      const event = store.get(probe.eventId);
      const linked = store.index('fundingTransactionId').get(probe.settlementTransaction.transactionId);
      let reference: IDBRequest<FundingPublicationRecord> | undefined;
      let ordinal: IDBRequest<FundingPublicationRecord> | undefined;
      event.onsuccess = () => {
        if (event.result) {
          reference = store.index('authorityReference').get(event.result.authorityReference);
          ordinal = store.index('publicationOrdinal').get(event.result.publicationOrdinal);
        }
      };
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve({ event: event.result, transaction: linked.result,
        reference: reference?.result, ordinal: ordinal?.result });
    });
  } finally {
    database.close();
  }
}

export async function damagePublicationSource(kind: 'outbox' | 'receipt' | 'database' | 'event', probe: FundingSettlementProbe) {
  const database = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(allStores, 'readwrite');
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve();
      if (kind === 'receipt') {
        transaction.objectStore('fundingTransactions').put({ ...probe.settlementTransaction, planId: 'wrong-plan' });
        return;
      }
      const [storeName, key] = kind === 'database' ? ['meta', 'database'] :
        kind === 'event' ? ['handSettledPublications', probe.eventId] : ['settlementOutbox', probe.eventId];
      const store = transaction.objectStore(storeName);
      const found = store.get(key);
      found.onsuccess = () => {
        const changed = kind === 'database' ? { databaseInstanceId: 'wrong-database' } :
          { normalizedEvent: JSON.stringify({ ...found.result.event, planId: 'wrong-plan' }) };
        store.put({ ...found.result, ...changed });
      };
    });
  } finally {
    database.close();
  }
}
type PredecessorFault = 'missing-initialize' | 'missing-evidence' | 'conflicting-initialize' | 'missing-publication' |
  'colliding-event' | 'colliding-hand-key' | 'colliding-settlement-key' | 'colliding-funding-link';
type R03Options = {
  swapH2Contributions?: boolean;
  publisherBindFault?: boolean;
  zeroBuyIn?: boolean;
  finance?: Fault;
  publication?: PublicationFault;
  confirmation?: ContinuationFixtureOptions['confirmationFault'];
  bind?: ContinuationFixtureOptions['bindFault'];
  predecessor?: PredecessorFault;
  damagedComplete?: 'partial' | 'identity' | 'all-private-absent';
};

async function damagePredecessor(fault: PredecessorFault, h1: ObservedProbe, h2: Parameters<Binding['bind']>[0]) {
  const db = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(allStores, 'readwrite');
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve();
      const shared = h1.transactions.find((row) => row.kind === 'INITIALIZE')!;
      if (fault === 'missing-initialize') tx.objectStore('fundingTransactions').delete(shared.transactionId);
      if (fault === 'conflicting-initialize') tx.objectStore('fundingTransactions').put({ ...shared, entries: [] });
      if (fault === 'missing-evidence') tx.objectStore('settlementEvidence').delete(h1.evidence.fundingTransactionId);
      if (fault === 'missing-publication') tx.objectStore('handSettledPublications').delete(h1.eventId);
      if (fault === 'colliding-event') {
        const eventId = JSON.stringify(['s2-06d-hand-settled-v1', h2.challengeId, h2.sessionKey, h2.handId]);
        tx.objectStore('settlementOutbox').add({ ...h1.outbox, eventId, fundingTransactionId: 'foreign-transaction' });
      }
        const key = JSON.stringify(['SETTLE_HAND', h2.challengeId, h2.sessionKey, h2.handId]);
        if (fault === 'colliding-hand-key') {
          tx.objectStore('settlementEvidence').add({ ...h1.evidence, fundingTransactionId: 'foreign-transaction',
            handKey: JSON.stringify([h2.challengeId, h2.sessionKey, h2.handId]) });
        }
        if (fault === 'colliding-settlement-key') {
          tx.objectStore('fundingTransactions').add({ ...h1.settlementTransaction,
            transactionId: 'foreign-transaction', idempotencyKey: key });
        }
        if (fault === 'colliding-funding-link') {
          tx.objectStore('settlementOutbox').add({ ...h1.outbox, eventId: 'foreign-event',
            fundingTransactionId: JSON.stringify(['s2-06d-transaction-v1', key]) });
        }
    });
  } finally { db.close(); }
}

async function waitForR03(check: () => boolean, description: string, table: Awaited<ReturnType<typeof tableFor>>) {
  const deadline = performance.now() + 6500;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(JSON.stringify({ description, phase: table.funding.facade.readStatus(),
      terminal: table.funding.readSettlement().status, ports: table.ports(), readySignals: table.readySignals,
      flow: table.readCoordinatorStatus()?.next, failures: table.failures }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function playR03(challengeId: string, options: R03Options = {}) {
  const table = await tableFor('continuation', challengeId, undefined, undefined, {
    swapH2Contributions: options.swapH2Contributions,
    r03: true, dedicatedWorker: true, targetHands: 4, bindFault: options.bind, confirmationFault: options.confirmation,
    publisherBindFault: options.publisherBindFault,
    ...(options.zeroBuyIn ? { stacks: [1, 2], cards: ['2c', 'As', '3c', 'Ah', '2s', '4d', '5d', '7h', '3s', '9s', '6h', 'Jc'] }
      : { stacks: [100, 1, 2, 2] }),
  });
  livePublications.set(challengeId, table);
  const { funding } = table;
  const databaseInstanceId = funding.databaseInstanceId;
  const h1Finance = watchWrite('none', table, false);
  const h1Publication = watchPublication('none', () => funding.facade.readStatus()?.phase);
  const hand = table.open();
  const oldCoordinator = table.readCoordinator();
  try {
    if (!options.zeroBuyIn) {
      await waitForR03(table.hasHumanActionRequest, 'H1 human fold', table);
      table.act('human', { actionType: 'fold' });
    }
    await waitForSettled(table);
  } finally {
    h1Publication.restore();
    h1Finance.restore();
  }
  const h1 = h1Finance.readProbe()!;
  const previous = funding.facade.readStatus()!.expectedPrevious!;
  const original = { hand, previous, h1, phase: funding.facade.readStatus(), rows: await readRows(),
    archive: await readAdmissionArchive(h1), confirmation: [...table.confirmation], verifications: [...table.verifications],
    finance: h1Finance.timeline, publication: h1Publication.timeline };
  const finance = watchWrite(options.finance ?? 'none', table, false, true);
  const publication = watchPublication(options.publication ?? 'none', () => funding.facade.readStatus()?.phase);
  try {
    const h1Reconcile = funding.reconcileSettlement();
    const opened = table.continue(previous);
    const lateH1 = await h1Reconcile;
    const opening = table.continuationEvidence();
    const replay = table.continue(previous);
    const oldPermit = oldCoordinator.lifecycle.requestHandPermit();
    const old = table.deliverOldHand();
    const beforeAction = table.readRoots();
    const locks = await readAdmissionLocks();
    const proof = { original, databaseInstanceId, opened, replay, oldPermit, old, opening, locks, beforeAction,
      readySignals: table.readySignals, dispatched: table.continuationDispatches, lateH1: lateH1.status,
      finance: finance.timeline, publication: publication.timeline, confirmation: table.confirmation,
      faults: table.confirmationFaults, browser: navigator.userAgent };
    if (!opened.ok) {
      const saved = opening.opening;
      return { ...proof, phase: funding.facade.readStatus(), rows: await readRows(),
        originalOpen: saved && funding.readCommittedContinuation(saved.openingKey, saved.fundingReceipt.escrow.sessionKey),
        wrongOpen: saved && funding.readCommittedContinuation(saved.openingKey, hand.sessionKey) };
    }
    if (options.predecessor) await damagePredecessor(options.predecessor, h1, opened.identity);
    const beforeWrite = options.zeroBuyIn ? original.rows : await readRows();
    if (!options.zeroBuyIn) {
      await waitForR03(table.hasHumanActionRequest, 'H2 human raise', table);
      table.act('human', { actionType: 'raise', targetTo_u: 40 });
    }
    if (options.swapH2Contributions) {
      await waitForR03(() => funding.readSettlement().status === 'STALE_SOURCE', 'wrong H2 contributions rejected', table);
      return { ...proof, beforeWrite, swapped: table.swappedPlans()!, mirror: funding.readSettlement().status,
        roots: table.readRoots(), phase: funding.facade.readStatus(), rows: await readRows() };
    }
    if (options.predecessor) {
      await waitForR03(() => funding.readSettlement().status === 'UNAVAILABLE', 'damaged predecessor refused', table);
      const queried = await funding.reconcileSettlement();
      table.readyAgain();
      return { ...proof, beforeWrite, queried: queried.status, phase: funding.facade.readStatus(), rows: await readRows() };
    }
    await waitForR03(() => finance.timeline.some(({ event }) => event === 'abort' || event === 'complete'), 'H2 native finance', table);
    const captured = finance.readProbe()!;
    const h2 = createFundingSettlementProbe(databaseInstanceId, captured.evidence.evidence) as ObservedProbe;
    let interrupted;
    if (options.finance === 'abort' || options.finance === 'drop-complete') {
      const aborted = options.finance === 'abort';
      if (aborted) await waitForR03(() => finance.timeline.some(({ event }) => event === 'same-connection-readonly-complete'), 'original abort proof', table);
      if (options.damagedComplete === 'all-private-absent') {
        const db = await databaseConnection();
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(['fundingTransactions', 'settlementEvidence', 'settlementOutbox'], 'readwrite');
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => resolve();
            for (const row of [...h2.transactions, h2.settlementTransaction]) {
              if (row.kind !== 'INITIALIZE') tx.objectStore('fundingTransactions').delete(row.transactionId);
            }
            tx.objectStore('settlementEvidence').delete(h2.evidence.fundingTransactionId);
            tx.objectStore('settlementOutbox').delete(h2.eventId);
          });
        } finally { db.close(); }
      } else if (options.damagedComplete) await mutateDatabase(options.damagedComplete, h2);
      const atInterruption = table.readRoots();
      const verification = await verifyProbe(h2);
      const reconciled = await funding.reconcileSettlement();
      interrupted = { atInterruption, rows: await readRows(), verification, phase: funding.facade.readStatus(),
        mirror: reconciled.status, archive: await readAdmissionArchive(h2), wrongInstance: await verifyProbe({ ...h2, databaseInstanceId: 'wrong-db' }) };
      if (options.damagedComplete) {
        table.readyAgain();
        return { ...proof, beforeWrite, h2, interrupted, phase: funding.facade.readStatus(), rows: await readRows() };
      }
      if (aborted) table.readyAgain();
    }
    let publisherFailure;
    if (options.publisherBindFault) {
      await waitForR03(() => table.publisherHandoffFailures() > 0, 'failed H2 publisher binding', table);
      publisherFailure = { roots: table.readRoots(), phase: funding.facade.readStatus(), rows: await readRows(),
        writes: publication.timeline.filter(({ event }) => event === 'readwrite').length };
      table.restorePublisherHandoff();
      await funding.reconcilePublication();
    }
    await waitForR03(() => publication.timeline.some(({ event }) => ['abort', 'complete', 'blocked-before-write'].includes(event)), 'H2 native publication', table);
    const committed = await readRows();
    const phase = funding.facade.readStatus();
    const roots = table.readRoots();
    const archive = await readAdmissionArchive(h2);
    const wrongArchive = await readAdmissionArchive({ ...h2, handKey: h1.handKey });
    const count = { rng: table.consumedRandomValues(), dispatch: table.continuationDispatches.length, roots };
    const h3 = phase?.phase === 'SETTLED' ? table.continue(phase.expectedPrevious) : undefined;
    const h1Replay = table.continue(previous);
    const after = table.readRoots();
    return { ...proof, h2, beforeWrite, interrupted, publisherFailure, phase, rows: committed, archive, wrongArchive,
      h3, h1Replay, count, after: { rng: table.consumedRandomValues(), dispatch: table.continuationDispatches.length,
        roots: after, rows: await readRows() }, verifications: table.verifications, wire: table.wire };
  } finally {
    publication.restore();
    finance.restore();
  }
}

export async function confirmR03(challengeId: string) {
  const table = livePublications.get(challengeId)!;
  table.enableH2Confirmation();
  const results = await Promise.all([table.funding.reconcilePublication(), table.funding.reconcilePublication()]);
  return { results, phase: table.funding.facade.readStatus(), old: table.deliverOldHand(), rows: await readRows(),
    confirmation: table.confirmation, verifications: table.verifications };
}

export async function readR03History(databaseInstanceId: string) {
  const db = await openFundingDatabase({ purpose: 'RECOVER', expectedDatabaseInstanceId: databaseInstanceId });
  try {
    const discovery = await db.discoverPublications();
    if (discovery.status !== 'AVAILABLE') throw new Error(discovery.status);
    const details = [];
    for (const { evidence } of discovery.sources) {
      const probe = createFundingSettlementProbe(databaseInstanceId, evidence);
      details.push({ probe, verification: await db.verifySettlement(probe), native: await readAdmissionArchive(probe),
        publication: await readNativePublication(probe), handle: await recoverPublication(databaseInstanceId, probe.eventId, 'read') });
    }
    return { details, rows: await readRows(), activeChallenges: livePublications.size, locks: await readAdmissionLocks() };
  } finally { db.close(); }
}


export async function reverseR03Ordinals(h1: ObservedProbe, h2: ObservedProbe) {
  const db = await databaseConnection();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('handSettledPublications', 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const log = tx.objectStore('handSettledPublications');
      const first = log.get(h1.eventId) as IDBRequest<FundingPublicationRecord>;
      const second = log.get(h2.eventId) as IDBRequest<FundingPublicationRecord>;
      second.onsuccess = () => {
        log.delete(h1.eventId);
        log.delete(h2.eventId);
        log.add({ ...first.result, publicationOrdinal: second.result.publicationOrdinal });
        log.add({ ...second.result, publicationOrdinal: first.result.publicationOrdinal });
      };
    });
  } finally { db.close(); }
  const damaged = await readRows();
  const verification = await verifyProbe(h2);
  const recovery = await recoverPublication(h2.databaseInstanceId, h2.eventId, 'publish');
  return { damaged, verification, recovery, after: await readRows() };
}

export async function loseR03LiveLock(challengeId: string) {
  const table = await tableFor('continuation', challengeId, undefined, undefined,
    { r03: true, dedicatedWorker: true, targetHands: 4, stacks: [100, 1, 2, 2] });
  const { funding } = table;
  const { databaseInstanceId } = funding;
  const history = await openHandSettledRecovery(databaseInstanceId);
  const h1 = table.open();
  const first = table.readCoordinator();
  try {
    await waitForR03(table.hasHumanActionRequest, 'H1 decision', table);
    table.act('human', { actionType: 'fold' });
    await waitForSettled(table);
    const previous = funding.facade.readStatus()!.expectedPrevious!;
    const discovery = await history.discover();
    if (discovery.status !== 'AVAILABLE' || discovery.events.length !== 1) throw new Error('Missing original H1 handle.');
    const [handle] = discovery.events;
    const beforeRows = await readRows();
    const oldCursor = first.getStatus().cursor;
    const priorEpoch = first.lifecycle.requestHandPermit();
    const opened = table.continue(previous);
    if (!opened.ok) throw new Error(opened.code);
    await waitForR03(table.hasHumanActionRequest, 'H2 pending decision', table);
    const before = { roots: table.readRoots(), phase: funding.facade.readStatus(), ports: table.ports(),
      locks: await readAdmissionLocks(), h2Epoch: table.readCoordinator().lifecycle.requestHandPermit() };
    const lockName = JSON.stringify(['s2-06d-v1', 'challenge-lock', databaseInstanceId, challengeId]);
    await (window as typeof window & { transferR03ChallengeLock(name: string): Promise<void> }).transferR03ChallengeLock(lockName);
    await waitForR03(() => funding.facade.readStatus()?.phase === 'FROZEN', 'original ownership revoked', table);
    const finance = watchWrite('none', table, false);
    const publication = watchPublication('none');
    try {
      const old = table.deliverOldHand();
      const staleAction = first.advance(oldCursor);
      let actionError;
      try { table.act('human', { actionType: 'fold' }); } catch (error) { actionError = String(error); }
      table.readyAgain();
      const reconciled = await funding.reconcileSettlement();
      const publish = await funding.reconcilePublication();
      const historical = await handle.read();
      const replay = await handle.publish();
      const h2EventId = JSON.stringify(['s2-06d-hand-settled-v1', challengeId, opened.identity.sessionKey, opened.identity.handId]);
      const misuse = await Reflect.apply(handle.publish, handle, [h2EventId]);
      const fresh = await history.discover();
      return { h1, opened, databaseInstanceId, before, beforeRows, old, staleAction, actionError, priorEpoch,
        oldEpoch: first.lifecycle.requestHandPermit(), h2Epoch: table.readCoordinator().lifecycle.requestHandPermit(),
        reconciled: reconciled.status, publish, historical, replay, misuse, fresh,
        roots: table.readRoots(), phase: funding.facade.readStatus(), locks: await readAdmissionLocks(),
        rows: await readRows(), finance: finance.timeline, publication: publication.timeline };
    } finally {
      publication.restore();
      finance.restore();
    }
  } finally {
    await history.close();
    await table.close();
  }
}
