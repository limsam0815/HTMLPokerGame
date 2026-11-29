import { describe, expect, it, vi } from 'vitest';
import { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';
import {
  createTestRuleRegistry, productionRuleRegistry, type ApprovedRuleRegistry, type RuleProfileSelection,
} from '../../Src/app/approved-rule-profile';
import type {
  HandFlowCoordinator, HandFlowCoordinatorOptions, TableActionSelection, TerminalHandOff,
} from '../../Src/domain/hand/HandFlowCoordinator';
import * as terminalSettlement from '../../Src/domain/hand/TerminalSettlement';
import type { TerminalSettlementSource } from '../../Src/domain/hand/TerminalSettlement';
import { PositionSnapshot } from '../../Src/domain/positions';
import * as settlement from '../../Src/domain/settlement';
import { createHandFlowTestRuntime, prepareHandFlowFixture } from '../fixtures/hand-flow-fixture';

type LifecycleConfig = Parameters<ReturnType<typeof createChallengeHandLifecycle>['registerChallenge']>[0];
type Settlement = NonNullable<LifecycleConfig['settlement']>;
type Bind = Settlement['bind'];
type Receipt = Parameters<Settlement['verifyFunding']>[0];
type Publication = Parameters<Settlement['verifyPublication']>[0];
type Port = NonNullable<ReturnType<Bind>>;
type ReceiptRead = ReturnType<Port['read']>;

function receiptFixture() {
  const records = new Map<string, {
    readonly binding: Parameters<Bind>[0];
    readonly planPort: Parameters<Bind>[1];
    readonly notify: Parameters<Bind>[2];
    readonly port: Port;
    result: ReceiptRead;
    duringRead?: () => void;
  }>();
  const fundingRecords = new WeakSet<object>();
  const publicationRecords = new WeakSet<object>();
  const bind = vi.fn<Bind>((binding, planPort, notify) => {
    const port: Port = Object.freeze({
      read(this: unknown): ReceiptRead {
        const record = records.get(binding.sessionKey);
        if (!record || record.port !== this) return { status: 'UNAUTHORIZED' };
        const result = record.result;
        record.duringRead?.();
        return result;
      },
    });
    records.set(binding.sessionKey, { binding, planPort, notify, port, result: { status: 'PENDING' } });
    return port;
  });
  const verifyFunding = vi.fn<Settlement['verifyFunding']>((receipt) => fundingRecords.has(receipt));
  const verifyPublication = vi.fn<Settlement['verifyPublication']>((publication) => publicationRecords.has(publication));
  const dependencies: Settlement = { bind, verifyFunding, verifyPublication };

  function entry(sessionKey: string) {
    const record = records.get(sessionKey);
    if (!record) throw new Error('No test receipt capability was bound for this hand.');
    return record;
  }

  function published(sessionKey: string, committedLedgerVersion = 4) {
    const record = entry(sessionKey);
    const plan = record.planPort.read();
    if (plan.status !== 'READY') throw new Error(`Expected a ready financial plan, received ${plan.status}.`);
    const receipt: Receipt = Object.freeze({
      ...record.binding, planId: plan.plan.planId, source: plan.plan.source,
      committedLedgerVersion, fundingTransactionId: `${sessionKey}:funding`, handSettledEventId: `${sessionKey}:settled`,
    });
    const publication: Publication = Object.freeze({
      ...record.binding, planId: receipt.planId, committedLedgerVersion, fundingTransactionId: receipt.fundingTransactionId,
      type: 'HandSettled', eventId: receipt.handSettledEventId, authorityReference: `${sessionKey}:authority`,
    });
    fundingRecords.add(receipt);
    publicationRecords.add(publication);
    return { status: 'PUBLISHED' as const, receipt, publication };
  }

  return { dependencies, bind, verifyFunding, verifyPublication, entry, published, fundingRecords, publicationRecords };
}

interface FixtureOptions {
  readonly challengeId?: string;
  readonly stacks?: Readonly<Record<string, number>>;
  readonly ruleSelection?: RuleProfileSelection;
  readonly ruleRegistry?: ApprovedRuleRegistry;
  readonly canContinue?: LifecycleConfig['canContinue'];
  readonly beforePrepare?: () => void;
  readonly receiptBinding?: Settlement;
  readonly onPlanReady?: Settlement['onPlanReady'];
  readonly afterB2Open?: (coordinator: HandFlowCoordinator) => void;
  readonly interceptTerminal?: (handoff: TerminalHandOff, deliver: (signal: TerminalHandOff) => void) => void;
}

function setup(options: FixtureOptions = {}) {
  const challengeId = options.challengeId ?? 'runtime-contract';
  const runtime = createHandFlowTestRuntime();
  const receiptSource = receiptFixture();
  const prepared: ReturnType<typeof prepareHandFlowFixture>[] = [];
  const coordinators: HandFlowCoordinator[] = [];
  const coordinatorOptions: HandFlowCoordinatorOptions[] = [];
  const open = vi.fn<HandFlowCoordinator['open']>();
  const advances = vi.fn<HandFlowCoordinator['advance']>();
  const createCoordinator = vi.fn((configuration: HandFlowCoordinatorOptions): HandFlowCoordinator => {
    coordinatorOptions.push(configuration);
    const { interceptTerminal } = options;
    const coordinator = runtime.host.createCoordinator(interceptTerminal ? {
      ...configuration,
      requestTerminal: (handoff) => interceptTerminal(handoff, configuration.requestTerminal!),
    } : configuration);
    const observed = {
      ...coordinator,
      open(grant: Parameters<HandFlowCoordinator['open']>[0]) {
        open(grant);
        const result = coordinator.open(grant);
        if (result.ok) options.afterB2Open?.(coordinator);
        return result;
      },
      advance(after: Parameters<HandFlowCoordinator['advance']>[0]) {
        const result = coordinator.advance(after);
        advances(after);
        return result;
      },
    };
    coordinators.push(observed);
    return observed;
  });
  const prepareOpening = vi.fn<LifecycleConfig['prepareOpening']>(() => {
    options.beforePrepare?.();
    const openingKey = `opening-${prepared.length + 1}`;
    const hand = prepareHandFlowFixture(2, options.stacks, 'human', { runtime, challengeId, openingKey });
    prepared.push(hand);
    const { seatMap, endpoints } = hand.options;
    return { openingKey, seatMap, endpoints, grant: hand.grant };
  });
  const actionFunding = vi.spyOn(runtime.funding, 'prepareActionCheck');
  const lifecycle = createChallengeHandLifecycle({ createCoordinator }, {
    ruleSelection: options.ruleSelection ?? { ruleRevision: 'D01-V1.0' },
    ruleRegistry: options.ruleRegistry,
  });
  const registration = lifecycle.registerChallenge({
    challengeId, funding: runtime.funding, randomSource: runtime.randomSource, prepareOpening,
    settlement: options.receiptBinding ?? { ...receiptSource.dependencies, onPlanReady: options.onPlanReady },
    canContinue: options.canContinue ?? (() => true),
  });
  const counts = () => ({
    prepareOpening: prepareOpening.mock.calls.length, createCoordinator: createCoordinator.mock.calls.length,
    open: open.mock.calls.length, committedBlindReads: runtime.readCommittedBlinds.mock.calls.length,
    actionFunding: actionFunding.mock.calls.length,
  });
  return { challengeId, runtime, receiptSource, prepared, coordinators, coordinatorOptions, registration, counts, prepareOpening, advances };
}

type Setup = ReturnType<typeof setup>;

function opened(fixture: Setup) {
  if (!fixture.registration.ok) throw new Error(fixture.registration.code);
  const { facade } = fixture.registration;
  const start = facade.requestOpenHand();
  if (!start.ok) throw new Error(start.code);
  const coordinator = fixture.coordinators[0];
  return { facade, identity: start.identity, coordinator };
}

function act(fixture: Setup, actor: 'human' | 'ai-1', selection: TableActionSelection) {
  if (!fixture.registration.ok) throw new Error(fixture.registration.code);
  const coordinator = fixture.coordinators.at(-1)!;
  const hand = fixture.prepared.at(-1)!;
  const cursor = coordinator.getStatus().cursor;
  coordinator.markPresentationReady(cursor);
  if (actor === 'human') {
    coordinator.requestDecision(actor);
    const [request] = hand.humanDecision.mock.calls.at(-1) ?? [];
    if (!request) throw new Error('Missing test human decision request.');
    expect(fixture.registration.facade.requestAction(request.requestId, selection)).toMatchObject({ ok: true });
    return;
  }
  coordinator.requestDecision(actor);
  const request = hand.workerRequests.get(actor);
  if (!request) throw new Error('Missing test Worker decision request.');
  hand.workerChannels.get(actor)!.dispatchEvent(new MessageEvent('message', { data: { requestId: request.requestId, selection } }));
  const events = coordinator.readEvents(cursor);
  if (!events.ok) throw new Error(events.code);
  expect(events.events[0]).toMatchObject({ type: 'ActionCommitted',
    action: { actorId: actor, actionType: selection.actionType } });
}

function foldToReady(fixture: Setup) {
  const hand = opened(fixture);
  expect(hand.facade.readStatus()).toMatchObject({ phase: 'WAITING', identity: hand.identity });
  act(fixture, 'human', { actionType: 'fold' });
  expect(hand.facade.readStatus()).toMatchObject({ phase: 'READY', identity: hand.identity });
  return { ...hand, record: fixture.receiptSource.entry(hand.identity.sessionKey) };
}

function commitFoldInB2(fixture: Setup, coordinator: HandFlowCoordinator) {
  const hand = fixture.prepared[0];
  const [decision] = hand.humanDecision.mock.lastCall ?? [];
  const human = hand.endpoints.find(({ kind }) => kind === 'human');
  if (!decision || !human) throw new Error('Missing B2 human decision at opening.');
  expect(coordinator.submitHuman(human.endpoint, decision.requestId, { actionType: 'fold' })).toMatchObject({ ok: true });
}

function previous(facade: ReturnType<typeof opened>['facade']) {
  const value = facade.readStatus()?.expectedPrevious;
  if (!value) throw new Error('Missing previous hand plan identity.');
  return value;
}

const unopened = { prepareOpening: 0, createCoordinator: 0, open: 0, committedBlindReads: 0, actionFunding: 0 };

describe('R01 lifecycle and terminal settlement through a real B2 Host', () => {
  it('R01-02 guards WAITING and READY before requesting opening funds or allocating a coordinator', () => {
    const fixture = setup();
    const { facade, identity } = opened(fixture);
    const opening = fixture.counts();
    expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
    expect(facade.requestOpenHand()).toMatchObject({ ok: false });
    expect(fixture.counts()).toEqual(opening);
    act(fixture, 'human', { actionType: 'fold' });
    const closed = fixture.counts();
    expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
    expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
    expect(facade.requestOpenHand()).toMatchObject({ ok: false });
    expect(fixture.counts()).toEqual(closed);
  });

  it('R01-04/05 issues one frozen plan capability and checks the original accessor and active hand', () => {
    const fixture = setup();
    const hand = opened(fixture);
    const record = fixture.receiptSource.entry(hand.identity.sessionKey);
    const { planPort } = record;
    expect(planPort.read()).toMatchObject({ status: 'WAITING' });
    expect({ ...planPort }.read()).toMatchObject({ status: 'UNAUTHORIZED' });
    expect(new Proxy(planPort, {}).read()).toMatchObject({ status: 'UNAUTHORIZED' });
    expect(planPort.read.call({})).toMatchObject({ status: 'UNAUTHORIZED' });
    expect(() => structuredClone(planPort)).toThrow();
    const wrong = foldToReady(setup({ challengeId: 'different-challenge' }));
    const terminal = wrong.coordinator.getTerminalHandoff()!;
    const notify = fixture.coordinatorOptions[0].requestTerminal!;
    notify(terminal);
    notify({ ...terminal });
    expect(hand.facade.readStatus()).toMatchObject({ phase: 'WAITING' });
    const calculate = vi.spyOn(settlement, 'calculateSettlement');
    try {
      act(fixture, 'human', { actionType: 'fold' });
      const ready = planPort.read();
      if (ready.status !== 'READY') throw new Error(ready.status);
      const original = hand.coordinator.getTerminalHandoff()!;
      notify(original);
      notify({ ...original });
      notify(terminal);
      expect(planPort.read()).toMatchObject({ status: 'READY' });
      const reread = planPort.read();
      if (reread.status !== 'READY') throw new Error(reread.status);
      expect(reread.plan).toBe(ready.plan);
      expect(calculate).toHaveBeenCalledOnce();
      expect(fixture.receiptSource.bind).toHaveBeenCalledOnce();
      expect(ready.plan.source).toMatchObject({ ...hand.identity, ...original.version });
      expect(Object.isFrozen(ready.plan.source)).toBe(true);
      const publicObjects = [hand.facade, hand.facade.readPublic(), hand.facade.readOwnHand(), hand.facade.readEvents(null)];
      for (const publicObject of publicObjects) {
        const keys = new Set<string>();
        function inspect(value: unknown) {
          if (!value || typeof value !== 'object') return;
          for (const [key, child] of Object.entries(value)) {
            keys.add(key);
            inspect(child);
          }
        }
        inspect(publicObject);
        expect(keys.has('planId')).toBe(false);
        expect(keys.has('fundingTransactionId')).toBe(false);
        expect([...keys].filter((key) => /host|coordinator|settlement|permit|funding|planPort/i.test(key))).toEqual([]);
      }
      record.result = fixture.receiptSource.published(hand.identity.sessionKey);
      record.notify();
      expect(hand.facade.readStatus()).toMatchObject({ phase: 'SETTLED' });
      expect(hand.facade.requestContinue(previous(hand.facade))).toMatchObject({ ok: true });
      expect(planPort.read()).toMatchObject({ status: 'STALE_SOURCE' });
    } finally {
      calculate.mockRestore();
    }
  });

  it('R01-04 locks a contradictory terminal handoff returned by the bound source', () => {
    const fixture = setup();
    const { coordinator, facade, identity, record } = foldToReady(fixture);
    const original = coordinator.getTerminalHandoff()!;
    const changed: TerminalHandOff = { ...original, handoffId: 'conflicting-handoff' };
    const replacement = vi.spyOn(coordinator, 'getTerminalHandoff').mockReturnValue(changed);
    try {
      fixture.coordinatorOptions[0].requestTerminal!(original);
      expect(record.planPort.read()).toMatchObject({ status: 'READY' });
      fixture.coordinatorOptions[0].requestTerminal!(changed);
      expect(record.planPort.read()).toMatchObject({ status: 'REJECTED', code: 'TERMINAL_SOURCE_CONFLICT' });
      expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'TERMINAL_REJECTED' });
      expect(coordinator.lifecycle.requestHandPermit()).toBeUndefined();
    } finally {
      replacement.mockRestore();
    }
  });

  const externalSignalChanges: readonly [string, (handoff: TerminalHandOff) => TerminalHandOff][] = [
    ['old hand revision', (handoff) => ({
      ...handoff, version: { ...handoff.version, handRevision: handoff.version.handRevision - 1 },
    })],
    ['old betting revision', (handoff) => ({
      ...handoff, version: { ...handoff.version, bettingRevision: handoff.version.bettingRevision - 1 },
    })],
    ['stale terminal cursor', (handoff) => ({ ...handoff, cursor: { ...handoff.cursor, seq: handoff.cursor.seq - 1 } })],
    ['changed rule revision', (handoff) => ({ ...handoff, version: { ...handoff.version, ruleRevision: 'unregistered' } })],
    ['changed SeatMap version', (handoff) => {
      const { buttonPlayerId, buttonSeatId, assignments, clockwisePlayerIds, preflopFirstActor, postflopFirstActor } =
        handoff.hand.positionSnapshot;
      const positionSnapshot = new PositionSnapshot('outdated-seat-map', buttonPlayerId, buttonSeatId, assignments,
        clockwisePlayerIds, preflopFirstActor, postflopFirstActor);
      return { ...handoff, hand: { ...handoff.hand, positionSnapshot } };
    }],
    ['changed hand identity', (handoff) => ({ ...handoff, version: { ...handoff.version, handId: 'other-hand' } })],
    ['changed session identity', (handoff) => ({ ...handoff, version: { ...handoff.version, sessionKey: 'other-session' } })],
  ];

  it.each(externalSignalChanges)('R01-04 rejects an external signal with %s before running the planner', (_, modify) => {
    const intercepted = vi.fn<(handoff: TerminalHandOff, deliver: (signal: TerminalHandOff) => void) => void>();
    const fixture = setup({ interceptTerminal: intercepted });
    const { coordinator, facade, identity } = opened(fixture);
    commitFoldInB2(fixture, coordinator);
    const [genuine, deliver] = intercepted.mock.lastCall!;
    expect(coordinator.getTerminalHandoff()).toBe(genuine);
    const plan = vi.spyOn(terminalSettlement, 'buildTerminalSettlement');
    try {
      const counts = fixture.counts();
      deliver(modify(genuine));
      expect(facade.readStatus()).toMatchObject({ phase: 'WAITING', identity });
      expect(plan).not.toHaveBeenCalled();
      expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
      expect(fixture.counts()).toEqual(counts);
      deliver(genuine);
      expect(plan).toHaveBeenCalledExactlyOnceWith(fixture.challengeId, genuine);
      expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
    } finally {
      plan.mockRestore();
    }
  });

  it('R01-06 locks when the same trusted terminal source reports a different rule revision', () => {
    const intercepted = vi.fn<(handoff: TerminalHandOff, deliver: (signal: TerminalHandOff) => void) => void>();
    const fixture = setup({ interceptTerminal: intercepted });
    const { coordinator, facade, identity } = opened(fixture);
    commitFoldInB2(fixture, coordinator);
    const [genuine, deliver] = intercepted.mock.lastCall!;
    expect(coordinator.getTerminalHandoff()).toBe(genuine);
    expect(facade.readStatus()).toMatchObject({ phase: 'WAITING', identity });
    const malformed = { ...genuine, version: { ...genuine.version, ruleRevision: 'unregistered' } };
    const source = vi.spyOn(coordinator, 'getTerminalHandoff').mockReturnValue(malformed);
    const plan = vi.spyOn(terminalSettlement, 'buildTerminalSettlement');
    try {
      const counts = fixture.counts();
      const advances = fixture.advances.mock.calls.length;
      const events = coordinator.readEvents(null);
      deliver(malformed);
      expect(source).toHaveBeenCalledOnce();
      expect(plan).not.toHaveBeenCalled();
      expect(facade.readStatus()).toMatchObject({ phase: 'REJECTED', code: 'TERMINAL_RULE_MISMATCH', identity });
      const record = fixture.receiptSource.entry(identity.sessionKey);
      expect(record.planPort.read()).toMatchObject({ status: 'REJECTED', code: 'TERMINAL_RULE_MISMATCH' });
      record.notify();
      expect(facade.requestOpenHand()).toMatchObject({ ok: false, code: 'TERMINAL_REJECTED' });
      expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'TERMINAL_REJECTED' });
      expect(facade.requestAction('retry', { actionType: 'check' })).toMatchObject({ ok: false, code: 'TERMINAL_REJECTED' });
      expect(coordinator.lifecycle.requestHandPermit()).toBeUndefined();
      expect(fixture.counts()).toEqual(counts);
      expect(fixture.advances).toHaveBeenCalledTimes(advances);
      expect(fixture.receiptSource.verifyFunding).not.toHaveBeenCalled();
      expect(fixture.receiptSource.verifyPublication).not.toHaveBeenCalled();
      expect(coordinator.readEvents(null)).toEqual(events);
    } finally {
      plan.mockRestore();
      source.mockRestore();
    }
  });

  it('R01-01 queues a true B2 terminal signal received before the application open call returns', () => {
    const fixture = setup({ stacks: { human: 1, 'ai-1': 2 }, afterB2Open: (coordinator) => {
      const status = coordinator.getStatus();
      expect(status.next).toBe('AutoRunout');
      coordinator.lifecycle.beginHand();
      coordinator.markPresentationReady(status.cursor);
      expect(coordinator.advance(status.cursor)).toMatchObject({ ok: true });
      expect(coordinator.getTerminalHandoff()).toMatchObject({ kind: 'ShowdownReady' });
    } });
    const { identity, facade } = opened(fixture);
    const record = fixture.receiptSource.entry(identity.sessionKey);
    expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
    expect(record.planPort.read()).toMatchObject({ status: 'READY', plan: { source: identity } });
    expect(fixture.receiptSource.bind).toHaveBeenCalledOnce();
  });

  it.each(['PENDING', 'COMMITTED_UNPUBLISHED', 'UNAUTHORIZED', 'STALE_SOURCE', 'UNAVAILABLE'] as const)(
    'R01-03 keeps READY after %s from the trusted test port', (status) => {
      const fixture = setup();
      const { facade, identity, record } = foldToReady(fixture);
      const terminalCounts = fixture.counts();
      record.result = { status };
      record.notify();
      expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
      expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
      expect(fixture.counts()).toEqual(terminalCounts);
    },
  );

  it('R01-03 preserves the same plan when the trusted delivery callback throws', () => {
    const deliver = vi.fn<NonNullable<Settlement['onPlanReady']>>().mockImplementationOnce(() => { throw new Error('delivery'); });
    const fixture = setup({ onPlanReady: deliver });
    const { facade, identity, record } = foldToReady(fixture);
    const plan = record.planPort.read();
    expect(plan.status).toBe('READY');
    expect(facade.readStatus()).toMatchObject({ phase: 'READY', code: 'DELIVERY_UNCONFIRMED' });
    const counts = fixture.counts();
    expect(facade.requestContinue(previous(facade))).toMatchObject({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
    record.notify();
    expect(deliver.mock.calls).toEqual([[identity], [identity]]);
    expect(record.planPort.read()).toBe(plan);
    expect(facade.readStatus()).toMatchObject({ phase: 'READY', code: undefined });
    expect(fixture.counts()).toEqual(counts);
  });

  it('R01-A-04 rejects an obsolete expected revision before reading an available receipt', () => {
    const fixture = setup();
    const { facade, identity, record } = foldToReady(fixture);
    const expected = previous(facade);
    const receiptRead = vi.fn();
    record.duringRead = receiptRead;
    record.result = fixture.receiptSource.published(identity.sessionKey);
    const counts = fixture.counts();
    expect(facade.requestContinue({ ...expected, bettingRevision: expected.bettingRevision - 1 }))
      .toMatchObject({ ok: false, code: 'STALE_PREVIOUS_HAND' });
    expect(receiptRead).not.toHaveBeenCalled();
    expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
    expect(fixture.counts()).toEqual(counts);
    expect(facade.requestContinue(expected)).toMatchObject({ ok: true });
    expect(receiptRead).toHaveBeenCalledOnce();
  });

  it('R01-A-03/04 validates plan, hand, full source, ledger version, publishing authority and event ID', () => {
    const fixture = setup();
    const { facade, identity, record } = foldToReady(fixture);
    const terminalCounts = fixture.counts();
    const good = fixture.receiptSource.published(identity.sessionKey);
    const badSources: Partial<TerminalSettlementSource>[] = [
      { handoffId: 'old-handoff' }, { ruleRevision: 'old-rule' }, { seatMapVersion: 'old-seats' },
      { bettingRevision: good.receipt.source.bettingRevision - 1 }, { handRevision: good.receipt.source.handRevision + 1 },
      { cursor: { sessionKey: identity.sessionKey, seq: good.receipt.source.cursor.seq - 1 } },
    ];
    const cases: readonly [Receipt, Publication][] = [
      [{ ...good.receipt, planId: 'bad-plan' }, good.publication],
      [{ ...good.receipt, handId: 'wrong-hand' }, good.publication],
      [{ ...good.receipt, challengeId: 'wrong-challenge' }, good.publication],
      [{ ...good.receipt, sessionKey: 'old-session' }, good.publication],
      [{ ...good.receipt, committedLedgerVersion: good.receipt.committedLedgerVersion - 1 }, good.publication],
      [good.receipt, { ...good.publication, fundingTransactionId: 'wrong-transaction' }],
      [good.receipt, { ...good.publication, eventId: 'different-id' }],
      [good.receipt, { ...good.publication, planId: 'bad-plan' }],
      [good.receipt, { ...good.publication, handId: 'different-hand' }],
      [good.receipt, { ...good.publication, type: 'AnotherEvent' } as unknown as Publication],
      ...badSources.map((draft): [Receipt, Publication] => [
        { ...good.receipt, source: { ...good.receipt.source, ...draft } }, good.publication,
      ]),
    ];
    for (const [receipt, publication] of cases) {
      fixture.receiptSource.fundingRecords.add(receipt);
      fixture.receiptSource.publicationRecords.add(publication);
      record.result = { status: 'PUBLISHED', receipt, publication };
      record.notify();
      expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
      expect(facade.requestContinue(identity)).toMatchObject({ ok: false });
    }
    record.result = { status: 'PUBLISHED', receipt: { ...good.receipt }, publication: { ...good.publication } };
    record.notify();
    expect(facade.readStatus()).toMatchObject({ phase: 'READY' });
    expect(fixture.counts()).toEqual(terminalCounts);
    record.result = good;
    record.notify();
    record.notify();
    expect(facade.readStatus()).toMatchObject({ phase: 'SETTLED', identity });
    const expected = previous(facade);
    expect(facade.requestContinue({ ...expected, sessionKey: 'old-session' })).toMatchObject({ ok: false });
    expect(facade.requestContinue({ ...expected, handRevision: expected.handRevision - 1 })).toMatchObject({ ok: false });
    expect(facade.requestContinue({ ...expected, planId: 'wrong-plan' })).toMatchObject({ ok: false });
    expect(fixture.counts()).toEqual(terminalCounts);
    expect(facade.requestContinue(expected)).toMatchObject({ ok: true });
    const second = fixture.counts();
    expect(second).toMatchObject({ prepareOpening: 2, createCoordinator: 2, open: 2, committedBlindReads: 2 });
    record.notify();
    facade.requestContinue(expected);
    expect(fixture.counts()).toEqual(second);
    expect(facade.readStatus()).toMatchObject({ phase: 'WAITING' });
  });

  it('R01-A-03 keeps the already acknowledged receipt and blocks a conflicting credible notification', () => {
    const fixture = setup();
    const { facade, identity, record } = foldToReady(fixture);
    record.result = fixture.receiptSource.published(identity.sessionKey);
    record.notify();
    expect(facade.readStatus()).toMatchObject({ phase: 'SETTLED' });
    const expected = previous(facade);
    const counts = fixture.counts();
    const second = fixture.receiptSource.published(identity.sessionKey, 5);
    record.result = second;
    record.notify();
    expect(facade.requestContinue(expected)).toMatchObject({ ok: false, code: 'SETTLEMENT_RECEIPT_CONFLICT' });
    expect(fixture.counts()).toEqual(counts);
  });

  it('R01-A-03 rejects copied receipt capabilities and a different real hand’s fixture receipt', () => {
    const fixture = setup();
    const { facade, identity, record } = foldToReady(fixture);
    expect({ ...record.port }.read()).toMatchObject({ status: 'UNAUTHORIZED' });
    expect(new Proxy(record.port, {}).read()).toMatchObject({ status: 'UNAUTHORIZED' });
    expect(record.port.read.call({})).toMatchObject({ status: 'UNAUTHORIZED' });
    const other = setup({ challengeId: 'other-receipt-challenge' });
    const otherHand = foldToReady(other);
    const unrelated = other.receiptSource.published(otherHand.identity.sessionKey);
    fixture.receiptSource.fundingRecords.add(unrelated.receipt);
    fixture.receiptSource.publicationRecords.add(unrelated.publication);
    record.result = unrelated;
    const counts = fixture.counts();
    record.notify();
    expect(facade.readStatus()).toMatchObject({ phase: 'READY', identity });
    expect(facade.requestContinue(previous(facade))).toMatchObject({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
    expect(fixture.counts()).toEqual(counts);
  });

  it('R01-A-03 keeps the active generation stable during receipt readback and ignores a retired notifier', () => {
    const fixture = setup();
    const { facade, identity, record } = foldToReady(fixture);
    const initial = fixture.receiptSource.published(identity.sessionKey);
    record.result = initial;
    record.notify();
    expect(facade.readStatus()).toMatchObject({ phase: 'SETTLED', identity });
    const expected = previous(facade);
    const retry = vi.fn(() => facade.requestContinue(expected));
    record.duringRead = () => {
      record.duringRead = undefined;
      retry();
    };
    record.notify();
    expect(retry).toHaveBeenCalledOnce();
    expect(retry.mock.results[0].value).toMatchObject({ ok: false, code: 'OPENING_IN_PROGRESS' });
    expect(facade.requestContinue(expected)).toMatchObject({ ok: true });
    const verified = fixture.receiptSource.verifyFunding.mock.calls.length;
    record.notify();
    expect(fixture.receiptSource.verifyFunding).toHaveBeenCalledTimes(verified);
    const next = facade.readStatus();
    expect(next).toMatchObject({ phase: 'WAITING' });
    expect(next?.identity.handId).not.toBe(identity.handId);
    expect(record.planPort.read()).toMatchObject({ status: 'STALE_SOURCE' });
  });

  it('R01-A-04 reserves the accepted front hand before the trusted next-opening callback can retry', () => {
    let attempt: (() => void) | undefined;
    const fixture = setup({ beforePrepare: () => attempt?.() });
    const { facade, identity, record } = foldToReady(fixture);
    record.result = fixture.receiptSource.published(identity.sessionKey);
    record.notify();
    const expected = previous(facade);
    const retry = vi.fn(() => facade.requestContinue(expected));
    attempt = () => { retry(); };
    expect(facade.requestContinue(expected)).toMatchObject({ ok: true });
    expect(retry).toHaveBeenCalledOnce();
    expect(retry.mock.results[0].value).toMatchObject({ ok: false });
    expect(fixture.counts()).toMatchObject({ prepareOpening: 2, createCoordinator: 2, open: 2, committedBlindReads: 2 });
  });

  it('FIX01 rejects a public opening during the second hand B2 open callback', () => {
    const openedInB2: HandFlowCoordinator[] = [];
    let tryPublicOpening: (() => void) | undefined;
    const fixture = setup({ afterB2Open: (coordinator) => {
      openedInB2.push(coordinator);
      if (openedInB2.length === 2) tryPublicOpening?.();
    } });
    const { facade, identity, record, coordinator: firstCoordinator } = foldToReady(fixture);
    record.result = fixture.receiptSource.published(identity.sessionKey);
    record.notify();
    expect(facade.readStatus()).toMatchObject({ phase: 'SETTLED', identity });
    const { actionFunding } = fixture.counts();

    const retry = vi.fn(() => ({
      statusBeforeRequest: facade.readStatus(),
      result: facade.requestOpenHand(),
    }));
    tryPublicOpening = retry;
    const next = facade.requestContinue(previous(facade));

    expect(retry).toHaveBeenCalledOnce();
    expect({ attempt: retry.mock.results[0].value, counts: fixture.counts() }).toEqual({
      attempt: { statusBeforeRequest: undefined, result: { ok: false, code: 'OPENING_IN_PROGRESS' } },
      counts: { prepareOpening: 2, createCoordinator: 2, open: 2, committedBlindReads: 2, actionFunding },
    });
    expect(next.ok).toBe(true);
    if (!next.ok) throw new Error(next.code);
    expect(next.identity.handId).not.toBe(identity.handId);
    expect(facade.readStatus()).toEqual({ phase: 'WAITING', identity: next.identity });
    expect(openedInB2).toHaveLength(2);
    expect(fixture.coordinators).toHaveLength(2);
    expect(firstCoordinator.readEvents(null)).toEqual({ ok: false, code: 'SESSION_CLOSED' });
    expect(openedInB2[1].getStatus().version).toMatchObject({
      handId: next.identity.handId, sessionKey: next.identity.sessionKey,
    });
    expect(fixture.receiptSource.bind).toHaveBeenCalledTimes(2);
  });

  it('R01-A-04 respects a completed challenge even with a valid fixture confirmation', () => {
    const fixture = setup({ canContinue: () => false });
    const { facade, identity, record } = foldToReady(fixture);
    record.result = fixture.receiptSource.published(identity.sessionKey);
    record.notify();
    const before = fixture.counts();
    expect(facade.readStatus()).toMatchObject({ phase: 'SETTLED' });
    expect(facade.requestContinue(previous(facade))).toMatchObject({ ok: false });
    expect(fixture.counts()).toEqual(before);
  });

  it.each(['preflop AutoRunout', 'River Showdown'])('R01-01 locks C after a real B2 %s commits', (route) => {
    const onPlanReady = vi.fn();
    const fixture = setup({ stacks: { human: 8, 'ai-1': 8 }, onPlanReady });
    const { facade, identity, coordinator } = opened(fixture);
    const record = fixture.receiptSource.entry(identity.sessionKey);
    const calculate = settlement.calculateSettlement;
    const failure = vi.spyOn(settlement, 'calculateSettlement').mockImplementationOnce((input) => {
      const result = calculate(input);
      const [first, ...otherPots] = result.pots;
      return { ...result, pots: [{ ...first, payouts: first.payouts.map((payout, index) =>
        index === 0 ? { ...payout, amount_u: payout.amount_u - 1 } : payout) }, ...otherPots] };
    });
    try {
      if (route === 'preflop AutoRunout') {
        act(fixture, 'human', { actionType: 'all-in' });
        act(fixture, 'ai-1', { actionType: 'call' });
      } else {
        act(fixture, 'human', { actionType: 'call' });
        act(fixture, 'ai-1', { actionType: 'check' });
        for (const street of ['flop', 'turn', 'river'] as const) {
          const status = coordinator.getStatus();
          if (status.next === 'DealNextStreet') {
            coordinator.markPresentationReady(status.cursor);
            expect(coordinator.advance(status.cursor)).toMatchObject({ ok: true });
          }
          expect(coordinator.readPublic().street).toBe(street);
          act(fixture, 'ai-1', { actionType: 'check' });
          act(fixture, 'human', { actionType: 'check' });
        }
      }
      const beforeAdvance = coordinator.getStatus();
      if (beforeAdvance.next === 'AutoRunout' || beforeAdvance.next === 'Showdown') {
        coordinator.markPresentationReady(beforeAdvance.cursor);
        expect(coordinator.advance(beforeAdvance.cursor)).toMatchObject({ ok: true });
      }
      const handoff = coordinator.getTerminalHandoff();
      if (!handoff) throw new Error('Missing real B2 terminal handoff.');
      const before = fixture.counts();
      expect(failure).toHaveBeenCalledOnce();
      expect(facade.readStatus()).toMatchObject({ phase: 'REJECTED', code: 'TERMINAL_CONSERVATION_FAILED', identity });
      expect(record.planPort.read()).toMatchObject({ status: 'REJECTED', code: 'TERMINAL_CONSERVATION_FAILED' });
      const events = coordinator.readEvents(null);
      if (!events.ok) throw new Error(events.code);
      const final = events.events.at(-1)!;
      expect(final).toMatchObject({ handId: identity.handId, seq: handoff.cursor.seq,
        handRevision: handoff.version.handRevision, bettingRevision: handoff.version.bettingRevision,
        mode: route === 'preflop AutoRunout' ? 'AutoRunout' : 'Showdown' });
      const terminalBatch = events.events.filter(({ batchId }) => batchId === final.batchId);
      expect(terminalBatch.map(({ type }) => type)).toEqual(route === 'preflop AutoRunout'
        ? ['HoleCardsRevealed', 'StreetDealt', 'StreetDealt', 'StreetDealt']
        : ['HoleCardsRevealed']);
      expect(coordinator.lifecycle.requestHandPermit()).toBeUndefined();
      const advanceCount = fixture.advances.mock.calls.length;
      fixture.coordinatorOptions[0].requestTerminal!(handoff);
      record.notify();
      expect(facade.requestOpenHand()).toMatchObject({ ok: false });
      expect(facade.requestContinue(identity)).toMatchObject({ ok: false, code: 'TERMINAL_REJECTED' });
      expect(facade.requestAction('replay-action', { actionType: 'check' })).toMatchObject({ ok: false });
      expect(coordinator.lifecycle.requestHandPermit()).toBeUndefined();
      expect(fixture.counts()).toEqual(before);
      expect(fixture.advances).toHaveBeenCalledTimes(advanceCount);
      expect(onPlanReady).not.toHaveBeenCalled();
      expect(fixture.receiptSource.verifyFunding).not.toHaveBeenCalled();
      expect(fixture.receiptSource.verifyPublication).not.toHaveBeenCalled();
      expect(coordinator.readEvents(null)).toEqual(events);
      expect(new Set(events.events.map(({ id }) => id)).size).toBe(events.events.length);
      expect(coordinator.getTerminalHandoff()).toBe(handoff);
      const after = fixture.counts();
      console.info('R01_FAULT_EVIDENCE', JSON.stringify({
        route, identity, terminalBatch: final.batchId, version: handoff.version, cursor: handoff.cursor,
        events: terminalBatch.map(({ id, type, seq }) => ({ id, type, seq })),
        terminal: facade.readStatus()?.code,
        additionalOpenings: after.prepareOpening - before.prepareOpening,
        additionalCoordinators: after.createCoordinator - before.createCoordinator,
        additionalB2OpenCalls: after.open - before.open,
        additionalAdvanceCalls: fixture.advances.mock.calls.length - advanceCount,
        additionalBlindGrantReads: after.committedBlindReads - before.committedBlindReads,
        additionalActionFundingChecks: after.actionFunding - before.actionFunding,
        planReadyNotifications: onPlanReady.mock.calls.length,
        fundingReceiptChecks: fixture.receiptSource.verifyFunding.mock.calls.length,
        publicationChecks: fixture.receiptSource.verifyPublication.mock.calls.length,
      }));
    } finally {
      failure.mockRestore();
    }
  });

  it.each([
    { ruleRevision: '' }, { ruleRevision: 'D01' }, { ruleRevision: 'D01-V1.0 ' },
    { ruleRevision: 'D01-V1.0', rulesSha256: 'wrong' },
    { ruleRevision: 'D01-V1.0', parameterBindingSha256: 'wrong' },
    { ruleRevision: 'D01-V1.0', smallBlind_u: 2 },
    { ruleRevision: 'D01-V1.0', bigBlind_u: 4 },
  ])('R01-06 denies invalid rule binding before any B2 or funding call for %o', (ruleSelection) => {
    const fixture = setup({ ruleSelection });
    if (fixture.registration.ok) expect(fixture.registration.facade.requestOpenHand()).toMatchObject({ ok: false });
    else expect(fixture.registration.code).toMatch(/UNSUPPORTED_RULE_REVISION|RULE_PROFILE_MISMATCH/);
    expect(fixture.counts()).toEqual(unopened);
    expect(fixture.runtime.randomSource.nextInt).not.toHaveBeenCalled();
  });

  it('R01-06 admits seat choices and rejects rule overrides from application intents', () => {
    const fixture = setup();
    if (!fixture.registration.ok) throw new Error(fixture.registration.code);
    const { facade } = fixture.registration;
    const override = { seatIds: ['P0', 'P1'] as const, ruleRevision: 'D01-V1.0' };
    expect(facade.requestOpenHand(override)).toMatchObject({ ok: false, code: 'RULE_PROFILE_MISMATCH' });
    expect(fixture.counts()).toEqual(unopened);
    expect(facade.requestOpenHand({ seatIds: ['P0', 'P1'] })).toMatchObject({ ok: true });
    expect(fixture.prepareOpening.mock.calls[0][0]).toEqual({ seatIds: ['P0', 'P1'] });
  });

  it('R01-02 reserves the first opening before reading seat choices that reenter the facade', () => {
    const fixture = setup();
    if (!fixture.registration.ok) throw new Error(fixture.registration.code);
    const { facade } = fixture.registration;
    const reenter = vi.fn(() => facade.requestOpenHand());
    const intent = {
      get seatIds() {
        reenter();
        return ['P0', 'P1'] as const;
      },
    };
    expect(facade.requestOpenHand(intent)).toMatchObject({ ok: true });
    expect(reenter).toHaveBeenCalled();
    for (const result of reenter.mock.results) {
      expect(result.value).toMatchObject({ ok: false, code: 'OPENING_IN_PROGRESS' });
    }
    expect(fixture.counts()).toMatchObject({ prepareOpening: 1, createCoordinator: 1, open: 1, committedBlindReads: 1 });
  });

  it('R01-A-05 resolves production provenance and Owner version, with test registration scoped to its own registry', () => {
    const registration = productionRuleRegistry.resolve({ ruleRevision: 'D01-V1.0' });
    if (!registration.ok) throw new Error(registration.code);
    const { profile } = registration;
    expect(productionRuleRegistry.owns(profile)).toBe(true);
    expect(productionRuleRegistry.owns({ ...profile })).toBe(false);
    expect(productionRuleRegistry.owns(new Proxy(profile, {}))).toBe(false);
    expect(profile.approvalReference).toMatch(/第一节第 3 项/);
    const fixture = setup({ ruleSelection: { ruleRevision: profile.ruleRevision, rulesSha256: profile.rulesSha256,
      parameterBindingSha256: profile.parameterBindingSha256, smallBlind_u: 1, bigBlind_u: 2 } });
    const { identity, coordinator, record } = foldToReady(fixture);
    expect(fixture.coordinatorOptions[0]).toMatchObject({ ruleRevision: profile.ruleRevision, smallBlind_u: 1, bigBlind_u: 2 });
    expect(coordinator.getStatus().version).toMatchObject({ ruleRevision: profile.ruleRevision });
    expect(record.planPort.read()).toMatchObject({ status: 'READY', plan: { source: { ...identity, ruleRevision: profile.ruleRevision } } });

    const unregistered = setup({ ruleRegistry: createTestRuleRegistry([]) });
    if (unregistered.registration.ok) expect(unregistered.registration.facade.requestOpenHand()).toMatchObject({ ok: false });
    else expect(unregistered.registration.code).toBe('UNSUPPORTED_RULE_REVISION');
    expect(unregistered.counts()).toEqual(unopened);

    const ruleRevision = 'test-only-rule';
    expect(productionRuleRegistry.resolve({ ruleRevision })).toMatchObject({ ok: false, code: 'UNSUPPORTED_RULE_REVISION' });
    const testRules = createTestRuleRegistry([{ ...profile, ruleRevision }]);
    const testFixture = setup({ ruleRegistry: testRules, ruleSelection: { ruleRevision } });
    expect(foldToReady(testFixture).record.planPort.read()).toMatchObject({ status: 'READY', plan: { source: { ruleRevision } } });
  });
});
