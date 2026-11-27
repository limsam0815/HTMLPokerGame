import { vi } from 'vitest';
import {
  createHandFlowCoordinator,
  type HandFlowCoordinatorOptions,
  type HandFlowEndpointSpec,
  type HumanDecisionRequest,
  type TableActionSelection,
} from '../../Src/domain/hand/HandFlowCoordinator';
import type { PlayerId } from '../../Src/domain/seat-map';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

type FundingActionCheck = Parameters<HandFlowCoordinatorOptions['funding']['prepareActionCheck']>[0];

interface FixtureOptions {
  readonly transformEndpoints?: (endpoints: readonly HandFlowEndpointSpec[]) => readonly HandFlowEndpointSpec[];
  readonly verifyFunding?: (check: FundingActionCheck) => boolean;
}

export function createHandFlowFixture(
  playerCount = 2,
  stacks: Readonly<Record<string, number>> = {},
  buttonPlayerId: PlayerId = 'human',
  fixtureOptions: FixtureOptions = {},
) {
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
  const proofChecks = new WeakMap<object, FundingActionCheck>();
  const funding: HandFlowCoordinatorOptions['funding'] = {
    readCommittedBlinds: (receivedGrant, factoryScope) => {
      if (receivedGrant !== grant) return { ok: false, code: 'INVALID_FUNDING_STATE' };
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
      return {
        ok: true,
        value: Object.freeze({
          factoryScope,
          challengeId: 'coordinator-test',
          openingKey: 'opening-1',
          handId: `hand-${playerCount}`,
          seatMap,
          position,
          playersAfterBlinds,
          committedFundingVersion: 'committed-1',
        }),
      };
    },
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
    verifyActionCheck: (proof, input) => proofChecks.get(proof) === input && fixtureOptions.verifyFunding?.(input) !== false
      ? { ok: true, value: true }
      : { ok: false, code: 'INVALID_FUNDING_STATE' },
  };
  const humanDecision = vi.fn();
  const terminalHandoff = vi.fn();
  const failure = vi.fn();
  const workerRequests = new Map<PlayerId, { readonly requestId: string; readonly payload: unknown }>();
  const workerChannels = new Map<PlayerId, EventTarget>();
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
    const channel = new EventTarget();
    workerChannels.set(playerId, channel);
    return {
      seatId: physicalSeatId,
      playerId,
      kind,
      endpoint: channel,
      postMessage: (payload: unknown) => {
        const request = payload as { readonly requestId: string };
        workerRequests.set(playerId, { requestId: request.requestId, payload });
      },
      addMessageListener: (listener: (event: MessageEvent<unknown>) => void) => {
        channel.addEventListener('message', listener as EventListener);
      },
      removeMessageListener: (listener: (event: MessageEvent<unknown>) => void) => {
        channel.removeEventListener('message', listener as EventListener);
      },
    };
  });
  const options: HandFlowCoordinatorOptions = {
    openingKey: 'opening-1',
    challengeId: 'coordinator-test',
    ruleRevision: 'D01-V1.0',
    randomSource: { nextInt: (maxExclusive) => maxExclusive - 1 },
    funding,
    smallBlind_u: 1,
    bigBlind_u: 2,
    seatMap,
    endpoints: fixtureOptions.transformEndpoints?.(endpoints) ?? endpoints,
    requestTerminal: terminalHandoff,
    onFailure: failure,
  };
  const coordinator = createHandFlowCoordinator(options);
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
    coordinator,
    grant,
    endpoints,
    humanDecision,
    terminalHandoff,
    failure,
    workerRequests,
    workerChannels,
    opened,
    requestHumanDecision,
    decideWithWorker,
    acknowledgePresentation,
  };
}
