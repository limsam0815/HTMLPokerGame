import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { isOfficialChallengeConfig, loadOfficialChallengeConfig } from '../../Src/app/official-challenge-config';
import { SeatMap, type P08SeatMapConfig } from '../../Src/domain/seat-map';

const officialConfigFileUrl = new URL(
  '../../Docs/2.正式开发直接看的策划资料/04_AI与难度正式参数/数据/96种正式难度包_V1.0.json',
  import.meta.url,
);
const OFFICIAL_CONFIG_PATH = fileURLToPath(officialConfigFileUrl);
const officialDocsUrl = new URL('../../', officialConfigFileUrl);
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


const officialDocs = officialDocsUrl;
const p08Data = new URL('04_AI与难度正式参数/数据/', officialDocs);
const resourceNames = [
  '96种正式难度包_V1.0.json', '432条逐AI阵容明细_V1.0.csv', '24种人格智商正式参数_V1.0.json',
] as const;
const hashes = [
  '3c42de4b186d4393d5a56e811543f1d14efd53b9894d69bdcc077aeb9e389853',
  '8dae77154570df46689da05c22dab0f4af77c53a0025d9ddf1333356926b340b',
  'a8c42c874f416a84512c5f06d73ca32a7acee66be7346cd5c2df315582712cb6',
] as const;
const selection = { playerCount: 2, difficultyLevel: 0 };

function serveSources(override?: (index: number, bytes: Uint8Array<ArrayBuffer>) => Response | undefined) {
  return vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const index = resourceNames.findIndex((name) => decodeURI(String(url)).includes(name));
    if (index < 0) throw new Error('Unexpected configuration URL: ' + url);
    const bytes = Uint8Array.from(readFileSync(new URL(resourceNames[index], p08Data)));
    return override?.(index, bytes) ?? new Response(bytes);
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('pins the P02 and P08 contracts and original bytes of the three machine inputs', () => {
  const contracts = [
    ['02_八大子策划/P02_开局配置界面与挑战初始化_V1.0.md', '30efdc22c44632c45328f5e492a7f20fdbf45189fbe1a81113537baebbdf7758'],
    ['02_八大子策划/P08_AI难度包与阵容配置系统_V1.0.md', 'b698b3182473b21be3128f15862212a5eb0f43246a9fa141375383d483c10e7a'],
    ...resourceNames.map((name, index) => ['04_AI与难度正式参数/数据/' + name, hashes[index]]),
  ];
  for (const [path, hash] of contracts) {
    expect(createHash('sha256').update(readFileSync(new URL(path, officialDocs))).digest('hex')).toBe(hash);
  }
});

it.each([null, {}, { playerCount: 2 }, { difficultyLevel: 0 }, { ...selection, playerCount: '2' },
  { ...selection, playerCount: 2.5 }, { ...selection, playerCount: 1 }, { ...selection, playerCount: 10 },
  { ...selection, difficultyLevel: -1 }, { ...selection, difficultyLevel: 12 }, { ...selection, difficultyLevel: NaN },
  { ...selection, version: 'V0.1' }, { ...selection, SB_u: 20 },
])('rejects incomplete, stale or non-P02 selections before loading data: %j', async (input) => {
  serveSources();
  await expect(loadOfficialChallengeConfig(input)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('binds the frozen D0 preview and registration data to the same official package, rule and AI profile', async () => {
  serveSources();
  const config = await loadOfficialChallengeConfig(selection);
  expect(config).toMatchObject({ playerCount: 2, difficultyLevel: 0, p02Version: 'P02-V1.0', p08Version: 'P08-V1.0',
    economy: { SB_u: 1, BB_u: 2, player_initial_stack_u: 200, ai_buyin_on_next_hand_u: 200 },
    roster: [{ aiId: 'D00_N1_AI01', slot: 1, seatId: 'P4', role: '独立竞争', profile: { key: '娱乐×菜鸟' }, ability: { model: 'coarse_v1' } }],
  });
  expect(config.seatMap.assignmentForPlayer(config.humanPlayerId).physicalSeatId).toBe('P0');
  expect(config.difficultyDescription).toBe('轻松入门，对手以初级策略为主，适合随意体验。');
  expect(config.privateMatchSettings).toEqual({ target_min: 50, target_max: 70, distribution: 'discrete_uniform_inclusive',
    sample_once_at_start: true, must_hide_from_player_and_debug: true });
  expect(config.difficultyEnvironment.tactics_mode).toBe('independent');
  for (const item of [config, config.roster, config.roster[0], config.roster[0].profile,
    config.roster[0].profile.rules[0].when_all, config.roster[0].ability.looks, config.economy, config.ruleProfile,
    config.privateMatchSettings, config.difficultyEnvironment, config.seatMap, config.seatMap.assignments,
    ...config.seatMap.assignments, config.seatMap.definition, config.seatMap.definition.physicalSeats,
    config.seatMap.definition.clockwiseOrder, config.seatMap.definition.aiSeatOrder]) {
    expect(Object.isFrozen(item)).toBe(true);
  }
  expect(Reflect.set(config.seatMap.definition.aiSeatOrder, 0, 'P0')).toBe(false);
  expect(Reflect.set(config.seatMap.assignments[1], 'physicalSeatId', 'P0')).toBe(false);
  expect(config.seatMap.assignmentForPlayer(config.roster[0].aiId).physicalSeatId).toBe('P4');
});

it('recognizes only the exact module-admitted configuration instance', async () => {
  serveSources();
  const config = await loadOfficialChallengeConfig(selection);
  expect(isOfficialChallengeConfig(config)).toBe(true);
  for (const candidate of [undefined, null, {}, config.economy, Object.create(config), new Proxy(config, {}),
    Object.freeze({ ...config }), structuredClone(config)]) {
    expect(isOfficialChallengeConfig(candidate)).toBe(false);
  }
});

it.each([0, 1, 2])('refuses missing or substituted source %i after a successful previous selection', async (target) => {
  serveSources();
  await loadOfficialChallengeConfig(selection);
  serveSources((i) => i === target ? new Response(null, { status: 404 }) : undefined);
  await expect(loadOfficialChallengeConfig(selection)).rejects.toThrow();
  serveSources((i, bytes) => i === target ? new Response(bytes.slice(1)) : undefined);
  await expect(loadOfficialChallengeConfig(selection)).rejects.toThrow(/SHA-256/);
});

type MutableDocument = { [key: string]: unknown };

// For these cases the integrity gate and original bytes have already been tested above.
// Supply the approved digest only for the one deliberately malformed document so that
// corrupted structure travels through the same production parser and admission checks.
async function expectStructureFailure(index: number, text: string, reason: RegExp) {
  const mutation = new TextEncoder().encode(text);
  const nativeDigest = crypto.subtle.digest.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, input) => {
    if (input instanceof ArrayBuffer && Buffer.from(input).equals(mutation)) {
      return Promise.resolve(Uint8Array.from(Buffer.from(hashes[index], 'hex')).buffer);
    }
    return nativeDigest(algorithm, input);
  });
  serveSources((i) => i === index ? new Response(mutation) : undefined);
  await expect(loadOfficialChallengeConfig(selection)).rejects.toThrow(reason);
}

function officialText(index: number) {
  return readFileSync(new URL(resourceNames[index], p08Data), 'utf8').replace(/^\uFEFF/, '');
}

it.each([
  ['unknown version', { schema_version: 'P01-V0.1' }, /version/],
  ['absent version', { schema_version: null }, /version/],
  ['wrong seat map', { seat_map_version: 'D03-A' }, /seat_map_version/],
  ['missing AI', { roster: [] }, /roster length/],
  ['incorrect accounting of IQs', { iq_counts: {} }, /菜鸟/],
  ['unapproved variant', { variant_enabled: true }, /variant/],
] as const)('validates an unselected package before admitting D0: %s', async (_name, override, error) => {
  const data = JSON.parse(officialText(0)) as MutableDocument[];
  Object.assign(data[data.length - 1], override);
  await expectStructureFailure(0, JSON.stringify(data), error);
});

it.each([['SB_u', 1.5], ['BB_points', 21], ['player_initial_stack_u', 170], ['ai_initial_stack_u', 0],
  ['ai_buyin_on_next_hand_u', 100], ['display_points_per_u', 1], ['player_rebuy_allowed', true],
] as const)('rejects economic drift from D01 in %s', async (field, value) => {
  const data = JSON.parse(officialText(0)) as { economy: MutableDocument }[];
  data[0].economy[field] = value;
  await expectStructureFailure(0, JSON.stringify(data), /D01 economy/);
});

it.each([
  ['unknown field', { foreign: 'override' }, /ability_override/],
  ['unknown key', { key: '松凶×未知' }, /profile key/],
  ['version', { revision: 'V1.1' }, /revision/],
  ['IQ override', { ability_override: { depth: 3 } }, /configuration/],
  ['wrong reference', { ability_ref: '职业' }, /ability/],
  ['short vector', { vector: [1] }, /seven-dimensional/],
  ['base cap', { base_cap: 0.451 }, /caps/],
  ['event cap', { event_cap: 0.121 }, /caps/],
  ['cross cap', { cross_cap: 0.151 }, /caps/],
  ['total contrast', { total_contrast_cap: 1.01 }, /caps/],
  ['negative factor', { temperature_methodical_factor: -0.001 }, /caps/],
  ['large factor', { temperature_methodical_factor: 1.001 }, /caps/],
  ['missing rules', { rules: [] }, /rules/],
] as const)('rejects an invalid formal profile: %s', async (_name, override, error) => {
  const doc = JSON.parse(officialText(2)) as { profiles: MutableDocument[] };
  Object.assign(doc.profiles[0], override);
  await expectStructureFailure(2, JSON.stringify(doc), error);
});

it('rejects duplicate profile keys even when the profile count is 24', async () => {
  const doc = JSON.parse(officialText(2)) as { profiles: MutableDocument[] };
  doc.profiles[1] = doc.profiles[0];
  await expectStructureFailure(2, JSON.stringify(doc), /profile key/);
});

it('rejects duplicate JSON object members even when names are escaped and the last value is valid', async () => {
  const text = officialText(2).replace('"base_cap": 0.45', '"base_cap": 1.2, "base_\\u0063ap": 0.45');
  await expectStructureFailure(2, text, /duplicate JSON field base_cap/);
});

it('rejects an unbounded numeric value at parse time', async () => {
  const mutated = officialText(2).replace('"base_cap": 0.45', '"base_cap": 1e999');
  await expectStructureFailure(2, mutated, /caps/);
});

it('rejects unknown trigger predicate vocabulary', async () => {
  const doc = JSON.parse(officialText(2)) as { profiles: { rules: { when_all: string[] }[] }[] };
  doc.profiles[0].rules[0].when_all = ['foreign_private_data'];
  await expectStructureFailure(2, JSON.stringify(doc), /rule predicates/);
});

it('checks cross-file roster role, profile, and row count', async () => {
  const roster = officialText(1);
  await expectStructureFailure(1, roster.replace('独立竞争,娱乐×菜鸟', '主动施压,娱乐×菜鸟'), /CSV binding/);
  vi.restoreAllMocks();
  await expectStructureFailure(1, roster.trimEnd().split('\n').slice(0, -1).join('\n'), /432 roster/);
});

it('rejects an unresolved profile reference', async () => {
  const doc = JSON.parse(officialText(0)) as { roster: MutableDocument[] }[];
  doc[0].roster[0].combination_key = '娱乐×不存在';
  await expectStructureFailure(0, JSON.stringify(doc), /profile reference/);
});
