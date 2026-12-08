import { globSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, normalizePath, parseSync, Visitor, type ESTree, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BettingActionType } from '../../Src/domain/betting';
import * as publicHand from '../../Src/domain/hand';
import {
  createHandSessionFactory, seatActionId, streetCommandId,
  type ActionFundingCheck, type ActionProposal, type BoundSeatPort, type ExecutionScope,
  type FundingAdapter, type OpeningFacts, type OpenFacade, type OpenResult, type TrustedSeatBinding,
} from '../../Src/domain/hand/HandSession';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const handDirectory = 'src/domain/hand/';
const publicBarrel = `${handDirectory}index.ts`;
const handTypes = `${handDirectory}handtypes.ts`;
const handState = `${handDirectory}handstate.ts`;
const handSession = `${handDirectory}handsession.ts`;
const handCoordinator = `${handDirectory}handflowcoordinator.ts`;
const terminalSettlement = `${handDirectory}terminalsettlement.ts`;
const approvedRuleProfile = 'src/app/approved-rule-profile.ts';
const terminalRuntime = 'src/app/terminal-settlement-runtime.ts';
const challengeLifecycle = 'src/app/challenge-hand-lifecycle.ts';
const appHandRuntime = 'src/app/hand-flow-runtime.ts';
const appEntry = 'src/main.tsx';
const productionChallenge = 'src/app/production-challenge.ts';
const appComponent = 'src/app/app.tsx';
const appInjectionTest = 'tests/unit/app-hand-flow-runtime.test.ts';
const terminalRuntimeTest = 'tests/unit/terminal-settlement-runtime.test.ts';
const terminalSettlementTest = 'tests/unit/terminal-settlement.test.ts';
const terminalD01Test = 'tests/contract/terminal-settlement-d01.test.ts';
const fundingOpenActionTest = 'tests/contract/s2-06d-funding-open-action.test.ts';
const fundingBrowserFixture = 'tests/e2e/fixtures/s2-06d-funding-browser.ts';
const lifecycleFactoryName = 'createChallengeHandLifecycle';
const coordinatorFactoryName = 'createHandFlowRuntimeHost';
const workerBridge = `${handDirectory}handworkerbridge.ts`;
const handTestDirectory = 'tests/';
const internalCoreTests = new Set([
  'tests/unit/hand-state.test.ts',
  'tests/unit/hand-state-property.test.ts',
]);
const trustedFactoryTests = new Set([
  ...internalCoreTests,
  'tests/contract/hand-d01-contract.test.ts',
  'tests/contract/hand-architecture.test.ts',
]);
const trustedCoordinatorTests = new Set([
  'tests/fixtures/hand-flow-fixture.ts',
  'tests/e2e/hand-flow-worker.spec.ts',
  appInjectionTest,
]);

function key(file: string): string {
  return normalizePath(relative(root, file)).toLowerCase();
}

function barePath(id: string): string {
  return id.split(/[?#]/, 1)[0];
}

function staticString(node: ESTree.Node | null | undefined): string | undefined {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked ?? undefined;
  }
}

function name(node: ESTree.Node): string | undefined {
  return node.type === 'Identifier' ? node.name : staticString(node);
}

function isImportMeta(node: ESTree.Node): boolean {
  return node.type === 'MetaProperty' && node.meta.name === 'import' && node.property.name === 'meta';
}

type Dependency =
  | {
      readonly kind: 'module'; readonly id: string | undefined;
      readonly typeOnly?: boolean; readonly facadeOnly?: boolean; readonly lifecycleFactoryOnly?: boolean;
      readonly fundingBrowserImport?: 'coordinator' | 'lifecycle';
    }
  | { readonly kind: 'glob'; readonly patterns: readonly (string | undefined)[]; readonly base: string | undefined };

function dependencies(program: ESTree.Program): Dependency[] {
  const references: Dependency[] = [];
  const add = (node: ESTree.Node | null | undefined) => {
    references.push({ kind: 'module', id: staticString(node) });
  };
  new Visitor({
    ImportDeclaration: (node) => {
      const typeOnly = node.importKind === 'type';
      const facadeOnly = typeOnly && node.specifiers.length > 0 && node.specifiers.every(
        (specifier) => specifier.type === 'ImportSpecifier' && name(specifier.imported) === 'ChallengeHandLifecycleFacade',
      );
      const id = staticString(node.source);
      const [specifier] = node.specifiers;
      const lifecycleFactoryOnly = id === '../../Src/app/challenge-hand-lifecycle' &&
        node.importKind === 'value' && node.attributes.length === 0 && node.specifiers.length === 1 &&
        specifier.type === 'ImportSpecifier' && specifier.importKind === 'value' &&
        specifier.imported.type === 'Identifier' && specifier.imported.name === lifecycleFactoryName &&
        specifier.local.name === lifecycleFactoryName;
      let fundingBrowserImport: 'coordinator' | 'lifecycle' | undefined;
      if (node.importKind === 'value' && node.attributes.length === 0 && node.specifiers.length === 1 &&
          specifier.type === 'ImportSpecifier' && specifier.importKind === 'value' &&
          specifier.imported.type === 'Identifier' && specifier.imported.name === specifier.local.name) {
        if (id === '../../../Src/domain/hand/HandFlowCoordinator' && specifier.local.name === coordinatorFactoryName) {
          fundingBrowserImport = 'coordinator';
        }
        if (id === '../../../Src/app/challenge-hand-lifecycle' && specifier.local.name === lifecycleFactoryName) {
          fundingBrowserImport = 'lifecycle';
        }
      }
      references.push({ kind: 'module', id, typeOnly, facadeOnly, lifecycleFactoryOnly, fundingBrowserImport });
    },
    ExportNamedDeclaration: (node) => { if (node.source) add(node.source); },
    ExportAllDeclaration: (node) => add(node.source),
    ImportExpression: (node) => add(node.source),
    TSImportType: (node) => add(node.source),
    TSExternalModuleReference: (node) => add(node.expression),
    CallExpression: ({ callee, arguments: args }) => {
      if (callee.type === 'Identifier' && ['require', 'importScripts'].includes(callee.name)) {
        args.length > 0 ? args.forEach(add) : add(undefined);
      }
      if (callee.type !== 'MemberExpression') return;
      const property = callee.computed ? staticString(callee.property) : name(callee.property);
      if (callee.object.type === 'Identifier' && callee.object.name === 'module' && property === 'require') {
        add(args[0]);
      }
      if (isImportMeta(callee.object) && property === 'glob') {
        const patterns = args[0]?.type === 'ArrayExpression' ? args[0].elements : [args[0]];
        const options = args[1];
        const base = options?.type === 'ObjectExpression'
          ? options.properties.find((entry) => entry.type === 'Property' && name(entry.key) === 'base')
          : undefined;
        references.push({
          kind: 'glob',
          patterns: patterns.map(staticString),
          base: base?.type === 'Property' ? staticString(base.value) : options && options.type !== 'ObjectExpression' ? undefined : '',
        });
      }
    },
    NewExpression: ({ callee, arguments: args }) => {
      if (callee.type === 'Identifier' && callee.name === 'URL'
        && args[1]?.type === 'MemberExpression' && isImportMeta(args[1].object)) add(args[0]);
      if (callee.type === 'Identifier' && ['Worker', 'SharedWorker'].includes(callee.name)
        && args[0]?.type !== 'NewExpression') add(args[0]);
    },
  }).visit(program);
  return references;
}

const publicTypes = new Set([
  'BatchMode', 'EventCursor', 'EventMeta', 'HandEvent', 'HoleCards', 'PlayerHandAccess',
  'PlayerHandView', 'PublicActionOutcome', 'PublicHandAccess', 'PublicHandView',
  'ReadFailure', 'ReadResult', 'RevealedHoleCards',
]);

function checkBarrel(program: ESTree.Program): string[] {
  const violations = [];
  for (const statement of program.body) {
    if (statement.type !== 'ExportNamedDeclaration' || staticString(statement.source) !== './HandTypes'
      || statement.exportKind !== 'type' || statement.specifiers.length === 0) {
      violations.push('public barrel must only explicitly re-export approved types from HandTypes');
      continue;
    }
    for (const { local, exported } of statement.specifiers) {
      const exportedName = name(exported);
      if (exportedName === undefined || exportedName !== name(local) || !publicTypes.has(exportedName)) {
        violations.push(`public barrel exports unapproved type ${exportedName}`);
      }
    }
  }
  return violations;
}

function allowedEdge(
  from: string, to: string, production: boolean, typeOnly: boolean, facadeOnly: boolean, lifecycleFactoryOnly: boolean,
  fundingBrowserImport?: 'coordinator' | 'lifecycle',
): boolean {
  if (production && to.startsWith(handTestDirectory)) return false;
  if (!production && from === fundingBrowserFixture) {
    if (to === handCoordinator) return fundingBrowserImport === 'coordinator';
    if (to === challengeLifecycle) return fundingBrowserImport === 'lifecycle';
  }
  if (to === handTypes) return [publicBarrel, handState, handSession, handCoordinator, workerBridge,
    'tests/unit/hand-worker-bridge.test.ts'].includes(from) || (typeOnly && [
    terminalSettlement, terminalRuntime, challengeLifecycle, terminalSettlementTest, terminalRuntimeTest,
  ].includes(from));
  if (to === handState) return from === handSession || (!production && internalCoreTests.has(from));
  if (to === handSession) return from === handCoordinator || (!production && trustedFactoryTests.has(from)) ||
    (typeOnly && [terminalSettlement, terminalRuntime, challengeLifecycle, terminalRuntimeTest, appInjectionTest].includes(from));
  if (to === handCoordinator) {
    return from === appEntry || from === productionChallenge || (typeOnly && [challengeLifecycle, terminalRuntime, terminalSettlement,
      terminalSettlementTest, terminalD01Test].includes(from)) ||
      (!production && (trustedCoordinatorTests.has(from) || from === terminalRuntimeTest));
  }
  if (to === challengeLifecycle) {
    return from === appEntry || from === productionChallenge || (facadeOnly && [appComponent, appHandRuntime].includes(from)) ||
      (!production && ([appInjectionTest, terminalRuntimeTest].includes(from) ||
        (from === fundingOpenActionTest && lifecycleFactoryOnly)));
  }
  if (to === approvedRuleProfile) {
    return from === challengeLifecycle || from === 'src/app/official-challenge-config.ts' ||
      (!production && [appInjectionTest, terminalRuntimeTest].includes(from));
  }
  if (to === terminalRuntime) return from === challengeLifecycle || (!production && from === terminalRuntimeTest);
  if (to === terminalSettlement) {
    return from === terminalRuntime || (typeOnly && from === challengeLifecycle) ||
      (!production && [terminalRuntimeTest, terminalSettlementTest, terminalD01Test].includes(from));
  }
  if (to === appEntry) return from === 'index.html' || (!production && from === appInjectionTest);
  if (to === appHandRuntime) return from === appComponent || (!production && from === appInjectionTest);
  return true;
}

function isSource(file: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx|html)$/i.test(file);
}

function parse(file: string, source: string): ESTree.Program {
  const result = parseSync(file, source);
  if (result.errors.length > 0) throw new Error(`${key(file)}: ${result.errors.map(({ message }) => message).join('\n')}`);
  return result.program;
}

function interfaceMethodProperties(program: ESTree.Program, interfaceName: string, methodName: string) {
  const declaration = program.body.find((statement) => statement.type === 'ExportNamedDeclaration' &&
    statement.declaration?.type === 'TSInterfaceDeclaration' && statement.declaration.id.name === interfaceName);
  if (declaration?.type !== 'ExportNamedDeclaration' || declaration.declaration?.type !== 'TSInterfaceDeclaration') {
    throw new Error(`Missing interface ${interfaceName}.`);
  }
  const method = declaration.declaration.body.body.find((member) => member.type === 'TSMethodSignature' &&
    name(member.key) === methodName);
  if (method?.type !== 'TSMethodSignature' || method.returnType === null) {
    throw new Error(`Missing ${interfaceName}.${methodName} method signature.`);
  }
  const returnType = method.returnType.typeAnnotation;
  const typeLiteral = returnType.type === 'TSTypeLiteral' ? returnType
    : returnType.type === 'TSUnionType' ? returnType.types.find((type): type is ESTree.TSTypeLiteral => type.type === 'TSTypeLiteral')
      : undefined;
  if (typeLiteral === undefined) throw new Error(`${interfaceName}.${methodName} must return an access object.`);
  return typeLiteral.members.map((member) => {
    if (member.type !== 'TSPropertySignature' || member.typeAnnotation?.typeAnnotation.type !== 'TSTypeReference' ||
        member.typeAnnotation.typeAnnotation.typeName.type !== 'Identifier') {
      throw new Error(`${interfaceName}.${methodName} returned a non-interface property.`);
    }
    return [name(member.key), member.typeAnnotation.typeAnnotation.typeName.name] as const;
  });
}

function htmlDependencies(file: string, source: string): Dependency[] {
  const references: Dependency[] = [];
  for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attributes = match[1];
    if (!/\btype\s*=\s*(?:"module"|'module'|module(?=\s|$))/i.test(attributes)) continue;
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
    if (src) references.push({ kind: 'module', id: src[1] ?? src[2] ?? src[3] });
    else references.push(...dependencies(parse(`${file}.js`, match[2])));
  }
  return references;
}

function aliased(vite: ViteDevServer, id: string): string {
  for (const { find, replacement } of vite.config.resolve.alias) {
    if (typeof find === 'string') {
      if (id === find || id.startsWith(`${find}/`)) return replacement + id.slice(find.length);
    } else if (find.test(id)) {
      return id.replace(find, replacement);
    }
  }
  return id;
}

function expandGlob(vite: ViteDevServer, importer: string, reference: Extract<Dependency, { kind: 'glob' }>): string[] | undefined {
  const globPath = (value: string, directory: string): string | undefined => {
    const transformed = aliased(vite, value);
    if (transformed !== value && isAbsolute(transformed)) return normalizePath(transformed);
    if (value.startsWith('/')) return normalizePath(resolve(vite.config.root, `.${value}`));
    if (value.startsWith('.')) return normalizePath(resolve(directory, value));
  };
  if (reference.base === undefined || reference.patterns.length === 0) return;
  const directory = reference.base ? globPath(reference.base, dirname(importer)) : dirname(importer);
  if (directory === undefined) return;
  const patterns = [];
  for (const pattern of reference.patterns) {
    if (pattern === undefined) return;
    const negated = pattern.startsWith('!');
    const expanded = globPath(negated ? pattern.slice(1) : pattern, directory);
    if (expanded === undefined) return;
    patterns.push({ negated, relative: normalizePath(relative(root, expanded)) });
  }
  return globSync(patterns.filter(({ negated }) => !negated).map((pattern) => pattern.relative), {
    cwd: root,
    exclude: patterns.filter(({ negated }) => negated).map((pattern) => pattern.relative),
  }).map((file) => resolve(root, file));
}

async function auditGraph(vite: ViteDevServer, production: boolean, entries: string[],
  fixtures: Map<string, string> = new Map(), workerRuntime = false): Promise<string[]> {
  const visited = new Set<string>();
  const violations: string[] = [];
  const queue = entries.map((file) => resolve(root, file));
  const resolver = vite.environments.client.pluginContainer;
  for (const file of queue) {
    const from = key(file);
    if (visited.has(from)) continue;
    visited.add(from);
    const source = fixtures.get(from) ?? readFileSync(file, 'utf8');
    const program = file.endsWith('.html') ? undefined : parse(file, source);
    if (from === publicBarrel && program) violations.push(...checkBarrel(program));
    const references = program ? dependencies(program) : htmlDependencies(file, source);

    const visitEdge = (resolvedFile: string, typeOnly = false, facadeOnly = false, lifecycleFactoryOnly = false,
      fundingBrowserImport?: 'coordinator' | 'lifecycle') => {
      const to = key(resolvedFile);
      if (workerRuntime && typeOnly) return;
      if (workerRuntime && (to.startsWith('src/app/') || to.startsWith('src/domain/funding/') ||
          to.startsWith('src/domain/hand/') && to !== workerBridge)) {
        violations.push(`${from} -> ${to}`);
        return;
      }
      if (!allowedEdge(from, to, production, typeOnly, facadeOnly, lifecycleFactoryOnly, fundingBrowserImport)) {
        violations.push(`${from} -> ${to}`);
      }
      else if (to.startsWith('../')) violations.push(`${from} -> external file ${resolvedFile}`);
      else if (!to.startsWith('node_modules/') && isSource(resolvedFile)) queue.push(resolvedFile);
    };

    for (const reference of references) {
      if (reference.kind === 'glob') {
        const matches = expandGlob(vite, file, reference);
        if (!matches) violations.push(`${from}: unresolved import.meta.glob`);
        for (const match of matches ?? []) visitEdge(realpathSync(match));
        continue;
      }
      if (reference.id === undefined) {
        violations.push(`${from}: unresolved dynamic module reference`);
        continue;
      }
      if (!production && isBuiltin(reference.id)) continue;
      const id = barePath(reference.id).replaceAll('\\', '/');
      const fixture = id.startsWith('/') ? resolve(root, `.${id}`) : resolve(dirname(file), id);
      if (fixtures.has(key(fixture))) {
        visitEdge(fixture, reference.typeOnly, reference.facadeOnly, reference.lifecycleFactoryOnly, reference.fundingBrowserImport);
        continue;
      }
      const result = await resolver.resolveId(id, normalizePath(file));
      if (result?.external) continue;
      if (!result || !isAbsolute(result.id)) {
        violations.push(`${from}: unresolved module ${reference.id}`);
        continue;
      }
      visitEdge(realpathSync(barePath(result.id)), reference.typeOnly, reference.facadeOnly,
        reference.lifecycleFactoryOnly, reference.fundingBrowserImport);
    }
  }
  return violations;
}

describe('A06 hand architecture import and export boundaries', () => {
  let vite: ViteDevServer;

  beforeAll(async () => {
    vite = await createServer({
      root,
      cacheDir: 'node_modules/.vite-hand-architecture',
      server: { middlewareMode: true, watch: null, ws: false },
      optimizeDeps: { noDiscovery: true, include: [] },
      resolve: { alias: { '@r01-probe': resolve(root, 'Src') } },
    });
  });

  afterAll(async () => { await vite?.close(); });

  it('checks actual production sources, HTML entries, and exact test import permissions', async () => {
    const production = globSync(['Src/**/*.{ts,tsx,mts,cts}', '*.html'], { cwd: root });
    const tests = globSync('tests/**/*.{ts,tsx,mts,cts}', { cwd: root });
    expect(production.map((entry) => normalizePath(entry))).toContain('Src/domain/hand/HandSession.ts');
    expect(await auditGraph(vite, true, production)).toEqual([]);
    expect(await auditGraph(vite, false, tests)).toEqual([]);
  });

  it('allows compiled public type imports and gives consumers no runtime authority', async () => {
    const file = 'src/probe.ts';
    const graph = new Map([[file, "import type { PublicHandView } from './domain/hand';"]]);
    expect(await auditGraph(vite, true, ['Src/probe.ts'], graph)).toEqual([]);
    expect(Object.keys(publicHand)).toEqual([]);
    expect(checkBarrel(parse('probe.ts', "export type { PublicHandView } from './HandTypes';"))).toEqual([]);
    expect(checkBarrel(parse('probe.ts', "export type { Internal as PublicHandView } from './HandTypes';"))).not.toEqual([]);
    expect(checkBarrel(parse('probe.ts', "export * from './HandTypes';"))).not.toEqual([]);
  });

  it('keeps app, funding, and hand-owner capabilities outside the production Worker runtime graph', async () => {
    const worker = 'Src/ai/production-ai-worker.ts';
    const core = 'src/domain/ai/ordinary-nlhe-decision.ts';
    expect(await auditGraph(vite, true, [worker], new Map(), true)).toEqual([]);
    const fixtures = new Map([[core, "import '../../app/challenge-funding';"]]);
    expect(await auditGraph(vite, true, [worker], fixtures, true)).toContain(`${core} -> src/app/challenge-funding.ts`);
  });

  it.each([
    ["import './domain/hand/HandState';", handState],
    ["import type { HandState } from './domain/hand/HandState';", handState],
    ["export { HandState as PrivateView } from './domain/hand/HandState';", handState],
    ["export * from './domain/hand/HandSession';", handSession],
    ["type Private = import('./domain/hand/HandSession').HandFlowAccess;", handSession],
    ["import Core = require('./domain/hand/HandState');", handState],
    ["require('./domain/hand/HandState');", handState],
    ["module['require']('./domain/hand/HandState');", handState],
    ["import('./domain/hand/HandState');", handState],
    ["import(`./domain/hand/HandState`);", handState],
    ["import './domain/hand/HandState.ts?raw#source';", handState],
    ["import '/Src/domain/hand/HandState.ts';", handState],
    ["import '@r01-probe/domain/hand/HandState';", handState],
    ["import './domain/hand/HandState.js';", handState],
    [String.raw`import '.\\domain\\hand\\HandState';`, handState],
    ["import.meta.glob('./domain/hand/*.ts');", handState],
    ["import.meta.glob('@r01-probe/domain/hand/*.ts');", handState],
    ["new Worker(new URL('./domain/hand/HandSession.ts', import.meta.url));", handSession],
  ])('rejects %s', async (source, to) => {
    expect(await auditGraph(vite, true, ['Src/probe.ts'], new Map([['src/probe.ts', source]])))
      .toContain(`src/probe.ts -> ${to}`);
  });

  it('fails closed on module references that cannot be determined', async () => {
    const graph = new Map([['src/probe.ts', "import(path); import.meta.glob(patterns); import './missing';"]]);
    expect(await auditGraph(vite, true, ['Src/probe.ts'], graph)).toEqual([
      'src/probe.ts: unresolved dynamic module reference',
      'src/probe.ts: unresolved import.meta.glob',
      'src/probe.ts: unresolved module ./missing',
    ]);
  });

  it('blocks transitive barrels, non-approved coordinator imports, and production use of test helpers', async () => {
    const fixtures = new Map([
      ['probe.html', '<script type="module" src="/Src/probe.ts"></script>'],
      ['src/probe.ts', "export * from '/shared/bridge.ts'; import '../tests/fixture.ts'; import './domain/hand/HandFlowCoordinator.ts';"],
      ['shared/bridge.ts', "export { createHandSessionFactory as bootstrap } from '/Src/domain/hand/HandSession.ts';"],
      ['tests/fixture.ts', "export { createHandSessionFactory } from '/Src/domain/hand/HandSession.ts';"],
      ['src/domain/hand/handflowcoordinator.ts', "import './HandSession';"],
    ]);
    const productionViolations = await auditGraph(vite, true,
      ['probe.html', 'Src/domain/hand/HandFlowCoordinator.ts'], fixtures);
    expect(productionViolations).toEqual(expect.arrayContaining([
      'src/probe.ts -> tests/fixture.ts',
      `src/probe.ts -> ${handCoordinator}`,
      `shared/bridge.ts -> ${handSession}`,
    ]));
    expect(productionViolations).not.toContain(`src/domain/hand/handflowcoordinator.ts -> ${handSession}`);
    expect(await auditGraph(vite, true, ['Src/domain/hand/HandWorkerBridge.ts'])).toEqual([]);
    expect(await auditGraph(vite, false, ['tests/fixture.ts'], fixtures)).toEqual([`tests/fixture.ts -> ${handSession}`]);
  });

  it('keeps HandSession behind the coordinator and keeps the Worker bridge authority-free', async () => {
    const fixtures = new Map([
      ['app.html', '<script type="module" src="/Src/app/App.tsx"></script>'],
      ['src/app/app.tsx', "import './table.ts';"],
      ['src/app/table.ts', "import '/Src/domain/hand/HandFlowCoordinator.ts';"],
      ['src/workers/ai.ts', "import '/Src/domain/hand/HandFlowCoordinator.ts';"],
      ['src/domain/hand/handflowcoordinator.ts', "import './HandSession'; import './HandWorkerBridge';"],
    ]);
    const violations = await auditGraph(vite, true,
      ['app.html', 'src/workers/ai.ts', 'Src/domain/hand/HandFlowCoordinator.ts'], fixtures);
    expect(violations).toEqual(expect.arrayContaining([
      `src/app/table.ts -> ${handCoordinator}`,
      `src/workers/ai.ts -> ${handCoordinator}`,
    ]));
    expect(violations).not.toContain(`src/domain/hand/handflowcoordinator.ts -> ${handSession}`);
    expect(await auditGraph(vite, true, ['Src/domain/hand/HandWorkerBridge.ts'])).toEqual([]);
    const forgedBridge = new Map([['src/domain/hand/handworkerbridge.ts', "import './HandSession';"]]);
    expect(await auditGraph(vite, true, ['Src/domain/hand/HandWorkerBridge.ts'], forgedBridge))
      .toContain(`src/domain/hand/handworkerbridge.ts -> ${handSession}`);
  });

  it('gives UI access only to the public hand and the routed human hand capability', () => {
    const coordinator = parse('Src/domain/hand/HandFlowCoordinator.ts',
      readFileSync(resolve(root, 'Src/domain/hand/HandFlowCoordinator.ts'), 'utf8'));
    expect(interfaceMethodProperties(coordinator, 'HandFlowCoordinator', 'uiAccess'))
      .toEqual([['publicAccess', 'PublicHandAccess'], ['ownHand', 'PlayerHandAccess']]);
  });

  it('allows Host creation at the entry point and blocks UI and Worker access to its import path', async () => {
    expect(await auditGraph(vite, true, ['index.html'])).toEqual([]);
    const fixtures = new Map([
      ['src/presentation/table.ts', "import '../app/hand-flow-runtime.ts'; import '../main.tsx';"],
      ['src/workers/ai.ts', "import '../app/hand-flow-runtime.ts'; import '../main.tsx';"],
    ]);
    expect(await auditGraph(vite, true, ['Src/presentation/table.ts', 'Src/workers/ai.ts'], fixtures)).toEqual([
      `src/presentation/table.ts -> ${appHandRuntime}`,
      `src/presentation/table.ts -> ${appEntry}`,
      `src/workers/ai.ts -> ${appHandRuntime}`,
      `src/workers/ai.ts -> ${appEntry}`,
    ]);
    const coordinatorSource = readFileSync(resolve(root, 'Src/domain/hand/HandFlowCoordinator.ts'), 'utf8');
    const exportedFunctions = parse('Src/domain/hand/HandFlowCoordinator.ts', coordinatorSource).body.flatMap((statement) =>
      statement.type === 'ExportNamedDeclaration' && statement.declaration?.type === 'FunctionDeclaration'
        ? [statement.declaration.id?.name] : []);
    expect(exportedFunctions).toEqual(['createHandFlowRuntimeHost']);
  });

  it('keeps the Context away from the coordinator and gives App and Context only the lifecycle facade type', async () => {
    const fixtures = new Map([
      [appHandRuntime, `import type { HandFlowRuntimeHost } from '../domain/hand/HandFlowCoordinator';
        import type { ChallengeHandLifecycleFacade } from './challenge-hand-lifecycle.ts';`],
      [appComponent, "import type { SettlementCommitReceiptPort } from './challenge-hand-lifecycle.ts';"],
      [challengeLifecycle, ''],
    ]);
    expect(await auditGraph(vite, true, ['Src/app/hand-flow-runtime.ts', 'Src/app/App.tsx'], fixtures)).toEqual([
      `${appHandRuntime} -> ${handCoordinator}`,
      `${appComponent} -> ${challengeLifecycle}`,
    ]);
  });

  it('allows the exact lifecycle factory import only in the D2 funding contract test', async () => {
    const source = "import { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';";
    const fixtures = new Map([[fundingOpenActionTest, source], [challengeLifecycle, '']]);
    expect(await auditGraph(vite, false, [fundingOpenActionTest], fixtures)).toEqual([]);
    const otherTest = 'tests/contract/funding-probe.test.ts';
    fixtures.set(otherTest, source);
    expect(await auditGraph(vite, false, [otherTest], fixtures)).toEqual([`${otherTest} -> ${challengeLifecycle}`]);
  });

  it.each([
    "import { createChallengeHandLifecycle as createLifecycle } from '../../Src/app/challenge-hand-lifecycle';",
    "import { createChallengeHandLifecycle, type HandIdentity } from '../../Src/app/challenge-hand-lifecycle';",
    "import { type createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';",
    "import type { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';",
    "import { HandIdentity } from '../../Src/app/challenge-hand-lifecycle';",
    "import * as C from '../../Src/app/challenge-hand-lifecycle';",
    "import C from '../../Src/app/challenge-hand-lifecycle';",
    "import '../../Src/app/challenge-hand-lifecycle';",
    "import('../../Src/app/challenge-hand-lifecycle');",
    "require('../../Src/app/challenge-hand-lifecycle');",
    "export { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';",
    "export * from '../../Src/app/challenge-hand-lifecycle';",
    "import { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle?raw';",
    "import.meta.glob('../../Src/app/challenge-hand-lifecycle.ts');",
  ])('rejects a non-approved D2 lifecycle dependency %s', async (source) => {
    const fixtures = new Map([[fundingOpenActionTest, source], [challengeLifecycle, '']]);
    expect(await auditGraph(vite, false, [fundingOpenActionTest], fixtures))
      .toEqual([`${fundingOpenActionTest} -> ${challengeLifecycle}`]);
  });

  it.each([
    ['../../../Src/domain/hand/HandFlowCoordinator', coordinatorFactoryName, handCoordinator],
    ['../../../Src/app/challenge-hand-lifecycle', lifecycleFactoryName, challengeLifecycle],
  ])('grants only the exact D3 fixture import from %s', async (moduleId, imported, destination) => {
    const valid = `import { ${imported} } from '${moduleId}';`;
    const graph = new Map([[fundingBrowserFixture, valid], [destination, '']]);
    expect(await auditGraph(vite, false, [fundingBrowserFixture], graph)).toEqual([]);
    expect(await auditGraph(vite, true, [fundingBrowserFixture], graph))
      .toEqual([`${fundingBrowserFixture} -> ${destination}`]);
    const otherFixture = 'tests/e2e/fixtures/funding-browser-probe.ts';
    graph.set(otherFixture, valid);
    expect(await auditGraph(vite, false, [otherFixture], graph)).toEqual([`${otherFixture} -> ${destination}`]);
    for (const source of [
      `import { ${imported} as alias } from '${moduleId}';`,
      `import { ${imported}, type Another } from '${moduleId}';`,
      `import type { ${imported} } from '${moduleId}';`,
      `import { type ${imported} } from '${moduleId}';`,
      `import * as module from '${moduleId}';`,
      `import Default from '${moduleId}';`,
      `import '${moduleId}';`,
      `import('${moduleId}');`,
      `require('${moduleId}');`,
      `export { ${imported} } from '${moduleId}';`,
      `export * from '${moduleId}';`,
      `import.meta.glob('${moduleId}.ts');`,
      `import { ${imported} } from '${moduleId}?raw';`,
    ]) {
      graph.set(fundingBrowserFixture, source);
      expect(await auditGraph(vite, false, [fundingBrowserFixture], graph))
        .toEqual([`${fundingBrowserFixture} -> ${destination}`]);
    }
  });

  it.each(['src/presentation/table.ts', 'src/ai/decision.ts', 'src/workers/ai.ts'])(
    'rejects direct, barrel, and dynamic access to trusted lifecycle modules from %s', async (consumer) => {
      const barrel = 'src/shared/settlement.ts';
      const fixtures = new Map([
        [consumer, `import '../app/challenge-hand-lifecycle.ts'; import '../shared/settlement.ts';
          import('../app/challenge-hand-lifecycle.ts'); import('../domain/hand/TerminalSettlement.ts');`],
        [barrel, "export * from '../app/approved-rule-profile.ts'; export * from '../app/terminal-settlement-runtime.ts';"],
        [challengeLifecycle, ''],
        [terminalRuntime, ''],
        [terminalSettlement, ''],
      ]);
      expect(await auditGraph(vite, true, [consumer], fixtures)).toEqual([
        `${consumer} -> ${challengeLifecycle}`,
        `${consumer} -> ${challengeLifecycle}`,
        `${consumer} -> ${terminalSettlement}`,
        `${barrel} -> ${approvedRuleProfile}`,
        `${barrel} -> ${terminalRuntime}`,
      ]);
    },
  );

  it('rejects internal use of the Host factory from C and access to the production registry from main', async () => {
    const fixtures = new Map([
      [appEntry, "import './app/approved-rule-profile.ts';"],
      [challengeLifecycle, "import { createHandFlowRuntimeHost } from '../domain/hand/HandFlowCoordinator';"],
      [terminalRuntime, "import { createHandFlowRuntimeHost } from '../domain/hand/HandFlowCoordinator';"],
      [terminalSettlement, "import { createHandFlowRuntimeHost } from './HandFlowCoordinator';"],
    ]);
    expect(await auditGraph(vite, true, [
      'Src/main.tsx', 'Src/app/challenge-hand-lifecycle.ts', 'Src/app/terminal-settlement-runtime.ts',
      'Src/domain/hand/TerminalSettlement.ts',
    ], fixtures)).toEqual([
      `${appEntry} -> ${approvedRuleProfile}`,
      `${challengeLifecycle} -> ${handCoordinator}`,
      `${terminalRuntime} -> ${handCoordinator}`,
      `${terminalSettlement} -> ${handCoordinator}`,
    ]);
  });
});

function success<T>(result: T): Extract<T, { ok: true }> {
  if (!(result as { ok: boolean }).ok) throw new Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function portFor(resolvePort: (endpoint: object) => BoundSeatPort | undefined, endpoint: object): BoundSeatPort {
  const port = resolvePort(endpoint);
  if (!port) throw new Error('Missing active seat route');
  return port;
}

function expectFrozenGraph(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  expect(value instanceof Map || value instanceof Set).toBe(false);
  Object.values(value).forEach(expectFrozenGraph);
}

function testComposition() {
  const challengeId = 'architecture-contract';
  const handId = 'same-display-id';
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' }, { playerId: 'ai-1', kind: 'ai' }, { playerId: 'ai-2', kind: 'ai' },
  ]);
  const position = createPositionSnapshot(seatMap, 'human');
  const openings = new WeakMap<object, OpeningFacts>();
  const proofs = new WeakMap<object, ActionFundingCheck>();
  const fundingFailure = { ok: false, code: 'INVALID_FUNDING_STATE' } as const;
  const readCommittedBlinds: FundingAdapter['readCommittedBlinds'] = (grant, factoryScope) => {
    const facts = openings.get(grant);
    return facts?.factoryScope === factoryScope ? { ok: true, value: facts } : fundingFailure;
  };
  const prepare: FundingAdapter['prepareActionCheck'] = (input) => {
    const actorBefore = input.bettingBase.players.find(({ playerId }) => playerId === input.actorId);
    const actorAfter = input.bettingNext.players.find(({ playerId }) => playerId === input.actorId);
    if (!actorBefore || !actorAfter || actorBefore.remainingStack_u - actorAfter.remainingStack_u !== input.paid_u ||
      actorAfter.handContribution_u - actorBefore.handContribution_u !== input.paid_u ||
      input.bettingNext.revision !== input.bettingBase.revision + 1) return fundingFailure;
    const proof = Object.freeze({});
    proofs.set(proof, input);
    return { ok: true, value: proof };
  };
  const verify: FundingAdapter['verifyActionCheck'] = (proof, input) => (
    proofs.get(proof) === input ? { ok: true, value: true } : fundingFailure
  );
  const funding: FundingAdapter = {
    readCommittedBlinds: vi.fn(readCommittedBlinds), prepareActionCheck: vi.fn(prepare), verifyActionCheck: vi.fn(verify),
  };
  const randomSource = { nextInt: vi.fn((maxExclusive: number) => maxExclusive - 1) };
  const composition = createHandSessionFactory({ challengeId, ruleRevision: 'D01-V1.0', randomSource, funding });
  const { factory, factoryScope, registerSeatTarget, resolveActiveSeatPort, execution } = composition;

  function stage(openingKey: string, options: {
    readonly endpoints?: readonly object[];
    readonly stacks?: Readonly<Record<string, number>>;
  } = {}) {
    const scope = { kind: 'opening' as const, openingKey };
    const endpoints = options.endpoints ?? seatMap.assignments.map(() => Object.freeze({}));
    const bindingInputs = seatMap.assignments.map(({ playerId, physicalSeatId, kind }, index) => ({
      openingKey, playerId, seatId: physicalSeatId, kind, endpoint: endpoints[index],
    }));
    const bindings = bindingInputs.map((target) => ({
      seatId: target.seatId, playerId: target.playerId, kind: target.kind, endpointGrant: registerSeatTarget(target),
    }));
    const playersAfterBlinds = Object.freeze(position.assignments.map((seat) => {
      const before = options.stacks?.[seat.playerId] ?? 200;
      const blind = seat.isBigBlind ? 2 : seat.isSmallBlind ? 1 : 0;
      const paid = Math.min(before, blind);
      return Object.freeze({ playerId: seat.playerId, remainingStack_u: before - paid, streetContribution_u: paid });
    }));
    const facts = Object.freeze({
      factoryScope, challengeId, handId, openingKey, seatMap, position, playersAfterBlinds, committedFundingVersion: 'synthetic-1',
    });
    const grant = Object.freeze({});
    openings.set(grant, facts);
    const permit = execution.issue(scope).permit;
    return { scope, endpoints, bindings, bindingInputs, facts, grant, permit };
  }

  function active(facade: OpenFacade) {
    const { flow, publicAccess } = facade;
    const first = success(flow.inspect()).value;
    const scope: ExecutionScope = { kind: 'hand', sessionKey: first.version.sessionKey, handId };
    return { ...facade, inspect: () => success(flow.inspect()).value, scope, permission: execution.issue(scope), publicAccess };
  }

  return { factory, registerSeatTarget, resolveActiveSeatPort, execution, openings, funding, randomSource, stage, active };
}

describe('trusted hand architecture runtime contract', () => {
  it('A01, A02 and A07 expose only public information and the fixed seat\'s own hole cards', () => {
    const table = testComposition();
    const staged = table.stage('opening');
    expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
    const opened = success(table.factory.open(staged.grant, staged.bindings, staged.permit));
    const { publicAccess, flow } = opened.facade;
    expect(Object.keys(opened.facade).sort()).toEqual(['flow', 'publicAccess', 'receipt']);
    expect(Object.keys(publicAccess).sort()).toEqual(['read', 'readEvents']);
    expect(Object.keys(flow).sort()).toEqual(['advance', 'inspect']);
    const publicState = success(publicAccess.read()).value;
    const publicEvents = success(publicAccess.readEvents(null)).value;
    expect(Object.keys(publicState).sort()).toEqual(['cursor', 'hand']);
    expect(Object.keys(publicState.hand).sort()).toEqual([
      'communityCards', 'handId', 'participantIds', 'positionSnapshot', 'revealedHoleCards',
      'revealedPlayerIds', 'revision', 'street',
    ]);
    expect(publicEvents.events).toMatchObject([{ type: 'HoleCardsDealt', seq: 1, offset: 0, mode: 'Open' }]);
    const ports = staged.endpoints.map((endpoint) => portFor(table.resolveActiveSeatPort, endpoint));
    const views = ports.map(({ view }, index) => {
      expect(Object.keys(view)).toEqual(['read']);
      const result = Reflect.apply(view.read, view, [{ viewerId: 'ai-2' }]);
      expect(result).toEqual(view.read());
      const privateView = success(view.read()).value;
      expect(privateView.viewerId).toBe(staged.bindings[index].playerId);
      expectFrozenGraph(privateView);
      expect(Reflect.set(privateView.ownHoleCards, '0', {})).toBe(false);
      return privateView;
    });
    expect(new Set(views.flatMap(({ ownHoleCards }) => ownHoleCards.map(({ id }) => id))).size).toBe(6);
    expectFrozenGraph(publicState);
    expectFrozenGraph(publicEvents);
    const publicData = JSON.stringify([publicState, publicEvents]);
    views.forEach(({ ownHoleCards }, index) => {
      for (const card of ownHoleCards) {
        expect(publicData).not.toContain(JSON.stringify(card));
        views.forEach((other, otherIndex) => {
          if (otherIndex !== index) expect(JSON.stringify(other)).not.toContain(JSON.stringify(card));
        });
      }
    });
    for (const entry of [publicAccess, flow, ...ports.map(({ view }) => view)]) {
      for (const removed of ['start', 'playerViewFor', 'revealHoleCards']) expect(removed in entry).toBe(false);
    }
  });

  it('A03 rejects copies, proxies, detached or borrowed receivers and serialized capabilities', () => {
    const table = testComposition();
    const staged = table.stage('receivers');
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const actor = portFor(table.resolveActiveSeatPort, staged.endpoints[0]);
    const other = portFor(table.resolveActiveSeatPort, staged.endpoints[1]);
    const serialized = (capability: object) => JSON.parse(JSON.stringify(capability));
    const unauthorized = { ok: false, code: 'UNAUTHORIZED' };
    for (const receiver of [{ ...actor.view }, new Proxy(actor.view, {}), serialized(actor.view), undefined, other.view]) {
      expect(Reflect.apply(actor.view.read, receiver, [])).toEqual(unauthorized);
    }
    for (const receiver of [{ ...actor }, new Proxy(actor, {}), other, serialized(actor), undefined]) {
      expect(Reflect.apply(actor.inspectDecision, receiver, [hand.permission.permit])).toEqual(unauthorized);
    }
    for (const receiver of [{ ...hand.flow }, new Proxy(hand.flow, {}), actor, serialized(hand.flow), undefined]) {
      expect(Reflect.apply(hand.flow.inspect, receiver, [])).toEqual(unauthorized);
      expect(table.factory.revoke(receiver as OpenFacade['flow'])).toEqual(unauthorized);
    }
    for (const receiver of [{ ...hand.publicAccess }, new Proxy(hand.publicAccess, {}), actor, undefined]) {
      expect(Reflect.apply(hand.publicAccess.readEvents, receiver, [null])).toEqual(unauthorized);
    }
    expect(success(hand.publicAccess.readEvents(null)).value.events).toHaveLength(1);
  });

  it('A04 and D08 isolate equal display IDs, version numbers, and command existence across sessions and principals', () => {
    const table = testComposition();
    const stagedA = table.stage('alpha');
    const stagedB = table.stage('beta');
    const a = table.active(success(table.factory.open(stagedA.grant, stagedA.bindings, stagedA.permit)).facade);
    const b = table.active(success(table.factory.open(stagedB.grant, stagedB.bindings, stagedB.permit)).facade);
    const actorA = portFor(table.resolveActiveSeatPort, stagedA.endpoints[0]);
    const actorB = portFor(table.resolveActiveSeatPort, stagedB.endpoints[0]);
    const otherA = portFor(table.resolveActiveSeatPort, stagedA.endpoints[1]);
    expect(a.inspect().version).toEqual({ ...b.inspect().version, sessionKey: a.scope.sessionKey });
    expect(a.scope.sessionKey).not.toBe(b.scope.sessionKey);
    expect(a.permission.epoch).toBe(b.permission.epoch);
    const proposal = action(actorA, a, 'known', 'call');
    expect(actorB.applyAction(proposal, b.permission.permit)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(actorB.inspectDecision(a.permission.permit)).toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    expect(b.publicAccess.readEvents(a.inspect().cursor)).toEqual({ ok: false, code: 'INVALID_CURSOR' });
    success(actorA.applyAction(proposal, a.permission.permit));
    table.execution.revoke(a.scope);
    const missing = { ...proposal, actionId: seatActionId(a.scope.sessionKey, 'human', 'unknown') };
    for (const forged of [proposal, missing]) {
      expect(otherA.applyAction(forged)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(actorB.applyAction(forged)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(Reflect.apply(actorA.applyAction, new Proxy(actorA, {}), [forged])).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(Reflect.apply(a.flow.advance, a.flow, [{
        commandId: forged.actionId, expected: forged.expected, executionEpoch: forged.executionEpoch, kind: 'DealNextStreet',
      }])).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    }
    success(table.factory.revoke(a.flow));
    expect(actorA.applyAction(proposal)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(success(b.publicAccess.readEvents(null)).value.events).toHaveLength(1);
  });

  it.each(['seat', 'player', 'role', 'hand', 'missing', 'copied registration'] as const)(
    'A07 rejects a %s mismatch with no activity at any route', (mismatch) => {
      const table = testComposition();
      const staged = table.stage('opening');
      const bindings: TrustedSeatBinding[] = [...staged.bindings];
      switch (mismatch) {
        case 'seat': bindings[0] = { ...bindings[0], seatId: 'P8' }; break;
        case 'player': bindings[0] = { ...bindings[0], playerId: 'other' }; break;
        case 'role': bindings[0] = { ...bindings[0], kind: 'ai' }; break;
        case 'hand': bindings[0] = { ...bindings[0], endpointGrant: table.stage('other').bindings[0].endpointGrant }; break;
        case 'missing': bindings.pop(); break;
        case 'copied registration': bindings[0] = { ...bindings[0], endpointGrant: { ...bindings[0].endpointGrant } }; break;
      }
      expect(table.factory.open(staged.grant, bindings, staged.permit)).toMatchObject({ ok: false });
      expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
      const opened = success(table.factory.open(staged.grant, staged.bindings, staged.permit));
      expect(success(opened.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
    },
  );

  it('A08 verifies a Worker sees only its DTO and cannot use it to impersonate another fixed route', () => {
    const table = testComposition();
    const staged = table.stage('workers');
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const human = portFor(table.resolveActiveSeatPort, staged.endpoints[0]);
    success(human.applyAction(action(human, hand, 'call', 'call'), hand.permission.permit));
    const ai1 = portFor(table.resolveActiveSeatPort, staged.endpoints[1]);
    const ai2 = portFor(table.resolveActiveSeatPort, staged.endpoints[2]);
    const view = success(ai1.view.read()).value;
    const decision = success(ai1.inspectDecision(hand.permission.permit)).envelope;
    const request = structuredClone({ view, decision });
    expect(request.view.viewerId).toBe('ai-1');
    expect(request.view.ownHoleCards).toEqual(structuredClone(view.ownHoleCards));
    const serialized = JSON.stringify(request);
    for (const other of [human, ai2]) {
      for (const card of success(other.view.read()).value.ownHoleCards) expect(serialized).not.toContain(JSON.stringify(card));
    }
    for (const property of ['endpointGrant', 'owner', 'publicAccess', 'deck', 'burnCards', 'randomSource']) {
      expect(serialized).not.toContain(`"${property}"`);
    }
    expect(Reflect.apply(ai1.view.read, request.view, [])).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    const reply = structuredClone({ ...action(ai1, hand, 'worker-action', 'call'), viewerId: 'ai-2', actorId: 'ai-2' });
    expect(ai1.applyAction(reply, hand.permission.permit)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(ai2.applyAction(reply, hand.permission.permit)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(table.resolveActiveSeatPort(structuredClone(staged.endpoints[1]))).toBeUndefined();
    expect(table.resolveActiveSeatPort({ viewerId: 'ai-1' })).toBeUndefined();
    expect(success(hand.publicAccess.readEvents(null)).value.events).toHaveLength(2);
    success(table.factory.revoke(hand.flow));
    expect(table.resolveActiveSeatPort(staged.endpoints[1])).toBeUndefined();
    expect(ai1.applyAction(reply, hand.permission.permit)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
  });

  it.each([0, 1, 2])('A09 discards all routes when binding position %i fails', (index) => {
    const table = testComposition();
    const control = table.stage('control');
    const stable = success(table.factory.open(control.grant, control.bindings, control.permit));
    const stableRoutes = control.endpoints.map(table.resolveActiveSeatPort);
    const stableEvents = success(stable.facade.publicAccess.readEvents(null)).value;
    const staged = table.stage('faulted');
    const bindings = [...staged.bindings];
    let observed = false;
    bindings[index] = {
      ...bindings[index],
      get endpointGrant() {
        observed = true;
        expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
        expect(control.endpoints.map(table.resolveActiveSeatPort)).toEqual(stableRoutes);
        return Object.freeze({});
      },
    };
    const rejected = table.factory.open(staged.grant, bindings, staged.permit);
    expect(observed).toBe(true);
    expect(rejected).toMatchObject({ ok: false });
    expect('facade' in rejected).toBe(false);
    expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
    expect(success(stable.facade.publicAccess.readEvents(null)).value).toEqual(stableEvents);
    const opened = success(table.factory.open(staged.grant, staged.bindings, staged.permit));
    expect(success(opened.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
  });

  it('A10 rejects duplicate grants, seats, and separate registrations at the same seat', () => {
    const table = testComposition();
    const staged = table.stage('duplicates');
    const [first, second, last] = staged.bindings;
    const secondGrantForFirstSeat = table.registerSeatTarget(staged.bindingInputs[0]);
    for (const bindings of [
      [first, { ...second, endpointGrant: first.endpointGrant }, last],
      [first, first, last],
      [first, { ...first, endpointGrant: secondGrantForFirstSeat }, last],
    ]) {
      expect(table.factory.open(staged.grant, bindings, staged.permit)).toMatchObject({ ok: false });
      expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
    }
    success(table.factory.open(staged.grant, staged.bindings, staged.permit));
  });

  it('A11 rejects shared actual endpoints within one group and across active groups', () => {
    const table = testComposition();
    const reused = Object.freeze({});
    const duplicated = table.stage('duplicate-endpoints', { endpoints: [reused, reused, {}] });
    expect(duplicated.bindings[0].endpointGrant).not.toBe(duplicated.bindings[1].endpointGrant);
    expect(table.factory.open(duplicated.grant, duplicated.bindings, duplicated.permit)).toMatchObject({ ok: false });
    expect(duplicated.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
    const group = table.stage('active', { endpoints: [reused, {}, {}] });
    const live = success(table.factory.open(group.grant, group.bindings, group.permit));
    const route = table.resolveActiveSeatPort(reused);
    const conflict = table.stage('conflict', { endpoints: [{}, reused, {}] });
    expect(table.factory.open(conflict.grant, conflict.bindings, conflict.permit)).toMatchObject({ ok: false });
    expect(conflict.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, route, undefined]);
    expect(success(live.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
  });

  it('A12 and A13 revoke the whole group and safely rebind the same endpoints to a later hand', () => {
    const table = testComposition();
    const staged = table.stage('first');
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const control = table.stage('control');
    const surviving = success(table.factory.open(control.grant, control.bindings, control.permit)).facade;
    const unaffected = control.endpoints.map(table.resolveActiveSeatPort);
    const original = staged.endpoints.map((endpoint) => portFor(table.resolveActiveSeatPort, endpoint));
    const retained = success(original[0].view.read()).value;
    const cursor = hand.inspect().cursor;
    const proposal = action(original[0], hand, 'call', 'call');
    success(original[0].applyAction(proposal, hand.permission.permit));
    expect(table.factory.revoke(hand.flow)).toEqual({ ok: true, revoked: true });
    expect(table.factory.revoke(hand.flow)).toEqual({ ok: true, revoked: false });
    expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
    expect(control.endpoints.map(table.resolveActiveSeatPort)).toEqual(unaffected);
    expect(success(surviving.publicAccess.readEvents(null)).value.events).toHaveLength(1);
    const inactive = { ok: false, code: 'SESSION_CLOSED' };
    original.forEach((port) => expect(port.view.read()).toEqual(inactive));
    expect(hand.flow.inspect()).toEqual(inactive);
    expect(hand.publicAccess.read()).toEqual(inactive);
    expect(hand.publicAccess.readEvents(cursor)).toEqual(inactive);
    expect(original[0].applyAction(proposal, hand.permission.permit)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(table.factory.open(staged.grant, staged.bindings, staged.permit)).toEqual(inactive);
    const next = table.stage('second', { endpoints: staged.endpoints });
    success(table.factory.open(next.grant, next.bindings, next.permit));
    const rebound = portFor(table.resolveActiveSeatPort, next.endpoints[0]);
    expect(rebound).not.toBe(original[0]);
    expect(success(rebound.view.read()).value.viewerId).toBe('human');
    expect(original[0].view.read()).toEqual(inactive);
    expectFrozenGraph(retained);
    expect(retained.viewerId).toBe('human');
  });

  it('A14 normalizes exact opening replays and rejects changed or forged opening signatures', () => {
    const table = testComposition();
    const staged = table.stage('retry');
    const opened = success(table.factory.open(staged.grant, staged.bindings, staged.permit));
    const draws = table.randomSource.nextInt.mock.calls.length;
    const routes = staged.endpoints.map(table.resolveActiveSeatPort);
    table.execution.revoke(staged.scope);
    expect(table.factory.open(staged.grant, [...staged.bindings].reverse())).toBe(opened);
    expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual(routes);
    const altered = table.stage('retry');
    expect(table.factory.open(staged.grant, altered.bindings)).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(table.factory.open(altered.grant, staged.bindings)).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    const changedFunding = Object.freeze(staged.facts.playersAfterBlinds.map((player) => (
      player.playerId === 'human' ? Object.freeze({ ...player, remainingStack_u: player.remainingStack_u + 1 }) : player
    )));
    table.openings.set(staged.grant, Object.freeze({ ...staged.facts, playersAfterBlinds: changedFunding }));
    expect(table.factory.open(staged.grant, staged.bindings)).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(table.factory.open({ ...staged.grant }, staged.bindings)).toMatchObject({ ok: false });
    expect(table.randomSource.nextInt).toHaveBeenCalledTimes(draws);
    expect(success(opened.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
  });

  it('A15 prevents same-key reentry while the first activation remains invisible', () => {
    const table = testComposition();
    const staged = table.stage('same-key');
    let contender: OpenResult | undefined;
    table.randomSource.nextInt.mockImplementationOnce((maxExclusive) => {
      expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
      contender = table.factory.open(staged.grant, staged.bindings, staged.permit);
      expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
      return maxExclusive - 1;
    });
    const winner = success(table.factory.open(staged.grant, staged.bindings, staged.permit));
    expect(contender).toEqual({ ok: false, code: 'OPEN_CONFLICT' });
    expect(staged.endpoints.map(table.resolveActiveSeatPort).every(Boolean)).toBe(true);
    expect(success(winner.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
    expect(table.factory.open(staged.grant, staged.bindings, staged.permit)).toBe(winner);
  });

  it('A15 preserves the group that wins a competing activation of the same endpoint', () => {
    const table = testComposition();
    const shared = Object.freeze({});
    const outer = table.stage('outer', { endpoints: [shared, {}, {}] });
    const inner = table.stage('inner', { endpoints: [{}, shared, {}] });
    let winner: OpenResult | undefined;
    table.randomSource.nextInt.mockImplementationOnce((maxExclusive) => {
      expect(outer.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
      winner = table.factory.open(inner.grant, inner.bindings, inner.permit);
      return maxExclusive - 1;
    });
    expect(table.factory.open(outer.grant, outer.bindings, outer.permit)).toEqual({ ok: false, code: 'OPEN_CONFLICT' });
    if (!winner) throw new Error('Missing competing opening');
    expect(success(success(winner).facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
    expect(outer.endpoints.map(table.resolveActiveSeatPort).slice(1)).toEqual([undefined, undefined]);
    expect(inner.endpoints.map(table.resolveActiveSeatPort).every(Boolean)).toBe(true);
    expect(success(portFor(table.resolveActiveSeatPort, shared).view.read()).value.viewerId).toBe('ai-1');
  });

  it.each(['expire permit', 'replace permit', 'throw'] as const)(
    'A15 publishes no group or event if preparation must %s', (interrupt) => {
      const table = testComposition();
      const staged = table.stage('interrupted');
      table.randomSource.nextInt.mockImplementationOnce((maxExclusive) => {
        expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
        if (interrupt === 'expire permit') table.execution.revoke(staged.scope);
        if (interrupt === 'replace permit') table.execution.issue(staged.scope);
        if (interrupt === 'throw') throw new Error('Opening preparation fixture');
        return maxExclusive - 1;
      });
      const result = table.factory.open(staged.grant, staged.bindings, staged.permit);
      expect(result.ok).toBe(false);
      expect('facade' in result).toBe(false);
      expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
      const permit = table.execution.issue(staged.scope).permit;
      const retry = success(table.factory.open(staged.grant, staged.bindings, permit));
      expect(success(retry.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
    },
  );
});

type ActiveHand = ReturnType<ReturnType<typeof testComposition>['active']>;

function action(port: BoundSeatPort, hand: ActiveHand, localId: string, actionType: BettingActionType, targetTo_u?: number): ActionProposal {
  const { envelope } = success(port.inspectDecision(hand.permission.permit));
  return {
    actionId: seatActionId(hand.scope.sessionKey, envelope.actorId, localId),
    expected: envelope.expected,
    executionEpoch: envelope.executionEpoch,
    decisionToken: envelope.decisionToken,
    actionType,
    targetTo_u,
  };
}

describe('funding, execution and event boundaries', () => {
  it('B06 admits only an original scoped grant backed by matching frozen blind and seat facts', () => {
    const table = testComposition();
    const wrongTable = testComposition();
    const staged = table.stage('funding');
    const foreign = wrongTable.stage('funding');
    const { grant, facts, permit, bindings } = staged;
    for (const forged of [{}, { ...grant }, structuredClone(grant), new Proxy(grant, {}), foreign.grant]) {
      expect(table.factory.open(forged, bindings, permit)).toMatchObject({ ok: false });
    }
    for (const altered of [
      { factoryScope: foreign.facts.factoryScope },
      { challengeId: 'another-challenge' },
      { openingKey: 'another-opening' },
      { position: createPositionSnapshot(facts.seatMap, 'ai-1') },
      { playersAfterBlinds: Object.freeze(facts.playersAfterBlinds.map((player) => Object.freeze({
        ...player, remainingStack_u: player.playerId === 'ai-2' ? -1 : player.remainingStack_u,
      }))) },
      { playersAfterBlinds: Object.freeze(facts.playersAfterBlinds.map((player) => Object.freeze({
        ...player, streetContribution_u: player.playerId === 'human' ? 1 : player.streetContribution_u,
      }))) },
    ]) {
      const fixtureGrant = Object.freeze({});
      table.openings.set(fixtureGrant, Object.freeze({ ...facts, ...altered }));
      expect(table.factory.open(fixtureGrant, bindings, permit)).toMatchObject({ ok: false });
      expect(staged.endpoints.map(table.resolveActiveSeatPort)).toEqual([undefined, undefined, undefined]);
    }
    expect(table.randomSource.nextInt).not.toHaveBeenCalled();
    const result = success(table.factory.open(grant, bindings, permit));
    expect(table.factory.open(grant, bindings, permit)).toBe(result);
    expect(success(result.facade.publicAccess.readEvents(null)).value.events).toHaveLength(1);
    const shortTable = testComposition();
    const short = shortTable.stage('short-blind', { stacks: { 'ai-2': 1 } });
    const openedShort = success(shortTable.factory.open(short.grant, short.bindings, short.permit));
    expect(success(openedShort.facade.flow.inspect()).value.betting).toMatchObject({
      currentBetTo_u: 2,
      players: expect.arrayContaining([expect.objectContaining({ playerId: 'ai-2', status: 'all-in', handContribution_u: 1 })]),
    });
  });

  it.each(['wrong hand', 'wrong action', 'wrong amount', 'wrong base'] as const)(
    'B07 rejects a funding proof bound to the %s without committing an action or payment event', (fault) => {
      const table = testComposition();
      const staged = table.stage('action-funding');
      const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
      const port = portFor(table.resolveActiveSeatPort, staged.endpoints[0]);
      const proposal = action(port, hand, 'funding', 'call');
      const before = hand.inspect();
      const mock = vi.mocked(table.funding.verifyActionCheck);
      const verify = mock.getMockImplementation()!;
      mock.mockImplementationOnce((fundingProof, check) => {
        expectFrozenGraph(check);
        const altered: ActionFundingCheck = (() => {
          switch (fault) {
            case 'wrong hand': return { ...check, handId: 'another-hand' };
            case 'wrong action': return { ...check, actionId: 'another-action' };
            case 'wrong amount': return { ...check, paid_u: check.paid_u + 1 };
            case 'wrong base': return { ...check, bettingBase: { ...check.bettingBase, revision: -1 } };
          }
        })();
        return verify(fundingProof, Object.freeze(altered));
      });
      expect(port.applyAction(proposal, hand.permission.permit)).toMatchObject({
        ok: false, code: 'INVALID_FUNDING_STATE', severity: 'fatal',
      });
      expect(mock).toHaveBeenCalledTimes(1);
      expect(hand.inspect()).toEqual({ ...before, health: 'FROZEN' });
      expect(success(hand.publicAccess.readEvents(before.cursor)).value.events).toEqual([]);
      expect(port.applyAction(proposal)).toMatchObject({ ok: false, code: 'MATCH_NOT_RUNNING' });
    },
  );

  it('B07 and D09 bind positive and zero funding to separate principals and the same local action ID', () => {
    const table = testComposition();
    const staged = table.stage('action-funding');
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const [human, ai1, ai2] = staged.endpoints.map((endpoint) => portFor(table.resolveActiveSeatPort, endpoint));
    const call = action(human, hand, 'same', 'call');
    const humanResult = success(human.applyAction(call, hand.permission.permit));
    expect(ai1.applyAction(call, hand.permission.permit)).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    const fold = action(ai1, hand, 'same', 'fold');
    const foldResult = success(ai1.applyAction(fold, hand.permission.permit));
    const check = action(ai2, hand, 'same', 'check');
    const checkResult = success(ai2.applyAction(check, hand.permission.permit));
    expect(new Set([humanResult, foldResult, checkResult].map(({ receipt }) => receipt.commandId)).size).toBe(3);
    const events = success(hand.publicAccess.readEvents(null)).value.events;
    expect(events.slice(1).map((event) => event.type === 'ActionCommitted' ? event.action.paid_u : null)).toEqual([2, 0, 0]);
    expect(table.funding.prepareActionCheck).toHaveBeenCalledTimes(3);
    expect(table.funding.verifyActionCheck).toHaveBeenCalledTimes(3);
    expect(success(human.applyAction(call)).receipt).toBe(humanResult.receipt);
    expect(table.funding.verifyActionCheck).toHaveBeenCalledTimes(3);
    const street = {
      commandId: streetCommandId(hand.scope.sessionKey, 'same'), kind: 'DealNextStreet' as const,
      executionEpoch: hand.permission.epoch, expected: hand.inspect().version,
    };
    const advanced = success(hand.flow.advance(street, hand.permission.permit));
    expect(advanced.receipt.commandId).not.toBe(checkResult.receipt.commandId);
    expect(hand.flow.advance({ ...street, commandId: check.actionId })).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    expect(ai1.applyAction({ ...fold, actionId: street.commandId })).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    const laterCheck = action(ai2, hand, 'new-id', 'check');
    success(ai2.applyAction(laterCheck, hand.permission.permit));
    expect(hand.inspect().version).toMatchObject({ handRevision: 1, bettingRevision: 5 });
  });

  it('B08, D02 and D07 preserve existing state through independent funds, version and execution checks', () => {
    const table = testComposition();
    const staged = table.stage('guarded');
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const other = table.stage('other');
    const otherHand = table.active(success(table.factory.open(other.grant, other.bindings, other.permit)).facade);
    const [actor, wrongSeat] = staged.endpoints.map((endpoint) => portFor(table.resolveActiveSeatPort, endpoint));
    const proposal = action(actor, hand, 'guarded', 'call');
    const before = hand.inspect();
    expect(Object.keys(hand.flow).sort()).toEqual(['advance', 'inspect']);
    expect(actor.applyAction(proposal)).toMatchObject({ ok: false, code: 'MATCH_NOT_RUNNING' });
    for (const permit of [{}, { ...hand.permission.permit }, otherHand.permission.permit]) {
      expect(actor.applyAction(proposal, permit)).toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    }
    const allowed = hand.permission.permit;
    const { executionEpoch, ...missingEpoch } = proposal;
    expect(executionEpoch).toBe(hand.permission.epoch);
    expect(actor.applyAction(missingEpoch as ActionProposal, allowed))
      .toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    for (const expected of [
      { ...proposal.expected, handRevision: -1 },
      { ...proposal.expected, bettingRevision: -1 },
      { ...proposal.expected, ruleRevision: 'superseded' },
    ]) expect(actor.applyAction({ ...proposal, expected }, allowed)).toMatchObject({ ok: false, code: 'STALE_STATE' });
    expect(actor.applyAction({ ...proposal, decisionToken: 'fabricated' }, allowed)).toMatchObject({ ok: false, code: 'ACTION_NOT_AVAILABLE' });
    expect(wrongSeat.applyAction({ ...proposal, actionId: seatActionId(hand.scope.sessionKey, 'ai-1', 'guarded') }, allowed)).toMatchObject({ ok: false, code: 'ACTION_NOT_AVAILABLE' });
    expect(table.funding.prepareActionCheck).not.toHaveBeenCalled();
    table.execution.revoke(hand.scope);
    expect(hand.inspect()).toEqual(before);
    expect(actor.applyAction(proposal, allowed)).toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    const replacement = table.execution.issue(hand.scope);
    expect(actor.applyAction(proposal, replacement.permit)).toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    const newHand = { ...hand, permission: replacement };
    const newProposal = action(actor, newHand, 'guarded', 'call');
    expect(newProposal.decisionToken).not.toBe(proposal.decisionToken);
    expect(actor.applyAction({ ...newProposal, decisionToken: proposal.decisionToken }, replacement.permit)).toMatchObject({ ok: false, code: 'ACTION_NOT_AVAILABLE' });
    expect(hand.inspect()).toEqual(before);
    expect(success(hand.publicAccess.readEvents(before.cursor)).value.events).toEqual([]);
    expect(table.funding.prepareActionCheck).not.toHaveBeenCalled();
    vi.mocked(table.funding.prepareActionCheck).mockReturnValueOnce({ ok: false, code: 'INVALID_FUNDING_STATE' });
    expect(actor.applyAction(newProposal, replacement.permit)).toMatchObject({ ok: false, code: 'INVALID_FUNDING_STATE' });
    expect(hand.inspect()).toEqual({ ...before, health: 'FROZEN' });
    expect(success(hand.publicAccess.readEvents(before.cursor)).value.events).toEqual([]);
  });

  it('D01 returns the original receipt before checking current versions, token or permit', () => {
    const table = testComposition();
    const staged = table.stage('deduplication');
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const actor = portFor(table.resolveActiveSeatPort, staged.endpoints[0]);
    const proposal = action(actor, hand, 'one', 'call');
    const original = success(actor.applyAction(proposal, hand.permission.permit));
    expect(original.duplicate).toBe(false);
    const state = hand.inspect();
    const events = success(hand.publicAccess.readEvents(null)).value;
    table.execution.revoke(hand.scope);
    expect(success(actor.applyAction(proposal))).toEqual({ ...original, duplicate: true });
    expect(actor.applyAction({ ...proposal, actionType: 'fold' })).toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    const replacement = table.execution.issue(hand.scope);
    expect(success(actor.applyAction(proposal, replacement.permit)).receipt).toBe(original.receipt);
    expect(actor.applyAction({ ...proposal, executionEpoch: replacement.epoch }, replacement.permit)).toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(hand.inspect()).toEqual(state);
    expect(success(hand.publicAccess.readEvents(null)).value).toEqual(events);
    expect(table.funding.verifyActionCheck).toHaveBeenCalledTimes(1);
  });

  it('D04 and D06 read the same ordered public Runout events after notification failure and permit revocation', () => {
    const table = testComposition();
    const staged = table.stage('runout', { stacks: { human: 8, 'ai-1': 8, 'ai-2': 8 } });
    const hand = table.active(success(table.factory.open(staged.grant, staged.bindings, staged.permit)).facade);
    const [human, ai1, ai2] = staged.endpoints.map((endpoint) => portFor(table.resolveActiveSeatPort, endpoint));
    success(human.applyAction(action(human, hand, '1', 'raise', 8), hand.permission.permit));
    success(ai1.applyAction(action(ai1, hand, '1', 'call'), hand.permission.permit));
    success(ai2.applyAction(action(ai2, hand, '1', 'call'), hand.permission.permit));
    const before = hand.inspect();
    expect(before.next).toBe('AutoRunout');
    const command = {
      kind: 'AutoRunout' as const, commandId: streetCommandId(hand.scope.sessionKey, 'finish'),
      expected: before.version, executionEpoch: hand.permission.epoch,
    };
    const first = success(hand.flow.advance(command, hand.permission.permit));
    const after = hand.inspect();
    const ids = new Set<string>();
    const notify = vi.fn(() => {
      const [firstEvent] = success(hand.publicAccess.readEvents(before.cursor)).value.events;
      ids.add(firstEvent.id);
      throw new Error('Simulated notification failure after observing the committed reveal');
    });
    expect(notify).toThrow('Simulated notification failure');
    table.execution.revoke(hand.scope);
    const replay = success(hand.publicAccess.readEvents(before.cursor)).value;
    expect(replay.events.map((event) => event.type)).toEqual([
      'HoleCardsRevealed', 'StreetDealt', 'StreetDealt', 'StreetDealt',
    ]);
    expect(replay.events.map((event) => event.batchId)).toEqual(Array(4).fill(first.receipt.batchId));
    expect(replay.events.map((event) => event.offset)).toEqual([0, 1, 2, 3]);
    expect(replay.events.map((event) => event.seq)).toEqual([5, 6, 7, 8]);
    expect(replay.events.map((event) => event.id)).toEqual([5, 6, 7, 8].map((seq) => `${hand.scope.sessionKey}:${seq}`));
    const streets = replay.events.filter((event) => event.type === 'StreetDealt');
    expect(streets.map(({ street, cards }) => [street, cards.length])).toEqual([['flop', 3], ['turn', 1], ['river', 1]]);
    expect(streets.flatMap(({ cards }) => cards)).toEqual(after.hand.communityCards);
    const firstEvent = replay.events[0];
    expect(ids.has(firstEvent.id)).toBe(true);
    expect(success(hand.publicAccess.readEvents({ sessionKey: hand.scope.sessionKey, seq: firstEvent.seq })).value.events)
      .toEqual(replay.events.slice(1));
    expect(success(hand.publicAccess.readEvents(before.cursor)).value).toEqual(replay);
    expect(success(hand.flow.advance(command)).receipt).toBe(first.receipt);
    expect(hand.flow.advance({ ...command, commandId: streetCommandId(hand.scope.sessionKey, 'unused') }, hand.permission.permit))
      .toMatchObject({ ok: false, code: 'STALE_EXECUTION_PERMIT' });
    expect(hand.inspect()).toEqual(after);
    expect(success(hand.publicAccess.readEvents(null)).value.events.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(table.funding.verifyActionCheck).toHaveBeenCalledTimes(3);
    expectFrozenGraph(replay);
    expectFrozenGraph(first.receipt);
  });
});
