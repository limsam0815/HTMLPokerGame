import { cardKey, isValidRank, isValidSuit, type Card } from '../cards/Card';
import type { BettingStreet } from '../betting';
import type { PlayerId } from '../seat-map';
import {
  calculatePotStructure, calculateSettlement, SettlementError,
  type PotStructureResult, type SettlementAudit, type SettlementPayout, type SettlementRefund, type SettlementResult,
} from '../settlement';
import type { TerminalHandOff } from './HandFlowCoordinator';
import type { VersionStamp } from './HandSession';
import type { EventCursor } from './HandTypes';

export interface TerminalSettlementSource extends VersionStamp {
  readonly challengeId: string;
  readonly seatMapVersion: string;
  readonly handoffId: string;
  readonly cursor: EventCursor;
}

export interface FinancialSettlementPot {
  readonly potIndex: number;
  readonly amount_u: number;
  readonly eligiblePlayerIds: readonly PlayerId[];
  readonly winnerIds: readonly PlayerId[];
  readonly payouts: readonly SettlementPayout[];
}

export interface FinancialSettlementPlan {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly source: TerminalSettlementSource;
  readonly contributions: readonly { readonly playerId: PlayerId; readonly handContribution_u: number }[];
  readonly pots: readonly FinancialSettlementPot[];
  readonly refunds: readonly SettlementRefund[];
  readonly totals: Readonly<Pick<SettlementResult,
    'totalContributions_u' | 'totalRefunds_u' | 'totalPots_u' | 'totalPayouts_u'>>;
  readonly audit: SettlementAudit;
}

export type TerminalSettlementErrorCode = 'TERMINAL_SOURCE_CONFLICT' | 'TERMINAL_RULE_MISMATCH' |
  'TERMINAL_INVALID_CARD' | 'TERMINAL_INVALID_ELIGIBILITY' | 'TERMINAL_CONSERVATION_FAILED';

export type TerminalSettlementResult =
  | { readonly ok: true; readonly plan: FinancialSettlementPlan }
  | { readonly ok: false; readonly code: TerminalSettlementErrorCode };

const boardSize: Record<BettingStreet, number> = { preflop: 0, flop: 3, turn: 4, river: 5 };

function reject(code: TerminalSettlementErrorCode): TerminalSettlementResult {
  return Object.freeze({ ok: false, code });
}

function sameIds(left: readonly PlayerId[], right: readonly PlayerId[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function validAmount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validSource(challengeId: string, { version, hand, cursor, handoffId }: TerminalHandOff): boolean {
  return challengeId.trim() !== '' && version.sessionKey.trim() !== '' && version.handId.trim() !== '' &&
    hand.positionSnapshot.seatMapVersion.trim() !== '' && hand.handId === version.handId &&
    version.handRevision === hand.revision && validAmount(version.handRevision) && validAmount(version.bettingRevision) &&
    cursor.sessionKey === version.sessionKey && Number.isSafeInteger(cursor.seq) && cursor.seq > 0 &&
    handoffId === `${version.sessionKey}:terminal:${cursor.seq}`;
}

function validRoute(handoff: TerminalHandOff): boolean {
  const { betting, hand } = handoff;
  if (betting.roundStatus !== 'complete' || betting.currentActorId !== null) return false;
  const survivors = betting.players.filter(({ status }) => status !== 'folded');
  if (handoff.kind === 'UncontestedWin') {
    return betting.endReason === 'won-by-fold' && hand.street === betting.street &&
      survivors.length === 1 && survivors[0].playerId === handoff.winnerId;
  }
  if (handoff.kind !== 'ShowdownReady' || hand.street !== 'river' || survivors.length < 2) return false;
  const active = survivors.filter(({ status }) => status === 'active');
  if (active.some(({ streetContribution_u }) => streetContribution_u !== betting.currentBetTo_u)) return false;
  return (betting.endReason === 'actions-complete' && betting.street === 'river' && active.length >= 2) ||
    (betting.endReason === 'no-further-betting-possible' && active.length <= 1 &&
      Object.hasOwn(boardSize, betting.street));
}

function samePotStructure(expected: PotStructureResult, actual: PotStructureResult): boolean {
  return expected.totalContributions_u === actual.totalContributions_u &&
    expected.totalRefunds_u === actual.totalRefunds_u && expected.totalPots_u === actual.totalPots_u &&
    expected.refunds.length === actual.refunds.length && expected.pots.length === actual.pots.length &&
    expected.refunds.every((refund, index) => {
      const other = actual.refunds[index];
      return refund.playerId === other.playerId && refund.amount_u === other.amount_u &&
        refund.fromThreshold_u === other.fromThreshold_u && refund.throughThreshold_u === other.throughThreshold_u;
    }) && expected.pots.every((pot, index) => {
      const other = actual.pots[index];
      return pot.potType === other.potType && pot.potIndex === other.potIndex && pot.amount_u === other.amount_u &&
        pot.fromThreshold_u === other.fromThreshold_u && pot.throughThreshold_u === other.throughThreshold_u &&
        pot.layerWidth_u === other.layerWidth_u && sameIds(pot.contributorIds, other.contributorIds) &&
        sameIds(pot.eligiblePlayerIds, other.eligiblePlayerIds);
    });
}

function validCards(cards: readonly Card[]): boolean {
  return cards.every((card) => card && isValidRank(card.rank) && isValidSuit(card.suit) && card.id === cardKey(card)) &&
    new Set(cards.map(cardKey)).size === cards.length;
}

function validPayouts(settlement: SettlementResult): boolean {
  const { totalContributions_u, totalRefunds_u, totalPots_u, totalPayouts_u, pots, audit } = settlement;
  return totalContributions_u === totalRefunds_u + totalPots_u && totalPots_u === totalPayouts_u &&
    audit.contributionConserved && audit.payoutConserved && audit.everyPotConserved && audit.noSingleContributorPot &&
    pots.every(({ amount_u, winnerIds, eligiblePlayerIds, payouts }) =>
      winnerIds.length > 0 && new Set(winnerIds).size === winnerIds.length &&
      winnerIds.every((id) => eligiblePlayerIds.includes(id)) && sameIds(payouts.map(({ playerId }) => playerId), winnerIds) &&
      payouts.every(({ amount_u: payout }) => validAmount(payout)) &&
      payouts.reduce((total, payout) => total + payout.amount_u, 0) === amount_u);
}

function settlementErrorCode(error: SettlementError): TerminalSettlementErrorCode {
  switch (error.code) {
    case 'INVALID_HAND':
    case 'MISSING_HAND': return 'TERMINAL_INVALID_CARD';
    case 'INVALID_AMOUNT': return 'TERMINAL_CONSERVATION_FAILED';
    default: return 'TERMINAL_INVALID_ELIGIBILITY';
  }
}

/** Builds a financial projection. The application owns authorization and the B2 source binding. */
export function buildTerminalSettlement(challengeId: string, handoff: TerminalHandOff): TerminalSettlementResult {
  const { hand, betting, version, cursor, handoffId } = handoff;
  if (!validSource(challengeId, handoff)) return reject('TERMINAL_SOURCE_CONFLICT');
  if (!validAmount(betting.currentBetTo_u) || betting.players.some(({ streetContribution_u, handContribution_u }) =>
    !validAmount(streetContribution_u) || !validAmount(handContribution_u) || streetContribution_u > handContribution_u)) {
    return reject('TERMINAL_CONSERVATION_FAILED');
  }
  if (version.ruleRevision.trim() === '' || !validRoute(handoff)) return reject('TERMINAL_RULE_MISMATCH');
  const { positionSnapshot, participantIds, communityCards, revealedPlayerIds, revealedHoleCards } = hand;
  const orderedIds = positionSnapshot.clockwisePlayerIds;
  if (!sameIds(participantIds, orderedIds) || orderedIds.length < 2 || orderedIds.length > 9) {
    return reject('TERMINAL_INVALID_ELIGIBILITY');
  }

  const players = betting.players.map(({ playerId, status, handContribution_u }) => ({
    playerId, status, handContribution_u,
  }));
  try {
    const structure = calculatePotStructure({ positionSnapshot, players });
    if (structure.totalContributions_u === 0 || structure.totalPots_u === 0) {
      return reject('TERMINAL_CONSERVATION_FAILED');
    }
    if (!samePotStructure(structure, handoff.potStructure)) {
      return reject('TERMINAL_SOURCE_CONFLICT');
    }

    const eligible = new Set(structure.pots.flatMap(({ eligiblePlayerIds }) => eligiblePlayerIds));
    const showdownIds = handoff.kind === 'ShowdownReady' ? orderedIds.filter((id) => eligible.has(id)) : [];
    if ((handoff.kind === 'ShowdownReady' && showdownIds.length < 2) ||
        !sameIds(revealedPlayerIds, showdownIds) || !sameIds(revealedHoleCards.map(({ playerId }) => playerId), showdownIds)) {
      return reject('TERMINAL_INVALID_ELIGIBILITY');
    }
    if (communityCards.length !== boardSize[hand.street] || revealedHoleCards.some(({ cards }) => cards.length !== 2) ||
        !validCards([...communityCards, ...revealedHoleCards.flatMap(({ cards }) => cards)])) {
      return reject('TERMINAL_INVALID_CARD');
    }

    const sevenCards = new Map(revealedHoleCards.map(({ playerId, cards }) => [playerId, [...communityCards, ...cards]]));
    const result = calculateSettlement({
      positionSnapshot,
      players: players.map((player) => ({ ...player, hand: sevenCards.get(player.playerId) })),
    });
    if (!samePotStructure(structure, result) || !validPayouts(result)) return reject('TERMINAL_CONSERVATION_FAILED');

    const source: TerminalSettlementSource = Object.freeze({
      challengeId, sessionKey: version.sessionKey, handId: version.handId, handRevision: version.handRevision,
      bettingRevision: version.bettingRevision, ruleRevision: version.ruleRevision,
      seatMapVersion: positionSnapshot.seatMapVersion, handoffId,
      cursor: Object.freeze({ sessionKey: cursor.sessionKey, seq: cursor.seq }),
    });
    const planId = JSON.stringify([
      1, challengeId, version.sessionKey, version.handId, version.handRevision, version.bettingRevision,
      version.ruleRevision, positionSnapshot.seatMapVersion, handoffId, cursor.seq,
      handoff.kind, betting.street, betting.endReason,
    ]);
    const { totalContributions_u, totalRefunds_u, totalPots_u, totalPayouts_u } = result;
    const byPlayer = new Map(players.map(({ playerId, handContribution_u }) => [playerId, handContribution_u]));
    const plan: FinancialSettlementPlan = Object.freeze({
      schemaVersion: 1, planId, source,
      contributions: Object.freeze(orderedIds.map((playerId) =>
        Object.freeze({ playerId, handContribution_u: byPlayer.get(playerId)! }))),
      pots: Object.freeze(result.pots.map(({ potIndex, amount_u, eligiblePlayerIds, winnerIds, payouts }) => Object.freeze({
        potIndex, amount_u, eligiblePlayerIds: Object.freeze([...eligiblePlayerIds]), winnerIds: Object.freeze([...winnerIds]),
        payouts: Object.freeze(payouts.map((payout) => Object.freeze({ playerId: payout.playerId, amount_u: payout.amount_u }))),
      }))),
      refunds: Object.freeze(result.refunds.map(({ playerId, amount_u, fromThreshold_u, throughThreshold_u }) =>
        Object.freeze({ playerId, amount_u, fromThreshold_u, throughThreshold_u }))),
      totals: Object.freeze({ totalContributions_u, totalRefunds_u, totalPots_u, totalPayouts_u }),
      audit: Object.freeze({
        contributionConserved: result.audit.contributionConserved, payoutConserved: result.audit.payoutConserved,
        everyPotConserved: result.audit.everyPotConserved, noSingleContributorPot: result.audit.noSingleContributorPot,
      }),
    });
    return Object.freeze({ ok: true, plan });
  } catch (error) {
    if (error instanceof SettlementError) return reject(settlementErrorCode(error));
    throw error;
  }
}
