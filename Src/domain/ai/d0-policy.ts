import { cardKey, isValidRank, isValidSuit } from '../cards/Card';
import type { RandomSource } from '../cards/RandomSource';
import { evaluateHand } from '../evaluator/HandEvaluator';
import { HandCategory } from '../evaluator/HandCategory';
import type {
  WorkerActionSelection, WorkerDecisionRequest, WorkerHandView, WorkerLegalOptions, WorkerPlayerProjection,
} from '../hand/HandWorkerBridge';
import { createPositionSnapshot } from '../positions/PositionSnapshot';
import { SeatMap } from '../seat-map/SeatMap';
import { calculatePotStructure, type PotStructureInput } from '../settlement/SettlementCalculator';
import { guardRawEvCandidates, sampleGuardedAction } from './ordinary-nlhe-decision';
import { D0_BOARD_CARD_COUNT, INVALID_D0_CARD_MODEL } from './d0-card-contract';

/** The Worker binds these fields from the verified, exact D0 roster/profile/ability before Ready. */
export interface D0SeatModel {
  readonly playerId: string;
  readonly seatId: string;
  readonly bigBlind_u: number;
  readonly profile: {
    readonly vector: readonly number[];
    readonly k: number;
    readonly base_cap: number;
    readonly event_cap: number;
    readonly cross_cap: number;
    readonly rules: readonly { readonly delta: number }[];
  };
  readonly ability: { readonly delta: number; readonly rho_bb: number; readonly temp: number };
}

function isAmount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Compute once, before any candidate contributes. D01 validates positions, chips, layers and refunds. */
export function publicScaleForActor(input: PotStructureInput, actorId: string, bigBlind_u: number): number {
  if (!isAmount(bigBlind_u) || bigBlind_u === 0 ||
      !input.players.some((player) => player.playerId === actorId && player.status === 'active')) {
    throw new RangeError('Invalid D0 big blind or pot actor.');
  }
  const { pots } = calculatePotStructure(input);
  const eligibleMatched_u = pots.reduce((total, pot) =>
    pot.eligiblePlayerIds.includes(actorId) ? total + pot.amount_u : total, 0);
  return Math.max(bigBlind_u, eligibleMatched_u);
}

function validatePlayers(seat: D0SeatModel, { requestId, hand, betting }: WorkerDecisionRequest) {
  const { positionSnapshot: p, participantIds } = hand;
  if (typeof requestId !== 'string' || !requestId.trim() || typeof hand.handId !== 'string' || !hand.handId.trim() ||
      !isAmount(hand.revision) || hand.viewerId !== seat.playerId || betting.currentActorId !== seat.playerId ||
      hand.street !== betting.street || !Object.hasOwn(D0_BOARD_CARD_COUNT, hand.street) ||
      p.participantCount !== 2 || p.assignments.length !== 2 || betting.players.length !== 2 ||
      participantIds.length !== 2 || new Set(participantIds).size !== 2 ||
      !betting.players.every((player) => participantIds.includes(player.playerId)) ||
      hand.revealedHoleCards.length !== 0 || hand.revealedPlayerIds.length !== 0) {
    throw new RangeError('Invalid or out-of-turn D0 hand view.');
  }
  const actor = betting.players.find((player) => player.playerId === seat.playerId);
  const opponent = betting.players.find((player) => player.playerId !== seat.playerId);
  if (!actor || actor.status !== 'active' || !opponent || opponent.playerId !== 'human' ||
      (opponent.status !== 'active' && opponent.status !== 'all-in')) {
    throw new RangeError('Invalid D0 actor, seat or opponent.');
  }
  // Reconstruct the public D03 positions from the bound two-seat roster, checking every wire field.
  const seatMap = SeatMap.create([{ kind: 'human', playerId: opponent.playerId },
    { kind: 'ai', playerId: seat.playerId, rosterSlot: 1 }]);
  const positionSnapshot = createPositionSnapshot(seatMap, p.buttonPlayerId);
  if (seatMap.assignmentForPlayer(actor.playerId).physicalSeatId !== seat.seatId ||
      p.seatMapVersion !== positionSnapshot.seatMapVersion || p.buttonSeatId !== positionSnapshot.buttonSeatId ||
      p.preflopFirstActor !== positionSnapshot.preflopFirstActor || p.postflopFirstActor !== positionSnapshot.postflopFirstActor ||
      p.clockwisePlayerIds.length !== 2 || !p.clockwisePlayerIds.every((id, i) => id === positionSnapshot.clockwisePlayerIds[i]) ||
      !p.assignments.every((a, i) => {
        const expected = positionSnapshot.assignments[i];
        return a.playerId === expected.playerId && a.physicalSeatId === expected.physicalSeatId &&
          a.displayLabel === expected.displayLabel && a.isButton === expected.isButton &&
          a.isSmallBlind === expected.isSmallBlind && a.isBigBlind === expected.isBigBlind &&
          a.positions.length === expected.positions.length && a.positions.every((v, idx) => v === expected.positions[idx]);
      })) {
    throw new RangeError('Inconsistent public D0 positions.');
  }
  const prior_u = actor.handContribution_u - actor.streetContribution_u;
  let total_u = 0;
  for (const player of betting.players) {
    if (!isAmount(player.remainingStack_u) || !isAmount(player.handContribution_u) ||
        !isAmount(player.streetContribution_u) || player.handContribution_u < player.streetContribution_u ||
        player.handContribution_u - player.streetContribution_u !== prior_u ||
        (player.status === 'all-in') !== (player.remainingStack_u === 0)) {
      throw new RangeError('Invalid D0 public contributions or stack.');
    }
    total_u += player.handContribution_u + player.remainingStack_u;
  }
  if (!isAmount(total_u) || (hand.street === 'preflop' && prior_u !== 0) ||
      betting.currentBetTo_u !== Math.max(actor.streetContribution_u, opponent.streetContribution_u)) {
    throw new RangeError('Inconsistent D0 street contributions.');
  }
  const publicScale_u = publicScaleForActor({ players: betting.players, positionSnapshot }, actor.playerId, seat.bigBlind_u);
  return { actor, opponent, publicScale_u };
}

type Selection = { readonly actionType: 'check' | 'call' | 'fold' } |
  { readonly actionType: 'raise' | 'bet'; readonly targetTo_u: number };

function legalCandidates(legal: WorkerLegalOptions, actor: WorkerPlayerProjection,
  opponent: WorkerPlayerProjection, currentBetTo_u: number, bigBlind_u: number): Selection[] {
  const gap = currentBetTo_u - actor.streetContribution_u;
  const maxTo = actor.streetContribution_u + actor.remainingStack_u;
  if (legal.currentBetTo_u !== currentBetTo_u || legal.remainingStack_u !== actor.remainingStack_u ||
      legal.playerContribution_u !== actor.streetContribution_u || legal.callGap_u !== gap ||
      legal.callPayment_u !== Math.min(gap, actor.remainingStack_u) || legal.maxTargetTo_u !== maxTo ||
      legal.foldAvailable !== true || legal.checkAvailable !== (gap === 0) ||
      legal.callAvailable !== (gap > 0) || typeof legal.hasRaiseRights !== 'boolean') {
    throw new RangeError('D0 legal envelope differs from public betting state.');
  }
  const opening = currentBetTo_u === 0;
  const minimum = opening ? legal.minimumFullBetTo_u : legal.minimumFullRaiseTo_u;
  if (opening ? minimum !== bigBlind_u || legal.minimumFullRaiseTo_u !== null :
    legal.minimumFullBetTo_u !== null || minimum === null || !isAmount(minimum) ||
    minimum - currentBetTo_u < bigBlind_u || minimum - currentBetTo_u > Math.max(bigBlind_u, currentBetTo_u)) {
    throw new RangeError('Invalid D0 minimum full target.');
  }
  const activeRange = opening ? legal.betTargetRange : legal.raiseTargetRange;
  const shortTo = opening ? legal.shortAllInBetTo_u : legal.shortAllInRaiseTo_u;
  const available = opening ? legal.betAvailable : legal.raiseAvailable;
  const canIncrease = opponent.status === 'active' && (opening || legal.hasRaiseRights) && maxTo > currentBetTo_u;
  const full = canIncrease && maxTo >= minimum!;
  if ((opening ? legal.raiseAvailable !== false || legal.raiseTargetRange !== null || legal.shortAllInRaiseTo_u !== null :
      legal.betAvailable !== false || legal.betTargetRange !== null || legal.shortAllInBetTo_u !== null) ||
      available !== canIncrease || (full ? activeRange?.minTo_u !== minimum || activeRange?.maxTo_u !== maxTo :
        activeRange !== null) || shortTo !== (canIncrease && !full ? maxTo : null) ||
      (opponent.status === 'all-in' && gap === 0)) {
    throw new RangeError('Inconsistent D0 action availability or target range.');
  }
  const actions: Selection[] = gap === 0 ? [{ actionType: 'check' }] : [{ actionType: 'fold' }, { actionType: 'call' }];
  const targetTo_u = activeRange?.minTo_u ?? shortTo;
  if (targetTo_u !== null) actions.push({ actionType: opening ? 'bet' : 'raise', targetTo_u });
  return actions;
}

// Approved R02 coarse_v1 heuristic buckets. No equity calibration or world sampling.
const postflopEquity = [0.25, 0.45, 0.64, 0.75, 0.84, 0.89, 0.94, 0.98, 0.99] as const;

function validateCards(cards: WorkerHandView['communityCards'], count: number, seen: Set<string>): void {
  if (!Array.isArray(cards) || cards.length !== count || Object.keys(cards).length !== count) {
    throw new RangeError(INVALID_D0_CARD_MODEL);
  }
  for (let index = 0; index < count; index++) {
    const card = cards[index];
    if (!Object.hasOwn(cards, index) || !card || typeof card !== 'object' || Array.isArray(card) ||
        Object.keys(card).length !== 3 || !Object.hasOwn(card, 'rank') || !Object.hasOwn(card, 'suit') ||
        !Object.hasOwn(card, 'id') || !isValidRank(card.rank) || !isValidSuit(card.suit) ||
        card.id !== cardKey(card) || seen.has(card.id)) {
      throw new RangeError(INVALID_D0_CARD_MODEL);
    }
    seen.add(card.id);
  }
}

function equityPrior({ street, ownHoleCards, communityCards }: WorkerHandView): number {
  const seen = new Set<string>();
  validateCards(ownHoleCards, 2, seen);
  validateCards(communityCards, D0_BOARD_CARD_COUNT[street], seen);
  const known = [...ownHoleCards, ...communityCards];
  if (street === 'preflop') {
    const [a, b] = ownHoleCards;
    const pair = a.rank === b.rank;
    const broadway = Math.min(a.rank, b.rank) >= 10;
    if (pair && broadway) return 0.70;
    if (pair || (broadway && a.suit === b.suit && Math.max(a.rank, b.rank) === 14)) return 0.60;
    return broadway ? 0.55 : 0.40;
  }
  if (street === 'river') {
    const board = evaluateHand(communityCards);
    if (board.category === HandCategory.StraightFlush && board.tiebreakVector[0] === 14) return 0.50;
  }
  return postflopEquity[evaluateHand(known).category];
}

function clip(value: number, cap: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(cap) || cap < 0) throw new RangeError('Invalid D0 preference.');
  return Math.max(-cap, Math.min(cap, value));
}

export function d0Offset(base: number, event: number, interaction: number, profile: D0SeatModel['profile']): number {
  return clip(clip(base, profile.base_cap) + clip(event, profile.event_cap) + clip(interaction, profile.cross_cap), 1);
}

export function analyzeD0Decision(seat: D0SeatModel, request: WorkerDecisionRequest) {
  const { actor, opponent, publicScale_u } = validatePlayers(seat, request);
  const { hand, betting, legal } = request;
  const actions = legalCandidates(legal, actor, opponent, betting.currentBetTo_u, seat.bigBlind_u);
  const equity = equityPrior(hand);
  const foldPrior = hand.positionSnapshot.buttonPlayerId === actor.playerId ? 0.25 : 0.20;
  const raw = actions.map((selection) => {
    const { actionType } = selection;
    const aggressive = 'targetTo_u' in selection;
    const payment_u = aggressive ? selection.targetTo_u - actor.streetContribution_u :
      actionType === 'call' ? legal.callPayment_u : 0;
    const ourTotal = actor.handContribution_u + payment_u;
    const theirTotal = opponent.handContribution_u;
    const matched_u = 2 * Math.min(ourTotal, theirTotal);
    const branchEv = (share: number, opponentPayment: number) => {
      const finalOpponent = theirTotal + opponentPayment;
      const pot = 2 * Math.min(ourTotal, finalOpponent);
      const refund = Math.max(0, ourTotal - finalOpponent);
      return share * pot + refund - payment_u;
    };
    let rawEv_u: number;
    if (aggressive) {
      const opponentCall = Math.min(opponent.remainingStack_u, selection.targetTo_u - opponent.streetContribution_u);
      rawEv_u = foldPrior * branchEv(1, 0) + (1 - foldPrior) * branchEv(equity, opponentCall);
    } else {
      rawEv_u = branchEv(actionType === 'fold' ? 0 : equity, 0);
    }
    return { action: { selection, payment_u, matched_u }, rawEv_u };
  });
  const guarded = guardRawEvCandidates(raw, { publicScale_u, bigBlind_u: seat.bigBlind_u,
    delta: seat.ability.delta, rho_bb: seat.ability.rho_bb });
  const preference = ({ selection, payment_u, matched_u }: typeof raw[number]['action']) => {
    const tag = selection.actionType;
    const active = tag === 'bet' || tag === 'raise';
    const z = payment_u / actor.remainingStack_u;
    // Ordered R03 coordinates: continuation, aggression, sizing, paid entry, free check, river aggression, exposure.
    const features = [Number(tag !== 'fold'), Number(active), active ? z : 0, Number(tag === 'call'),
      Number(tag === 'check'), Number(active && hand.street === 'river'), z];
    const profile = seat.profile;
    const base = profile.k * features.reduce((sum, value, i) => sum + value * profile.vector[i], 0);
    const cheap = tag === 'check' || (tag === 'call' && 4n * BigInt(payment_u) <= BigInt(matched_u));
    return d0Offset(base, cheap ? profile.rules[0].delta : 0, 0, profile);
  };
  return { kind: 'prior-only-heuristic' as const, publicScale_u, equity, foldPrior, raw, guarded, preference };
}

export function selectD0Action(seat: D0SeatModel, request: WorkerDecisionRequest, random: RandomSource): WorkerActionSelection {
  const decision = analyzeD0Decision(seat, request);
  return sampleGuardedAction(decision.guarded, ({ action }) => decision.preference(action),
    seat.ability.temp, random).selection;
}
