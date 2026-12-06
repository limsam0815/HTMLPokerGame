import {
  createHandFlowRuntimeHost, type HandFlowCoordinator, type HandFlowEndpointSpec, type HumanDecisionRequest,
} from '../domain/hand/HandFlowCoordinator';
import { createPositionSnapshot, selectInitialButton } from '../domain/positions';
import { WebCryptoRandomSource } from '../domain/random/WebCryptoRandomSource';
import { createPersistentChallengeFunding } from './challenge-funding';
import { createChallengeHandLifecycle } from './challenge-hand-lifecycle';
import { loadOfficialChallengeConfig, readOfficialChallengeSelection } from './official-challenge-config';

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
  let decision: HumanDecisionRequest | undefined;
  const endpoints: HandFlowEndpointSpec[] = seatMap.assignments.map(({ playerId, physicalSeatId, kind }) => {
    const identity = { playerId, seatId: physicalSeatId, endpoint: Object.freeze({}) };
    return kind === 'ai'
      ? Object.freeze({ ...identity, kind, availability: 'unavailable' })
      : Object.freeze({ ...identity, kind, postHumanDecision(request: HumanDecisionRequest) { decision = request; } });
  });
  const aiInitialStacks_u = Object.freeze(Object.fromEntries(
    config.roster.map(({ aiId }) => [aiId, economy.ai_initial_stack_u]),
  ));
  const rosterById = new Map(config.roster.map((entry) => [entry.aiId, entry]));
  const startingStacks = Object.freeze({ ...aiInitialStacks_u, [humanPlayerId]: economy.player_initial_stack_u });
  const handHost = createHandFlowRuntimeHost();
  let coordinator: HandFlowCoordinator | undefined;
  const funding = await createPersistentChallengeFunding({
    host: {
      createCoordinator(options: Parameters<typeof handHost.createCoordinator>[0]) {
        coordinator = handHost.createCoordinator(options);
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
    throw new ChallengeStartError('FUNDING_START_FAILED');
  });

  const { facade } = funding;
  let openingAccepted = false;
  try {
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
      return {
        identity, playerCount: config.playerCount, difficultyLevel: config.difficultyLevel, humanPlayerId,
        blindGrowth: economy.blind_growth, smallBlind_u: economy.SB_u, bigBlind_u: economy.BB_u,
        pointsPerUnit: economy.display_points_per_u,
        phase: lifecycle.phase, next, currentActorId,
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
        canFold: lifecycle.phase === 'WAITING' && currentActorId === humanPlayerId &&
          decision?.actions.foldAvailable === true,
      };
    };

    const challenge = Object.freeze({
      read,
      fold() {
        if (!decision || !read().canFold) return false;
        const result = facade.requestAction(decision.requestId, { actionType: 'fold' });
        if (result.ok) decision = undefined;
        return result.ok;
      },
    });
    const first = challenge.read();
    if (first.phase !== 'WAITING' || first.next !== 'AwaitAction' || first.ownHoleCards.length !== 2 ||
        first.currentActorId === null || first.currentActorId === undefined) {
      throw new Error('First hand is not awaiting action.');
    }
    return challenge;
  } catch (error) {
    try {
      await funding.close();
      coordinator?.revoke();
    } catch {
      throw new ChallengeStartError('FUNDING_CLEANUP_FAILED', false);
    }
    if (!openingAccepted && error instanceof ChallengeStartError) throw error;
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
