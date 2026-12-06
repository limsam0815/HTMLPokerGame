import packagesUrl from '../../Docs/2.正式开发直接看的策划资料/04_AI与难度正式参数/数据/96种正式难度包_V1.0.json?url';
import rosterUrl from '../../Docs/2.正式开发直接看的策划资料/04_AI与难度正式参数/数据/432条逐AI阵容明细_V1.0.csv?url';
import profilesUrl from '../../Docs/2.正式开发直接看的策划资料/04_AI与难度正式参数/数据/24种人格智商正式参数_V1.0.json?url';
import { SeatMap, type PhysicalSeatId } from '../domain/seat-map';
import { productionRuleRegistry, PRODUCTION_RULE_REVISION, type ApprovedRuleProfile } from './approved-rule-profile';

const packageSchema = 'P01-V1.0-2026-11-17';
const intelligenceLevels = ['菜鸟', '普通', '高手', '职业'] as const;
const personalities = { LAG: '松凶', MAN: '疯狂', DIS: '纪律', CON: '保守', REC: '娱乐', STU: '倔强' } as const;
const rosterHeader = '难度,总人数,AI人数,AI_ID,逻辑槽位S,物理座位P,人格,智商,战术角色,组合Key,是否锚点,能力Profile';
// Player-facing examples from P02 V1.0 §5, with the remaining levels from P08 §2.
const difficultyDescriptions = [
  '轻松入门，对手以初级策略为主，适合随意体验。', '多数菜鸟、少量不强攻普通，不主动送筹码',
  '普通数量增加', '首次有强进攻高手', '周围对手已经认真起来，偶有进攻很强的高手。',
  '普通与高手均衡', '高手主导，职业首次加入', '职业威胁增加', '职业选手成为主流，仍有少量可以研究的突破口。',
  '全员职业，人人各自为战。', '职业对手可能形成高压配合，但他们仍有自身利益与行动边界。',
  '职业个人决策最严密，协同更少但更难找到漏洞。',
] as const;

export interface OfficialAIAbility {
  readonly model: string;
  readonly samples_min: number;
  readonly samples_max: number;
  readonly looks: readonly number[];
  readonly candidate_cap: number;
  readonly depth: number;
  readonly delta: number;
  readonly rho_bb: number;
  readonly temp: number;
  readonly range_model: string;
  readonly position_model: string;
  readonly prior_lambda: number;
}

export interface OfficialAIProfile {
  readonly key: string;
  readonly revision: string;
  readonly personality: string;
  readonly intelligence: string;
  readonly core: 'SHARED';
  readonly vector: readonly number[];
  readonly ability_ref: string;
  readonly ability_override: Readonly<Record<string, never>>;
  readonly k: number;
  readonly base_cap: number;
  readonly event_cap: number;
  readonly cross_cap: number;
  readonly total_contrast_cap: number;
  readonly temperature_methodical_factor: number;
  readonly rules: readonly {
    readonly id: string;
    readonly when_all: readonly string[];
    readonly action_tags_any: readonly string[];
    readonly disabled_when: readonly string[];
    readonly delta: number;
    readonly mode: 'score' | 'policy_mix';
    readonly family: 'plan' | 'opportunity';
    readonly priority: number;
  }[];
}

export interface OfficialAIRosterEntry {
  readonly aiId: string;
  readonly slot: number;
  readonly seatId: PhysicalSeatId;
  readonly role: string;
  readonly professionalProfile: string;
  readonly profile: OfficialAIProfile;
  readonly ability: OfficialAIAbility;
}

interface OfficialEconomy {
  readonly unit: 'u=1SB';
  readonly SB_u: number;
  readonly BB_u: number;
  readonly display_points_per_u: number;
  readonly SB_points: number;
  readonly BB_points: number;
  readonly player_initial_stack_u: number;
  readonly player_initial_stack_points: number;
  readonly ai_initial_stack_u: number;
  readonly ai_initial_stack_points: number;
  readonly ai_buyin_on_next_hand_u: number;
  readonly starting_stack_BB: number;
  readonly blind_growth: 'none';
  readonly player_rebuy_allowed: false;
  readonly ai_buyin_unlimited: true;
  readonly numeric_balance_validation: 'pending_simulation';
}

export interface OfficialChallengeConfig {
  readonly p02Version: 'P02-V1.0';
  readonly p08Version: 'P08-V1.0';
  readonly packageVersion: typeof packageSchema;
  readonly playerCount: number;
  readonly difficultyLevel: number;
  readonly difficultyDescription: string;
  readonly difficultyEnvironment: {
    readonly D0_friendly_errors: boolean;
    readonly friendly_mode: 'self_strategy_errors_only_no_forced_transfer';
    readonly tactics_mode: 'independent' | 'high_public_pressure_candidate' | 'low_frequency_high_precision_candidate';
  };
  readonly privateMatchSettings: {
    readonly target_min: 50;
    readonly target_max: 70;
    readonly distribution: 'discrete_uniform_inclusive';
    readonly sample_once_at_start: true;
    readonly must_hide_from_player_and_debug: true;
  };
  readonly humanPlayerId: 'human';
  readonly seatMap: SeatMap;
  readonly economy: OfficialEconomy;
  readonly ruleProfile: ApprovedRuleProfile;
  readonly roster: readonly OfficialAIRosterEntry[];
}

const admittedConfigs = new WeakSet<object>();

export function isOfficialChallengeConfig(value: unknown): value is OfficialChallengeConfig {
  return typeof value === 'object' && value !== null && admittedConfigs.has(value);
}

function requireValid(condition: unknown, field: string): asserts condition {
  if (!condition) throw new TypeError('Invalid official challenge configuration: ' + field);
}

function record(value: unknown, exactKeys?: string): Record<string, unknown> {
  requireValid(value && typeof value === 'object' && !Array.isArray(value), 'object');
  if (exactKeys !== undefined) {
    const keys = exactKeys ? exactKeys.split(' ') : [];
    requireValid(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)), exactKeys);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high;
}

function finite(value: unknown, min: number, max = Number.MAX_VALUE): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function words(value: unknown, allowed: string): value is string[] {
  const whitelist = allowed.split(' ');
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
    && value.every((word) => typeof word === 'string' && whitelist.includes(word));
}

function parseOfficialJson(text: string): unknown {
  const result: unknown = JSON.parse(text);
  // JSON.parse validates the grammar but discards earlier copies of member names.
  // On valid JSON only an object key can be a string followed by a colon.
  const objects: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)|[{}]/g)) {
    if (token[0] === '{') objects.push(new Set());
    else if (token[0] === '}') objects.pop();
    else if (token[1] === ':') {
      const key: string = JSON.parse(token[0].slice(0, -1));
      const current = objects[objects.length - 1];
      requireValid(!current.has(key), 'duplicate JSON field ' + key);
      current.add(key);
    }
  }
  return result;
}

function freezeTree<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

export function readOfficialChallengeSelection(value: unknown) {
  const { playerCount, difficultyLevel } = record(value, 'playerCount difficultyLevel');
  requireValid(integer(playerCount, 2, 9), 'P02.playerCount');
  requireValid(integer(difficultyLevel, 0, 11), 'P02.difficultyLevel');
  return { playerCount, difficultyLevel };
}

async function verifiedText(url: string, sha256: string): Promise<string> {
  const response = await fetch(url);
  requireValid(response.ok, 'P08 resource unavailable: ' + response.status);
  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const actual = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  requireValid(actual === sha256, 'P08 resource SHA-256');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function readAbility(value: unknown, levelIndex: number): OfficialAIAbility {
  const a = record(value, 'model samples_min samples_max looks candidate_cap depth delta rho_bb temp range_model position_model prior_lambda');
  const model = ['coarse_v1', 'basic_v1', 'conditional_v1', 'selective_tree_v1'][levelIndex];
  const range = ['prior_only', 'public_action_bins', 'weighted_public', 'weighted_confidence'][levelIndex];
  const position = ['coarse', 'early_middle_late', 'actual_seat_ring', 'actual_seat_ring'][levelIndex];
  requireValid(a.model === model && a.range_model === range && a.position_model === position, 'intelligence model');
  requireValid(integer(a.samples_min, 0, 1600) && integer(a.samples_max, a.samples_min, 1600), 'sample budget');
  const looks = a.looks;
  requireValid(Array.isArray(looks) && looks.every((n, i) => integer(n, 1, 1600) && (!i || n > looks[i - 1])), 'sample looks');
  requireValid(levelIndex === 0
    ? a.samples_min === 0 && a.samples_max === 0 && looks.length === 0
    : looks[0] === a.samples_min && looks.at(-1) === a.samples_max, 'sample endpoints');
  requireValid(a.depth === levelIndex && a.candidate_cap === 3 + 2 * levelIndex, 'ability limits');
  requireValid(finite(a.delta, 0) && finite(a.rho_bb, 0) && finite(a.temp, 0) && a.temp > 0
    && finite(a.prior_lambda, 0), 'ability parameters');
  return a as unknown as OfficialAIAbility;
}

// Vocabulary is the union of conditions and action tags actually used by the V1.0 profiles.
const conditions = 'affordable_path cheap contrary_evidence draw early fold_space high_fold high_variance large large_loss large_price late marginal_call marginal_entry multi_street_pressure near_ev no_fold_space off_baseline old_plan overpriced preflop pressure_value range_advantage repeated_pressure strong_value supported_history thin_value unopened unsupported_allin';
const actionTags = 'AGGRESSIVE ALLIN ANY CALL CHECK CONTINUE ENTER RAISE';
const disabledFlags = 'guard_blocked model_invalid stale_token';

function readProfiles(text: string) {
  const doc = record(parseOfficialJson(text), 'schema status rule_authority abilities profiles source_trace');
  requireValid(doc.schema === 'P01-P07-24PROFILES-V1.0' && doc.rule_authority === 'D01 V1.0 已老板批准', 'profile schema/version');
  requireValid(typeof doc.status === 'string' && typeof doc.source_trace === 'string', 'profile provenance');
  const abilityTable = record(doc.abilities, intelligenceLevels.join(' '));
  const abilities = intelligenceLevels.map((iq, index) => readAbility(abilityTable[iq], index));
  requireValid(Array.isArray(doc.profiles) && doc.profiles.length === 24, '24 profiles');

  const pairs = new Map<string, { profile: OfficialAIProfile; ability: OfficialAIAbility }>();
  const ruleIds = new Set<string>();
  for (const value of doc.profiles) {
    const p = record(value, 'key revision personality intelligence core vector ability_ref ability_override k base_cap event_cap cross_cap total_contrast_cap temperature_methodical_factor rules');
    const iqIndex = intelligenceLevels.findIndex((iq) => iq === p.intelligence);
    requireValid(typeof p.key === 'string' && !pairs.has(p.key) && Object.values(personalities).some((name) => name === p.personality)
      && iqIndex >= 0 && p.key === p.personality + '×' + p.intelligence, 'profile key');
    requireValid(p.core === 'SHARED' && p.revision === 'P01-V1.0-calibration-unverified'
      && p.intelligence === p.ability_ref, 'profile revision or ability');
    record(p.ability_override, '');
    requireValid(Array.isArray(p.vector) && p.vector.length === 7 && p.vector.every((n) => integer(n, -2, 2)), 'seven-dimensional vector');
    requireValid(finite(p.k, 0) && finite(p.base_cap, 0, 0.45) && finite(p.event_cap, 0, 0.12)
      && finite(p.cross_cap, 0, 0.15) && finite(p.total_contrast_cap, 0, 1)
      && finite(p.temperature_methodical_factor, 0, 1), 'profile caps');
    requireValid(Array.isArray(p.rules) && p.rules.length > 0, 'profile rules');
    for (const rule of p.rules) {
      const r = record(rule, 'id when_all action_tags_any delta mode family priority disabled_when');
      requireValid(typeof r.id === 'string' && r.id.length > 0 && !ruleIds.has(r.id), 'rule id');
      ruleIds.add(r.id);
      requireValid(words(r.when_all, conditions) && words(r.action_tags_any, actionTags)
        && words(r.disabled_when, disabledFlags) && r.disabled_when.length === 3, 'rule predicates');
      requireValid((r.mode === 'score' || r.mode === 'policy_mix') && (r.family === 'plan' || r.family === 'opportunity')
        && integer(r.priority, 1, 2) && finite(r.delta, -p.event_cap, p.event_cap), 'rule scoring');
    }
    pairs.set(p.key, { profile: p as unknown as OfficialAIProfile, ability: abilities[iqIndex] });
  }
  return pairs;
}

function readRosterRows(text: string) {
  const [header, ...lines] = text.trimEnd().split(/\r?\n/);
  requireValid(header === rosterHeader && lines.length === 432, '432 roster rows / CSV header');
  const rows = new Map<string, string>();
  for (const line of lines) {
    const cells = line.split(',');
    requireValid(cells.length === 12 && cells.every((field) => field.length > 0)
      && !rows.has(cells[3]), 'CSV identity/fields');
    rows.set(cells[3], line);
  }
  return rows;
}

function readEconomy(value: unknown, rules: ApprovedRuleProfile): OfficialEconomy {
  const points = rules.displayPointsPerUnit;
  const sb = rules.smallBlind_u;
  const bb = rules.bigBlind_u;
  const expected = {
    unit: 'u=1SB', SB_u: sb, BB_u: bb, display_points_per_u: points,
    SB_points: sb * points, BB_points: bb * points, player_initial_stack_u: 200,
    player_initial_stack_points: 200 * points, ai_initial_stack_u: 200, ai_initial_stack_points: 200 * points,
    ai_buyin_on_next_hand_u: 200, starting_stack_BB: 200 / bb, blind_growth: 'none',
    player_rebuy_allowed: false, ai_buyin_unlimited: true, numeric_balance_validation: 'pending_simulation',
  } as const;
  const data = record(value, Object.keys(expected).join(' '));
  for (const [k, v] of Object.entries(expected)) requireValid(data[k] === v, 'D01 economy.' + k);
  return data as unknown as OfficialEconomy;
}

const packageFields = 'schema_version status D player_count ai_count difficulty_environment variant_enabled variant_seed iq_counts personality_counts role_counts multi_ai_coordination_possible roster economy match_private seat_map_version seat_order difficulty_profiles_validation';
const rosterFields = 'ai_id slot seat_binding physical_binding_status iq iq_index personality personality_cn combination_ref combination_key template_token role anchor_pinned professional_profile difficulty_overlay_ref friendly_error_profile rookie_error_profile';

function verifyCounts(value: unknown, members: readonly string[], labels: readonly string[]) {
  const counts = record(value, labels.join(' '));
  for (const label of labels) {
    requireValid(counts[label] === members.filter((member) => member === label).length, 'roster counts.' + label);
  }
  requireValid(members.every((member) => labels.includes(member)), 'roster count labels');
}

function readPackage(value: unknown, rows: Map<string, string>, profiles: ReturnType<typeof readProfiles>,
  rules: ApprovedRuleProfile): OfficialChallengeConfig {
  const p = record(value, packageFields);
  const { playerCount, difficultyLevel } = readOfficialChallengeSelection({ playerCount: p.player_count, difficultyLevel: p.D });
  requireValid(p.schema_version === packageSchema && p.variant_enabled === false && p.variant_seed === '0', 'package version/variant');
  requireValid(typeof p.status === 'string' && p.difficulty_profiles_validation === 'static_only_no_real_ai_simulation'
    && typeof p.multi_ai_coordination_possible === 'boolean', 'package metadata');
  const env = record(p.difficulty_environment, 'D0_friendly_errors friendly_mode tactics_mode');
  const tacticsMode = difficultyLevel === 10 ? 'high_public_pressure_candidate'
    : difficultyLevel === 11 ? 'low_frequency_high_precision_candidate' : 'independent';
  requireValid(env.D0_friendly_errors === (difficultyLevel === 0) && env.friendly_mode === 'self_strategy_errors_only_no_forced_transfer'
    && env.tactics_mode === tacticsMode, 'P08 difficulty environment');
  const target = record(p.match_private, 'target_min target_max distribution sample_once_at_start must_hide_from_player_and_debug');
  requireValid(target.target_min === 50 && target.target_max === 70 && target.distribution === 'discrete_uniform_inclusive'
    && target.sample_once_at_start === true && target.must_hide_from_player_and_debug === true, 'P02 hidden target settings');
  const economy = readEconomy(p.economy, rules);
  const { seat_map_version, player_count, ai_count, seat_order, roster: entries } = p;
  const seatMap = SeatMap.fromP08Config('human', { seat_map_version, player_count, ai_count, seat_order, roster: entries });
  requireValid(Array.isArray(entries), 'roster');
  const codes: string[] = [];
  const roster = entries.map((value: unknown, index): OfficialAIRosterEntry => {
    const entry = record(value, rosterFields);
    const { ai_id: aiId, slot, personality, combination_key: key, role, professional_profile: professionalProfile } = entry;
    requireValid(typeof aiId === 'string' && integer(slot, 1, 8) && slot === index + 1 && typeof key === 'string'
      && typeof role === 'string' && typeof professionalProfile === 'string' && typeof personality === 'string'
      && Object.hasOwn(personalities, personality), 'roster identity');
    const pair = profiles.get(key);
    requireValid(pair && pair.profile.personality === entry.personality_cn && pair.profile.intelligence === entry.iq
      && personalities[personality as keyof typeof personalities] === entry.personality_cn
      && integer(entry.iq_index, 0, 3) && intelligenceLevels[entry.iq_index] === entry.iq
      && entry.combination_ref === 'P07_B02/' + personality + '/' + entry.iq, 'roster profile reference');
    requireValid(entry.physical_binding_status === 'caller_supplied' && typeof entry.anchor_pinned === 'boolean'
      && typeof entry.template_token === 'string' && typeof entry.rookie_error_profile === 'string', 'roster metadata');
    const friendly = record(entry.friendly_error_profile, 'enabled_candidate algorithm_implemented parameters mode');
    requireValid(friendly.enabled_candidate === (difficultyLevel === 0) && friendly.algorithm_implemented === false
      && friendly.parameters === null && friendly.mode === (difficultyLevel === 0 ? 'self_strategy_errors_only' : 'disabled')
      && entry.difficulty_overlay_ref === (difficultyLevel === 0 ? 'P08/D0_friendly_errors_candidate' : 'P08/no_friendly_error_overlay'), 'roster overlay');
    const seatId = seatMap.assignmentForPlayer(aiId).physicalSeatId;
    const csv = ['D' + difficultyLevel, playerCount, ai_count, aiId, slot, seatId, entry.personality_cn, entry.iq, role,
      key, entry.anchor_pinned ? 'True' : 'False', professionalProfile].join(',');
    requireValid(rows.get(aiId) === csv, 'CSV binding for ' + aiId);
    rows.delete(aiId);
    codes.push(personality);
    return { aiId, slot, seatId, role, professionalProfile, ...pair };
  });
  verifyCounts(p.iq_counts, roster.map((ai) => ai.profile.intelligence), intelligenceLevels);
  verifyCounts(p.personality_counts, codes, Object.keys(personalities));
  const roleLabels = difficultyLevel === 10 ? ['主动施压', '协同施压', '机会捕食', '独立竞争']
    : difficultyLevel === 11 ? ['低频主动施压', '低频协同观察', '独立竞争'] : ['独立竞争'];
  verifyCounts(p.role_counts, roster.map((ai) => ai.role), roleLabels);
  return { playerCount, difficultyLevel, p02Version: 'P02-V1.0', p08Version: 'P08-V1.0', packageVersion: packageSchema,
    difficultyDescription: difficultyDescriptions[difficultyLevel],
    difficultyEnvironment: env as unknown as OfficialChallengeConfig['difficultyEnvironment'],
    privateMatchSettings: target as unknown as OfficialChallengeConfig['privateMatchSettings'],
    humanPlayerId: 'human', economy, seatMap, ruleProfile: rules, roster };
}

/** P02 preview retains this exact, immutable instance for subsequent registration. */
export async function loadOfficialChallengeConfig(input: unknown): Promise<OfficialChallengeConfig> {
  const selection = readOfficialChallengeSelection(input);
  const [packagesText, rosterText, profilesText] = await Promise.all([
    verifiedText(packagesUrl, '3c42de4b186d4393d5a56e811543f1d14efd53b9894d69bdcc077aeb9e389853'),
    verifiedText(rosterUrl, '8dae77154570df46689da05c22dab0f4af77c53a0025d9ddf1333356926b340b'),
    verifiedText(profilesUrl, 'a8c42c874f416a84512c5f06d73ca32a7acee66be7346cd5c2df315582712cb6'),
  ]);
  const packages = parseOfficialJson(packagesText);
  requireValid(Array.isArray(packages) && packages.length === 96, '96 difficulty packages');
  const profiles = readProfiles(profilesText);
  const rows = readRosterRows(rosterText);
  const rules = productionRuleRegistry.resolve({
    ruleRevision: PRODUCTION_RULE_REVISION, smallBlind_u: 1, bigBlind_u: 2, displayPointsPerUnit: 10,
    rulesSha256: '76c848f4e244b68a445800bc3ecca1fec96725d4ebedf9b2b20ae52d2006e9a3',
    parameterBindingSha256: 'e04972fcf6d46dc67c09dce284317f191a12ecb6d588ac134ca9528eeac0e57a',
  });
  requireValid(rules.ok, 'D01 rule registry');
  const seen = new Set<string>();
  let selected: OfficialChallengeConfig | undefined;
  for (const value of packages) {
    const config = readPackage(value, rows, profiles, rules.profile);
    const key = config.playerCount + ':' + config.difficultyLevel;
    requireValid(!seen.has(key), 'duplicate difficulty package');
    seen.add(key);
    if (config.playerCount === selection.playerCount && config.difficultyLevel === selection.difficultyLevel) selected = config;
  }
  requireValid(rows.size === 0 && selected, 'incomplete official sources');
  freezeTree(selected);
  admittedConfigs.add(selected);
  return selected;
}
