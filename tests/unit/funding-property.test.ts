import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ChipLedger } from '../../Src/domain/funding/ChipLedger';
import type {
  ActionRequest, FundingReceipt, FundingResult, InitializeRequest, LedgerRoot, OpenHandRequest,
} from '../../Src/domain/funding/FundingTypes';
import { PHYSICAL_SEAT_IDS } from '../../Src/domain/seat-map/PhysicalSeat';

const SEQUENCE_SEED = 20261130;
const OVERFLOW_SEED = 20261131;
const PROPERTY_RUNS = 150;
const CHALLENGE_ID = 'funding-property';
const SESSION_KEY = 'property-session';
const HAND_ID = 'property-hand';
const RULE_REVISION = 'D01-V1.0';
const SEAT_MAP_VERSION = 'D03-V1.0';

function verifyRuns<T extends unknown[]>(name: string, property: fc.IProperty<T>, seed: number) {
  const result = fc.check(property, { seed, numRuns: PROPERTY_RUNS });
  if (result.failed) {
    const error = 'errorInstance' in result ? result.errorInstance : undefined;
    throw new Error(
      `${name} seed=${result.seed} path=${result.counterexamplePath} shrinks=${result.numShrinks}\n`
      + `Minimal counterexample: ${JSON.stringify(result.counterexample)}`,
      { cause: error },
    );
  }
  expect(result.numRuns).toBe(PROPERTY_RUNS);
  return { name, seed: result.seed, runs: result.numRuns, passed: true };
}

function successful<T>(result: FundingResult<T>): T {
  if (!result.ok) throw new Error(`Expected success, received ${result.code}`);
  return result.value;
}

function versions(root: LedgerRoot) {
  return { expectedLedgerVersion: root.ledgerVersion, expectedRootRevision: root.rootRevision };
}

function initialization(initialAmounts: readonly number[]): InitializeRequest {
  return {
    identity: { type: 'INITIALIZE', challengeId: CHALLENGE_ID },
    expectedLedgerVersion: 0,
    expectedRootRevision: 0,
    configurationId: 'property-configuration',
    configurationVersion: '1',
    ruleRevision: RULE_REVISION,
    players: initialAmounts.map((initial_u, index) => ({
      playerId: `player-${index}`,
      physicalSeatId: PHYSICAL_SEAT_IDS[index],
      playerKind: index === 0 ? 'human' : 'ai',
      initial_u,
    })),
  };
}

function openHand(root: LedgerRoot, players: InitializeRequest['players']): OpenHandRequest {
  const [smallBlind, bigBlind] = players;
  return {
    ...versions(root),
    identity: { type: 'OPEN_HAND', challengeId: CHALLENGE_ID, openingKey: 'property-opening', handId: HAND_ID },
    sessionKey: SESSION_KEY,
    ruleRevision: RULE_REVISION,
    seatMapVersion: SEAT_MAP_VERSION,
    buttonSeatId: players[players.length === 2 ? 0 : players.length - 1].physicalSeatId,
    players: players.map(({ playerId, physicalSeatId, initial_u }) => ({ playerId, physicalSeatId, initial_u })),
    blinds: [
      {
        blind: 'SB',
        playerId: smallBlind.playerId,
        physicalSeatId: smallBlind.physicalSeatId,
        amount_u: 1,
        from: { kind: 'PLAYER', playerId: smallBlind.playerId },
        to: { kind: 'ESCROW', sessionKey: SESSION_KEY, handId: HAND_ID },
      },
      {
        blind: 'BB',
        playerId: bigBlind.playerId,
        physicalSeatId: bigBlind.physicalSeatId,
        amount_u: Math.min(2, bigBlind.initial_u),
        from: { kind: 'PLAYER', playerId: bigBlind.playerId },
        to: { kind: 'ESCROW', sessionKey: SESSION_KEY, handId: HAND_ID },
      },
    ],
  };
}

function assertReadOnly<T>(ledger: ChipLedger, operation: () => T): T {
  const before = ledger.snapshot();
  const contents = structuredClone(before);
  const result = operation();
  expect(ledger.snapshot()).toBe(before);
  expect(ledger.snapshot()).toEqual(contents);
  return result;
}

function expectAmount(amount: number): void {
  expect(Number.isSafeInteger(amount)).toBe(true);
  expect(amount).toBeGreaterThanOrEqual(0);
}

interface PlayerAmounts {
  available_u: number;
  paid_u: number;
}

interface FundingModel {
  players: Map<string, PlayerAmounts>;
  held_u: number;
  initialTotal_u: bigint;
  ledgerVersion: number;
  rootRevision: number;
  actionRevision: number;
  open: boolean;
}

function recordPayment(model: FundingModel, player: PlayerAmounts, amount_u: number): void {
  player.available_u -= amount_u;
  player.paid_u += amount_u;
  model.held_u += amount_u;
}

function assertAccounting(root: LedgerRoot, model: FundingModel, players: InitializeRequest['players']): void {
  expect(root.challengeId).toBe(CHALLENGE_ID);
  expect(root.ledgerVersion).toBe(model.ledgerVersion);
  expect(root.rootRevision).toBe(model.rootRevision);
  expect(root.transactions).toHaveLength(model.rootRevision);
  expect(root.idempotency).toHaveLength(model.rootRevision);
  expect(root.receipts).toHaveLength(model.rootRevision);
  expect(root.accounts).toHaveLength(players.length);
  expect(root.escrows).toHaveLength(model.open ? 1 : 0);
  expectAmount(root.totalInjected_u);
  expect(BigInt(root.totalInjected_u)).toBe(model.initialTotal_u);

  // Keep the input-driven model and the independently replayed journal in separate balances.
  const byPlayer = new Map(players.map(({ playerId, physicalSeatId }) => [
    playerId, { physicalSeatId, available: 0n, paid: 0n, injected: 0n },
  ]));
  let externalCredits = 0n;
  let internalCredits = 0n;
  const entryIds = new Set<string>();
  const moneyTransactions = new Set<string>();
  for (const entry of root.entries) {
    expect(entry.challengeId).toBe(CHALLENGE_ID);
    expectAmount(entry.amount_u);
    expect(entry.amount_u).toBeGreaterThan(0);
    expect(entryIds.has(entry.entryId)).toBe(false);
    entryIds.add(entry.entryId);
    moneyTransactions.add(entry.transactionId);
    const amount = BigInt(entry.amount_u);
    if (entry.type === 'INITIALIZE') {
      expect(entry.from.kind).toBe('CHALLENGE_INITIALIZATION');
      expect(entry.to.kind).toBe('PLAYER');
      expect(entry.playerId).toBe(entry.to.playerId);
      const account = byPlayer.get(entry.to.playerId)!;
      expect(entry.physicalSeatId).toBe(account.physicalSeatId);
      account.available += amount;
      account.injected += amount;
      externalCredits += amount;
    } else if (entry.type === 'BLIND' || entry.type === 'ACTION') {
      expect(entry.from.kind).toBe('PLAYER');
      expect(entry.to).toEqual({ kind: 'ESCROW', sessionKey: SESSION_KEY, handId: HAND_ID });
      expect(entry.playerId).toBe(entry.from.playerId);
      const account = byPlayer.get(entry.from.playerId)!;
      expect(entry.physicalSeatId).toBe(account.physicalSeatId);
      account.available -= amount;
      account.paid += amount;
      internalCredits += amount;
      expect(account.available).toBeGreaterThanOrEqual(0n);
    } else {
      throw new Error(`Unexpected funding route in ${entry.entryId}`);
    }
  }

  expect(moneyTransactions.size).toBe(model.ledgerVersion);
  expect(externalCredits).toBe(model.initialTotal_u);
  expect(internalCredits).toBe(BigInt(model.held_u));
  let availableTotal = 0n;
  for (const player of players) {
    const actual = root.accounts.find(({ playerId }) => playerId === player.playerId)!;
    const expected = model.players.get(player.playerId)!;
    const reconstructed = byPlayer.get(player.playerId)!;
    expect(actual).toMatchObject({ ...player, buyInCount: 0, available_u: expected.available_u });
    expectAmount(actual.available_u);
    expectAmount(actual.totalInjected_u);
    expect(BigInt(actual.available_u)).toBe(reconstructed.available);
    expect(BigInt(actual.totalInjected_u)).toBe(reconstructed.injected);
    availableTotal += BigInt(actual.available_u);
  }
  expect(availableTotal + internalCredits).toBe(model.initialTotal_u);

  if (model.open) {
    const [escrow] = root.escrows;
    expect(escrow).toMatchObject({ sessionKey: SESSION_KEY, handId: HAND_ID, status: 'OPEN' });
    expectAmount(escrow.held_u);
    expectAmount(escrow.initialTotal_u);
    expect(BigInt(escrow.initialTotal_u)).toBe(model.initialTotal_u);
    expect(escrow.held_u).toBe(model.held_u);
    expect(escrow.paidByPlayer_u).toHaveLength(players.length);
    expect(new Set(escrow.paidByPlayer_u.map(({ playerId }) => playerId)).size).toBe(players.length);
    let paidTotal = 0n;
    for (const { playerId, amount_u } of escrow.paidByPlayer_u) {
      expectAmount(amount_u);
      expect(amount_u).toBe(model.players.get(playerId)!.paid_u);
      expect(BigInt(amount_u)).toBe(byPlayer.get(playerId)!.paid);
      paidTotal += BigInt(amount_u);
    }
    expect(paidTotal).toBe(BigInt(escrow.held_u));
  }
}

function verifyReceiptVersions(before: LedgerRoot, after: LedgerRoot, receipt: FundingReceipt, entries: number): void {
  expect(after).not.toBe(before);
  expect(after.rootRevision).toBe(before.rootRevision + 1);
  expect(after.ledgerVersion).toBe(before.ledgerVersion + Number(entries > 0));
  expect(receipt).toMatchObject({
    ...versions(before),
    committedLedgerVersion: after.ledgerVersion,
    committedRootRevision: after.rootRevision,
  });
  expect(after.receipts).toContain(receipt);
  expect(after.accounts).toEqual(receipt.accounts);
  expect(after.receipts.slice(0, before.receipts.length)).toEqual(before.receipts);
  expect(after.entries.slice(0, before.entries.length)).toEqual(before.entries);
  expect(after.transactions.at(-1)).toMatchObject({ transactionId: receipt.transactionId });
  expect(after.transactions.at(-1)?.receipt).toBe(receipt);
  expect(after.idempotency.at(-1)).toMatchObject({
    transactionId: receipt.transactionId,
    identity: receipt.identity,
    normalizedRequest: receipt.normalizedRequest,
  });
  const newEntries = after.entries.slice(before.entries.length);
  expect(newEntries).toHaveLength(entries);
  expect(receipt.entryIds).toEqual(newEntries.map(({ entryId }) => entryId));
  for (const entry of newEntries) {
    expect(entry.transactionId).toBe(receipt.transactionId);
    expect(entry.ledgerVersion).toBe(receipt.committedLedgerVersion);
  }
  if (entries === 0) expect(receipt.zeroAmountRecord).toBeDefined();
}

const commandKinds = ['pay', 'check', 'fold', 'replay', 'conflict', 'unfunded', 'invalid-amount', 'wrong-identity', 'compete'] as const;

interface Command {
  readonly kind: (typeof commandKinds)[number];
  readonly player: number;
  readonly amount: number;
}

const command: fc.Arbitrary<Command> = fc.record({
  kind: fc.constantFrom(...commandKinds),
  player: fc.nat(8),
  amount: fc.integer({ min: 1, max: 128 }),
});

function runSequence(
  initialAmounts: readonly number[],
  commands: readonly Command[],
  coverage: {
    readonly commands: Set<Command['kind']>;
    readonly playerCounts: Set<number>;
    shortBigBlinds: number;
  },
): void {
  const ledger = new ChipLedger(CHALLENGE_ID);
  const init = initialization(initialAmounts);
  const players = init.players;
  const model: FundingModel = {
    players: new Map(players.map(({ playerId, initial_u }) => [playerId, { available_u: initial_u, paid_u: 0 }])),
    held_u: 0,
    initialTotal_u: initialAmounts.reduce((total, amount) => total + BigInt(amount), 0n),
    ledgerVersion: 0,
    rootRevision: 0,
    actionRevision: 0,
    open: false,
  };
  function assertCommit(before: LedgerRoot, receipt: FundingReceipt, entryCount: number): void {
    model.rootRevision += 1;
    model.ledgerVersion += Number(entryCount > 0);
    const after = ledger.snapshot();
    verifyReceiptVersions(before, after, receipt, entryCount);
    assertAccounting(after, model, players);
  }

  const empty = ledger.snapshot();
  const initPermit = ledger.issuePermit(init.identity, 'EXECUTE');
  const initCandidate = successful(assertReadOnly(ledger, () => ledger.prepare(initPermit, init)));
  assertCommit(empty, successful(ledger.commit(initPermit, initCandidate)), players.length);

  const beforeOpen = ledger.snapshot();
  const open = openHand(beforeOpen, players);
  const openPermit = ledger.issuePermit(open.identity, 'EXECUTE');
  const openCandidate = successful(assertReadOnly(ledger, () => ledger.prepare(openPermit, open)));
  const openReceipt = successful(ledger.commit(openPermit, openCandidate));
  model.open = true;
  for (const blind of open.blinds) recordPayment(model, model.players.get(blind.playerId)!, blind.amount_u);
  assertCommit(beforeOpen, openReceipt, 2);
  expect(ledger.snapshot().entries.slice(-2)).toMatchObject(open.blinds);
  coverage.playerCounts.add(players.length);
  if (open.blinds[1].amount_u === 1) coverage.shortBigBlinds += 1;

  const openingReader = ledger.issuePermit(open.identity, 'VERIFY');
  const history: { request: ActionRequest; receipt: FundingReceipt }[] = [];

  function action(player: number, actionId: string, type: ActionRequest['action'], paid_u: number): ActionRequest {
    const { playerId, physicalSeatId } = players[player % players.length];
    return {
      ...versions(ledger.snapshot()),
      identity: {
        type: 'ACTION', challengeId: CHALLENGE_ID, sessionKey: SESSION_KEY, handId: HAND_ID,
        playerId, physicalSeatId, actionId, generation: 1,
      },
      action: type,
      ...(type === 'bet' || type === 'raise' ? { targetTo_u: paid_u + 5 } : {}),
      paid_u,
      fromHandRevision: model.actionRevision,
      toHandRevision: model.actionRevision + 1,
      fromBettingRevision: model.actionRevision,
      toBettingRevision: model.actionRevision + 1,
      ruleRevision: RULE_REVISION,
      seatMapVersion: SEAT_MAP_VERSION,
    };
  }

  function recordAction(before: LedgerRoot, request: ActionRequest, receipt: FundingReceipt): void {
    history.push({ request, receipt });
    model.actionRevision += 1;
    recordPayment(model, model.players.get(request.identity.playerId)!, request.paid_u);
    assertCommit(before, receipt, Number(request.paid_u > 0));
    expect(receipt.escrow).toEqual(ledger.snapshot().escrows[0]);
  }

  for (const [index, step] of commands.entries()) {
    const player = players[step.player % players.length];
    const available = model.players.get(player.playerId)!.available_u;
    const actionId = `action-${index}`;
    switch (step.kind) {
      case 'pay':
      case 'check':
      case 'fold': {
        const pays = step.kind === 'pay' && available > 0;
        const monetaryAction = (['call', 'bet', 'raise'] as const)[step.amount % 3];
        const type = pays ? monetaryAction : step.kind === 'fold' ? 'fold' : 'check';
        const request = action(step.player, actionId, type, pays ? Math.min(available, step.amount) : 0);
        const before = ledger.snapshot();
        const permit = ledger.issuePermit(request.identity, 'EXECUTE');
        const candidate = successful(assertReadOnly(ledger, () => ledger.prepare(permit, request)));
        recordAction(before, request, successful(ledger.commit(permit, candidate)));
        coverage.commands.add(pays ? 'pay' : type === 'fold' ? 'fold' : 'check');
        break;
      }
      case 'replay':
      case 'conflict': {
        if (history.length === 0) {
          expect(successful(assertReadOnly(ledger, () => ledger.replay(openingReader, open)))).toBe(openReceipt);
          break;
        }
        const { request, receipt } = history[step.amount % history.length];
        const permit = ledger.issuePermit(request.identity, 'VERIFY');
        if (step.kind === 'replay') {
          expect(successful(assertReadOnly(ledger, () => ledger.replay(permit, request)))).toBe(receipt);
        } else {
          const different: ActionRequest = request.paid_u > 0
            ? { ...request, paid_u: request.paid_u + 1 }
            : { ...request, action: request.action === 'check' ? 'fold' : 'check' };
          expect(assertReadOnly(ledger, () => ledger.replay(permit, different)))
            .toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
        }
        coverage.commands.add(step.kind);
        break;
      }
      case 'unfunded':
      case 'invalid-amount':
      case 'wrong-identity': {
        const request = action(step.player, actionId, 'call', step.kind === 'unfunded' ? available + 1 : step.amount);
        const permit = ledger.issuePermit(request.identity, 'EXECUTE');
        if (step.kind === 'unfunded') {
          expect(assertReadOnly(ledger, () => ledger.prepare(permit, request)))
            .toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' });
        } else if (step.kind === 'invalid-amount') {
          expect(assertReadOnly(ledger, () => ledger.prepare(permit, { ...request, paid_u: step.amount + 0.5 })))
            .toEqual({ ok: false, code: 'INVALID_AMOUNT' });
        } else {
          const other = players[(step.player + 1) % players.length];
          const forged: ActionRequest = {
            ...request,
            identity: { ...request.identity, playerId: other.playerId, physicalSeatId: other.physicalSeatId },
          };
          expect(assertReadOnly(ledger, () => ledger.prepare(permit, forged)))
            .toEqual({ ok: false, code: 'UNAUTHORIZED' });
        }
        coverage.commands.add(step.kind);
        break;
      }
      case 'compete': {
        const first = action(step.player, actionId, 'check', 0);
        const second = action(step.player, `${actionId}-other`, 'fold', 0);
        const permit = ledger.issuePermit(first.identity, 'EXECUTE');
        const before = ledger.snapshot();
        const earlier = successful(assertReadOnly(ledger, () => ledger.prepare(permit, first)));
        const later = successful(assertReadOnly(ledger, () => ledger.prepare(permit, second)));
        const winner = step.amount % 2 === 0 ? earlier : later;
        const loser = winner === earlier ? later : earlier;
        recordAction(before, winner === earlier ? first : second, successful(ledger.commit(permit, winner)));
        expect(assertReadOnly(ledger, () => ledger.commit(permit, loser)))
          .toEqual({ ok: false, code: 'STALE_ROOT_REVISION' });
        coverage.commands.add(step.kind);
        break;
      }
    }
  }

  expect(successful(assertReadOnly(ledger, () => ledger.replay(openingReader, open)))).toBe(openReceipt);
}

describe('funding ledger fast-check properties', () => {
  it('conserves chips and original receipts through generated valid, repeated and rejected requests', () => {
    const coverage = { commands: new Set<Command['kind']>(), playerCounts: new Set<number>(), shortBigBlinds: 0 };
    const result = verifyRuns('funding-sequence', fc.property(
      fc.array(fc.oneof(
        { weight: 1, arbitrary: fc.constant(1) },
        { weight: 4, arbitrary: fc.integer({ min: 2, max: 128 }) },
      ), { minLength: 2, maxLength: 9 }),
      fc.array(command, { minLength: 1, maxLength: 24 }),
      (initialAmounts, commands) => runSequence(initialAmounts, commands, coverage),
    ), SEQUENCE_SEED);
    expect(coverage.commands).toEqual(new Set(commandKinds));
    const playerCounts = [...coverage.playerCounts].sort((first, second) => first - second);
    expect(playerCounts).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(coverage.shortBigBlinds).toBeGreaterThan(0);
    console.info('D1_FUNDING_PROPERTY', JSON.stringify({
      ...result, commands: commandKinds, playerCounts, shortBigBlinds: coverage.shortBigBlinds,
    }));
  }, 30_000);

  it('accepts safe totals near the integer limit and leaves overflow candidates unpublished', () => {
    const result = verifyRuns('funding-overflow', fc.property(
      fc.array(fc.integer({ min: 1, max: 1_000 }), { minLength: 1, maxLength: 8 }),
      fc.integer({ min: 1, max: 1_000 }),
      (tail, excess) => {
        const tailTotal = tail.reduce((total, amount) => total + amount, 0);
        const first = Number.MAX_SAFE_INTEGER - tailTotal;
        const ledger = new ChipLedger(CHALLENGE_ID);
        const overflow = initialization([first + Math.min(excess, tailTotal), ...tail]);
        expect(overflow.players.every(({ initial_u }) => Number.isSafeInteger(initial_u))).toBe(true);
        const permit = ledger.issuePermit(overflow.identity, 'EXECUTE');
        expect(assertReadOnly(ledger, () => ledger.prepare(permit, overflow)))
          .toEqual({ ok: false, code: 'INVALID_AMOUNT' });

        const safe = initialization([first, ...tail]);
        const before = ledger.snapshot();
        const candidate = successful(assertReadOnly(ledger, () => ledger.prepare(permit, safe)));
        const receipt = successful(ledger.commit(permit, candidate));
        const after = ledger.snapshot();
        verifyReceiptVersions(before, after, receipt, safe.players.length);
        assertAccounting(after, {
          players: new Map(safe.players.map(({ playerId, initial_u }) => [playerId, { available_u: initial_u, paid_u: 0 }])),
          held_u: 0,
          initialTotal_u: BigInt(Number.MAX_SAFE_INTEGER),
          ledgerVersion: 1,
          rootRevision: 1,
          actionRevision: 0,
          open: false,
        }, safe.players);
      },
    ), OVERFLOW_SEED);
    console.info('D1_FUNDING_PROPERTY', JSON.stringify(result));
  }, 30_000);
});
