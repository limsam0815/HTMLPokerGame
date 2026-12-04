import { globSync, readFileSync } from 'node:fs';
import { normalizePath, parseSync, Visitor } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { ChipLedger } from '../../Src/domain/funding/ChipLedger';
import { handSettledEventId } from '../../Src/domain/funding/FundingTypes';
import type {
  ActionRequest, ContinuationOpenHandRequest, FundingReceipt, FundingRequest, FundingResult, HandCommandReceipt, OpenHandRequest,
  SettleHandIdentity, SettlementBinding, SettlementPlanReadPort, TerminalFundingPlan,
} from '../../Src/domain/funding/FundingTypes';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

it('keeps D3 settlement preparation and native storage in the trusted funding modules', () => {
  const imports: Array<[string, string]> = [];
  const settlementModules = /(?:^|\/)(SettlementExecutor|funding-indexeddb)(?:\.tsx?)?(?:[?#].*)?$/;
  for (const file of globSync('Src/**/*.{ts,tsx}').map(normalizePath)) {
    const { program, errors } = parseSync(file, readFileSync(file, 'utf8'));
    expect(errors).toEqual([]);
    new Visitor({
      Literal(node) {
        if (typeof node.value !== 'string') return;
        const moduleName = settlementModules.exec(normalizePath(node.value))?.[1];
        if (moduleName) imports.push([file, moduleName]);
      },
    }).visit(program);
  }
  expect(imports.sort()).toEqual([
    ['Src/app/challenge-funding.ts', 'funding-indexeddb'],
    ['Src/app/funding-indexeddb.ts', 'SettlementExecutor'],
    ['Src/domain/funding/ChipLedger.ts', 'SettlementExecutor'],
    ['Src/domain/funding/FundingCommitBridge.ts', 'SettlementExecutor'],
  ]);
});

const challengeId = 'settlement-executor';
const handId = 'terminal-hand';
const sessionKey = 'hand-1';
const openingKey = 'first-hand';
const ruleRevision = 'D01-V1.0';
const identity = Object.freeze({ type: 'SETTLE_HAND' as const, challengeId, sessionKey, handId });
const seatMap = SeatMap.create([
  { playerId: 'human', kind: 'human' }, { playerId: 'ai-1', kind: 'ai' }, { playerId: 'ai-2', kind: 'ai' },
]);
const position = createPositionSnapshot(seatMap, 'human');
const { seatMapVersion } = position;

function accepted<T>(result: FundingResult<T>): T {
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const field of Object.values(value)) freeze(field);
    Object.freeze(value);
  }
  return value;
}

function fixture() {
  let sessionKey: string = identity.sessionKey;
  let handId: string = identity.handId;
  const adapter = Object.freeze({});
  const factory = ChipLedger.createForJointCommit(challengeId, adapter);
  const { ledger, validateForJointCommit } = factory;
  const ownerReceipts = new Map<FundingReceipt, HandCommandReceipt>();
  const to = { kind: 'ESCROW' as const, sessionKey, handId };
  let active = true;
  let plan: TerminalFundingPlan | undefined;
  let onPlanRead: (() => void) | undefined;
  let ownerSeq = 0;
  let bettingRevision = 0;
  const port: SettlementPlanReadPort = Object.freeze({
    read(this: SettlementPlanReadPort) {
      if (this !== port) return { status: 'UNAUTHORIZED' as const };
      const current = plan;
      onPlanRead?.();
      return current ? { status: 'READY' as const, plan: current } : { status: 'WAITING' as const };
    },
  });

  function versions() {
    const { ledgerVersion, rootRevision } = ledger.snapshot();
    return { expectedLedgerVersion: ledgerVersion, expectedRootRevision: rootRevision };
  }

  function prepare(request: FundingRequest) {
    const permit = ledger.issuePermit(request.identity, 'EXECUTE');
    return { permit, candidate: accepted(ledger.prepare(permit, request)) };
  }

  function commit(request: FundingRequest) {
    const { permit, candidate } = prepare(request);
    try {
      if (request.identity.type === 'INITIALIZE') return accepted(ledger.commit(permit, candidate));
      const jointIdentity = request.identity.type === 'OPEN_HAND' ? { ...request.identity, sessionKey } : request.identity;
      const { cell, nextFundingRoot, receipt } = accepted(validateForJointCommit(adapter, permit, candidate, jointIdentity));
      bettingRevision = request.identity.type === 'ACTION' ? (request as ActionRequest).toBettingRevision : 0;
      const seq = ++ownerSeq;
      const ownerReceipt = freeze({
        commandId: request.identity.type === 'ACTION' ? request.identity.actionId : request.identity.openingKey,
        version: { sessionKey, handId, ruleRevision, handRevision: 0, bettingRevision },
        batchId: `${sessionKey}:${seq}`, firstSeq: seq, lastSeq: seq,
      });
      ownerReceipts.set(receipt, ownerReceipt);
      cell.current = nextFundingRoot;
      return receipt;
    } finally {
      ledger.retirePermit(permit);
    }
  }

  const initial = { human: 100, 'ai-1': 60, 'ai-2': 20 };
  const players = seatMap.assignments.map(({ playerId, physicalSeatId, kind }) => ({
    playerId, physicalSeatId, playerKind: kind, initial_u: initial[playerId as keyof typeof initial],
  }));
  commit({ identity: { type: 'INITIALIZE', challengeId }, ruleRevision, configurationId: 'test',
    configurationVersion: 'v1', players, ...versions() });
  const request: OpenHandRequest = {
    identity: { type: 'OPEN_HAND', challengeId, openingKey, handId },
    sessionKey, ruleRevision, seatMapVersion, players, buttonSeatId: position.buttonSeatId,
    ...versions(),
    blinds: (['SB', 'BB'] as const).map((blind, index) => {
      const seat = position.assignments.find(({ positions }) => positions.includes(blind))!;
      return { blind, playerId: seat.playerId, physicalSeatId: seat.physicalSeatId, amount_u: index + 1,
        from: { kind: 'PLAYER' as const, playerId: seat.playerId }, to };
    }),
  };
  commit(request);

  function action(playerId: string, paid_u: number, actionType: ActionRequest['action']): ActionRequest {
    return {
      identity: { type: 'ACTION', challengeId, sessionKey, handId, playerId,
        physicalSeatId: seatMap.assignmentForPlayer(playerId).physicalSeatId,
        actionId: `${playerId}:${ownerSeq + 1}`, generation: 1 },
      action: actionType, ...(actionType === 'raise' ? { targetTo_u: paid_u } : {}), paid_u,
      fromHandRevision: 0, toHandRevision: 0, fromBettingRevision: bettingRevision,
      toBettingRevision: bettingRevision + 1, ruleRevision, seatMapVersion, ...versions(),
    };
  }

  function settle170(check = false) {
    if (check) commit(action('human', 0, 'check'));
    commit(action('human', 90, 'raise'));
    commit(action('ai-1', 59, 'call'));
    commit(action('ai-2', 18, 'call'));
    const seq = ownerSeq + 4;
    plan = freeze({
      schemaVersion: 1,
      planId: '170u-original-plan',
      source: { challengeId, sessionKey, handId, ruleRevision, seatMapVersion, handRevision: 1, bettingRevision,
        handoffId: `${sessionKey}:terminal:${seq}`, cursor: { sessionKey, seq } },
      contributions: [{ playerId: 'human', handContribution_u: 90 }, { playerId: 'ai-1', handContribution_u: 60 },
        { playerId: 'ai-2', handContribution_u: 20 }],
      refunds: [{ playerId: 'human', amount_u: 30, fromThreshold_u: 60, throughThreshold_u: 90 }],
      pots: [
        { potIndex: 0, amount_u: 60, eligiblePlayerIds: ['human', 'ai-1', 'ai-2'], winnerIds: ['ai-2'],
          payouts: [{ playerId: 'ai-2', amount_u: 60 }] },
        { potIndex: 1, amount_u: 80, eligiblePlayerIds: ['human', 'ai-1'], winnerIds: ['ai-1'],
          payouts: [{ playerId: 'ai-1', amount_u: 80 }] },
      ],
      totals: { totalContributions_u: 170, totalRefunds_u: 30, totalPots_u: 140, totalPayouts_u: 140 },
      audit: { contributionConserved: true, payoutConserved: true, everyPotConserved: true, noSingleContributorPot: true },
    });
    return plan;
  }

  function continuation(multipleBuyIns: boolean) {
    const h1Binding = factory.bindSettlement(adapter, port, identity, () => active, (row) => ownerReceipts.get(row))!;
    const h1Plan = settle170();
    if (multipleBuyIns) plan = freeze({ ...h1Plan, pots: h1Plan.pots.map((pot) => ({
      ...pot, winnerIds: ['human'], payouts: [{ playerId: 'human', amount_u: pot.amount_u }],
    })) });
    const h1 = accepted(ledger.prepareSettlement(h1Binding));
    accepted(ledger.publishSettlement(h1Binding, h1.candidate));
    const eventId = h1.evidence.outboxItem.eventId;
    const boundary = { ...identity, fundingTransactionId: h1.receipt.transactionId, handSettledEventId: eventId,
      authorityReference: JSON.stringify(['s2-06d-hand-settled-authority-v1', 'unit-instance', h1.receipt.transactionId, eventId]),
      ruleRevision };
    handId = JSON.stringify(['s2-06d-hand-v1', challengeId, eventId]);
    sessionKey = 'hand-2';
    const target = freeze({ type: 'SETTLE_HAND' as const, challengeId, sessionKey, handId });
    const openingKey = JSON.stringify(['s2-06d-continuation-v1', challengeId, eventId]);
    const buyIns = h1.receipt.accounts.filter((row) => row.available_u === 0 && row.playerKind === 'ai')
      .map((row) => ({ playerId: row.playerId, physicalSeatId: row.physicalSeatId, amount_u: row.initial_u }));
    const next: ContinuationOpenHandRequest = { ...request, ...versions(), handBoundaryRef: boundary, buyIns,
      identity: { type: 'OPEN_HAND', challengeId, openingKey, handId }, sessionKey,
      players: h1.receipt.accounts.map((row) => ({ ...row, initial_u: row.available_u +
        (buyIns.find((buy) => buy.playerId === row.playerId)?.amount_u ?? 0) })),
      blinds: request.blinds.map((blind) => ({ ...blind, to: { kind: 'ESCROW', sessionKey, handId } })) };
    plan = undefined;
    ownerSeq = 0;
    const opened = commit(next);
    const nextPort: SettlementPlanReadPort = Object.freeze({ read() {
      return this === nextPort && plan ? { status: 'READY' as const, plan } : { status: 'WAITING' as const };
    } });
    const binding = factory.bindSettlement(adapter, nextPort, target, () => active, (row) => ownerReceipts.get(row))!;
    commit(action('human', 0, 'check'));
    commit(action('human', 40, 'raise'));
    commit(action('ai-1', 29, 'call'));
    commit(action('ai-2', 18, 'call'));
    commit(action('human', 0, 'fold'));
    const seq = ownerSeq + 4;
    plan = freeze({ ...h1Plan, planId: 'H2-independent-plan',
      source: { ...h1Plan.source, sessionKey, handId, bettingRevision,
        handoffId: sessionKey + ':terminal:' + seq, cursor: { sessionKey, seq } },
      contributions: [{ playerId: 'human', handContribution_u: 40 }, { playerId: 'ai-1', handContribution_u: 30 },
        { playerId: 'ai-2', handContribution_u: 20 }],
      refunds: [{ playerId: 'human', amount_u: 10, fromThreshold_u: 30, throughThreshold_u: 40 }],
      pots: [
        { potIndex: 0, amount_u: 60, eligiblePlayerIds: ['ai-1', 'ai-2'], winnerIds: ['ai-2'],
          payouts: [{ playerId: 'ai-2', amount_u: 60 }] },
        { potIndex: 1, amount_u: 20, eligiblePlayerIds: ['ai-1'], winnerIds: ['ai-1'],
          payouts: [{ playerId: 'ai-1', amount_u: 20 }] },
      ],
      totals: { totalContributions_u: 90, totalRefunds_u: 10, totalPots_u: 80, totalPayouts_u: 80 },
    });
    return { h1, h1Binding, binding, nextPort, target, opened, plan };
  }

  return {
    ...factory, adapter, ownerReceipts, settle170, prepare, commit, action, continuation,
    bind(planPort = port, target: SettleHandIdentity = identity) {
      return factory.bindSettlement(adapter, planPort, target, () => active, (receipt) => ownerReceipts.get(receipt));
    },
    replacePlan(replacement: TerminalFundingPlan) { plan = replacement; },
    observePlanReads(observer: () => void) { onPlanRead = observer; },
    revoke() { active = false; },
    port,
  };
}

const balances = (accounts: readonly { playerId: string; available_u: number }[]) =>
  Object.fromEntries(accounts.map(({ playerId, available_u }) => [playerId, available_u]));

describe('D3 settlement reservation and archival evidence', () => {
  it('reconciles every 170u payment and archives original funding and B1 owner receipts', () => {
    const { ledger, bind, settle170, ownerReceipts } = fixture();
    const binding = bind()!;
    const plan = settle170(true);
    const base = ledger.snapshot();
    const prepared = accepted(ledger.prepareSettlement(binding));
    const { evidence, receipt, candidate } = prepared;

    expect(prepared.originalPlan).toBe(plan);
    expect(evidence.plan).toBe(plan);
    expect(evidence.transactions.slice(0, -1)).toEqual(base.transactions);
    expect(evidence.idempotency.slice(0, -1)).toEqual(base.idempotency);
    expect(evidence.transactions.map(({ receipt }) => receipt.identity.type)).toEqual([
      'INITIALIZE', 'OPEN_HAND', 'ACTION', 'ACTION', 'ACTION', 'ACTION', 'SETTLE_HAND',
    ]);
    const originals = new Map(base.receipts.map((original) => [original.transactionId, original]));
    evidence.transactions.slice(0, -1).forEach(({ receipt: original }, i) => expect(original).toBe(base.receipts[i]));
    expect(evidence.openingReceipt.openingReceipt).toBe(ownerReceipts.get(base.receipts[1]));
    expect(base.transactions[1].key).toBe(evidence.idempotency[1].key);
    expect(evidence.idempotency[1].normalizedRequest).toBe(evidence.openingReceipt.normalizedRequest);
    for (const row of evidence.actionReceipts) {
      const original = originals.get(row.transactionId)!;
      expect(row.ownerReceipt).toBe(ownerReceipts.get(original));
      expect(row.ownerReceipt.commandId).toBe(row.identity.actionId);
    }
    expect(evidence.actionReceipts[0].zeroAmountRecord).toMatchObject({ action: 'check', amount_u: 0 });
    expect(evidence.entries.map(({ type, amount_u }) => [type, amount_u])).toEqual([
      ['INITIALIZE', 60], ['INITIALIZE', 20], ['INITIALIZE', 100], ['BLIND', 1], ['BLIND', 2],
      ['ACTION', 90], ['ACTION', 59], ['ACTION', 18], ['REFUND', 30], ['PAYOUT', 60], ['PAYOUT', 80],
    ]);
    expect(evidence.escrowBefore.held_u).toBe(170);
    expect(evidence.escrowBefore.paidByPlayer_u).toEqual([
      { playerId: 'ai-1', amount_u: 60 }, { playerId: 'ai-2', amount_u: 20 }, { playerId: 'human', amount_u: 90 },
    ]);
    expect(balances(base.receipts[0].accounts)).toEqual({ human: 100, 'ai-1': 60, 'ai-2': 20 });
    expect(balances(evidence.accountsBefore)).toEqual({ human: 10, 'ai-1': 0, 'ai-2': 0 });
    expect(balances(receipt.accounts)).toEqual({ human: 40, 'ai-1': 80, 'ai-2': 60 });
    expect(receipt.escrow).toMatchObject({ status: 'SETTLED', held_u: 0 });
    expect(receipt.committedLedgerVersion).toBe(base.ledgerVersion + 1);
    expect(receipt.committedRootRevision).toBe(base.rootRevision + 1);
    expect(receipt.handSettledEventId).toBe(handSettledEventId(identity));
    expect(ledger.snapshot()).toBe(base);
    expect(ledger.validateSettlement(binding, candidate)).toBe(true);
    expect(accepted(ledger.publishSettlement(binding, candidate)).receipt).toBe(receipt);
    expect(ledger.publishSettlement(binding, candidate)).toEqual({ ok: false, code: 'STALE_ROOT_REVISION' });
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
  });

  it('blocks prepared and new D2 writes until the reservation is resolved', () => {
    const { ledger, bind, settle170, prepare, action, adapter, validateForJointCommit } = fixture();
    const binding = bind()!;
    const openingRoot = ledger.snapshot();
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(ledger.snapshot()).toBe(openingRoot);
    settle170();
    const root = ledger.snapshot();
    const next = action('human', 0, 'check');
    const d2 = prepare(next);
    expect(validateForJointCommit(adapter, d2.permit, d2.candidate, next.identity).ok).toBe(true);
    const terminal = accepted(ledger.prepareSettlement(binding));
    expect(terminal.receipt.expectedRootRevision).toBe(root.rootRevision);
    expect(terminal.receipt.expectedLedgerVersion).toBe(root.ledgerVersion);
    expect(terminal.receipt.expectedRootRevision).toBeGreaterThan(openingRoot.rootRevision);
    expect(validateForJointCommit(adapter, d2.permit, d2.candidate, next.identity))
      .toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect(ledger.prepare(d2.permit, next)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect(ledger.commit(d2.permit, d2.candidate)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect(ledger.snapshot()).toBe(root);
    expect(ledger.discardSettlement(binding, terminal.candidate)).toBe(true);
    expect(ledger.snapshot()).toBe(root);
    expect(ledger.publishSettlement(binding, terminal.candidate).ok).toBe(false);
    expect(validateForJointCommit(adapter, d2.permit, d2.candidate, next.identity).ok).toBe(true);
    const restored = accepted(ledger.prepareSettlement(binding));
    expect(restored.transaction.transactionId).toBe(terminal.transaction.transactionId);
    expect(restored.receipt.normalizedRequest.canonical).toBe(terminal.receipt.normalizedRequest.canonical);
  });

  it('projects known committed evidence after revocation and rejects stale normal validation', () => {
    const { ledger, bind, settle170, revoke } = fixture();
    const binding = bind()!;
    settle170();
    const { candidate, receipt, evidence } = accepted(ledger.prepareSettlement(binding));
    expect(ledger.validateSettlement(binding, candidate)).toBe(true);
    revoke();
    expect(ledger.validateSettlement(binding, candidate)).toBe(false);
    expect(ledger.publishSettlement(binding, candidate)).toMatchObject({ ok: true, value: { receipt, evidence } });
    expect(ledger.snapshot().receipts.at(-1)).toBe(receipt);
  });

  it('denies fake bindings, copied original ports, cross-hand bindings and changed original plans', () => {
    const { ledger, bind, port, settle170 } = fixture();
    expect(bind(port, { ...identity, challengeId: 'another-challenge' })).toBeUndefined();
    expect(bind(port, { ...identity, sessionKey: 'another-session' })).toBeUndefined();
    expect(bind(port, { ...identity, handId: 'another-hand' })).toBeUndefined();
    const copied = bind(Object.freeze({ ...port }))!;
    settle170();
    expect(ledger.prepareSettlement({} as SettlementBinding)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    expect(ledger.prepareSettlement(copied)).toEqual({ ok: false, code: 'UNAUTHORIZED' });

    const original = fixture();
    const binding = original.bind()!;
    const plan = original.settle170();
    const { candidate } = accepted(original.ledger.prepareSettlement(binding));
    original.replacePlan(freeze({ ...plan, contributions: [...plan.contributions].reverse() }));
    expect(original.ledger.validateSettlement(binding, candidate)).toBe(false);
    expect(original.ledger.discardSettlement(binding, candidate)).toBe(true);
    expect(original.ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
  });

  it('drops a prepared root when the original C plan changes while it is being read', () => {
    const { ledger, bind, settle170, replacePlan, observePlanReads, action, prepare } = fixture();
    const binding = bind()!;
    const plan = settle170();
    const replacement = freeze({ ...plan, contributions: [...plan.contributions].reverse() });
    observePlanReads(() => replacePlan(replacement));
    const base = ledger.snapshot();
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'STALE_SOURCE' });
    expect(ledger.snapshot()).toBe(base);
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    expect(prepare(action('human', 0, 'check')).candidate).toBeDefined();
  });

  it('discards unpublished work if execution was revoked during candidate preparation', () => {
    const { ledger, bind, settle170, observePlanReads, revoke } = fixture();
    const binding = bind()!;
    settle170();
    observePlanReads(revoke);
    const root = ledger.snapshot();
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'STALE_SOURCE' });
    expect(ledger.snapshot()).toBe(root);
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
  });

  it('rejects a terminal plan tied to the root before a newly committed zero-amount action', () => {
    const { ledger, bind, settle170, commit, action } = fixture();
    const binding = bind()!;
    settle170();
    const prior = ledger.snapshot();
    commit(action('human', 0, 'check'));
    const current = ledger.snapshot();
    expect(current.ledgerVersion).toBe(prior.ledgerVersion);
    expect(current.rootRevision).toBe(prior.rootRevision + 1);
    expect(current.escrows).toBe(prior.escrows);
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'FUNDING_INVARIANT' });
    expect(ledger.snapshot()).toBe(current);
    expect(current.pendingEvents).toEqual([]);
  });

  it('rejects copied and foreign settlement candidates with the same hand identity', () => {
    const first = fixture();
    const second = fixture();
    const firstBinding = first.bind()!;
    const secondBinding = second.bind()!;
    first.settle170();
    second.settle170();
    const firstCandidate = accepted(first.ledger.prepareSettlement(firstBinding)).candidate;
    const secondRoot = second.ledger.snapshot();
    const secondCandidate = accepted(second.ledger.prepareSettlement(secondBinding)).candidate;
    expect(second.ledger.validateSettlement(secondBinding, firstCandidate)).toBe(false);
    expect(second.ledger.publishSettlement(secondBinding, firstCandidate).ok).toBe(false);
    expect(second.ledger.discardSettlement(secondBinding, Object.freeze({ ...secondCandidate }))).toBe(false);
    expect(second.ledger.snapshot()).toBe(secondRoot);
    expect(second.ledger.discardSettlement(secondBinding, secondCandidate)).toBe(true);
  });

  it.each([
    ['after refund preparation', (row) => row.type === 'PAYOUT' && row.potIndex === 0],
    ['after the first pot', (row) => row.type === 'PAYOUT' && row.potIndex === 1],
    ['after the final pot', (row) => row.type === 'HandSettled'],
    ['before the batch can be published', (row) => 'reservation' in row && 'next' in row && 'success' in row],
  ] satisfies readonly (readonly [string, (row: Record<string, unknown>) => boolean])[])('discards all work on failure %s', (_, failsAt) => {
    const { ledger, bind, settle170 } = fixture();
    const binding = bind()!;
    settle170();
    const base = ledger.snapshot();
    const freezeOriginal = Object.freeze;
    let injected = false;
    const spy = vi.spyOn(Object, 'freeze').mockImplementation((value) => {
      if (value !== null && typeof value === 'object' && failsAt(value as Record<string, unknown>)) {
        injected = true;
        throw new Error('Candidate construction interrupted');
      }
      return freezeOriginal(value);
    });
    let result;
    try {
      result = ledger.prepareSettlement(binding);
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(result).toEqual({ ok: false, code: 'FUNDING_INVARIANT' });
    expect(ledger.snapshot()).toBe(base);
    expect(ledger.snapshot().pendingEvents).toEqual([]);
    const { candidate } = accepted(ledger.prepareSettlement(binding));
    expect(ledger.discardSettlement(binding, candidate)).toBe(true);
  });

  it.each([
    ['89/61/20u with unchanged total', (p) => ({ ...p, contributions: p.contributions.map((row, i) =>
      ({ ...row, handContribution_u: [89, 61, 20][i] })) })],
    ['wrong refund player', (p) => ({ ...p, refunds: [{ ...p.refunds[0], playerId: 'ai-1' }] })],
    ['wrong payout player', (p) => ({ ...p, pots: [{ ...p.pots[0], payouts: [{ playerId: 'human', amount_u: 60 }] }, p.pots[1]] })],
    ['ineligible winner', (p) => ({ ...p, pots: [p.pots[0], { ...p.pots[1], winnerIds: ['ai-2'],
      payouts: [{ playerId: 'ai-2', amount_u: 80 }] }] })],
    ['wrong pot payout total', (p) => ({ ...p, pots: [{ ...p.pots[0], payouts: [{ playerId: 'ai-2', amount_u: 59 }] }, p.pots[1]] })],
    ['stale action version', (p) => ({ ...p, source: { ...p.source, bettingRevision: p.source.bettingRevision - 1 } })],
    ['wrong pot index', (p) => ({ ...p, pots: [p.pots[1], p.pots[0]] })],
    ['negative amount', (p) => ({ ...p, refunds: [{ ...p.refunds[0], amount_u: -30 }] })],
    ['unsafe amount', (p) => ({ ...p, refunds: [{ ...p.refunds[0], amount_u: Number.MAX_SAFE_INTEGER + 1 }] })],
    ['duplicate pot', (p) => ({ ...p, pots: [p.pots[0], p.pots[0]] })],
    ['missing payment', (p) => ({ ...p, contributions: p.contributions.slice(1) })],
  ] satisfies readonly (readonly [string, (plan: TerminalFundingPlan) => TerminalFundingPlan])[])('rejects %s', (_, replace) => {
    const { ledger, bind, settle170, replacePlan } = fixture();
    const binding = bind()!;
    replacePlan(freeze(replace(settle170())));
    const base = ledger.snapshot();
    expect(ledger.prepareSettlement(binding).ok).toBe(false);
    expect(ledger.snapshot()).toBe(base);
    expect(ledger.snapshot().pendingEvents).toEqual([]);
  });

  it('rejects absent or mismatched B1 receipts even when funding balances agree', () => {
    const { ledger, bind, settle170, ownerReceipts } = fixture();
    const binding = bind()!;
    settle170();
    const base = ledger.snapshot();
    ownerReceipts.set(base.receipts[2], ownerReceipts.get(base.receipts[3])!);
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'FUNDING_INVARIANT' });
    expect(ledger.snapshot()).toBe(base);
  });
});

describe('R03 continuation settlement', () => {
  it.each([false, true])('retains H1 and reconciles H2 refunds, side pots and buy-ins (multiple=%s)', (multiple) => {
    const { ledger, continuation, ownerReceipts } = fixture();
    const { h1, h1Binding, binding, opened } = continuation(multiple);
    const base = ledger.snapshot();
    const h2 = accepted(ledger.prepareSettlement(binding));
    const { evidence, receipt } = h2;
    expect(opened.expectedLedgerVersion).toBe(h1.receipt.committedLedgerVersion);
    expect(opened.expectedRootRevision).toBe(h1.receipt.committedRootRevision);
    expect(evidence.openingReceipt.buyIns).toBe(opened.buyIns);
    expect(evidence.openingReceipt.buyIns.map((buy) => [buy.aiId, buy.amount_u]))
      .toEqual(multiple ? [['ai-1', 60], ['ai-2', 20]] : []);
    expect(evidence.entries.filter((e) => e.type === 'BUY_IN').map((e) => [e.playerId, e.amount_u]))
      .toEqual(multiple ? [['ai-1', 60], ['ai-2', 20]] : []);
    expect(evidence.entries.filter((e) => e.type === 'BLIND').map((e) => [e.playerId, e.amount_u]))
      .toEqual([['ai-1', 1], ['ai-2', 2]]);
    expect(evidence.entries.filter((e) => e.type === 'REFUND' || e.type === 'PAYOUT').map((e) =>
      [e.type, e.playerId, e.amount_u])).toEqual([['REFUND', 'human', 10], ['PAYOUT', 'ai-2', 60], ['PAYOUT', 'ai-1', 20]]);
    expect(evidence.escrowBefore.paidByPlayer_u.map((row) => [row.playerId, row.amount_u]))
      .toEqual([['ai-1', 30], ['ai-2', 20], ['human', 40]]);
    const zeros = evidence.actionReceipts.filter((r) => r.zeroAmountRecord);
    expect(zeros.map((r) => r.zeroAmountRecord?.action)).toEqual(['check', 'fold']);
    for (const row of zeros) {
      expect(row.committedLedgerVersion).toBe(row.expectedLedgerVersion);
      expect(row.committedRootRevision).toBe(row.expectedRootRevision + 1);
      expect(row.ownerReceipt).toBe(ownerReceipts.get(evidence.transactions.find((t) => t.transactionId === row.transactionId)!.receipt));
      expect(evidence.idempotency.find((r) => r.transactionId === row.transactionId)?.normalizedRequest).toBe(row.normalizedRequest);
    }
    expect(evidence.transactions.filter((t) => h1.evidence.transactions.includes(t))).toEqual([h1.evidence.transactions[0]]);
    expect(evidence.entries.filter((e) => h1.evidence.entries.includes(e))).toEqual(h1.evidence.entries.filter((e) => e.type === 'INITIALIZE'));
    expect(evidence.idempotency.filter((r) => h1.evidence.idempotency.includes(r))).toEqual([h1.evidence.idempotency[0]]);
    expect(evidence.openingReceipt.openingReceipt).toBe(ownerReceipts.get(opened));
    expect(balances(receipt.accounts)).toEqual(multiple ? { human: 150, 'ai-1': 50, 'ai-2': 60 } :
      { human: 10, 'ai-1': 70, 'ai-2': 100 });
    expect(receipt.accounts.map((a) => [a.playerId, a.totalInjected_u, a.buyInCount])).toEqual(multiple ?
      [['ai-1', 120, 1], ['ai-2', 40, 1], ['human', 100, 0]] : [['ai-1', 60, 0], ['ai-2', 20, 0], ['human', 100, 0]]);
    expect(receipt.escrow.held_u).toBe(0);
    expect(ledger.publishSettlement(h1Binding, h2.candidate).ok).toBe(false);
    expect(ledger.discardSettlement(h1Binding, h2.candidate)).toBe(false);
    expect(ledger.snapshot()).toBe(base);
    expect(accepted(ledger.publishSettlement(binding, h2.candidate)).evidence).toBe(evidence);
    expect(ledger.snapshot().pendingEvents).toEqual([h1.evidence.outboxItem, evidence.outboxItem]);
    expect(ledger.snapshot().transactions.find((t) => t.transactionId === h1.receipt.transactionId)).toBe(h1.transaction);
    expect(ledger.prepareSettlement(binding).ok).toBe(false);
  });

  it('refuses equal-total H2 contributions reassigned between players', () => {
    const { ledger, continuation, replacePlan } = fixture();
    const { h1, binding, plan } = continuation(true);
    const base = ledger.snapshot();
    replacePlan(freeze({ ...plan, contributions: plan.contributions.map((row, i) =>
      ({ ...row, handContribution_u: [39, 31, 20][i] })) }));
    expect(ledger.prepareSettlement(binding)).toEqual({ ok: false, code: 'FUNDING_INVARIANT' });
    expect(ledger.snapshot()).toBe(base);
    expect(base.pendingEvents).toEqual([h1.evidence.outboxItem]);
  });
});
