import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { isOfficialChallengeConfig, loadOfficialChallengeConfig } from '../../Src/app/official-challenge-config';

const officialDataDirectory = resolve(
  'Docs', '2.正式开发直接看的策划资料', '04_AI与难度正式参数', '数据',
);
const officialAssets = [
  ['96种正式难度包_V1.0.json', '3c42de4b186d4393d5a56e811543f1d14efd53b9894d69bdcc077aeb9e389853'],
  ['432条逐AI阵容明细_V1.0.csv', '8dae77154570df46689da05c22dab0f4af77c53a0025d9ddf1333356926b340b'],
  ['24种人格智商正式参数_V1.0.json', 'a8c42c874f416a84512c5f06d73ca32a7acee66be7346cd5c2df315582712cb6'],
] as const;

function serveOfficialAssets() {
  const fetchAssets = vi.fn(async (url: string | URL | Request) => {
    const asset = officialAssets.find(([name]) => decodeURI(String(url)).includes(name));
    if (!asset) throw new Error('Unexpected P08 resource: ' + url);
    return new Response(readFileSync(resolve(officialDataDirectory, asset[0])));
  });
  vi.stubGlobal('fetch', fetchAssets);
  return fetchAssets;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('loads the hash-verified formal two-seat D0 package and freezes its authority', async () => {
  serveOfficialAssets();
  for (const [name, expected] of officialAssets) {
    expect(createHash('sha256').update(readFileSync(resolve(officialDataDirectory, name))).digest('hex')).toBe(expected);
  }
  const config = await loadOfficialChallengeConfig({ playerCount: 2, difficultyLevel: 0 });
  expect(config).toMatchObject({
    playerCount: 2,
    difficultyLevel: 0,
    humanPlayerId: 'human',
    economy: { player_initial_stack_u: 200, ai_initial_stack_u: 200, SB_u: 1, BB_u: 2, blind_growth: 'none' },
    privateMatchSettings: { target_min: 50, target_max: 70, distribution: 'discrete_uniform_inclusive' },
    roster: [{ aiId: 'D00_N1_AI01', seatId: 'P4', role: '独立竞争', profile: { key: '娱乐×菜鸟' } }],
  });
  expect(config.seatMap.assignmentForPlayer('human').physicalSeatId).toBe('P0');
  expect(isOfficialChallengeConfig(config)).toBe(true);
  expect(Object.isFrozen(config.roster[0].ability)).toBe(true);
});

it.each([null, {}, { playerCount: 2 }, { difficultyLevel: 0 }, { playerCount: 2, difficultyLevel: 12 },
  { playerCount: 3, difficultyLevel: 0, seed: 1 },
])('rejects malformed or seeded production selections before loading data: %j', async (selection) => {
  const load = serveOfficialAssets();
  await expect(loadOfficialChallengeConfig(selection)).rejects.toThrow();
  expect(load).not.toHaveBeenCalled();
});
