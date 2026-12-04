import { describe, expect, it } from 'vitest';
import { ChipLedger } from '../../Src/domain/funding/ChipLedger';
import {
  handSettledEventId, isFundingAmount, toDisplayPoints,
  type ActionRequest, type ContinuationOpenHandRequest, type FundingResult, type InitializeRequest, type OpenHandRequest,
} from '../../Src/domain/funding/FundingTypes';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

const RULE_REVISION = 'D01-V1.0';
const MAX_U = Number.MAX_SAFE_INTEGER;

function valueOf<T>(result: FundingResult<T>): T {
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

function versions(ledger: ChipLedger) {
  const { ledgerVersion, rootRevision } = ledger.snapshot();
  return { expectedLedgerVersion: ledgerVersion, expectedRootRevision: rootRevision };
}

function commit(ledger: ChipLedger, request: InitializeRequest | OpenHandRequest | ActionRequest) {
  const permit = ledger.issuePermit(request.identity, 'EXECUTE');
  return valueOf(ledger.commit(permit, valueOf(ledger.prepare(permit, request))));
}

function preflight(amounts: readonly number[] = [25, 23], challengeId = 'd1-challenge') {
  const ledger = new ChipLedger(challengeId);
  const seatMap = SeatMap.create(amounts.map((_, index) => ({
    playerId: index === 0 ? 'human' : `ai-${index}`,
    kind: index === 0 ? 'human' : 'ai',
  })));
  const init: InitializeRequest = {
    identity: { type: 'INITIALIZE', challengeId },
    ...versions(ledger),
    configurationId: 'd1-config',
    configurationVersion: '1',
    ruleRevision: RULE_REVISION,
    players: seatMap.assignments.map(({ playerId, physicalSeatId, kind }, index) => ({
      playerId, physicalSeatId, playerKind: kind, initial_u: amounts[index],
    })),
  };
  return { ledger, seatMap, init };
}

function initialized(amounts?: readonly number[], challengeId?: string) {
  const { ledger, seatMap, init } = preflight(amounts, challengeId);
  const initialization = commit(ledger, init);
  const position = createPositionSnapshot(seatMap, 'human');
  const sessionKey = 'session-1';
  const handId = 'hand-1';
  const open: OpenHandRequest = {
    identity: { type: 'OPEN_HAND', challengeId: init.identity.challengeId, openingKey: 'open-1', handId },
    ...versions(ledger),
    sessionKey,
    buttonSeatId: position.buttonSeatId,
    ruleRevision: RULE_REVISION,
    seatMapVersion: position.seatMapVersion,
    players: init.players.map(({ playerId, physicalSeatId, initial_u }) => ({ playerId, physicalSeatId, initial_u })),
    blinds: (['SB', 'BB'] as const).map((blind, index) => {
      const { playerId, physicalSeatId } = position.assignments.find(({ positions }) => positions.includes(blind))!;
      const available = init.players.find((player) => player.playerId === playerId)!.initial_u;
      return {
        blind, playerId, physicalSeatId, amount_u: Math.min(available, index + 1),
        from: { kind: 'PLAYER', playerId },
        to: { kind: 'ESCROW', sessionKey, handId },
      };
    }),
  };
  return { ledger, seatMap, init, initialization, open };
}

function opened(amounts?: readonly number[], challengeId?: string) {
  const setup = initialized(amounts, challengeId);
  const opening = commit(setup.ledger, setup.open);
  return { ...setup, opening };
}

type Opened = ReturnType<typeof opened>;

function action(
  { ledger, open, seatMap }: Opened,
  actionId = 'act-1',
  overrides: Partial<Omit<ActionRequest, 'identity'>> = {},
  playerId = 'human',
): ActionRequest {
  return {
    identity: {
      type: 'ACTION', challengeId: open.identity.challengeId, sessionKey: open.sessionKey, handId: open.identity.handId,
      actionId, playerId, physicalSeatId: seatMap.assignmentForPlayer(playerId).physicalSeatId, generation: 1,
    },
    ...versions(ledger),
    action: 'call',
    paid_u: 1,
    fromHandRevision: 1,
    toHandRevision: 2,
    fromBettingRevision: 1,
    toBettingRevision: 2,
    ruleRevision: open.ruleRevision,
    seatMapVersion: open.seatMapVersion,
    ...overrides,
  };
}

function noChange(ledger: ChipLedger, check: () => void) {
  const before = ledger.snapshot();
  const beforeData = structuredClone(before);
  check();
  const after = ledger.snapshot();
  expect(after).toBe(before);
  expect(after).toEqual(beforeData);
  expect(after.accounts).toBe(before.accounts);
  expect(after.escrows).toBe(before.escrows);
  expect(after.entries).toBe(before.entries);
  expect(after.transactions).toBe(before.transactions);
  expect(after.idempotency).toBe(before.idempotency);
  expect(after.receipts).toBe(before.receipts);
  expect(after.ledgerVersion).toBe(before.ledgerVersion);
  expect(after.rootRevision).toBe(before.rootRevision);
}

it('D2-04 rejects an unpublished continuation and duplicate Buy-in identities without changing H1', () => {
  const { ledger, open } = opened([25, 2]);
  const previous = { challengeId: open.identity.challengeId, sessionKey: open.sessionKey, handId: open.identity.handId };
  const identity = { ...open.identity, openingKey: 'open-2', handId: 'hand-2' };
  const sessionKey = 'session-2';
  const { playerId, physicalSeatId } = open.blinds.find(({ blind }) => blind === 'BB')!;
  const buyIn = { playerId, physicalSeatId, amount_u: 2 };
  const request: ContinuationOpenHandRequest = {
    ...open, ...versions(ledger), identity, sessionKey,
    handBoundaryRef: { ...previous, handSettledEventId: handSettledEventId(previous),
      fundingTransactionId: 'proposed-settlement', authorityReference: 'proposed-publication', ruleRevision: RULE_REVISION },
    buyIns: [buyIn],
    blinds: open.blinds.map((blind) => ({ ...blind, to: { ...blind.to, sessionKey, handId: identity.handId } })),
  };
  const permit = ledger.issuePermit(identity, 'EXECUTE');
  try {
    noChange(ledger, () => {
      expect(ledger.prepare(permit, request)).toEqual({ ok: false, code: 'STALE_SOURCE' });
      expect(ledger.prepare(permit, { ...request, buyIns: [buyIn, { ...buyIn, amount_u: 3 }] }))
        .toEqual({ ok: false, code: 'INVALID_REQUEST' });
      expect(ledger.snapshot().continuations).toEqual([]);
    });
  } finally {
    ledger.retirePermit(permit);
  }
});

describe('D1-01 authoritative balances and ownership', () => {
  it.each([2, 3, 4, 5, 6, 7, 8, 9])('reconstructs a %i-player challenge from actual transfers', (count) => {
    const amounts = Array.from({ length: count }, (_, index) => count === 2 && index === 1 ? 1 : 24 + index);
    const setup = opened(amounts, `d1-ownership-${count}`);
    const { ledger, init, initialization, open, opening } = setup;
    const smallBlind = open.blinds[0];
    const move = action(setup, 'actual-raise', {
      action: 'raise', targetTo_u: smallBlind.amount_u + 7, paid_u: 7,
    }, smallBlind.playerId);
    const receipt = commit(ledger, move);
    const snapshot = ledger.snapshot();
    expect(initialization).toMatchObject({
      identity: init.identity, expectedLedgerVersion: 0, expectedRootRevision: 0,
      committedLedgerVersion: 1, committedRootRevision: 1,
    });
    expect(opening).toMatchObject({
      identity: open.identity, committedLedgerVersion: 2, committedRootRevision: 2,
    });
    expect(receipt).toMatchObject({
      identity: move.identity, expectedLedgerVersion: 2, expectedRootRevision: 2,
      committedLedgerVersion: 3, committedRootRevision: 3,
    });
    expect(snapshot).toMatchObject({ challengeId: init.identity.challengeId, ledgerVersion: 3, rootRevision: 3 });
    expect(snapshot.entries).toHaveLength(count + 3);
    expect(snapshot.transactions).toHaveLength(3);
    expect(snapshot.idempotency).toHaveLength(3);
    expect(snapshot.receipts).toEqual([initialization, opening, receipt]);
    expect(new Set(snapshot.entries.map(({ entryId }) => entryId)).size).toBe(count + 3);
    const balanceByPlayer = new Map<string, number>();
    const paidByPlayer = new Map<string, number>();
    for (const entry of snapshot.entries) {
      const player = init.players.find(({ playerId }) => playerId === entry.playerId);
      expect(player).toBeDefined();
      expect(entry.physicalSeatId).toBe(player!.physicalSeatId);
      expect(entry.challengeId).toBe(init.identity.challengeId);
      expect(entry.amount_u).toBeGreaterThan(0);
      expect(Number.isSafeInteger(entry.amount_u)).toBe(true);
      if (entry.from.kind === 'CHALLENGE_INITIALIZATION') {
        expect(entry).toMatchObject({
          type: 'INITIALIZE', transactionId: initialization.transactionId, ledgerVersion: 1, rootRevision: 1,
          to: { kind: 'PLAYER', playerId: player!.playerId }, amount_u: player!.initial_u,
        });
        expect(Object.hasOwn(entry, 'sessionKey')).toBe(false);
        expect(Object.hasOwn(entry, 'handId')).toBe(false);
        balanceByPlayer.set(player!.playerId, entry.amount_u);
      } else {
        const actorId = player!.playerId;
        expect(entry).toMatchObject({
          from: { kind: 'PLAYER', playerId: actorId },
          to: { kind: 'ESCROW', sessionKey: open.sessionKey, handId: open.identity.handId },
          sessionKey: open.sessionKey, handId: open.identity.handId, openingKey: open.identity.openingKey,
        });
        balanceByPlayer.set(actorId, balanceByPlayer.get(actorId)! - entry.amount_u);
        paidByPlayer.set(actorId, (paidByPlayer.get(actorId) ?? 0) + entry.amount_u);
      }
    }
    expect(snapshot.entries.slice(count, count + 2)).toEqual(open.blinds.map((blind) => expect.objectContaining({
      ...blind, type: 'BLIND', transactionId: opening.transactionId, ledgerVersion: 2, rootRevision: 2,
    })));
    expect(snapshot.entries.at(-1)).toMatchObject({
      type: 'ACTION', transactionId: receipt.transactionId, ledgerVersion: 3, rootRevision: 3,
      actionId: move.identity.actionId,
      playerId: smallBlind.playerId, physicalSeatId: move.identity.physicalSeatId, amount_u: 7,
    });
    for (const original of [initialization, opening, receipt]) {
      const entries = snapshot.entries.filter(({ transactionId }) => transactionId === original.transactionId);
      expect(entries.map(({ entryId }) => entryId)).toEqual(original.entryIds);
      const sequences = entries.map(({ sequence }) => sequence);
      expect(sequences).toEqual(sequences.map((_, index) => sequences[0] + index));
    }
    const escrow = snapshot.escrows[0];
    expect(snapshot.escrows).toHaveLength(1);
    expect(escrow).toMatchObject({
      sessionKey: open.sessionKey, handId: open.identity.handId, openingKey: open.identity.openingKey,
      ruleRevision: open.ruleRevision, seatMapVersion: open.seatMapVersion, status: 'OPEN',
      initialTotal_u: amounts.reduce((total, amount) => total + amount, 0),
      held_u: open.blinds.reduce((total, blind) => total + blind.amount_u, 7),
    });
    expect(receipt.accounts).toEqual(snapshot.accounts);
    expect(receipt.escrow).toEqual(escrow);
    for (const account of snapshot.accounts) {
      const source = init.players.find(({ playerId }) => playerId === account.playerId)!;
      expect(account).toMatchObject({
        ...source, available_u: balanceByPlayer.get(account.playerId), totalInjected_u: source.initial_u, buyInCount: 0,
      });
      expect(escrow.paidByPlayer_u.find(({ playerId }) => playerId === account.playerId)?.amount_u ?? 0)
        .toBe(paidByPlayer.get(account.playerId) ?? 0);
    }
    expect([...paidByPlayer.values()].reduce((total, amount) => total + amount, 0)).toBe(escrow.held_u);
    expect([...balanceByPlayer.values()].reduce((total, amount) => total + amount, escrow.held_u))
      .toBe(escrow.initialTotal_u);
    if (count === 2) {
      console.info('D1_01_LEDGER_EVIDENCE', JSON.stringify({
        challengeId: snapshot.challengeId, ledgerVersion: snapshot.ledgerVersion, rootRevision: snapshot.rootRevision,
        accounts: snapshot.accounts, escrow, entries: snapshot.entries,
      }));
    }
  });

  it('keeps published roots, nested records, and original snapshots immutable at runtime', () => {
    const setup = opened();
    const { ledger, opening } = setup;
    const first = ledger.snapshot();
    noChange(ledger, () => {
      expect(ledger.readAccount('human')).toBe(first.accounts.find(({ playerId }) => playerId === 'human'));
      expect(ledger.readAccount('unknown')).toBeUndefined();
      expect(ledger.readEntries()).toBe(first.entries);
      expect(Reflect.set(first, 'ledgerVersion', 100)).toBe(false);
      expect(Reflect.set(first.accounts, '0', {})).toBe(false);
      expect(Reflect.set(first.accounts[0], 'available_u', 100)).toBe(false);
      expect(Reflect.set(first.entries[0].to, 'playerId', 'other')).toBe(false);
      expect(Reflect.set(first.escrows[0].paidByPlayer_u[0], 'amount_u', 100)).toBe(false);
      expect(Reflect.set(first.transactions, '0', {})).toBe(false);
      expect(Reflect.set(first.idempotency, '0', {})).toBe(false);
      expect(Reflect.set(opening.entryIds, '0', 'forged')).toBe(false);
      expect(Reflect.set(opening.identity, 'challengeId', 'other')).toBe(false);
      expect(Reflect.set(opening.normalizedRequest.payload, '0', 'forged')).toBe(false);
    });
    const after = commit(ledger, action(setup));
    expect(after.accounts).not.toEqual(first.accounts);
    expect(opening.accounts).toEqual(first.accounts);
    expect(opening.escrow?.held_u).toBe(3);
    expect(first.entries).toHaveLength(4);
    expect(ledger.snapshot().entries).toHaveLength(5);
  });

  it('detaches the prepared root and original request from mutable caller input', () => {
    const { ledger, init } = preflight();
    const mutablePlayers = init.players.map((player) => ({ ...player }));
    const mutableRequest = { ...init, identity: { ...init.identity }, players: mutablePlayers };
    const permit = ledger.issuePermit(mutableRequest.identity, 'EXECUTE');
    const candidate = valueOf(ledger.prepare(permit, mutableRequest));
    mutableRequest.identity.challengeId = 'mutated-challenge';
    mutablePlayers[0].initial_u = 999;
    const receipt = valueOf(ledger.commit(permit, candidate));
    expect(receipt.identity).toEqual(init.identity);
    expect(receipt.accounts.find(({ playerId }) => playerId === init.players[0].playerId)?.available_u)
      .toBe(init.players[0].initial_u);
    const verify = ledger.issuePermit(init.identity, 'VERIFY');
    noChange(ledger, () => expect(valueOf(ledger.replay(verify, init))).toBe(receipt));
  });

  it('preserves the first escrow when a different hand attempts to open', () => {
    const { ledger, open } = opened();
    const identity = { ...open.identity, openingKey: 'open-2', handId: 'hand-2' };
    const sessionKey = 'session-2';
    const next: OpenHandRequest = {
      ...open, ...versions(ledger), identity, sessionKey,
      players: ledger.snapshot().accounts.map(({ playerId, physicalSeatId, available_u }) => ({
        playerId, physicalSeatId, initial_u: available_u,
      })),
      blinds: open.blinds.map((blind) => ({
        ...blind, to: { kind: 'ESCROW', sessionKey, handId: identity.handId },
      })),
    };
    const permit = ledger.issuePermit(identity, 'EXECUTE');
    noChange(ledger, () => expect(ledger.prepare(permit, next)).toMatchObject({ ok: false }));
    expect(ledger.snapshot().escrows).toHaveLength(1);
  });
});

describe('D1-02 safe integer limits and rejected candidates', () => {
  it('accepts 1u, a short 1u big blind, and the exact maximum challenge total', () => {
    expect(isFundingAmount(0)).toBe(true);
    expect(isFundingAmount(1)).toBe(true);
    expect(isFundingAmount(MAX_U)).toBe(true);
    const setup = opened([MAX_U - 1, 1]);
    const receipt = commit(setup.ledger, action(setup, 'drain-to-zero', {
      action: 'raise', targetTo_u: MAX_U - 1, paid_u: MAX_U - 2,
    }));
    expect(receipt.escrow).toMatchObject({ initialTotal_u: MAX_U, held_u: MAX_U });
    expect(receipt.accounts.map(({ available_u }) => available_u)).toEqual([0, 0]);
    const largestDisplayable_u = Math.floor(MAX_U / 10);
    expect(toDisplayPoints(0)).toBe(0);
    expect(toDisplayPoints(1)).toBe(10);
    expect(toDisplayPoints(largestDisplayable_u)).toBe(9007199254740990);
    expect(() => toDisplayPoints(largestDisplayable_u + 1)).toThrow();
  });

  it.each([
    ['fractional', 1.5], ['negative', -1], ['NaN', NaN], ['Infinity', Infinity],
    ['unsafe', MAX_U + 1], ['string', '1'],
  ])('rejects a %s amount without changing a published root', (_label, input) => {
    const setup = opened();
    const { ledger } = setup;
    expect(isFundingAmount(input)).toBe(false);
    const request = action(setup, 'invalid-amount', { paid_u: input as number });
    const permit = ledger.issuePermit(request.identity, 'EXECUTE');
    noChange(ledger, () => expect(ledger.prepare(permit, request)).toEqual({ ok: false, code: 'INVALID_AMOUNT' }));
  });

  it('rejects aggregate overflow after processing individually valid initial amounts', () => {
    const { ledger, init } = preflight([MAX_U, 1]);
    const permit = ledger.issuePermit(init.identity, 'EXECUTE');
    noChange(ledger, () => expect(ledger.prepare(permit, init)).toEqual({ ok: false, code: 'INVALID_AMOUNT' }));
  });

  it('rejects zero opening capital and an invalid challenge roster without new entries', () => {
    const { ledger, init } = preflight([25, 0]);
    const permit = ledger.issuePermit(init.identity, 'EXECUTE');
    noChange(ledger, () => expect(ledger.prepare(permit, init)).toEqual({ ok: false, code: 'INVALID_AMOUNT' }));
    const noHuman: InitializeRequest = {
      ...init,
      players: init.players.map((player) => ({ ...player, initial_u: 25, playerKind: 'ai' })),
    };
    noChange(ledger, () => expect(ledger.prepare(permit, noHuman)).toEqual({ ok: false, code: 'INVALID_REQUEST' }));
  });

  it('rejects a valid transfer amount that exceeds the player balance', () => {
    const setup = opened();
    const request = action(setup, 'overdraw', { paid_u: 25 });
    const { ledger } = setup;
    const permit = ledger.issuePermit(request.identity, 'EXECUTE');
    noChange(ledger, () => expect(ledger.prepare(permit, request)).toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' }));
  });

  it('rejects a 0u call that would turn a zero payment into a real funding entry', () => {
    const setup = opened();
    const { ledger } = setup;
    const request = action(setup, 'invalid-zero', { paid_u: 0 });
    const permit = ledger.issuePermit(request.identity, 'EXECUTE');
    noChange(ledger, () => expect(ledger.prepare(permit, request)).toMatchObject({ ok: false }));
  });

  it('rejects invalid sources and destinations after another blind has been prepared', () => {
    const { ledger, open } = initialized();
    const permit = ledger.issuePermit(open.identity, 'EXECUTE');
    const [small, big] = open.blinds;
    const invalidSource: OpenHandRequest = { ...open, blinds: [small, { ...big, from: small.from }] };
    const invalidTarget: OpenHandRequest = {
      ...open, blinds: [small, { ...big, to: { kind: 'ESCROW', sessionKey: open.sessionKey, handId: 'other-hand' } }],
    };
    noChange(ledger, () => expect(ledger.prepare(permit, invalidSource)).toEqual({ ok: false, code: 'INVALID_TRANSFER' }));
    noChange(ledger, () => expect(ledger.prepare(permit, invalidTarget)).toEqual({ ok: false, code: 'INVALID_TRANSFER' }));
    expect(commit(ledger, open).entryIds).toHaveLength(2);
  });
});

describe('D1-03 dual versions, capabilities, and exact replay', () => {
  it('allocates the same future HandSettled event ID from the same hand identity', () => {
    const hand = { challengeId: 'table-1', sessionKey: 'session-1', handId: 'hand-1' };
    const eventId = handSettledEventId(hand);
    expect(JSON.parse(eventId)).toEqual(['s2-06d-hand-settled-v1', 'table-1', 'session-1', 'hand-1']);
    expect(handSettledEventId({ ...hand })).toBe(eventId);
    expect(handSettledEventId({ ...hand, challengeId: 'table-2' })).not.toBe(eventId);
  });
  it('allows only one of two amount candidates based on the same original root', () => {
    const setup = opened();
    const { ledger } = setup;
    const left = action(setup, 'left');
    const right = action(setup, 'right');
    const execution = ledger.issuePermit(left.identity, 'EXECUTE');
    const before = ledger.snapshot();
    const first = valueOf(ledger.prepare(execution, left));
    const second = valueOf(ledger.prepare(execution, right));
    expect(ledger.snapshot()).toBe(before);
    noChange(ledger, () => {
      expect(ledger.commit(execution, { ...first })).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    });
    const receipt = valueOf(ledger.commit(execution, first));
    expect(receipt.entryIds).toHaveLength(1);
    noChange(ledger, () => {
      expect(ledger.commit(execution, second)).toEqual({ ok: false, code: 'STALE_LEDGER_VERSION' });
    });
    expect(ledger.snapshot().entries.at(-1)).toMatchObject({ type: 'ACTION', actionId: 'left' });
  });

  it.each(['fold', 'check'] as const)('records a 0u %s and rejects an older root at the same ledger version', (kind) => {
    const setup = opened();
    const { ledger } = setup;
    const obsolete = action(setup, 'old-root');
    const newZero = action(setup, 'record-zero', { action: kind, paid_u: 0 });
    const execution = ledger.issuePermit(obsolete.identity, 'EXECUTE');
    const candidate = valueOf(ledger.prepare(execution, obsolete));
    const before = ledger.snapshot();
    const receipt = commit(ledger, newZero);
    const after = ledger.snapshot();
    expect(after.ledgerVersion).toBe(before.ledgerVersion);
    expect(after.rootRevision).toBe(before.rootRevision + 1);
    expect(after.entries).toEqual(before.entries);
    expect(after.accounts).toEqual(before.accounts);
    expect(after.escrows).toEqual(before.escrows);
    expect(after.idempotency).toHaveLength(before.idempotency.length + 1);
    expect(after.transactions).toHaveLength(before.transactions.length + 1);
    expect(receipt.entryIds).toEqual([]);
    expect(receipt.zeroAmountRecord).toBeDefined();
    const verify = ledger.issuePermit(newZero.identity, 'VERIFY');
    noChange(ledger, () => {
      expect(valueOf(ledger.replay(verify, newZero))).toBe(receipt);
      expect(valueOf(ledger.replay(verify, { ...newZero, paid_u: -0 }))).toBe(receipt);
      expect(ledger.commit(execution, candidate)).toEqual({ ok: false, code: 'STALE_ROOT_REVISION' });
      expect(ledger.prepare(execution, obsolete)).toEqual({ ok: false, code: 'STALE_ROOT_REVISION' });
    });
  });

  it('replays the exact receipt and both original versions after subsequent amount transactions', () => {
    const setup = opened();
    const { ledger } = setup;
    const initial = action(setup, 'recorded');
    const original = commit(ledger, initial);
    const later = action(setup, 'later', {
      fromHandRevision: 2, toHandRevision: 3, fromBettingRevision: 2, toBettingRevision: 3,
    });
    commit(ledger, later);
    const verify = ledger.issuePermit(initial.identity, 'VERIFY');
    const { identity, ...fields } = initial;
    const { type, ...identityFields } = identity;
    const reordered: ActionRequest = { ...fields, identity: { ...identityFields, type } };
    noChange(ledger, () => {
      expect(valueOf(ledger.replay(verify, reordered))).toBe(original);
      expect(ledger.verifyReceipt(verify, original)).toBe(true);
      expect(original).toMatchObject({
        expectedLedgerVersion: 2, expectedRootRevision: 2, committedLedgerVersion: 3, committedRootRevision: 3,
      });
      expect(ledger.snapshot()).toMatchObject({ ledgerVersion: 4, rootRevision: 4 });
    });
  });

  it('sorts collection fields and preserves funding order and opening result identity', () => {
    const { ledger, init, initialization, open, opening } = opened();
    const initVerify = ledger.issuePermit(init.identity, 'VERIFY');
    const openVerify = ledger.issuePermit(open.identity, 'VERIFY');
    noChange(ledger, () => {
      expect(valueOf(ledger.replay(initVerify, { ...init, players: [...init.players].reverse() }))).toBe(initialization);
      expect(valueOf(ledger.replay(openVerify, { ...open, players: [...open.players].reverse() }))).toBe(opening);
      expect(ledger.replay(openVerify, { ...open, blinds: [...open.blinds].reverse() })).toMatchObject({ ok: false });
      expect(ledger.replay(openVerify, { ...open, sessionKey: 'changed-result-session' })).toMatchObject({ ok: false });
    });
  });

  it('rejects same-key changes to amount, action, revision, and player identity', () => {
    const setup = opened();
    const { ledger } = setup;
    const request = action(setup, 'bound');
    commit(ledger, request);
    const verify = ledger.issuePermit(request.identity, 'VERIFY');
    const changed = [
      { ...request, paid_u: 2 }, { ...request, action: 'raise', targetTo_u: 3 },
      { ...request, toHandRevision: request.toHandRevision + 1 },
      { ...request, expectedRootRevision: request.expectedRootRevision + 1 },
    ] satisfies readonly ActionRequest[];
    const differentPlayer: ActionRequest = {
      ...request, identity: { ...request.identity, playerId: 'ai-1', physicalSeatId: 'P4' },
    };
    const otherVerify = ledger.issuePermit(differentPlayer.identity, 'VERIFY');
    noChange(ledger, () => {
      for (const changedRequest of changed) {
        expect(ledger.replay(verify, changedRequest)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
      }
      expect(ledger.replay(verify, differentPlayer)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(ledger.replay(otherVerify, differentPlayer)).toEqual({ ok: false, code: 'TRANSACTION_CONFLICT' });
    });
  });

  it('rejects a new transaction with an old ledger version', () => {
    const setup = opened();
    const { ledger } = setup;
    const request = action(setup, 'already-recorded');
    commit(ledger, request);
    const oldRequest: ActionRequest = { ...request, identity: { ...request.identity, actionId: 'new-but-stale' } };
    const execution = ledger.issuePermit(oldRequest.identity, 'EXECUTE');
    noChange(ledger, () => {
      expect(ledger.prepare(execution, oldRequest)).toEqual({ ok: false, code: 'STALE_LEDGER_VERSION' });
    });
  });

  it('isolates local keys between challenges and rejects copied receipts and wrong subjects', () => {
    const first = opened([25, 23], 'challenge-1');
    const second = opened([25, 23], 'challenge-2');
    const left = action(first);
    const right = action(second);
    const leftReceipt = commit(first.ledger, left);
    const rightReceipt = commit(second.ledger, right);
    expect(leftReceipt.transactionId).not.toBe(rightReceipt.transactionId);
    const leftVerify = first.ledger.issuePermit(left.identity, 'VERIFY');
    const rightVerify = second.ledger.issuePermit(right.identity, 'VERIFY');
    const otherActor = action(first, 'act-1', {}, 'ai-1');
    const otherVerify = first.ledger.issuePermit(otherActor.identity, 'VERIFY');
    noChange(first.ledger, () => {
      expect(first.ledger.verifyReceipt(leftVerify, leftReceipt)).toBe(true);
      expect(first.ledger.verifyReceipt(leftVerify, { ...leftReceipt })).toBe(false);
      expect(first.ledger.verifyReceipt(otherVerify, leftReceipt)).toBe(false);
      expect(first.ledger.verifyReceipt(leftVerify, rightReceipt)).toBe(false);
      expect(first.ledger.replay(rightVerify, left)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(first.ledger.replay(leftVerify, right)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(first.ledger.replay({ ...leftVerify }, left)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    });
    noChange(second.ledger, () => expect(valueOf(second.ledger.replay(rightVerify, right))).toBe(rightReceipt));
  });

  it('refuses retired capabilities at commit and replay while permitting authorized historical verification', () => {
    const setup = opened();
    const { ledger } = setup;
    const request = action(setup, 'retired');
    const execution = ledger.issuePermit(request.identity, 'EXECUTE');
    const candidate = valueOf(ledger.prepare(execution, request));
    const receipt = valueOf(ledger.commit(execution, candidate));
    const verification = ledger.issuePermit(request.identity, 'VERIFY');
    const activeVerification = ledger.issuePermit(request.identity, 'VERIFY');
    const next = action(setup, 'interrupted');
    const interrupted = valueOf(ledger.prepare(execution, next));
    noChange(ledger, () => {
      expect(ledger.replay(execution, request)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      ledger.retirePermit(execution);
      ledger.retirePermit(verification);
      expect(ledger.prepare(execution, next)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(ledger.commit(execution, interrupted)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(ledger.replay(execution, request)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(ledger.replay(verification, request)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
      expect(ledger.verifyReceipt(verification, receipt)).toBe(false);
      expect(valueOf(ledger.replay(activeVerification, request))).toBe(receipt);
    });
  });
});
