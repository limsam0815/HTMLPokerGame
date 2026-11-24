import type { BettingPlayerState } from './BettingTypes';

export function hasRaiseRights(
  player: BettingPlayerState,
  currentBetTo_u: number,
  lastFullRaiseIncrement_u: number,
): boolean {
  if (player.status !== 'active') return false;
  if (!player.hasActed) return true;
  if (player.lastActedContribution_u === null) return false;
  return currentBetTo_u - player.lastActedContribution_u >= lastFullRaiseIncrement_u;
}
