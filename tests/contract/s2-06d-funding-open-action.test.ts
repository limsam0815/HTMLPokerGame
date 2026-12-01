import { describe, expect, it } from 'vitest';
import { ChipLedger } from '../../Src/domain/funding/ChipLedger';
import type {
  ActionRequest, FundingReceipt, FundingRequest, FundingResult, OpenHandRequest,
} from '../../Src/domain/funding/FundingTypes';
import { createPositionSnapshot } from '../../Src/domain/positions';
import { SeatMap } from '../../Src/domain/seat-map';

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
