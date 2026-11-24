import type { PlayerId } from '../seat-map/SeatAssignment';
import { playerStateFor } from './BettingRound';
import { hasRaiseRights } from './RaiseRights';
import type { BettingState, LegalEnvelope, LegalTargetRange } from './BettingTypes';

function safeSum(left: number, right: number): number | null {
  const sum = left + right;
  return Number.isSafeInteger(sum) ? sum : null;
}

function range(minTo_u: number, maxTo_u: number): LegalTargetRange | null {
  return minTo_u <= maxTo_u ? Object.freeze({ minTo_u, maxTo_u }) : null;
}

export function legalEnvelopeFor(state: BettingState, actorId?: PlayerId): LegalEnvelope | undefined {
  const currentActorId = state.currentActorId;
  if (state.roundStatus !== 'open' || currentActorId === null || (actorId !== undefined && actorId !== currentActorId)) {
    return undefined;
  }

  const player = playerStateFor(state, currentActorId);
  if (player.status !== 'active') return undefined;
  const P = player.streetContribution_u;
  const H = state.currentBetTo_u;
  const S = player.remainingStack_u;
  const C = Math.max(0, H - P);
  const Tmax = safeSum(P, S);
  if (Tmax === null) return undefined;

  const hasResponders = state.players.some((candidate) =>
    candidate.playerId !== currentActorId && candidate.status === 'active');
  const minimumFullBetTo_u = H === 0 ? state.bigBlind_u : null;
  const fullBetRange = H === 0 && hasResponders
    ? range(state.bigBlind_u, Tmax)
    : null;
  const shortAllInBetTo_u = H === 0 && hasResponders && Tmax > 0 && Tmax < state.bigBlind_u
    ? Tmax
    : null;
  const minimumFullRaiseCandidate = H > 0
    ? safeSum(H, state.lastFullRaiseIncrement_u)
    : null;
  const minimumFullRaiseTo_u = minimumFullRaiseCandidate !== null && minimumFullRaiseCandidate <= Number.MAX_SAFE_INTEGER
    ? minimumFullRaiseCandidate
    : null;
  const canRaise = hasRaiseRights(player, H, state.lastFullRaiseIncrement_u);
  const fullRaiseRange = H > 0 && canRaise && hasResponders && minimumFullRaiseTo_u !== null
    ? range(minimumFullRaiseTo_u, Tmax)
    : null;
  const shortAllInRaiseTo_u = H > 0 && canRaise && hasResponders &&
    Tmax > H && Tmax - H < state.lastFullRaiseIncrement_u
    ? Tmax
    : null;
  const betTargetRange = fullBetRange;
  const raiseTargetRange = fullRaiseRange;

  return Object.freeze({
    actorId: currentActorId,
    street: state.street,
    ruleRevision: state.ruleRevision,
    stateRevision: state.revision,
    decisionToken: state.decisionToken as string,
    playerContribution_u: P,
    currentBetTo_u: H,
    remainingStack_u: S,
    callGap_u: C,
    maxTargetTo_u: Tmax,
    effectiveCallTarget_u: H,
    minimumFullBetTo_u,
    minimumFullRaiseTo_u,
    hasRaiseRights: canRaise,
    foldAvailable: true,
    checkAvailable: C === 0,
    callAvailable: C > 0,
    betAvailable: betTargetRange !== null || shortAllInBetTo_u !== null,
    raiseAvailable: raiseTargetRange !== null || shortAllInRaiseTo_u !== null,
    callPayment_u: Math.min(S, C),
    betTargetRange,
    raiseTargetRange,
    shortAllInBetTo_u,
    shortAllInRaiseTo_u,
    bettingRoundComplete: false,
  });
}
