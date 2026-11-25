import type { CardFace } from '../cards/Card';
import { compareHandRanks, evaluateHand, type HandRank } from '../evaluator';
import type { BettingPlayerState } from '../betting/BettingTypes';
import type { PositionSnapshot } from '../positions';
import type { PlayerId } from '../seat-map/SeatAssignment';

export type SettlementPlayerStatus = BettingPlayerState['status'];

export type PotStructurePlayerInput = Pick<BettingPlayerState, 'playerId' | 'handContribution_u' | 'status'>;

export interface PotStructureInput {
  readonly players: readonly PotStructurePlayerInput[];
  readonly positionSnapshot: PositionSnapshot;
}

export interface SettlementPlayerInput extends PotStructurePlayerInput {
  /** Required only when this player must be compared against another eligible player. */
  readonly hand?: readonly CardFace[];
}

export interface SettlementInput extends PotStructureInput {
  readonly players: readonly SettlementPlayerInput[];
}

export interface SettlementRefund {
  readonly playerId: PlayerId;
  readonly amount_u: number;
  readonly fromThreshold_u: number;
  readonly throughThreshold_u: number;
}

export interface SettlementPayout {
  readonly playerId: PlayerId;
  readonly amount_u: number;
}

export interface PotStructurePot {
  readonly potType: 'main' | 'side';
  /** Zero-based ID within this hand's calculated structure, ordered by contribution threshold. */
  readonly potIndex: number;
  readonly fromThreshold_u: number;
  readonly throughThreshold_u: number;
  readonly layerWidth_u: number;
  readonly amount_u: number;
  readonly contributorIds: readonly PlayerId[];
  readonly eligiblePlayerIds: readonly PlayerId[];
}

export interface PotStructureResult {
  readonly totalContributions_u: number;
  readonly totalRefunds_u: number;
  readonly totalPots_u: number;
  readonly refunds: readonly SettlementRefund[];
  readonly pots: readonly PotStructurePot[];
}

export interface SettlementPot extends PotStructurePot {
  readonly winnerIds: readonly PlayerId[];
  readonly winnerReason: 'sole-eligible' | 'hand-comparison';
  readonly payouts: readonly SettlementPayout[];
}

export interface SettlementPlayerTotal {
  readonly playerId: PlayerId;
  readonly refund_u: number;
  readonly payout_u: number;
}

export interface SettlementAudit {
  readonly contributionConserved: boolean;
  readonly payoutConserved: boolean;
  readonly everyPotConserved: boolean;
  readonly noSingleContributorPot: boolean;
}

export interface SettlementResult {
  readonly totalContributions_u: number;
  readonly totalRefunds_u: number;
  readonly totalPots_u: number;
  readonly totalPayouts_u: number;
  readonly refunds: readonly SettlementRefund[];
  readonly pots: readonly SettlementPot[];
  readonly playerTotals: readonly SettlementPlayerTotal[];
  readonly audit: SettlementAudit;
}

export type SettlementErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_AMOUNT'
  | 'DUPLICATE_PLAYER'
  | 'POSITION_MISMATCH'
  | 'NO_ELIGIBLE_PLAYER'
  | 'MISSING_HAND'
  | 'INVALID_HAND';

export class SettlementError extends Error {
  public readonly code: SettlementErrorCode;

  public constructor(code: SettlementErrorCode, message: string) {
    super(message);
    this.name = 'SettlementError';
    this.code = code;
  }
}

function freezeArray<T>(items: readonly T[]): readonly T[] {
  return Object.freeze([...items]);
}

function freezeObject<T extends object>(value: T): Readonly<T> {
  return Object.freeze(value);
}

function assertSafeAmount(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SettlementError('INVALID_AMOUNT', `${label} must be a non-negative safe integer u amount.`);
  }
}

function addAmounts(left: number, right: number, label: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result)) {
    throw new SettlementError('INVALID_AMOUNT', `${label} exceeds the safe integer range.`);
  }
  return result;
}

function multiplyAmounts(left: number, right: number, label: string): number {
  const result = left * right;
  if (!Number.isSafeInteger(result)) {
    throw new SettlementError('INVALID_AMOUNT', `${label} exceeds the safe integer range.`);
  }
  return result;
}

function assertUniqueIds(ids: readonly PlayerId[], label: string): void {
  if (new Set(ids).size !== ids.length) {
    throw new SettlementError('DUPLICATE_PLAYER', `${label} contains duplicate player IDs.`);
  }
  if (ids.some((id) => typeof id !== 'string' || id.trim() === '')) {
    throw new SettlementError('INVALID_INPUT', `${label} contains an invalid player ID.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePositionSnapshot(
  snapshot: PositionSnapshot,
  expectedPlayerIds?: readonly PlayerId[],
): readonly PlayerId[] {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.clockwisePlayerIds) || !Array.isArray(snapshot.assignments)) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot is incomplete.');
  }
  const ring = snapshot.clockwisePlayerIds;
  assertUniqueIds(ring, 'Position snapshot');
  if (typeof snapshot.buttonPlayerId !== 'string' || ring[0] !== snapshot.buttonPlayerId) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot ring must begin at the BTN.');
  }
  if (snapshot.participantCount !== ring.length || snapshot.assignments.length !== ring.length) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot assignments are incomplete.');
  }

  const assignmentIds: PlayerId[] = [];
  const physicalSeatIds: string[] = [];
  const buttonAssignments: Record<string, unknown>[] = [];
  for (const assignment of snapshot.assignments) {
    if (!isRecord(assignment) || typeof assignment.playerId !== 'string' || typeof assignment.physicalSeatId !== 'string') {
      throw new SettlementError('POSITION_MISMATCH', 'Position snapshot contains an invalid seat assignment.');
    }
    assignmentIds.push(assignment.playerId);
    physicalSeatIds.push(assignment.physicalSeatId);
    if (assignment.isButton === true) buttonAssignments.push(assignment);
  }
  assertUniqueIds(assignmentIds, 'Position assignments');
  if (new Set(physicalSeatIds).size !== physicalSeatIds.length) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot contains duplicate physical seats.');
  }
  if (assignmentIds.some((id) => !ring.includes(id)) || ring.some((id) => !assignmentIds.includes(id))) {
    throw new SettlementError('POSITION_MISMATCH', 'Position assignments do not match the participant ring.');
  }
  if (assignmentIds.some((playerId, index) => playerId !== ring[index])) {
    throw new SettlementError('POSITION_MISMATCH', 'Position assignments must follow the clockwise participant ring.');
  }
  if (
    expectedPlayerIds &&
    (ring.length !== expectedPlayerIds.length || ring.some((id) => !expectedPlayerIds.includes(id)))
  ) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot players must exactly match settlement players.');
  }
  const buttonAssignment = buttonAssignments[0];
  if (
    buttonAssignments.length !== 1 ||
    buttonAssignment?.playerId !== snapshot.buttonPlayerId ||
    buttonAssignment.physicalSeatId !== snapshot.buttonSeatId
  ) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot BTN seat mapping is inconsistent.');
  }
  return ring;
}

function validateInput<Player extends PotStructurePlayerInput>(
  input: PotStructureInput & { readonly players: readonly Player[] },
): readonly Player[] {
  if (!isRecord(input) || !Array.isArray(input.players)) {
    throw new SettlementError('INVALID_INPUT', 'Settlement input must contain a players array.');
  }
  if (input.players.length < 2) {
    throw new SettlementError('INVALID_INPUT', 'Settlement requires at least two players.');
  }

  if (input.players.some((player) => !isRecord(player))) {
    throw new SettlementError('INVALID_INPUT', 'Settlement players must be objects.');
  }
  const players = input.players as readonly Player[];
  const playerIds = players.map((player) => player.playerId);
  assertUniqueIds(playerIds, 'Settlement players');
  validatePositionSnapshot(input.positionSnapshot, playerIds);

  for (const player of players) {
    assertSafeAmount(player.handContribution_u, `${player.playerId} handContribution_u`);
    if (player.status !== 'active' && player.status !== 'folded' && player.status !== 'all-in') {
      throw new SettlementError('INVALID_INPUT', `${player.playerId} has an invalid settlement status.`);
    }
  }
  const playersById = new Map(players.map((player) => [player.playerId, player] as const));
  return input.positionSnapshot.clockwisePlayerIds.map((playerId) => {
    const player = playersById.get(playerId);
    if (!player) throw new SettlementError('POSITION_MISMATCH', `Position participant ${playerId} is unknown.`);
    return player;
  });
}

function compareEligibleHands(
  eligibleIds: readonly PlayerId[],
  playersById: ReadonlyMap<PlayerId, SettlementPlayerInput>,
): readonly PlayerId[] {
  const ranked = eligibleIds.map((playerId) => {
    const player = playersById.get(playerId);
    if (!player?.hand) {
      throw new SettlementError('MISSING_HAND', `Missing hand cards for multi-player comparison: ${playerId}.`);
    }
    try {
      return { playerId, rank: evaluateHand(player.hand) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SettlementError('INVALID_HAND', `Invalid hand cards for ${playerId}: ${detail}`);
    }
  });
  const bestRank = ranked.reduce<HandRank | undefined>(
    (best, current) => (best === undefined || compareHandRanks(current.rank, best) > 0 ? current.rank : best),
    undefined,
  );
  if (!bestRank) throw new SettlementError('NO_ELIGIBLE_PLAYER', 'No hand rank was available for the pool.');
  return freezeArray(ranked.filter((entry) => compareHandRanks(entry.rank, bestRank) === 0).map((entry) => entry.playerId));
}

export function allocatePotPayouts(
  amount_u: number,
  winnerIds: readonly PlayerId[],
  positionSnapshot: PositionSnapshot,
): readonly SettlementPayout[] {
  assertSafeAmount(amount_u, 'Pool amount');
  if (!Array.isArray(winnerIds)) {
    throw new SettlementError('INVALID_INPUT', 'Pool winners must be an array.');
  }
  if (winnerIds.length === 0) throw new SettlementError('NO_ELIGIBLE_PLAYER', 'A pool must have at least one winner.');
  assertUniqueIds(winnerIds, 'Pool winners');
  const ring = validatePositionSnapshot(positionSnapshot);
  if (winnerIds.some((playerId) => !ring.includes(playerId))) {
    throw new SettlementError('POSITION_MISMATCH', 'Pool winners do not match the BTN participant ring.');
  }
  const base = Math.floor(amount_u / winnerIds.length);
  const remainder = amount_u % winnerIds.length;
  const payouts = new Map(winnerIds.map((playerId) => [playerId, base] as const));
  const clockwiseAfterButton = [...ring.slice(1), positionSnapshot.buttonPlayerId];
  let extras = 0;
  for (const playerId of clockwiseAfterButton) {
    if (extras >= remainder) break;
    if (payouts.has(playerId)) {
      payouts.set(playerId, addAmounts(payouts.get(playerId) ?? 0, 1, 'Odd-chip payout'));
      extras += 1;
    }
  }
  if (extras !== remainder) {
    throw new SettlementError('POSITION_MISMATCH', 'Position snapshot cannot allocate every odd chip.');
  }
  return freezeArray(winnerIds.map((playerId) => freezeObject({ playerId, amount_u: payouts.get(playerId) ?? 0 })));
}

function validatePot(pot: SettlementPot): void {
  const payoutTotal = pot.payouts.reduce((total, payout) => addAmounts(total, payout.amount_u, 'Pot payout total'), 0);
  if (payoutTotal !== pot.amount_u) {
    throw new SettlementError('INVALID_INPUT', `Pot ${pot.potIndex} payout total does not equal its amount.`);
  }
  if (pot.contributorIds.length < 2) {
    throw new SettlementError('INVALID_INPUT', `Pot ${pot.potIndex} has a single contributor.`);
  }
  if (pot.winnerIds.some((playerId) => !pot.eligiblePlayerIds.includes(playerId))) {
    throw new SettlementError('INVALID_INPUT', `Pot ${pot.potIndex} has an ineligible winner.`);
  }
}

function buildPotStructure(
  players: readonly PotStructurePlayerInput[],
  onPot?: (pot: PotStructurePot) => void,
): PotStructureResult {
  const totalContributions_u = players.reduce(
    (total, player) => addAmounts(total, player.handContribution_u, 'Total contributions'),
    0,
  );
  const thresholds = [...new Set(players.map((player) => player.handContribution_u).filter((amount) => amount > 0))].sort(
    (left, right) => left - right,
  );
  const refundAmounts = new Map<PlayerId, {
    amount_u: number;
    fromThreshold_u: number;
    throughThreshold_u: number;
  }>();
  const pots: PotStructurePot[] = [];
  let previousThreshold_u = 0;

  for (const throughThreshold_u of thresholds) {
    const layerWidth_u = throughThreshold_u - previousThreshold_u;
    const contributors = players.filter((player) => player.handContribution_u >= throughThreshold_u);
    const contributorIds = freezeArray(contributors.map((player) => player.playerId));
    const layerAmount_u = multiplyAmounts(layerWidth_u, contributorIds.length, 'Contribution layer');
    if (contributorIds.length === 1) {
      const refundPlayerId = contributorIds[0];
      const existing = refundAmounts.get(refundPlayerId);
      if (existing) {
        existing.amount_u = addAmounts(existing.amount_u, layerAmount_u, 'Unmatched refund');
        existing.throughThreshold_u = throughThreshold_u;
      } else {
        refundAmounts.set(refundPlayerId, {
          amount_u: layerAmount_u,
          fromThreshold_u: previousThreshold_u,
          throughThreshold_u,
        });
      }
    } else {
      const eligiblePlayerIds = freezeArray(
        contributors.filter((player) => player.status !== 'folded').map((player) => player.playerId),
      );
      if (eligiblePlayerIds.length === 0) {
        throw new SettlementError('NO_ELIGIBLE_PLAYER', `No eligible player exists for threshold ${throughThreshold_u}.`);
      }
      const potIndex = pots.length;
      const pot = freezeObject({
        potType: potIndex === 0 ? 'main' : 'side',
        potIndex,
        fromThreshold_u: previousThreshold_u,
        throughThreshold_u,
        layerWidth_u,
        amount_u: layerAmount_u,
        contributorIds,
        eligiblePlayerIds,
      } satisfies PotStructurePot);
      pots.push(pot);
      onPot?.(pot);
    }
    previousThreshold_u = throughThreshold_u;
  }

  const frozenRefunds = freezeArray([...refundAmounts].map(([playerId, refund]) =>
    freezeObject({ playerId, ...refund } satisfies SettlementRefund),
  ));
  const totalRefunds_u = frozenRefunds.reduce((total, refund) => addAmounts(total, refund.amount_u, 'Total refunds'), 0);
  const totalPots_u = pots.reduce((total, pot) => addAmounts(total, pot.amount_u, 'Total pots'), 0);
  if (addAmounts(totalRefunds_u, totalPots_u, 'Contribution conservation') !== totalContributions_u) {
    throw new SettlementError('INVALID_INPUT', 'Contribution conservation failed.');
  }
  return freezeObject({
    totalContributions_u,
    totalRefunds_u,
    totalPots_u,
    refunds: frozenRefunds,
    pots: freezeArray(pots),
  });
}

/** Computes a read-only structure from the whole hand's contributions, without evaluating cards. */
export function calculatePotStructure(input: PotStructureInput): PotStructureResult {
  return buildPotStructure(validateInput(input));
}

export function calculateSettlement(input: SettlementInput): SettlementResult {
  const players = validateInput(input);
  const playersById = new Map(players.map((player) => [player.playerId, player] as const));
  const pots: SettlementPot[] = [];
  // Settle each layer as it is built to preserve the order of settlement errors.
  const { totalContributions_u, totalRefunds_u, totalPots_u, refunds } = buildPotStructure(players, (pot) => {
    const eligiblePlayerIds = pot.eligiblePlayerIds;
    const winnerIds =
      eligiblePlayerIds.length === 1 ? eligiblePlayerIds : compareEligibleHands(eligiblePlayerIds, playersById);
    const settledPot = freezeObject({
      ...pot,
      winnerIds,
      winnerReason: eligiblePlayerIds.length === 1 ? 'sole-eligible' : 'hand-comparison',
      payouts: allocatePotPayouts(pot.amount_u, winnerIds, input.positionSnapshot),
    } satisfies SettlementPot);
    validatePot(settledPot);
    pots.push(settledPot);
  });

  const totalPayouts_u = pots.reduce(
    (total, pot) => pot.payouts.reduce((potTotal, payout) => addAmounts(potTotal, payout.amount_u, 'Total payouts'), total),
    0,
  );
  if (totalPayouts_u !== totalPots_u) {
    throw new SettlementError('INVALID_INPUT', 'Payout conservation failed.');
  }
  const playerTotals = freezeArray(
    players.map((player) =>
      freezeObject({
        playerId: player.playerId,
        refund_u: refunds.find((refund) => refund.playerId === player.playerId)?.amount_u ?? 0,
        payout_u: pots.reduce(
          (total, pot) => addAmounts(
            total,
            pot.payouts.find((payout) => payout.playerId === player.playerId)?.amount_u ?? 0,
            'Player payout total',
          ),
          0,
        ),
      }),
    ),
  );
  return freezeObject({
    totalContributions_u,
    totalRefunds_u,
    totalPots_u,
    totalPayouts_u,
    refunds,
    pots: freezeArray(pots),
    playerTotals,
    audit: freezeObject({
      contributionConserved: totalRefunds_u + totalPots_u === totalContributions_u,
      payoutConserved: totalPayouts_u === totalPots_u,
      everyPotConserved: pots.every((pot) => pot.payouts.reduce((total, payout) => total + payout.amount_u, 0) === pot.amount_u),
      noSingleContributorPot: pots.every((pot) => pot.contributorIds.length > 1),
    }),
  });
}
