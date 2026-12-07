import type { LedgerRoot } from '../domain/funding/FundingTypes';
import type { WorkerDecisionRequest } from '../domain/hand/HandWorkerBridge';

/** Compare the routed B1 snapshot with the committed D accounts before sending it across the Worker boundary. */
export function matchesDecisionFunding(request: WorkerDecisionRequest, root: LedgerRoot, challengeId: string): boolean {
  const matches = root.escrows.filter((entry) => entry.handId === request.hand.handId);
  const [escrow] = matches;
  const { players } = request.betting;
  const position = request.hand.positionSnapshot;
  if (matches.length !== 1 || root.challengeId !== challengeId || escrow.challengeId !== challengeId ||
      escrow.status !== 'OPEN' || escrow.buttonSeatId !== position.buttonSeatId ||
      escrow.seatMapVersion !== position.seatMapVersion || escrow.players.length !== players.length ||
      players.length !== 2 || new Set(players.map((p) => p.playerId)).size !== 2 ||
      escrow.paidByPlayer_u.length !== players.length || root.accounts.length !== players.length) return false;
  let paidTotal = 0;
  for (const player of players) {
    const account = root.accounts.find((entry) => entry.playerId === player.playerId);
    const payment = escrow.paidByPlayer_u.find((entry) => entry.playerId === player.playerId);
    const seat = position.assignments.find((a) => a.playerId === player.playerId)?.physicalSeatId;
    if (!account || !payment || !seat || account.physicalSeatId !== seat ||
        !escrow.players.some((entry) => entry.playerId === player.playerId && entry.physicalSeatId === seat) ||
        !Number.isSafeInteger(payment.amount_u) || payment.amount_u < 0 ||
        !Number.isSafeInteger(account.available_u) || account.available_u < 0 ||
        payment.amount_u !== player.handContribution_u || account.available_u !== player.remainingStack_u) return false;
    paidTotal += payment.amount_u;
  }
  return Number.isSafeInteger(paidTotal) && paidTotal === escrow.held_u;
}
