export interface ApprovedRuleProfile {
  readonly ruleRevision: string;
  readonly rulesPath: string;
  readonly rulesSha256: string;
  readonly parameterBindingPath: string;
  readonly parameterBindingSha256: string;
  readonly smallBlind_u: number;
  readonly bigBlind_u: number;
  readonly displayPointsPerUnit: number;
  readonly approvalReference: string;
}

export interface RuleProfileSelection {
  readonly ruleRevision: string;
  readonly rulesSha256?: string;
  readonly parameterBindingSha256?: string;
  readonly smallBlind_u?: number;
  readonly bigBlind_u?: number;
  readonly displayPointsPerUnit?: number;
}

type RuleProfileResolution =
  | { readonly ok: true; readonly profile: ApprovedRuleProfile }
  | { readonly ok: false; readonly code: 'UNSUPPORTED_RULE_REVISION' | 'RULE_PROFILE_MISMATCH' };

export interface ApprovedRuleRegistry {
  resolve(selection: RuleProfileSelection | undefined): RuleProfileResolution;
  owns(profile: ApprovedRuleProfile): boolean;
}

const bindingFields = [
  'rulesSha256', 'parameterBindingSha256', 'smallBlind_u', 'bigBlind_u', 'displayPointsPerUnit',
] as const;

function createRegistry(profiles: readonly ApprovedRuleProfile[]): ApprovedRuleRegistry {
  const registrations = new Map<string, ApprovedRuleProfile | undefined>();
  for (const profile of profiles) {
    const revision = profile.ruleRevision;
    const unique = !registrations.has(revision);
    registrations.set(revision, unique ? Object.freeze({ ...profile }) : undefined);
  }

  return Object.freeze<ApprovedRuleRegistry>({
    resolve(selection) {
      const profile = selection?.ruleRevision ? registrations.get(selection.ruleRevision) : undefined;
      if (!profile || !selection) return { ok: false, code: 'UNSUPPORTED_RULE_REVISION' };
      for (const field of bindingFields) {
        const expected = selection[field];
        if (expected !== undefined && expected !== profile[field]) {
          return { ok: false, code: 'RULE_PROFILE_MISMATCH' };
        }
      }
      return { ok: true, profile };
    },
    owns(profile) {
      return registrations.get(profile.ruleRevision) === profile;
    },
  });
}

export const PRODUCTION_RULE_REVISION = 'D01-V1.0';

const rulesRoot = 'Docs/2.正式开发直接看的策划资料/03_规则与系统合同';

export const productionRuleRegistry = createRegistry([{
  ruleRevision: PRODUCTION_RULE_REVISION,
  rulesPath: `${rulesRoot}/D01_德州扑克规则与房规基线_V1.0.md`,
  rulesSha256: '76c848f4e244b68a445800bc3ecca1fec96725d4ebedf9b2b20ae52d2006e9a3',
  parameterBindingPath: `${rulesRoot}/D01_已批准规则的V1.0参数绑定说明.md`,
  parameterBindingSha256: 'e04972fcf6d46dc67c09dce284317f191a12ecb6d588ac134ca9528eeac0e57a',
  smallBlind_u: 1,
  bigBlind_u: 2,
  displayPointsPerUnit: 10,
  approvalReference: '项目01｜S2-06C 正式施工放行令 V1.0，第一节第 3 项（老板批准）',
}]);

export function createTestRuleRegistry(profiles: readonly ApprovedRuleProfile[]): ApprovedRuleRegistry {
  return createRegistry(profiles);
}
