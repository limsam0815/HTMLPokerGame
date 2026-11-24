import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { SeatMap, type P08SeatMapConfig } from '../../Src/domain/seat-map';

const OFFICIAL_CONFIG_PATH = fileURLToPath(new URL(
  '../../Docs/2.正式开发直接看的策划资料/04_AI与难度正式参数/数据/96种正式难度包_V1.0.json',
  import.meta.url,
));
const OFFICIAL_SEAT_MAP_VERSION = 'D03-B-V1.0';
const OFFICIAL_AI_SEAT_ORDER = ['P4', 'P5', 'P2', 'P7', 'P3', 'P6', 'P1', 'P8'] as const;
const OFFICIAL_CLOCKWISE_ORDER = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'] as const;
const OFFICIAL_DIFFICULTIES = Array.from({ length: 12 }, (_, index) => index);

type OfficialDifficultyPackage = P08SeatMapConfig & {
  readonly D: number;
  readonly player_count: number;
  readonly ai_count: number;
  readonly seat_order: readonly unknown[];
  readonly roster: readonly unknown[];
};

type OfficialRosterEntry = {
  readonly ai_id: string;
  readonly slot: number;
  readonly seat_binding: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertOfficialPackage(value: unknown, index: number): asserts value is OfficialDifficultyPackage {
  if (!isRecord(value)) throw new TypeError(`Official configuration ${index + 1} must be an object.`);
  if (!Number.isInteger(value.D) || !Number.isInteger(value.player_count) || !Number.isInteger(value.ai_count)) {
    throw new TypeError(`Official configuration ${index + 1} must define integer D, player_count, and ai_count fields.`);
  }
  if (!('seat_map_version' in value) || !Array.isArray(value.seat_order) || !Array.isArray(value.roster)) {
    throw new TypeError(`Official configuration ${index + 1} is missing required seat map fields.`);
  }
}

function assertOfficialRosterEntry(value: unknown, packageIndex: number, slotIndex: number): asserts value is OfficialRosterEntry {
  if (!isRecord(value) || typeof value.ai_id !== 'string' || !Number.isInteger(value.slot) || typeof value.seat_binding !== 'string') {
    throw new TypeError(`Official configuration ${packageIndex + 1} has an invalid roster entry at index ${slotIndex}.`);
  }
}

function readOfficialPackages(): OfficialDifficultyPackage[] {
  const parsed: unknown = JSON.parse(readFileSync(OFFICIAL_CONFIG_PATH, 'utf8'));
  if (!Array.isArray(parsed)) throw new TypeError('The official difficulty JSON must contain an array.');
  return parsed.map((value: unknown, index: number) => {
    assertOfficialPackage(value, index);
    return value;
  });
}

it('parses all 96 official difficulty configurations and verifies all 432 AI seat bindings', () => {
  const packages = readOfficialPackages();
  expect(packages).toHaveLength(96);

  const packageCounts = new Map<number, number>();
  const difficultiesByPlayerCount = new Map<number, Set<number>>();
  const difficultyPlayerPairs = new Set<string>();
  const seatsByPlayerCount = new Map<number, readonly string[]>();
  let verifiedAiBindings = 0;

  packages.forEach((config, packageIndex) => {
    const seatMap = SeatMap.fromP08Config('human', config);
    const { D, player_count: playerCount, ai_count: aiCount, roster, seat_order: seatOrder } = config;
    const expectedAiSeats = OFFICIAL_AI_SEAT_ORDER.slice(0, aiCount);

    expect(D).toBeGreaterThanOrEqual(0);
    expect(D).toBeLessThan(OFFICIAL_DIFFICULTIES.length);
    expect(playerCount).toBeGreaterThanOrEqual(2);
    expect(playerCount).toBeLessThanOrEqual(9);
    expect(aiCount).toBe(playerCount - 1);
    expect(seatMap.playerCount).toBe(playerCount);
    expect(seatMap.assignments.filter((assignment) => assignment.kind === 'ai')).toHaveLength(aiCount);
    expect(config.seat_map_version).toBe(OFFICIAL_SEAT_MAP_VERSION);
    expect(seatOrder).toEqual(expectedAiSeats);
    expect(roster).toHaveLength(aiCount);

    packageCounts.set(playerCount, (packageCounts.get(playerCount) ?? 0) + 1);
    const difficulties = difficultiesByPlayerCount.get(playerCount) ?? new Set<number>();
    difficulties.add(D);
    difficultiesByPlayerCount.set(playerCount, difficulties);
    const pair = `${D}:${playerCount}`;
    expect(difficultyPlayerPairs.has(pair)).toBe(false);
    difficultyPlayerPairs.add(pair);

    const playerIds = new Set<string>(['human']);
    const boundSeats = new Set<string>(['P0']);
    roster.forEach((rawEntry, rosterIndex) => {
      assertOfficialRosterEntry(rawEntry, packageIndex, rosterIndex);
      const { ai_id: aiId, slot, seat_binding: seatBinding } = rawEntry;
      const expectedSeat = expectedAiSeats[rosterIndex];
      expect(slot).toBe(rosterIndex + 1);
      expect(seatBinding).toBe(expectedSeat);
      expect(playerIds.has(aiId)).toBe(false);
      expect(boundSeats.has(seatBinding)).toBe(false);
      playerIds.add(aiId);
      boundSeats.add(seatBinding);

      const assignment = seatMap.assignmentForPlayer(aiId);
      expect(assignment.kind).toBe('ai');
      expect(assignment.rosterSlot).toBe(slot);
      expect(assignment.physicalSeatId).toBe(seatBinding);
      verifiedAiBindings += 1;
    });

    expect(seatMap.assignmentForPlayer('human').physicalSeatId).toBe('P0');
    expect(new Set(seatMap.assignments.map((assignment) => assignment.playerId)).size).toBe(playerCount);
    expect(new Set(seatMap.assignments.map((assignment) => assignment.physicalSeatId)).size).toBe(playerCount);
    expect(playerIds.size).toBe(playerCount);
    expect(boundSeats.size).toBe(playerCount);

    const expectedOccupiedSeats = OFFICIAL_CLOCKWISE_ORDER.filter((seat) => boundSeats.has(seat));
    expect(seatMap.clockwiseAssignments('P0').map((assignment) => assignment.physicalSeatId)).toEqual(expectedOccupiedSeats);
    const priorSeatSet = seatsByPlayerCount.get(playerCount);
    if (priorSeatSet) expect(expectedOccupiedSeats).toEqual(priorSeatSet);
    else seatsByPlayerCount.set(playerCount, expectedOccupiedSeats);
  });

  for (let playerCount = 2; playerCount <= 9; playerCount += 1) {
    expect(packageCounts.get(playerCount)).toBe(12);
    expect([...difficultiesByPlayerCount.get(playerCount)!].sort((left, right) => left - right)).toEqual(OFFICIAL_DIFFICULTIES);
  }
  expect(difficultyPlayerPairs.size).toBe(96);
  expect(verifiedAiBindings).toBe(432);
});
