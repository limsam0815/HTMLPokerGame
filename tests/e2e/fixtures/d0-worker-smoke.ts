import { loadOfficialChallengeConfig } from '../../../Src/app/official-challenge-config';
import { createProductionAiEndpoints } from '../../../Src/app/production-ai-endpoints';
import { createBettingRound, legalEnvelopeFor, applyBettingAction } from '../../../Src/domain/betting';
import { Card } from '../../../Src/domain/cards';
import { createWorkerDecisionRequest, parseWorkerActionReply, type WorkerDecisionRequest } from '../../../Src/domain/hand/HandWorkerBridge';
import { createPositionSnapshot } from '../../../Src/domain/positions';

// Run in the browser module graph so the production loader, bridge and endpoint share their issuing realms.
export async function exerciseOfficialWorker() {
  const config = await loadOfficialChallengeConfig({ playerCount: 2, difficultyLevel: 0 });
  const ai = config.roster[0];
  const positionSnapshot = createPositionSnapshot(config.seatMap, ai.aiId);
  const handId = 'w1-smoke-h1';
  const state = createBettingRound({
    handId, street: 'preflop', bigBlind_u: config.economy.BB_u, currentBetTo_u: config.economy.BB_u,
    ruleRevision: config.ruleProfile.ruleRevision, positionSnapshot,
    players: [
      { playerId: ai.aiId, streetContribution_u: config.economy.SB_u,
        remainingStack_u: config.economy.ai_initial_stack_u - config.economy.SB_u },
      { playerId: config.humanPlayerId, streetContribution_u: config.economy.BB_u,
        remainingStack_u: config.economy.player_initial_stack_u - config.economy.BB_u },
    ],
  });
  const legal = legalEnvelopeFor(state, ai.aiId);
  if (!legal || !state.decisionToken) throw new Error('D01 did not issue a decision to the selected AI.');
  // Opening history is empty on both supported bridge revisions.
  const projectOpening: (id: string, hand: Parameters<typeof createWorkerDecisionRequest>[1],
    options: NonNullable<typeof legal>, round: typeof state, history: []) => WorkerDecisionRequest = createWorkerDecisionRequest;
  const request = projectOpening('w1-smoke-request', {
    handId, revision: 1, street: 'preflop', positionSnapshot, participantIds: positionSnapshot.clockwisePlayerIds,
    communityCards: [], revealedPlayerIds: [], revealedHoleCards: [], viewerId: ai.aiId,
    ownHoleCards: [new Card(12, 'spades'), new Card(11, 'hearts')],
  }, legal, state, []);

  const group = await createProductionAiEndpoints(config);
  try {
    const endpoint = group.endpoints.find((entry) => entry.playerId === ai.aiId);
    if (!endpoint || endpoint.kind !== 'ai') throw new Error('Missing official AI endpoint after initialization.');
    const data = await new Promise<unknown>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Worker did not return a decision.')), 12_000);
      const onMessage = (event: MessageEvent<unknown>) => {
        clearTimeout(timer);
        endpoint.removeMessageListener(onMessage);
        resolve(event.data);
      };
      endpoint.addMessageListener(onMessage);
      endpoint.addFailureListener?.((failure) => {
        clearTimeout(timer);
        endpoint.removeMessageListener(onMessage);
        reject(new Error(failure.code));
      });
      endpoint.postMessage(request);
    });
    const parsed = parseWorkerActionReply(request.requestId, data);
    if (!parsed.ok) throw new Error('Production Worker reply violates the strict B2 reply shape.');
    const { actionType, targetTo_u } = parsed.value.selection;
    // The test vector is BTN/SB facing a full BB with a full stack. All-in here is a Raise To.
    const result = applyBettingAction(state, {
      handId, actorId: ai.aiId, ruleRevision: state.ruleRevision, decisionToken: state.decisionToken,
      expectedStateRevision: state.revision, actionId: 'w1-smoke-rule-validation',
      actionType: actionType === 'all-in' ? 'raise' : actionType,
      targetTo_u: actionType === 'all-in' ? legal.maxTargetTo_u : targetTo_u,
    });
    return { ruleAccepted: result.ok, reply: parsed.value, requestId: request.requestId, profile: ai.profile.key,
      playerId: ai.aiId, seatId: ai.seatId };
  } finally {
    group.dispose();
  }
}
