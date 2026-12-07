import type { OfficialAIAbility, OfficialAIProfile } from '../app/official-challenge-config';
import { selectD0Action } from '../domain/ai/d0-policy';
import type { RandomSource } from '../domain/cards/RandomSource';
import type { WorkerDecisionRequest } from '../domain/hand/HandWorkerBridge';
import { WebCryptoRandomSource } from '../domain/random/WebCryptoRandomSource';

interface BoundSeat {
  readonly difficultyLevel: 0;
  readonly playerId: string;
  readonly seatId: string;
  readonly bigBlind_u: number;
  readonly profile: OfficialAIProfile;
  readonly ability: OfficialAIAbility;
}

// SHA-256 of the sorted JSON for the selected P08 seat and its P07 profile/ability.
// Pinning the projection lets the Worker verify the clone without loading any other seat.
const d0SeatDigest = '4e006793057576a29f52bd4aa1370ee78ad9ac479af70e6c47ba445641f38fd5';

function canonicalConfig(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return value;
  if (Array.isArray(value) && Object.keys(value).length === value.length &&
      Object.keys(value).every((key, index) => key === String(index))) return value.map(canonicalConfig);
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('INVALID_WORKER_PROFILE');
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalConfig(record[key])]));
}

async function bindD0(config: unknown, random: RandomSource) {
  const snapshot = JSON.stringify(canonicalConfig(config));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
  if (Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') !== d0SeatDigest) {
    throw new TypeError('INVALID_WORKER_PROFILE');
  }
  // Parse the same authenticated bytes. Callers cannot mutate the bound policy parameters.
  const seat: BoundSeat = JSON.parse(snapshot);
  return {
    playerId: seat.playerId, seatId: seat.seatId, profileKey: seat.profile.key,
    decide: (request: WorkerDecisionRequest) => selectD0Action(seat, request, random),
  };
}

export async function createOrdinaryNlhePolicy(config: unknown) {
  if (arguments.length !== 1) throw new TypeError('INVALID_WORKER_INIT');
  return bindD0(config, new WebCryptoRandomSource());
}

export function createHarnessOrdinaryNlhePolicy(config: unknown, samples: unknown) {
  if (!import.meta.env.DEV || self.name !== 'd5-acceptance-strategy' ||
      !Array.isArray(samples) || !samples.length ||
      !samples.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new TypeError('INVALID_STRATEGY_SAMPLES');
  }
  let cursor = 0;
  return bindD0(config, { nextInt(maxExclusive) {
    const value = samples[cursor++];
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || value === undefined || value >= maxExclusive) {
      throw new RangeError('STRATEGY_SAMPLE_OUT_OF_RANGE');
    }
    return value;
  } });
}
