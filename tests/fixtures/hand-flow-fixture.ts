import { vi } from 'vitest';
import {
  createHandFlowRuntimeHost,
  type HandFlowCoordinatorOptions,
  type HandFlowEndpointSpec,
  type HumanDecisionRequest,
  type TableActionSelection,
} from '../../Src/domain/hand/HandFlowCoordinator';
import type { PlayerId } from '../../Src/domain/seat-map';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

type FundingActionCheck = Parameters<HandFlowCoordinatorOptions['funding']['prepareActionCheck']>[0];
type ReadCommittedBlinds = HandFlowCoordinatorOptions['funding']['readCommittedBlinds'];
type OpeningFacts = Extract<ReturnType<ReadCommittedBlinds>, { ok: true }>['value'];

interface FixtureOptions {
  readonly runtime?: ReturnType<typeof createHandFlowTestRuntime>;
  readonly challengeId?: string;
  readonly openingKey?: string;
  readonly workerChannel?: (playerId: PlayerId) => EventTarget;
  readonly transformEndpoints?: (endpoints: readonly HandFlowEndpointSpec[]) => readonly HandFlowEndpointSpec[];
  readonly verifyFunding?: (check: FundingActionCheck) => boolean;
}

export function createHandFlowTestRuntime() {
  const host = createHandFlowRuntimeHost();
  const grants = new WeakMap<object, Omit<OpeningFacts, 'factoryScope'>>();
  const proofChecks = new WeakMap<object, FundingActionCheck>();
  const fundingVerifiers = new Map<string, NonNullable<FixtureOptions['verifyFunding']>>();
  const readCommittedBlinds = vi.fn<ReadCommittedBlinds>((grant, factoryScope) => {
    const facts = grants.get(grant);
    return facts
      ? { ok: true, value: Object.freeze({ factoryScope, ...facts }) }
      : { ok: false, code: 'INVALID_FUNDING_STATE' };
  });
  const funding: HandFlowCoordinatorOptions['funding'] = {
    readCommittedBlinds,
    prepareActionCheck: (input) => {
      const before = input.bettingBase.players.find((player) => player.playerId === input.actorId);
      const after = input.bettingNext.players.find((player) => player.playerId === input.actorId);
      if (!before || !after || before.remainingStack_u - after.remainingStack_u !== input.paid_u) {
        return { ok: false, code: 'INVALID_FUNDING_STATE' };
      }
      const proof = Object.freeze({});
      proofChecks.set(proof, input);
      return { ok: true, value: proof };
    },
    verifyActionCheck: (proof, input) => proofChecks.get(proof) === input && fundingVerifiers.get(input.handId)?.(input) !== false
      ? { ok: true, value: true }
      : { ok: false, code: 'INVALID_FUNDING_STATE' },
  };
  const randomSource = { nextInt: vi.fn((maxExclusive: number) => maxExclusive - 1) };

  return { host, grants, funding, fundingVerifiers, readCommittedBlinds, randomSource };
}

export function prepareHandFlowFixture(
  playerCount = 2,
  stacks: Readonly<Record<string, number>> = {},
  buttonPlayerId: PlayerId = 'human',
  fixtureOptions: FixtureOptions = {},
) {
  const runtime = fixtureOptions.runtime ?? createHandFlowTestRuntime();
  const challengeId = fixtureOptions.challengeId ?? 'coordinator-test';
  const openingKey = fixtureOptions.openingKey ?? 'opening-1';
  const handId = `${challengeId}:${openingKey}:hand-${playerCount}`;
  const players = [
    { playerId: 'human', kind: 'human' as const },
    ...Array.from({ length: playerCount - 1 }, (_, index) => ({
      playerId: `ai-${index + 1}`,
      kind: 'ai' as const,
    })),
  ];
  const seatMap = SeatMap.create(players);
  const position = createPositionSnapshot(seatMap, buttonPlayerId);
  const grant = Object.freeze({});
  const playersAfterBlinds = Object.freeze(position.assignments.map((assignment) => {
    const startingStack_u = stacks[assignment.playerId] ?? 100;
    const blind_u = assignment.isBigBlind ? 2 : assignment.isSmallBlind ? 1 : 0;
    const paid_u = Math.min(startingStack_u, blind_u);
    return Object.freeze({
      playerId: assignment.playerId,
      streetContribution_u: paid_u,
      remainingStack_u: startingStack_u - paid_u,
    });
  }));
  runtime.grants.set(grant, Object.freeze({
    challengeId, openingKey, handId, seatMap, position, playersAfterBlinds, committedFundingVersion: 'committed-1',
  }));
  if (fixtureOptions.verifyFunding) runtime.fundingVerifiers.set(handId, fixtureOptions.verifyFunding);

  const humanDecision = vi.fn();
  const terminalHandoff = vi.fn();
  const failure = vi.fn();
  const workerRequests = new Map<PlayerId, { readonly requestId: string; readonly payload: unknown }>();
  const workerChannels = new Map<PlayerId, EventTarget>();
  const workerTransports = new Map<PlayerId, {
    readonly postMessage: ReturnType<typeof vi.fn<(payload: unknown) => void>>;
    readonly addMessageListener: ReturnType<typeof vi.fn<(listener: (event: MessageEvent<unknown>) => void) => void>>;
    readonly removeMessageListener: ReturnType<typeof vi.fn<(listener: (event: MessageEvent<unknown>) => void) => void>>;
  }>();
  const endpoints: HandFlowEndpointSpec[] = seatMap.assignments.map(({ physicalSeatId, playerId, kind }) => {
    if (kind === 'human') {
      return {
        seatId: physicalSeatId,
        playerId,
        kind,
        endpoint: Object.freeze({}),
        postHumanDecision: humanDecision,
      };
    }
    const channel = fixtureOptions.workerChannel?.(playerId) ?? new EventTarget();
    workerChannels.set(playerId, channel);
    const transport = {
      postMessage: vi.fn((payload: unknown) => {
        const request = payload as { readonly requestId: string };
        workerRequests.set(playerId, { requestId: request.requestId, payload });
      }),
      addMessageListener: vi.fn((listener: (event: MessageEvent<unknown>) => void) => {
        channel.addEventListener('message', listener as EventListener);
      }),
      removeMessageListener: vi.fn((listener: (event: MessageEvent<unknown>) => void) => {
        channel.removeEventListener('message', listener as EventListener);
      }),
    };
    workerTransports.set(playerId, transport);
    return { seatId: physicalSeatId, playerId, kind, endpoint: channel, ...transport };
  });
  const options: HandFlowCoordinatorOptions = {
    openingKey,
    challengeId,
    ruleRevision: 'D01-V1.0',
    randomSource: runtime.randomSource,
    funding: runtime.funding,
    smallBlind_u: 1,
    bigBlind_u: 2,
    seatMap,
    endpoints: fixtureOptions.transformEndpoints?.(endpoints) ?? endpoints,
    requestTerminal: terminalHandoff,
    onFailure: failure,
  };

  return { runtime, options, grant, endpoints, humanDecision, terminalHandoff, failure, workerRequests,
    workerChannels, workerTransports, handId };
}

export function createHandFlowFixture(
  playerCount = 2,
  stacks: Readonly<Record<string, number>> = {},
  buttonPlayerId: PlayerId = 'human',
  fixtureOptions: FixtureOptions = {},
) {
  const prepared = prepareHandFlowFixture(playerCount, stacks, buttonPlayerId, fixtureOptions);
  const { runtime, options, grant, humanDecision, workerRequests, workerChannels } = prepared;
  const coordinator = runtime.host.createCoordinator(options);
  coordinator.lifecycle.beginOpening();
  const opened = coordinator.open(grant);
  if (!opened.ok) throw new Error(`Hand opening failed: ${opened.code}`);
  coordinator.lifecycle.beginHand();
  coordinator.markPresentationReady(opened.status.cursor);

  function requestHumanDecision(): HumanDecisionRequest {
    coordinator.requestDecision('human');
    const [request] = humanDecision.mock.calls.at(-1) ?? [];
    if (!request) throw new Error('No human decision was dispatched.');
    return request;
  }

  function decideWithWorker(playerId: PlayerId, selection: TableActionSelection) {
    coordinator.requestDecision(playerId);
    const request = workerRequests.get(playerId);
    const channel = workerChannels.get(playerId);
    if (!request || !channel) throw new Error(`No Worker decision was dispatched for ${playerId}.`);
    channel.dispatchEvent(new MessageEvent('message', {
      data: { requestId: request.requestId, selection },
    }));
  }

  function acknowledgePresentation(): boolean {
    return coordinator.markPresentationReady(coordinator.getStatus().cursor);
  }

  return {
    ...prepared,
    coordinator,
    opened,
    requestHumanDecision,
    decideWithWorker,
    acknowledgePresentation,
  };
}
