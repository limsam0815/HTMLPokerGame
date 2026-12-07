import {
  createHandFlowRuntimeHost, type HandFlowCoordinator, type HandFlowEndpointSpec,
  type HumanDecisionRequest, type TableActionSelection,
} from '../domain/hand/HandFlowCoordinator';
import { isProjectedWorkerDecisionRequest } from '../domain/hand/HandWorkerBridge';
import { INVALID_D0_CARD_MODEL } from '../domain/ai/d0-card-contract';
import type { LedgerRoot } from '../domain/funding/FundingTypes';
import { createPositionSnapshot, selectInitialButton } from '../domain/positions';
import { WebCryptoRandomSource } from '../domain/random/WebCryptoRandomSource';
import { createPersistentChallengeFunding } from './challenge-funding';
import { createChallengeHandLifecycle } from './challenge-hand-lifecycle';
import { loadOfficialChallengeConfig, readOfficialChallengeSelection } from './official-challenge-config';
import { createProductionAiEndpoints } from './production-ai-endpoints';
import { matchesDecisionFunding } from './ai-decision-funding';

export class ChallengeStartError extends Error {
  constructor(readonly code: string, readonly retryable = true) {
    super(code);
  }
}

async function openChallenge(selection: ReturnType<typeof readOfficialChallengeSelection>) {
  const config = await loadOfficialChallengeConfig(selection).catch(() => {
    throw new ChallengeStartError('OFFICIAL_CONFIG_UNAVAILABLE');
  });
  const { economy, seatMap, humanPlayerId, ruleProfile, privateMatchSettings } = config;
  const { challengeId, targetHands, position } = (() => {
    try {
      const { target_min, target_max } = privateMatchSettings;
      return {
        challengeId: globalThis.crypto.randomUUID(),
        targetHands: target_min + new WebCryptoRandomSource().nextInt(target_max - target_min + 1),
        position: createPositionSnapshot(seatMap, selectInitialButton(seatMap, new WebCryptoRandomSource())),
      };
    } catch {
      throw new ChallengeStartError('CHALLENGE_RANDOM_UNAVAILABLE');
    }
  })();
  // Ready must precede opening the ledger or posting the first blinds.
  const workers = await createProductionAiEndpoints(config).catch(() => {
    throw new ChallengeStartError('AI_WORKER_START_FAILED');
  });
  let decision: HumanDecisionRequest | undefined;
  let coordinator: HandFlowCoordinator | undefined;
  let readFunding: (() => LedgerRoot) | undefined;
  let workerFailure: string | undefined;
  const failDecision = (code: string) => {
    if (workerFailure) return;
    workerFailure = code;
    coordinator?.lifecycle.revokeHand();
    workers.dispose();
  };
  const endpoints: HandFlowEndpointSpec[] = workers.endpoints.map((endpoint) => {
    endpoint.addFailureListener(({ code, diagnostic }) => failDecision(diagnostic ?? code));
    return {
      ...endpoint,
      postMessage(request: unknown) {
        try {
          if (!isProjectedWorkerDecisionRequest(request) || !readFunding ||
              !matchesDecisionFunding(request, readFunding(), challengeId)) throw new Error('AI_FUNDING_VIEW_MISMATCH');
        } catch (error) {
          failDecision('AI_FUNDING_VIEW_MISMATCH');
          throw error;
        }
        endpoint.postMessage(request);
      },
    };
  });
  const human = seatMap.assignments.find(({ playerId }) => playerId === humanPlayerId)!;
  endpoints.push({ kind: 'human', playerId: humanPlayerId, seatId: human.physicalSeatId,
    endpoint: Object.freeze({}), postHumanDecision(request) { decision = request; } });
  const aiInitialStacks_u = Object.freeze(Object.fromEntries(
    config.roster.map(({ aiId }) => [aiId, economy.ai_initial_stack_u]),
  ));
  const rosterById = new Map(config.roster.map((entry) => [entry.aiId, entry]));
  const startingStacks = Object.freeze({ ...aiInitialStacks_u, [humanPlayerId]: economy.player_initial_stack_u });
  const handHost = createHandFlowRuntimeHost();
  const funding = await createPersistentChallengeFunding({
    host: {
      createCoordinator(options: Parameters<typeof handHost.createCoordinator>[0]) {
        coordinator = handHost.createCoordinator({
          ...options,
          onFailure(failure) {
            if (failure.kind === 'endpoint' &&
                (failure.code === 'WORKER_POST_FAILED' || failure.code === 'PUBLIC_HISTORY_UNAVAILABLE' ||
                 failure.code === INVALID_D0_CARD_MODEL)) {
              failDecision(failure.code);
            }
            options.onFailure?.(failure);
          },
          requestTerminal(handoff) {
            try { options.requestTerminal?.(handoff); } finally { workers.retireAfterHand(); }
          },
        });
        return coordinator;
      },
    },
    createLifecycle: (host) => createChallengeHandLifecycle(host, { ruleSelection: ruleProfile }),
    challengeId, configurationId: JSON.stringify([config.playerCount, config.difficultyLevel]),
    configurationVersion: config.packageVersion, ruleRevision: ruleProfile.ruleRevision,
    seatMap, position, endpoints, startingStacks, aiInitialStacks_u, targetHands,
    openingKey: challengeId + '/opening/1', handId: challengeId + '/hand/1',
    randomSource: new WebCryptoRandomSource(),
  }).catch(() => {
    workers.dispose();
    throw new ChallengeStartError('FUNDING_START_FAILED');
  });

  readFunding = funding.readFunding;
  const { facade } = funding;
  let openingAccepted = false;
  try {
    if (workerFailure) throw new ChallengeStartError(workerFailure);
    const opened = facade.requestOpenHand();
    if (!opened.ok) {
      // Admission failure may follow a joint commit. The same start must stay closed in that case.
      throw new ChallengeStartError(opened.code, opened.code !== 'FUNDING_ADMISSION_FAILED');
    }
    openingAccepted = true;
    const { identity } = opened;
    const activeCoordinator = coordinator;
    if (!activeCoordinator) throw new Error('Missing hand coordinator.');

    const read = () => {
      const handStatus = activeCoordinator.getStatus();
      const lifecycle = facade.readStatus();
      const root = funding.readFunding();
      const escrow = root.escrows.find(({ handId, sessionKey }) =>
        handId === identity.handId && sessionKey === identity.sessionKey);
      if (!escrow || !lifecycle) throw new Error('Missing authoritative hand state.');
      const { hand, next, currentActorId } = handStatus;
      const { buttonPlayerId, assignments } = hand.positionSnapshot;
      const phase = workerFailure ? 'FROZEN' : lifecycle.phase;
      const humanDecision = phase === 'WAITING' && next === 'AwaitAction' && currentActorId === humanPlayerId
        ? decision : undefined;
      return {
        identity, playerCount: config.playerCount, difficultyLevel: config.difficultyLevel, humanPlayerId,
        blindGrowth: economy.blind_growth, smallBlind_u: economy.SB_u, bigBlind_u: economy.BB_u,
        pointsPerUnit: economy.display_points_per_u,
        phase, next, currentActorId, humanDecision, workerFailure,
        street: hand.street, communityCards: hand.communityCards,
        ownHoleCards: facade.readOwnHand()?.ownHoleCards ?? [],
        buttonPlayerId, held_u: escrow.held_u,
        seats: seatMap.definition.physicalSeats.map((seatId) => {
          const account = root.accounts.find(({ physicalSeatId }) => physicalSeatId === seatId);
          if (!account) return { seatId, player: undefined };
          const ai = rosterById.get(account.playerId);
          return { seatId, player: {
            id: account.playerId, initial_u: account.initial_u, available_u: account.available_u,
            paid_u: escrow.paidByPlayer_u.find(({ playerId }) => playerId === account.playerId)?.amount_u ?? 0,
            personality: ai?.profile.personality, intelligence: ai?.profile.intelligence,
            positions: assignments.find(({ playerId }) => playerId === account.playerId)?.positions ?? [],
          } };
        }),
        canFold: humanDecision?.actions.foldAvailable === true,
      };
    };

    function act(requestId: string, selection: TableActionSelection) {
      if (workerFailure) return { ok: false as const, code: workerFailure };
      const result = facade.requestAction(requestId, selection);
      // A successful action can synchronously dispatch a new human request on the next street.
      if (result.ok && decision?.requestId === requestId) decision = undefined;
      return result;
    }
    const challenge = Object.freeze({
      read,
      act,
      fold() {
        if (!decision || !read().canFold) return false;
        return act(decision.requestId, { actionType: 'fold' }).ok;
      },
      async close() {
        activeCoordinator.lifecycle.revokeHand();
        workers.dispose();
        try { await funding.close(); } finally { activeCoordinator.revoke(); }
      },
    });
    const first = challenge.read();
    if (first.workerFailure && first.workerFailure !== INVALID_D0_CARD_MODEL) {
      throw new ChallengeStartError(first.workerFailure, false);
    }
    if ((first.phase !== 'WAITING' && first.workerFailure !== INVALID_D0_CARD_MODEL) ||
        first.next !== 'AwaitAction' || first.ownHoleCards.length !== 2 ||
        first.currentActorId === null || first.currentActorId === undefined) {
      throw new Error('First hand is not awaiting action.');
    }
    return challenge;
  } catch (error) {
    workers.dispose();
    try {
      await funding.close();
      coordinator?.revoke();
    } catch {
      throw new ChallengeStartError('FUNDING_CLEANUP_FAILED', false);
    }
    if (error instanceof ChallengeStartError) throw error;
    throw new ChallengeStartError('FIRST_HAND_UNAVAILABLE', !openingAccepted);
  }
}

export type ProductionChallenge = Awaited<ReturnType<typeof openChallenge>>;

/** The application owns one start slot. Retry releases it only after a recoverable failure. */
export function createProductionChallengeStarter() {
  let current: { key: string; result: Promise<ProductionChallenge> } | undefined;
  return Object.freeze({
    start(input: unknown): Promise<ProductionChallenge> {
      let selection: ReturnType<typeof readOfficialChallengeSelection>;
      try {
        selection = readOfficialChallengeSelection(input);
      } catch {
        return Promise.reject(new ChallengeStartError('INVALID_CHALLENGE_SELECTION'));
      }
      const key = JSON.stringify(selection);
      if (current) {
        return current.key === key ? current.result
          : Promise.reject(new ChallengeStartError('CHALLENGE_START_CONFLICT'));
      }
      const attempt = openChallenge(selection).catch((error: unknown) => {
        if (error instanceof ChallengeStartError && error.retryable) current = undefined;
        throw error;
      });
      current = { key, result: attempt };
      return attempt;
    },
  });
}
