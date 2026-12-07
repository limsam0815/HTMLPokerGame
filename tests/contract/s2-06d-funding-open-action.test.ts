import { describe, expect, it } from 'vitest';
import { ChipLedger } from '../../Src/domain/funding/ChipLedger';
import type {
  ActionRequest, FundingReceipt, FundingRequest, FundingResult, OpenHandRequest,
} from '../../Src/domain/funding/FundingTypes';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';
import { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';
import { createChallengeFunding } from '../../Src/app/challenge-funding';
import { matchesDecisionFunding } from '../../Src/app/ai-decision-funding';
import { isProjectedWorkerDecisionRequest } from '../../Src/domain/hand/HandWorkerBridge';
import { createHandFlowTestRuntime } from '../fixtures/hand-flow-fixture';
import { chromium } from '@playwright/test';
import { globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, normalizePath, parseSync, Visitor } from 'vite';

const CHALLENGE_ID = 'joint-funding-contract';
const RULE_REVISION = 'D01-V1.0';

function valueOf<T>(result: FundingResult<T>): T {
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

function expectedVersions(ledger: ChipLedger) {
  const { ledgerVersion, rootRevision } = ledger.snapshot();
  return { expectedLedgerVersion: ledgerVersion, expectedRootRevision: rootRevision };
}

function prepare(ledger: ChipLedger, request: FundingRequest) {
  const permit = ledger.issuePermit(request.identity, 'EXECUTE');
  return { permit, candidate: valueOf(ledger.prepare(permit, request)) };
}

function commit(ledger: ChipLedger, request: FundingRequest) {
  const { permit, candidate } = prepare(ledger, request);
  return valueOf(ledger.commit(permit, candidate));
}

function initializedOpening(ledger: ChipLedger): OpenHandRequest {
  const seatMap = SeatMap.create([{ playerId: 'human', kind: 'human' }, { playerId: 'ai', kind: 'ai' }]);
  const players = seatMap.assignments.map(({ playerId, physicalSeatId, kind }) => ({
    playerId, physicalSeatId, playerKind: kind, initial_u: kind === 'human' ? 25 : 1,
  }));
  commit(ledger, {
    identity: { type: 'INITIALIZE', challengeId: CHALLENGE_ID },
    ...expectedVersions(ledger), configurationId: 'acceptance', configurationVersion: '1',
    ruleRevision: RULE_REVISION, players,
  });

  const position = createPositionSnapshot(seatMap, 'human');
  const sessionKey = 'candidate-session';
  const handId = 'hand-1';
  return {
    identity: { type: 'OPEN_HAND', challengeId: CHALLENGE_ID, openingKey: 'opening-1', handId },
    ...expectedVersions(ledger), sessionKey, ruleRevision: RULE_REVISION, seatMapVersion: position.seatMapVersion,
    buttonSeatId: position.buttonSeatId, players,
    blinds: (['SB', 'BB'] as const).map((blind, index) => {
      const seat = position.assignments.find(({ positions }) => positions.includes(blind));
      const player = players.find(({ playerId }) => playerId === seat?.playerId);
      if (!player) throw new Error(`Missing ${blind} player`);
      const { playerId, physicalSeatId, initial_u } = player;
      return {
        blind, playerId, physicalSeatId, amount_u: Math.min(initial_u, index + 1),
        from: { kind: 'PLAYER', playerId }, to: { kind: 'ESCROW', sessionKey, handId },
      };
    }),
  };
}

function setup() {
  const adapter = Object.freeze({ name: 'funding-adapter' });
  const { ledger, validateForJointCommit } = ChipLedger.createForJointCommit(CHALLENGE_ID, adapter);
  const opening = initializedOpening(ledger);
  return { adapter, ledger, validateForJointCommit, opening };
}

function actionRequest(
  { ledger, opening }: ReturnType<typeof setup>, actionId: string, action: 'call' | 'fold' | 'check' = 'call',
): ActionRequest {
  const actor = opening.blinds[0];
  return {
    identity: {
      type: 'ACTION', challengeId: CHALLENGE_ID, sessionKey: opening.sessionKey, handId: opening.identity.handId,
      playerId: actor.playerId, physicalSeatId: actor.physicalSeatId, generation: 1, actionId,
    },
    ...expectedVersions(ledger), action, paid_u: action === 'call' ? 3 : 0,
    fromHandRevision: 2, toHandRevision: 3, fromBettingRevision: 2, toBettingRevision: 3,
    ruleRevision: opening.ruleRevision, seatMapVersion: opening.seatMapVersion,
  };
}

describe('S2-06D PRE-01 funding root preparation and publication', () => {
  it('publishes prepared opening and paid action roots through the sealed data property', () => {
    const fixture = setup();
    const { adapter, ledger, validateForJointCommit, opening } = fixture;
    const beforeOpening = ledger.snapshot();
    const open = prepare(ledger, opening);
    expect(validateForJointCommit(adapter, open.permit, open.candidate,
      { ...opening.identity, sessionKey: 'wrong-session' })).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect(ledger.snapshot()).toBe(beforeOpening);
    const openWrite = valueOf(validateForJointCommit(adapter, open.permit, open.candidate,
      { ...opening.identity, sessionKey: opening.sessionKey }));
    const { cell, baseFundingRoot, nextFundingRoot, receipt: openReceipt } = openWrite;
    expect(Object.isSealed(cell)).toBe(true);
    expect(Object.getPrototypeOf(cell)).toBe(Object.prototype);
    const descriptor = Object.getOwnPropertyDescriptor(cell, 'current');
    expect(descriptor).toMatchObject({ configurable: false, writable: true });
    expect(descriptor?.value).toBe(baseFundingRoot);
    expect(descriptor).not.toHaveProperty('get');
    expect(descriptor).not.toHaveProperty('set');
    expect(Object.hasOwn(baseFundingRoot, 'byKey')).toBe(false);
    expect(Object.hasOwn(nextFundingRoot, 'byKey')).toBe(false);
    expect(Object.isFrozen(baseFundingRoot)).toBe(true);
    expect(Object.isFrozen(nextFundingRoot)).toBe(true);
    expect(baseFundingRoot.snapshot).toBe(beforeOpening);
    expect(beforeOpening).toMatchObject({ ledgerVersion: 1, rootRevision: 1, escrows: [] });
    expect(ledger.snapshot()).toBe(beforeOpening);
    expect(nextFundingRoot.snapshot).toMatchObject({
      ledgerVersion: 2, rootRevision: 2,
      escrows: [{ sessionKey: opening.sessionKey, openingKey: opening.identity.openingKey, held_u: 2 }],
    });

    cell.current = nextFundingRoot;

    expect(ledger.snapshot()).toBe(nextFundingRoot.snapshot);
    expect(ledger.snapshot().receipts.at(-1)).toBe(openReceipt);
    expect(ledger.readEntries().slice(-2)).toEqual(opening.blinds.map((blind) => expect.objectContaining({
      ...blind, transactionId: openReceipt.transactionId, type: 'BLIND',
    })));
    expect(ledger.readAccount('human')?.available_u).toBe(24);
    expect(ledger.readAccount('ai')?.available_u).toBe(0);
    const openVerifier = ledger.issuePermit(opening.identity, 'VERIFY');
    expect(valueOf(ledger.replay(openVerifier, opening))).toBe(openReceipt);
    expect(ledger.replay(openVerifier, { ...opening, buttonSeatId: 'P4' })).toEqual({
      ok: false, code: 'TRANSACTION_CONFLICT',
    });
    expect(ledger.commit(open.permit, open.candidate)).toEqual({ ok: false, code: 'STALE_LEDGER_VERSION' });
    expect(ledger.snapshot()).toBe(nextFundingRoot.snapshot);

    const action = actionRequest(fixture, 'paid-action');
    const paid = prepare(ledger, action);
    const paidWrite = valueOf(validateForJointCommit(adapter, paid.permit, paid.candidate, action.identity));
    expect(paidWrite.cell).toBe(cell);
    expect(paidWrite.baseFundingRoot).toBe(nextFundingRoot);
    expect(ledger.snapshot()).toBe(nextFundingRoot.snapshot);
    const otherAccount = ledger.readAccount('ai');

    paidWrite.cell.current = paidWrite.nextFundingRoot;

    expect(ledger.snapshot()).toBe(paidWrite.nextFundingRoot.snapshot);
    expect(ledger.snapshot()).toMatchObject({ ledgerVersion: 3, rootRevision: 3, escrows: [{ held_u: 5 }] });
    expect(ledger.snapshot().escrows[0].paidByPlayer_u).toContainEqual({ playerId: 'human', amount_u: 4 });
    expect(ledger.readAccount('human')?.available_u).toBe(21);
    expect(ledger.readAccount('ai')).toBe(otherAccount);
    expect(ledger.readEntries()).toHaveLength(5);
    expect(ledger.readEntries().at(-1)).toMatchObject({
      type: 'ACTION', transactionId: paidWrite.receipt.transactionId, actionId: action.identity.actionId, amount_u: 3,
    });
    const actionVerifier = ledger.issuePermit(action.identity, 'VERIFY');
    expect(valueOf(ledger.replay(actionVerifier, action))).toBe(paidWrite.receipt);
    expect(ledger.verifyReceipt(actionVerifier, paidWrite.receipt)).toBe(true);
    expect(ledger.replay(actionVerifier, { ...action, paid_u: 4 })).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect(ledger.commit(paid.permit, paid.candidate)).toEqual({ ok: false, code: 'STALE_LEDGER_VERSION' });
    expect(ledger.snapshot()).toBe(paidWrite.nextFundingRoot.snapshot);
  });

  it.each(['fold', 'check'] as const)('publishes %s as a zero-amount record and invalidates the original root', (action) => {
    const fixture = setup();
    const { adapter, ledger, validateForJointCommit, opening } = fixture;
    commit(ledger, opening);
    const before = ledger.snapshot();
    const zeroRequest = actionRequest(fixture, 'zero-action', action);
    const laterRequest = actionRequest(fixture, 'later-action');
    const competing = prepare(ledger, laterRequest);
    const zero = prepare(ledger, zeroRequest);
    const { cell, nextFundingRoot, receipt } = valueOf(
      validateForJointCommit(adapter, zero.permit, zero.candidate, zeroRequest.identity),
    );
    expect(ledger.snapshot()).toBe(before);

    cell.current = nextFundingRoot;

    const after = ledger.snapshot();
    expect(after).toBe(nextFundingRoot.snapshot);
    expect(after).toMatchObject({ ledgerVersion: before.ledgerVersion, rootRevision: before.rootRevision + 1 });
    expect(after.entries).toBe(before.entries);
    expect(after.accounts).toBe(before.accounts);
    expect(after.escrows).toBe(before.escrows);
    expect(receipt.zeroAmountRecord).toMatchObject({ action, amount_u: 0, identity: zeroRequest.identity });
    expect(receipt.entryIds).toEqual([]);
    expect(ledger.commit(zero.permit, zero.candidate)).toEqual({ ok: false, code: 'STALE_ROOT_REVISION' });
    expect(validateForJointCommit(adapter, competing.permit, competing.candidate, laterRequest.identity))
      .toEqual({ ok: false, code: 'STALE_ROOT_REVISION' });
    expect(valueOf(ledger.replay(ledger.issuePermit(zeroRequest.identity, 'VERIFY'), zeroRequest))).toBe(receipt);
    expect(ledger.snapshot()).toBe(after);
  });

  it('rejects mismatched adapter, ledger, permit and transaction identities before exposing funding references', () => {
    const fixture = setup();
    const { adapter, ledger, validateForJointCommit, opening } = fixture;
    commit(ledger, opening);
    const action = actionRequest(fixture, 'original-action');
    const { permit, candidate } = prepare(ledger, action);
    const plainLedger = new ChipLedger(CHALLENGE_ID);
    const plainOpening = initializedOpening(plainLedger);
    const plain = prepare(plainLedger, plainOpening);
    const foreign = ChipLedger.createForJointCommit(CHALLENGE_ID, adapter);
    const foreignOpening = initializedOpening(foreign.ledger);
    const foreignWrite = prepare(foreign.ledger, foreignOpening);
    const verifier = ledger.issuePermit(action.identity, 'VERIFY');
    const otherExecutionPermit = ledger.issuePermit(action.identity, 'EXECUTE');
    const before = ledger.snapshot();
    const foreignBefore = foreign.ledger.snapshot();
    const unauthorized = { ok: false, code: 'UNAUTHORIZED' };

    expect(validateForJointCommit({ ...adapter }, permit, candidate, action.identity)).toEqual(unauthorized);
    expect(validateForJointCommit(adapter, permit, candidate,
      { ...action.identity, generation: action.identity.generation + 1 })).toEqual(unauthorized);
    expect(validateForJointCommit(adapter, otherExecutionPermit, candidate, action.identity)).toEqual(unauthorized);
    expect(validateForJointCommit(adapter, verifier, candidate, action.identity)).toEqual(unauthorized);
    expect(validateForJointCommit(adapter, plain.permit, plain.candidate,
      { ...plainOpening.identity, sessionKey: plainOpening.sessionKey })).toEqual(unauthorized);
    expect(validateForJointCommit(adapter, foreignWrite.permit, foreignWrite.candidate,
      { ...foreignOpening.identity, sessionKey: foreignOpening.sessionKey })).toEqual(unauthorized);
    expect(foreign.validateForJointCommit(adapter, permit, candidate, action.identity)).toEqual(unauthorized);
    expect(validateForJointCommit(adapter, permit, candidate, { ...action.identity, actionId: 'different-action' }))
      .toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect('validateForJointCommit' in ledger).toBe(false);
    expect(Object.hasOwn(plainLedger.snapshot(), 'current')).toBe(false);

    ledger.retirePermit(permit);

    expect(validateForJointCommit(adapter, permit, candidate, action.identity)).toEqual(unauthorized);
    expect(ledger.snapshot()).toBe(before);
    expect(foreign.ledger.snapshot()).toBe(foreignBefore);
  });

  it('distinguishes a competing amount transaction from a zero-amount root change', () => {
    const fixture = setup();
    const { adapter, ledger, validateForJointCommit, opening } = fixture;
    commit(ledger, opening);
    const action = actionRequest(fixture, 'stale-action');
    const prepared = prepare(ledger, action);
    const competing = actionRequest(fixture, 'competing-action');
    const original = commit(ledger, competing);
    const after = ledger.snapshot();

    expect(validateForJointCommit(adapter, prepared.permit, prepared.candidate, action.identity)).toEqual({
      ok: false, code: 'STALE_LEDGER_VERSION',
    });
    expect(ledger.snapshot()).toBe(after);
    expect(after.receipts.at(-1)).toBe(original);
  });

  it('leaves the live funding root unchanged when an action exceeds the available balance', () => {
    const fixture = setup();
    const { ledger, opening } = fixture;
    commit(ledger, opening);
    const before = ledger.snapshot();
    const action = { ...actionRequest(fixture, 'unfunded-action'), paid_u: 25 };
    const permit = ledger.issuePermit(action.identity, 'EXECUTE');

    expect(ledger.prepare(permit, action)).toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' });

    const after = ledger.snapshot();
    expect(after).toBe(before);
    expect(after.entries).toBe(before.entries);
    expect(after.entries).toHaveLength(4);
    expect(after.accounts).toBe(before.accounts);
    expect(ledger.readAccount('human')?.available_u).toBe(24);
    expect(ledger.readAccount('ai')?.available_u).toBe(0);
    expect(after.escrows).toBe(before.escrows);
    expect(after.escrows[0]).toMatchObject({
      held_u: 2, paidByPlayer_u: [{ playerId: 'ai', amount_u: 1 }, { playerId: 'human', amount_u: 1 }],
    });
    expect(after).toMatchObject({ ledgerVersion: 2, rootRevision: 2 });
  });

  it('checks the root after reading transaction identity fields that can reenter the ledger', () => {
    const fixture = setup();
    const { adapter, ledger, validateForJointCommit, opening } = fixture;
    commit(ledger, opening);
    const action = actionRequest(fixture, 'reentered-action');
    const { permit, candidate } = prepare(ledger, action);
    const competing = actionRequest(fixture, 'competing-fold', 'fold');
    const before = ledger.snapshot();
    let competingReceipt: FundingReceipt | undefined;
    const identity = {
      ...action.identity,
      get actionId() {
        competingReceipt ??= commit(ledger, competing);
        return action.identity.actionId;
      },
    };

    expect(validateForJointCommit(adapter, permit, candidate, identity)).toEqual({
      ok: false, code: 'STALE_ROOT_REVISION',
    });
    expect(competingReceipt).toBeDefined();
    expect(ledger.snapshot()).toMatchObject({ ledgerVersion: before.ledgerVersion, rootRevision: before.rootRevision + 1 });
    expect(ledger.readEntries()).toBe(before.entries);
    expect(ledger.snapshot().receipts.at(-1)).toBe(competingReceipt);
  });
});

type RealHost = Parameters<typeof createChallengeHandLifecycle>[0];
type RealCoordinator = ReturnType<RealHost['createCoordinator']>;
type CoordinatorOptions = Parameters<RealHost['createCoordinator']>[0];
type Endpoint = CoordinatorOptions['endpoints'][number];
type AiEndpoint = Extract<Endpoint, { readonly kind: 'ai'; readonly postMessage: unknown }>;
type HumanEndpoint = Extract<Endpoint, { readonly kind: 'human' }>;
type HumanRequest = Parameters<HumanEndpoint['postHumanDecision']>[0];
type HumanSelection = Parameters<RealCoordinator['submitHuman']>[2];
type Lifecycle = ReturnType<typeof createChallengeHandLifecycle>;

let challengeSequence = 0;

function realFixture({
  players = 2, button = 'human', stacks = {}, postHumanDecision, worker, onBind, onRandom,
  challengeId = `d2-live-${++challengeSequence}`,
}: {
  readonly players?: number;
  readonly button?: string;
  readonly stacks?: Readonly<Record<string, number>>;
  readonly postHumanDecision?: HumanEndpoint['postHumanDecision'];
  readonly worker?: Pick<AiEndpoint, 'endpoint' | 'postMessage' | 'addMessageListener' | 'removeMessageListener'>;
  readonly onBind?: NonNullable<Parameters<typeof createChallengeFunding>[0]['onBind']>;
  readonly onRandom?: (maxExclusive: number) => number;
  readonly challengeId?: string;
} = {}) {
  const { host: runtime } = createHandFlowTestRuntime();
  const openingKey = `${challengeId}:open`;
  const handId = `${challengeId}:hand`;
  const seatMap = SeatMap.create([
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: players - 1 }, (_, index) => ({ playerId: `ai-${index + 1}`, kind: 'ai' as const })),
  ]);
  const position = createPositionSnapshot(seatMap, button);
  const startingStacks = Object.fromEntries(seatMap.assignments.map(({ playerId }) => [playerId, stacks[playerId] ?? 100]));
  let coordinator: RealCoordinator | undefined;
  let internalFacade: Lifecycle['facade'] | undefined;
  const rawOpenResults: Array<ReturnType<Lifecycle['facade']['requestOpenHand']>> = [];
  const failures: Array<Parameters<NonNullable<CoordinatorOptions['onFailure']>>[0]> = [];
  const humanRequests: HumanRequest[] = [];
  const host: RealHost = {
    createCoordinator(options) {
      coordinator = runtime.createCoordinator({ ...options, onFailure(failure) {
        failures.push(failure);
        options.onFailure?.(failure);
      } });
      return coordinator;
    },
  };
  const endpoints = seatMap.assignments.map<Endpoint>(({ physicalSeatId: seatId, playerId, kind }) => {
    if (kind === 'human') return { seatId, playerId, kind, endpoint: Object.freeze({}), postHumanDecision(request) {
      humanRequests.push(request);
      postHumanDecision?.(request);
    } };
    const channel = new EventTarget();
    return { seatId, playerId, kind, ...(playerId === 'ai-1' && worker ? worker : {
      endpoint: channel,
      postMessage() {},
      addMessageListener(listener) { channel.addEventListener('message', listener as EventListener); },
      removeMessageListener(listener) { channel.removeEventListener('message', listener as EventListener); },
    }) };
  });
  const funding = createChallengeFunding({
    host, challengeId, configurationId: 'd2-contract', configurationVersion: '1', ruleRevision: RULE_REVISION,
    seatMap, position, startingStacks, openingKey, handId, endpoints, onBind,
    randomSource: { nextInt: onRandom ?? ((maxExclusive) => maxExclusive - 1) },
    createLifecycle(actualHost) {
      const lifecycle = createChallengeHandLifecycle(actualHost);
      return { ...lifecycle, registerChallenge(config) {
        const registered = lifecycle.registerChallenge(config);
        if (!registered.ok) return registered;
        const facade = registered.facade;
        internalFacade = facade;
        return { ...registered, facade: { ...facade, requestOpenHand(intent) {
          const result = facade.requestOpenHand(intent);
          rawOpenResults.push(result);
          return result;
        } } };
      } };
    },
  });
  return {
    ...funding, challengeId, openingKey, handId, seatMap, position, startingStacks, rawOpenResults, humanRequests, failures,
    readB1Version() {
      return coordinator?.readEvents(null).ok ? coordinator.getStatus().version : undefined;
    },
    coordinator() {
      if (!coordinator) throw new Error('Coordinator was not created');
      return coordinator;
    },
    internalFacade() {
      if (!internalFacade) throw new Error('C did not register the challenge');
      return internalFacade;
    },
  };
}

type RealFixture = ReturnType<typeof realFixture>;

it('W02 requires the AI snapshot to match the open D escrow and each account before dispatch', () => {
  let posted: unknown;
  const table = realFixture({ button: 'ai-1', worker: {
    endpoint: new EventTarget(), addMessageListener() {}, removeMessageListener() {},
    postMessage(request) { posted = request; },
  } });
  expect(table.facade.requestOpenHand().ok).toBe(true);
  if (!isProjectedWorkerDecisionRequest(posted)) throw new Error('B2 did not issue the projected decision');
  const request = posted;
  const root = table.readFunding();
  expect(matchesDecisionFunding(request, root, table.challengeId)).toBe(true);
  expect(isProjectedWorkerDecisionRequest(structuredClone(request))).toBe(false);
  const escrow = root.escrows[0];
  if (escrow.status !== 'OPEN') throw new Error('Missing open escrow');
  for (const corrupt of [
    { ...root, challengeId: 'other' }, { ...root, escrows: [] }, { ...root, escrows: [escrow, escrow] },
    { ...root, escrows: [{ ...escrow, held_u: 99 }] },
    { ...root, escrows: [{ ...escrow, paidByPlayer_u: [escrow.paidByPlayer_u[0], escrow.paidByPlayer_u[0]] }] },
    { ...root, accounts: root.accounts.map((a) => ({ ...a, available_u: a.available_u + 1 })) },
    { ...root, accounts: root.accounts.map((a) => ({ ...a, physicalSeatId: 'P8' as const })) },
  ]) expect(matchesDecisionFunding(request, corrupt, table.challengeId)).toBe(false);
  expect(table.readFunding()).toBe(root);
});

function successful<T extends { readonly ok: boolean }>(result: T): Extract<T, { readonly ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { readonly ok: true }>;
}

function actionEvents(table: RealFixture) {
  return successful(table.facade.readEvents(null)).events.filter((event) => event.type === 'ActionCommitted');
}

function submit(table: RealFixture, selection: HumanSelection) {
  const request = table.humanRequests.at(-1);
  if (!request) throw new Error('C did not request a human action');
  return table.facade.requestAction(request.requestId, selection);
}

function readPublications(table: RealFixture) {
  return {
    funding: table.readFunding(), owner: table.readB1Version(), ownerRevision: table.readOwnerRevision(),
    coordinator: table.readCoordinatorRevision(),
  };
}

function logPublications(label: string, before: ReturnType<typeof readPublications>, after: ReturnType<typeof readPublications>) {
  const versions = ({ funding, owner, ownerRevision, coordinator }: ReturnType<typeof readPublications>) => ({
    ledger: funding.ledgerVersion, funding: funding.rootRevision, hand: owner?.handRevision ?? null,
    betting: owner?.bettingRevision ?? null, owner: ownerRevision ?? null, coordinator: coordinator ?? null,
  });
  console.log('D2 publication evidence ' + JSON.stringify({ label, before: versions(before), after: versions(after), same: {
    funding: after.funding === before.funding, ownerVersionReference: after.owner === before.owner,
    ownerRootId: after.ownerRevision?.rootId === before.ownerRevision?.rootId,
    coordinatorRevision: after.coordinator === before.coordinator,
  } }));
}

it('D2-04 HAND-04 keeps the live betting street open while one AI is all-in', () => {
  const table = realFixture({ players: 3, stacks: { 'ai-1': 1 } });
  const opened = successful(table.facade.requestOpenHand());
  const before = readPublications(table);
  expect(before.funding.accounts.find(({ playerId }) => playerId === 'ai-1')?.available_u).toBe(0);
  expect(table.facade.readStatus()).toMatchObject({ phase: 'WAITING' });
  expect(table.facade.requestContinue(opened.identity)).toEqual({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
  expect(readPublications(table)).toEqual(before);
  expect(table.readFunding()).toBe(before.funding);
  expect(table.readFunding().continuations).toEqual([]);
  expect(submit(table, { actionType: 'call' }).ok).toBe(true);
  expect(table.readFunding().ledgerVersion).toBe(before.funding.ledgerVersion + 1);
  expect(table.facade.readStatus()).toMatchObject({ phase: 'WAITING' });
});

describe('S2-06D D2 real opening, action and C admission', () => {
  it('creates one funding authority per challenge and hands public consumers a frozen facade', () => {
    const table = realFixture();
    expect(() => realFixture({ challengeId: table.challengeId })).toThrow(/duplicate funding challenge/i);
    expect(Object.isFrozen(table.facade)).toBe(true);
    expect(Object.keys(table.facade).sort()).toEqual([
      'readEvents', 'readOwnHand', 'readPublic', 'readStatus', 'requestAction', 'requestContinue', 'requestOpenHand',
    ]);
    expect(Object.isFrozen(table.readFunding())).toBe(true);
    expect(Object.hasOwn(table.readFunding(), 'current')).toBe(false);
  });

  it.each([2, 3, 4, 5, 6, 7, 8, 9])('publishes the original opening for %i fixed seats', (players) => {
    const table = realFixture({ players, stacks: { 'ai-1': 1, 'ai-2': 1 } });
    const before = readPublications(table);
    const base = before.funding;
    const opened = successful(table.facade.requestOpenHand());
    const after = readPublications(table);
    const committed = after.funding;
    const fundingReceipt = table.readOpeningReceipt();
    const evidence = table.readOpeningEvidence();
    const { version, hand, cursor } = table.coordinator().getStatus();

    expect(committed).not.toBe(base);
    expect([base.ledgerVersion, base.rootRevision, committed.ledgerVersion, committed.rootRevision]).toEqual([1, 1, 2, 2]);
    expect(opened.identity).toEqual({ challengeId: table.challengeId, sessionKey: version.sessionKey, handId: table.handId });
    expect(table.facade.readStatus()).toMatchObject({ identity: opened.identity });
    expect(fundingReceipt).toBe(committed.receipts.at(-1));
    expect(fundingReceipt).toMatchObject({ identity: { openingKey: table.openingKey, handId: table.handId } });
    expect(evidence?.fundingReceipt).toBe(fundingReceipt);
    expect(evidence?.ownerReceipt).toMatchObject({ version: { sessionKey: version.sessionKey, handId: table.handId,
      handRevision: 0, bettingRevision: 0 }, firstSeq: 1, lastSeq: 1 });
    const [openingEvent] = successful(table.facade.readEvents(null)).events;
    expect(openingEvent).toMatchObject({ batchId: evidence?.ownerReceipt.batchId, mode: 'Open' });
    expect(hand.positionSnapshot).toEqual(table.position);
    expect(hand.participantIds).toHaveLength(players);
    expect(hand.positionSnapshot.assignments.find(({ isButton }) => isButton)).toMatchObject({
      playerId: 'human', isSmallBlind: players === 2,
    });
    const blinds = committed.entries.filter(({ type }) => type === 'BLIND');
    expect(blinds).toHaveLength(2);
    for (const assignment of table.position.assignments) {
      const { playerId, physicalSeatId, isSmallBlind, isBigBlind } = assignment;
      const initial_u = table.startingStacks[playerId];
      const nominal_u = isSmallBlind ? 1 : isBigBlind ? 2 : 0;
      const actual_u = Math.min(nominal_u, initial_u);
      expect(committed.accounts.find((account) => account.playerId === playerId)).toMatchObject({
        physicalSeatId, initial_u, available_u: initial_u - actual_u,
      });
      if (nominal_u) expect(blinds).toContainEqual(expect.objectContaining({ playerId, physicalSeatId, amount_u: actual_u }));
    }
    expect(table.facade.requestOpenHand()).toBe(opened);
    expect(table.readOpeningReceipt()).toBe(fundingReceipt);
    expect(table.readFunding()).toBe(committed);
    expect(table.coordinator().getStatus().cursor).toEqual(cursor);
    expect(table.rawOpenResults).toHaveLength(1);
    if (players === 2 || players === 9) logPublications(`open-${players}-seats`, before, after);
  });

  it.each([
    ['fold', undefined, 0], ['call', undefined, 1], ['raise', 6, 5], ['all-in', undefined, 99],
  ] as const)('uses the verified preflop %s payment in D', (actionType, targetTo_u, paid_u) => {
    const table = realFixture();
    successful(table.facade.requestOpenHand());
    const previous = readPublications(table);
    const before = previous.funding;
    const beforeFlow = table.coordinator().getStatus();
    successful(submit(table, targetTo_u === undefined ? { actionType } : { actionType, targetTo_u }));
    const [event] = actionEvents(table);
    const next = readPublications(table);
    const after = next.funding;
    const afterFlow = table.coordinator().getStatus();

    expect(event.action).toMatchObject({ actorId: 'human', paid_u });
    expect(after).not.toBe(before);
    expect(afterFlow.version).not.toBe(beforeFlow.version);
    expect(afterFlow.version.bettingRevision).toBeGreaterThan(beforeFlow.version.bettingRevision);
    expect(afterFlow.cursor.seq).toBeGreaterThan(beforeFlow.cursor.seq);
    expect(next.ownerRevision?.rootId).toBeGreaterThan(previous.ownerRevision?.rootId ?? -1);
    expect(next.coordinator).toBeGreaterThan(previous.coordinator ?? -1);
    expect(after.rootRevision).toBe(before.rootRevision + 1);
    expect(after.ledgerVersion).toBe(before.ledgerVersion + (paid_u > 0 ? 1 : 0));
    if (paid_u === 0) {
      expect(after.entries).toBe(before.entries);
      expect(after.receipts.at(-1)?.zeroAmountRecord).toMatchObject({ action: 'fold', amount_u: 0 });
    } else {
      expect(after.entries.at(-1)).toMatchObject({ type: 'ACTION', amount_u: paid_u, actionId: event.action.actionId });
    }
    logPublications(actionType, previous, next);
  });

  it('preserves all three roots after rejecting an invalid raise and accepts a corrected submission', () => {
    const table = realFixture();
    successful(table.facade.requestOpenHand());
    const before = readPublications(table);
    expect(submit(table, { actionType: 'raise', targetTo_u: 1 })).toMatchObject({ ok: false });
    const failed = readPublications(table);
    expect(failed.funding).toBe(before.funding);
    expect(failed.owner).toBe(before.owner);
    expect(failed.ownerRevision).toEqual(before.ownerRevision);
    expect(failed.coordinator).toBe(before.coordinator);
    expect(actionEvents(table)).toEqual([]);
    logPublications('rejected-action', before, failed);

    successful(submit(table, { actionType: 'raise', targetTo_u: 6 }));
    const retried = readPublications(table);
    expect(retried.funding).not.toBe(failed.funding);
    expect(retried.owner).not.toBe(failed.owner);
    expect(retried.ownerRevision?.rootId).toBeGreaterThan(failed.ownerRevision?.rootId ?? -1);
    expect(retried.coordinator).toBeGreaterThan(failed.coordinator ?? -1);
    expect(retried.funding.entries.at(-1)).toMatchObject({ type: 'ACTION', amount_u: 5 });
    logPublications('action-retry', failed, retried);
  });

  it('keeps the original opening and locks funds when real C catches a bind failure and returns ok', () => {
    const table = realFixture({ onBind() { throw new Error('injected C bind failure'); } });
    const before = readPublications(table);
    const preOpen = before.funding;
    const exposed = table.facade.requestOpenHand();
    const original = successful(table.rawOpenResults[0]);
    const opened = table.readFunding();
    const receipt = table.readOpeningReceipt();
    expect(exposed).toMatchObject({ ok: false });
    expect(opened).not.toBe(preOpen);
    expect(opened).toMatchObject({ ledgerVersion: 2, rootRevision: 2 });
    expect(receipt).toBe(opened.receipts.at(-1));
    expect(receipt?.escrow).toMatchObject({ sessionKey: original.identity.sessionKey, openingKey: table.openingKey });
    expect(table.facade.requestAction('locked', { actionType: 'fold' })).toMatchObject({ ok: false });
    expect(table.internalFacade().requestAction('locked', { actionType: 'call' })).toMatchObject({ ok: false });
    expect(table.facade.requestContinue(original.identity)).toMatchObject({ ok: false });
    expect(table.facade.requestOpenHand()).toEqual(exposed);
    expect(table.rawOpenResults).toHaveLength(1);
    expect(table.readFunding()).toBe(opened);
    expect(table.readOpeningReceipt()).toBe(receipt);
    logPublications('c-rejected-after-open', before, readPublications(table));
  });

  it('leaves all roots uncommitted when pre-publication card preparation throws', () => {
    const table = realFixture({ onRandom() { throw new Error('injected shuffle failure'); } });
    const before = readPublications(table);
    expect(table.facade.requestOpenHand()).toMatchObject({ ok: false });
    expect(table.readFunding()).toBe(before.funding);
    expect(table.readOpeningReceipt()).toBeUndefined();
    expect(table.facade.readStatus()).toBeUndefined();
    expect(table.facade.readEvents(null)).toMatchObject({ ok: false });
    expect(table.coordinator().readEvents(null)).toMatchObject({ ok: false });
    logPublications('open-shuffle-fault', before, readPublications(table));
  });
});

it('confines the funding authority imports and call sites to the trusted production composition', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const sourceFiles = globSync('Src/**/*.{ts,tsx}', { cwd: root }).map(normalizePath);
  const authorityModules: Array<[string, string]> = [];
  const publicationFactories: string[] = [];
  const trustedPath = /(?:^|\/)(FundingCommitBridge|ChipLedger|challenge-funding)(?:\.tsx?)?(?:[?#].*)?$/;
  for (const file of sourceFiles) {
    const source = readFileSync(resolve(root, file), 'utf8');
    const { program, errors } = parseSync(file, source);
    expect(errors).toEqual([]);
    new Visitor({
      Literal(node) {
        if (typeof node.value !== 'string') return;
        const authority = trustedPath.exec(normalizePath(node.value))?.[1];
        if (authority) authorityModules.push([file, authority]);
      },
      CallExpression({ callee }) {
        if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'ChipLedger' &&
            callee.property.type === 'Identifier' && callee.property.name === 'createForJointCommit') {
          publicationFactories.push(file);
        }
      },
    }).visit(program);
  }
  expect(authorityModules.sort()).toEqual([
    ['Src/app/challenge-funding.ts', 'FundingCommitBridge'],
    ['Src/app/production-challenge.ts', 'challenge-funding'],
    ['Src/domain/funding/FundingCommitBridge.ts', 'ChipLedger'],
    ['Src/domain/hand/HandFlowCoordinator.ts', 'FundingCommitBridge'],
    ['Src/domain/hand/HandSession.ts', 'FundingCommitBridge'],
  ]);
  expect(publicationFactories).toEqual(['Src/domain/funding/FundingCommitBridge.ts']);
});

interface BrowserWorkerData {
  readonly workerBarrier?: boolean;
  readonly workerProbe?: boolean;
  readonly data?: { readonly requestId: string; readonly hand: { readonly viewerId: string } };
  readonly requestId?: string;
  readonly selection?: HumanSelection;
}

function postedRequest(message: unknown): string {
  const { requestId } = message as { requestId?: string };
  if (!requestId) throw new Error('Coordinator did not post a decision request');
  return requestId;
}

it('routes real Edge Dedicated Worker replies and isolates posting faults, replays and retired permits', async () => {
  const vite = await createServer({
    configFile: false, cacheDir: 'node_modules/.vite-funding-worker',
    server: { host: '127.0.0.1', port: 0, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Vite did not open a loopback listener');
    browser = await chromium.launch({ channel: 'msedge' });
    const page = await browser.newPage();
    const endpoint = new EventTarget();
    const posts: string[] = [];
    const probes: NonNullable<BrowserWorkerData['data']>[] = [];
    const replies: Array<{ requestId: string | undefined; sameWorker: boolean; sourceWasNull: boolean; root: number }> = [];
    const browserPosts: Array<Promise<void>> = [];
    let throwOnNextPost = true;
    let synchronousReply = false;
    let browserPostFailure: { name: string; message: string } | undefined;
    let applicationCheck: ReturnType<RealFixture['facade']['requestAction']> | undefined;

    function deliver(data: unknown) {
      endpoint.dispatchEvent(new MessageEvent('message', { data }));
    }

    const table = realFixture({
      button: 'ai-1',
      worker: {
        endpoint,
        addMessageListener(listener) { endpoint.addEventListener('message', listener as EventListener); },
        removeMessageListener(listener) { endpoint.removeEventListener('message', listener as EventListener); },
        postMessage(message) {
          const requestId = postedRequest(message);
          posts.push(requestId);
          if (throwOnNextPost) {
            throwOnNextPost = false;
            if (!browserPostFailure) throw new Error('Missing native Worker posting fault');
            throw new DOMException(browserPostFailure.message, browserPostFailure.name);
          }
          if (synchronousReply) deliver({ requestId, selection: { actionType: 'call' } });
          browserPosts.push(page.evaluate((data) => {
            (globalThis as typeof globalThis & { testWorker: Worker }).testWorker.postMessage(data);
          }, message));
        },
      },
      postHumanDecision(request) {
        if (synchronousReply && !applicationCheck) {
          applicationCheck = table.facade.requestAction(request.requestId, { actionType: 'check' });
        }
      },
    });
    await page.exposeFunction('receiveWorkerReply', (data: BrowserWorkerData, sameWorker: boolean, sourceWasNull: boolean) => {
      if (data.workerProbe && data.data) probes.push(data.data);
      else if (!data.workerBarrier) {
        deliver(data);
        replies.push({ requestId: data.requestId, sameWorker, sourceWasNull, root: table.readFunding().rootRevision });
      }
    });
    await page.route('**/d2-worker-contract', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await page.goto(`http://127.0.0.1:${address.port}/d2-worker-contract`);
    browserPostFailure = await page.evaluate(() => {
      const state = globalThis as typeof globalThis & {
        testWorker: Worker;
        workerBarrier?: () => void;
        receiveWorkerReply: (data: BrowserWorkerData, sameWorker: boolean, sourceWasNull: boolean) => Promise<void>;
      };
      const worker = new Worker('/tests/e2e/fixtures/hand-flow-test-worker.ts', { type: 'module' });
      state.testWorker = worker;
      let delivered = Promise.resolve();
      worker.addEventListener('message', (event: MessageEvent<BrowserWorkerData>) => {
        const { data } = event;
        const sameWorker = event.currentTarget === worker;
        const sourceWasNull = event.source === null;
        delivered = delivered.then(() => state.receiveWorkerReply(data, sameWorker, sourceWasNull));
        if (data.workerBarrier) void delivered.then(() => state.workerBarrier?.());
      });
      try {
        worker.postMessage(() => {});
      } catch (error) {
        if (error instanceof DOMException) return { name: error.name, message: error.message };
        throw error;
      }
      throw new Error('Dedicated Worker unexpectedly cloned a function');
    });
    expect(browserPostFailure.name).toBe('DataCloneError');

    async function flushWorker() {
      await Promise.all(browserPosts.splice(0));
      await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const state = globalThis as typeof globalThis & { testWorker: Worker; workerBarrier?: () => void };
        const timer = setTimeout(() => reject(new Error('Dedicated Worker barrier timed out')), 4_000);
        state.workerBarrier = () => { clearTimeout(timer); resolve(); };
        state.testWorker.postMessage({ workerBarrier: true });
      }));
    }

    successful(table.facade.requestOpenHand());
    const opened = readPublications(table);
    const afterOpen = opened.funding;
    expect(posts).toHaveLength(1);
    expect(table.failures).toContainEqual({ kind: 'endpoint', code: 'WORKER_POST_FAILED' });
    deliver({ requestId: posts[0], selection: { actionType: 'call' } });
    expect(table.readFunding()).toBe(afterOpen);
    expect(actionEvents(table)).toEqual([]);
    logPublications('worker-post-throw', opened, readPublications(table));

    synchronousReply = true;
    table.coordinator().requestDecision('ai-1');
    synchronousReply = false;
    expect(posts).toHaveLength(2);
    expect(posts[1]).not.toBe(posts[0]);
    expect(applicationCheck).toMatchObject({ ok: true });
    expect(actionEvents(table).map(({ action }) => [action.actorId, action.actionType, action.paid_u]))
      .toEqual([['ai-1', 'call', 1], ['human', 'check', 0]]);
    const afterCheck = table.readFunding();
    expect(afterCheck.ledgerVersion).toBe(afterOpen.ledgerVersion + 1);
    expect(afterCheck.rootRevision).toBe(afterOpen.rootRevision + 2);
    expect(afterCheck.receipts.at(-1)?.zeroAmountRecord).toMatchObject({ action: 'check', amount_u: 0 });
    await flushWorker();
    expect(table.readFunding()).toBe(afterCheck);
    logPublications('worker-synchronous-reentry-call-check', opened, readPublications(table));

    const flopRequest = table.humanRequests.at(-1)!.requestId;
    const acceptedBet = successful(table.facade.requestAction(flopRequest, { actionType: 'bet', targetTo_u: 4 }));
    const afterBet = table.readFunding();
    expect(acceptedBet.duplicate).toBe(false);
    expect(table.facade.requestAction(flopRequest, { actionType: 'bet', targetTo_u: 4 }))
      .toMatchObject({ ok: true, duplicate: true });
    expect(table.facade.requestAction(flopRequest, { actionType: 'bet', targetTo_u: 5 }))
      .toMatchObject({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(table.readFunding()).toBe(afterBet);
    expect(actionEvents(table).at(-1)?.action).toMatchObject({ actorId: 'human', actionType: 'bet', paid_u: 4 });
    table.coordinator().lifecycle.revokeHand();
    const retired = table.readFunding();
    await flushWorker();
    expect(table.readFunding()).toBe(retired);

    table.coordinator().lifecycle.beginHand();
    table.coordinator().requestDecision('ai-1');
    await flushWorker();
    const afterWorker = table.readFunding();
    expect(afterWorker.ledgerVersion).toBe(afterBet.ledgerVersion + 1);
    expect(afterWorker.rootRevision).toBe(afterBet.rootRevision + 1);
    expect(actionEvents(table).map(({ action }) => [action.actorId, action.actionType, action.paid_u])).toEqual([
      ['ai-1', 'call', 1], ['human', 'check', 0], ['human', 'bet', 4], ['ai-1', 'call', 4],
    ]);
    expect(probes.map(({ requestId }) => requestId)).toEqual(posts.slice(1));
    expect(probes.every(({ hand }) => hand.viewerId === 'ai-1')).toBe(true);
    expect(replies.every(({ sameWorker, sourceWasNull }) => sameWorker && sourceWasNull)).toBe(true);
    expect(replies.filter(({ requestId }) => requestId === posts[2]).length).toBeGreaterThan(1);
    expect(table.failures).toContainEqual({ kind: 'command', code: 'STALE_EXECUTION_PERMIT' });
    console.log('D2 Worker evidence ' + JSON.stringify({ posts, replies, failures: table.failures,
      nativePostFailure: browserPostFailure.name, probeCount: probes.length,
      retiredRootPreserved: retired === afterBet, finalLedgerVersion: afterWorker.ledgerVersion,
      finalFundingRevision: afterWorker.rootRevision }));
  } finally {
    try {
      await browser?.close();
    } finally {
      // The fixture owns this loopback server and all of its connections.
      const server = vite.httpServer;
      if (server && 'closeAllConnections' in server) server.closeAllConnections();
      await vite.close();
    }
  }
}, 25_000);
