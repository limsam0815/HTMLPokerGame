import {
  productionRuleRegistry, PRODUCTION_RULE_REVISION,
  type ApprovedRuleProfile, type ApprovedRuleRegistry, type RuleProfileSelection,
} from './approved-rule-profile';
import { createTerminalSettlementRuntime, type HandIdentity, type SettlementPlanReadPort } from './terminal-settlement-runtime';
import type {
  HandFlowCoordinator, HandFlowCoordinatorOptions, HandFlowRuntimeHost, TableActionSelection, TerminalHandOff,
} from '../domain/hand/HandFlowCoordinator';
import type { CommittedBlindsGrant } from '../domain/hand/HandSession';
import type { EventCursor, PlayerHandView } from '../domain/hand/HandTypes';
import type { FinancialSettlementPlan, TerminalSettlementSource } from '../domain/hand/TerminalSettlement';
import { isPhysicalSeatId, type PhysicalSeatId } from '../domain/seat-map/PhysicalSeat';

export type { HandIdentity, SettlementPlanReadPort };

export interface SettlementCommitReceipt extends HandIdentity {
  readonly planId: string;
  readonly source: TerminalSettlementSource;
  readonly fundingTransactionId: string;
  readonly committedLedgerVersion: number;
  readonly handSettledEventId: string;
}

export interface HandSettledPublication extends HandIdentity {
  readonly planId: string;
  readonly fundingTransactionId: string;
  readonly committedLedgerVersion: number;
  readonly type: 'HandSettled';
  readonly eventId: string;
  readonly authorityReference: string;
}

export type SettlementCommitReceiptRead =
  | { readonly status: 'PENDING' | 'COMMITTED_UNPUBLISHED' | 'UNAUTHORIZED' | 'STALE_SOURCE' | 'UNAVAILABLE' }
  | { readonly status: 'PUBLISHED'; readonly receipt: SettlementCommitReceipt; readonly publication: HandSettledPublication };

export interface SettlementCommitReceiptPort {
  read(): SettlementCommitReceiptRead;
}

interface SettlementBinding {
  bind(identity: HandIdentity, planPort: SettlementPlanReadPort, notify: () => void): SettlementCommitReceiptPort | undefined;
  verifyFunding(receipt: SettlementCommitReceipt): boolean;
  verifyPublication(publication: HandSettledPublication): boolean;
  onPlanReady?(identity: HandIdentity): void;
}

interface OpeningIntent {
  readonly seatIds?: readonly PhysicalSeatId[];
}

type Opening = Pick<HandFlowCoordinatorOptions, 'openingKey' | 'seatMap' | 'endpoints'> & {
  readonly grant: CommittedBlindsGrant;
  readonly readCommittedOpening?: () => HandIdentity | undefined;
};
type MatchOutcome = 'PLAYER_ELIMINATED' | 'PLAYER_SURVIVED' | 'MATCH_CONTINUES';

interface TrustedChallenge extends Pick<HandFlowCoordinatorOptions, 'challengeId' | 'funding' | 'randomSource'> {
  prepareOpening(intent: OpeningIntent, profile: ApprovedRuleProfile): Opening;
  readMatchOutcome?(identity: HandIdentity, commit: AcceptedCommit): MatchOutcome | undefined;
  prepareContinuation?(identity: HandIdentity, commit: AcceptedCommit):
    | { readonly outcome: 'PLAYER_ELIMINATED' | 'PLAYER_SURVIVED' }
    | { readonly outcome: 'MATCH_CONTINUES'; readonly opening: Opening };
  canContinue?(identity: HandIdentity): boolean;
  readonly settlement?: SettlementBinding;
}

export interface ExpectedPreviousHand extends HandIdentity {
  readonly planId: string;
  readonly handRevision: number;
  readonly bettingRevision: number;
  readonly ruleRevision: string;
  readonly seatMapVersion: string;
}

type Failure = { readonly ok: false; readonly code: string };
type OpeningResult = Failure | { readonly ok: true; readonly identity: HandIdentity };
type Status = {
  readonly identity: HandIdentity;
  readonly phase: 'WAITING' | 'READY' | 'REJECTED' | 'SETTLED' | 'FROZEN';
  readonly code?: string;
  readonly expectedPrevious?: ExpectedPreviousHand;
  readonly matchOutcome?: MatchOutcome;
};

export interface ChallengeHandLifecycleFacade {
  requestOpenHand(intent?: OpeningIntent): OpeningResult;
  requestContinue(expectedPrevious: HandIdentity & Partial<ExpectedPreviousHand>): OpeningResult;
  requestAction(requestId: string, selection: TableActionSelection): Failure |
    { readonly ok: true; readonly duplicate: boolean };
  readStatus(): Status | undefined;
  readPublic(): ReturnType<HandFlowCoordinator['readPublic']> | undefined;
  readOwnHand(): PlayerHandView | undefined;
  readEvents(after: EventCursor | null): ReturnType<HandFlowCoordinator['readEvents']>;
}

interface AcceptedCommit {
  readonly transactionId: string;
  readonly ledgerVersion: number;
  readonly eventId: string;
}

interface ActiveHand {
  readonly identity: HandIdentity;
  readonly coordinator: HandFlowCoordinator;
  readonly humanEndpoint: object | undefined;
  readonly terminal: ReturnType<typeof createTerminalSettlementRuntime>;
  receiptPort?: SettlementCommitReceiptPort;
  checkingReceipt: boolean;
  commit?: AcceptedCommit;
  matchOutcome?: MatchOutcome;
  receiptConflict: boolean;
  deliveryUnconfirmed: boolean;
  readyNotified: boolean;
  dispatching: boolean;
  dispatchedSeq?: number;
}

function fail(code: string): Failure {
  return Object.freeze({ ok: false, code });
}

function sameHand(left: HandIdentity | undefined, right: HandIdentity): boolean {
  return !!left && left.challengeId === right.challengeId &&
    left.sessionKey === right.sessionKey && left.handId === right.handId;
}

function expectedPrevious(plan: FinancialSettlementPlan): ExpectedPreviousHand {
  const { challengeId, sessionKey, handId, handRevision, bettingRevision, ruleRevision, seatMapVersion } = plan.source;
  return Object.freeze({ challengeId, sessionKey, handId, planId: plan.planId,
    handRevision, bettingRevision, ruleRevision, seatMapVersion });
}

function matchesPrevious(input: HandIdentity & Partial<ExpectedPreviousHand>, expected: ExpectedPreviousHand): boolean {
  return sameHand(input, expected) && input.planId === expected.planId &&
    input.handRevision === expected.handRevision && input.bettingRevision === expected.bettingRevision &&
    input.ruleRevision === expected.ruleRevision && input.seatMapVersion === expected.seatMapVersion;
}

function readPublishedCommit(
  receipt: SettlementCommitReceipt, publication: HandSettledPublication, plan: FinancialSettlementPlan,
): AcceptedCommit | undefined {
  const { source, planId } = plan;
  if (!receipt || !publication || !receipt.source?.cursor ||
      !sameHand(receipt, source) || !sameHand(receipt.source, source) || receipt.planId !== planId ||
      receipt.source.handRevision !== source.handRevision || receipt.source.bettingRevision !== source.bettingRevision ||
      receipt.source.ruleRevision !== source.ruleRevision || receipt.source.seatMapVersion !== source.seatMapVersion ||
      receipt.source.handoffId !== source.handoffId || receipt.source.cursor.seq !== source.cursor.seq ||
      receipt.source.cursor.sessionKey !== source.cursor.sessionKey ||
      typeof receipt.fundingTransactionId !== 'string' || !receipt.fundingTransactionId.trim() ||
      !Number.isSafeInteger(receipt.committedLedgerVersion) || receipt.committedLedgerVersion < 1 ||
      typeof receipt.handSettledEventId !== 'string' || !receipt.handSettledEventId.trim() ||
      publication.type !== 'HandSettled' || !sameHand(publication, source) || publication.planId !== planId ||
      publication.fundingTransactionId !== receipt.fundingTransactionId ||
      publication.committedLedgerVersion !== receipt.committedLedgerVersion ||
      publication.eventId !== receipt.handSettledEventId ||
      typeof publication.authorityReference !== 'string' || !publication.authorityReference.trim()) return;
  return Object.freeze({
    transactionId: receipt.fundingTransactionId, ledgerVersion: receipt.committedLedgerVersion,
    eventId: receipt.handSettledEventId,
  });
}

function sameCommit(previous: AcceptedCommit, next: AcceptedCommit): boolean {
  return previous.transactionId === next.transactionId && previous.ledgerVersion === next.ledgerVersion &&
    previous.eventId === next.eventId;
}

function sanitizeOpeningIntent(intent: OpeningIntent | undefined): OpeningIntent | undefined {
  if (intent === undefined) return Object.freeze({});
  if (!intent || typeof intent !== 'object' || Reflect.ownKeys(intent).some((key) => key !== 'seatIds')) return;
  if (intent.seatIds === undefined) return Object.freeze({});
  const seatIds = intent.seatIds;
  if (!Array.isArray(seatIds)) return;
  const selected = [...seatIds];
  if (!selected.every(isPhysicalSeatId) || new Set(selected).size !== selected.length) return;
  return Object.freeze({ seatIds: Object.freeze(selected) });
}

export function createChallengeHandLifecycle(host: HandFlowRuntimeHost, options: {
  readonly ruleSelection?: RuleProfileSelection;
  readonly ruleRegistry?: ApprovedRuleRegistry;
} = {}) {
  const ruleRegistry = options.ruleRegistry ?? productionRuleRegistry;
  const ruleSelection = Object.hasOwn(options, 'ruleSelection')
    ? options.ruleSelection && Object.freeze({ ...options.ruleSelection })
    : Object.freeze({ ruleRevision: PRODUCTION_RULE_REVISION });
  const challenges = new Set<string>();
  const receiptPorts = new WeakSet<SettlementCommitReceiptPort>();
  const eventOwners = new Map<string, HandIdentity>();
  const continuationResults = new Map<string, { readonly expected: ExpectedPreviousHand; readonly result: OpeningResult }>();
  let applicationChallenge: ChallengeHandLifecycleFacade | undefined;

  function registerChallenge(config: TrustedChallenge) {
    const registration = ruleRegistry.resolve(ruleSelection);
    if (!registration.ok) return registration;
    const { profile } = registration;
    const { challengeId, funding, randomSource } = config;
    if (!challengeId.trim() || challenges.has(challengeId)) return fail('CHALLENGE_ALREADY_REGISTERED');
    const prepareOpening = config.prepareOpening.bind(config);
    const readMatchOutcome = config.readMatchOutcome?.bind(config);
    const prepareContinuation = config.prepareContinuation?.bind(config);
    const canContinue = config.canContinue?.bind(config);
    const authority = config.settlement;
    const settlement = authority && {
      bind: authority.bind.bind(authority),
      verifyFunding: authority.verifyFunding.bind(authority),
      verifyPublication: authority.verifyPublication.bind(authority),
      onPlanReady: authority.onPlanReady?.bind(authority),
    };

    let current: ActiveHand | undefined;
    let openingReserved = false;
    let checkingContinue = false;
    let failedOpening: Failure | undefined;
    let frozenContinuation: HandIdentity | undefined;
    function ownsProfile(): boolean {
      const registered = ruleRegistry.resolve(ruleSelection);
      return registered.ok && registered.profile === profile && ruleRegistry.owns(profile);
    }

    function confirmSettlement(hand: ActiveHand): void {
      const { receiptPort, terminal } = hand;
      if (current !== hand || !settlement || !receiptPort || hand.checkingReceipt || hand.receiptConflict ||
          !ownsProfile()) return;
      terminal.receive();
      const state = terminal.readState();
      if (state.status !== 'READY') return;
      hand.checkingReceipt = true;
      try {
        const result = receiptPort.read();
        if (result.status !== 'PUBLISHED') return;
        const { receipt, publication } = result;
        const authorityReference = publication?.authorityReference;
        const commit = readPublishedCommit(receipt, publication, state.plan);
        if (!commit || !settlement.verifyFunding(receipt) || !settlement.verifyPublication(publication)) return;
        const checked = readPublishedCommit(receipt, publication, state.plan);
        terminal.receive();
        if (current !== hand || hand.receiptPort !== receiptPort || terminal.readState() !== state ||
            !ownsProfile() || !checked || !sameCommit(commit, checked) ||
            publication.authorityReference !== authorityReference) return;
        const priorOwner = eventOwners.get(commit.eventId);
        if ((priorOwner && priorOwner !== hand.identity) || (hand.commit && !sameCommit(hand.commit, commit))) {
          hand.receiptConflict = true;
          return;
        }
        if (!hand.commit) {
          eventOwners.set(commit.eventId, hand.identity);
          hand.commit = commit;
          hand.matchOutcome = readMatchOutcome?.(hand.identity, commit);
        }
      } catch {
        // An unavailable authority cannot confirm a new settlement.
      } finally {
        hand.checkingReceipt = false;
      }
    }

    function receiveTerminal(hand: ActiveHand, signal?: TerminalHandOff): void {
      if (current !== hand) return;
      hand.terminal.receive(signal);
      if (hand.terminal.readState().status !== 'READY' || hand.readyNotified || !settlement?.onPlanReady) return;
      hand.readyNotified = true;
      try {
        settlement.onPlanReady(hand.identity);
        hand.deliveryUnconfirmed = false;
      } catch {
        hand.readyNotified = false;
        hand.deliveryUnconfirmed = true;
      }
    }

    function drive(hand: ActiveHand): void {
      if (current !== hand || hand.dispatching || hand.terminal.readState().status !== 'WAITING') return;
      const { coordinator } = hand;
      hand.dispatching = true;
      try {
        while (current === hand && hand.terminal.readState().status === 'WAITING') {
          const status = coordinator.getStatus();
          if (status.health !== 'ACTIVE') {
            hand.terminal.reject('TERMINAL_SOURCE_CONFLICT');
            return;
          }
          if (status.next === 'UncontestedWin' || status.next === 'ReadyToSettle') {
            receiveTerminal(hand);
            return;
          }
          if (hand.dispatchedSeq === status.cursor.seq) return;
          hand.dispatchedSeq = status.cursor.seq;
          if (!coordinator.markPresentationReady(status.cursor)) return;
          if (status.next === 'AwaitAction') {
            for (const playerId of status.hand.participantIds) {
              coordinator.requestDecision(playerId);
              if (coordinator.getStatus().cursor.seq !== status.cursor.seq) break;
            }
            if (coordinator.getStatus().cursor.seq === status.cursor.seq) return;
          } else {
            const result = coordinator.advance(status.cursor);
            if (!result?.ok) {
              if (result?.severity === 'fatal') hand.terminal.reject('TERMINAL_INVALID_CARD');
              return;
            }
          }
        }
      } catch {
        hand.terminal.reject('TERMINAL_SOURCE_CONFLICT');
      } finally {
        hand.dispatching = false;
      }
    }

    function open(intent: OpeningIntent, previous?: ActiveHand, continuationOpening?: Opening): OpeningResult {
      const retryableContinuation = !!previous && continuationOpening !== undefined;
      if (current !== previous) return fail('STALE_PREVIOUS_HAND');
      if (!ownsProfile()) return fail('RULE_PROFILE_MISMATCH');
      let coordinator: HandFlowCoordinator | undefined;
      let hand: ActiveHand | undefined;
      let queuedTerminal: TerminalHandOff | undefined;
      let terminalFailed = false;
      let openingCommitted = false;
      let committedIdentity: HandIdentity | undefined;
      try {
        const opening = continuationOpening ?? prepareOpening(intent, profile);
        if (!ownsProfile()) return previous ? fail('RULE_PROFILE_MISMATCH') : failedOpening = fail('RULE_PROFILE_MISMATCH');
        if (previous?.terminal.readState().status === 'REJECTED') return previous ? fail('TERMINAL_REJECTED') : failedOpening = fail('TERMINAL_REJECTED');
        if (previous?.receiptConflict) return previous ? fail('SETTLEMENT_RECEIPT_CONFLICT') : failedOpening = fail('SETTLEMENT_RECEIPT_CONFLICT');
        if (previous && previous.coordinator.lifecycle.requestHandPermit() === undefined) {
          return fail('CONTINUATION_NOT_ALLOWED');
        }
        const human = opening.endpoints.filter((endpoint) => endpoint.kind === 'human');
        if (human.length > 1) return previous ? fail('UNAUTHORIZED_HUMAN_SEAT') : failedOpening = fail('UNAUTHORIZED_HUMAN_SEAT');
        const listeners = new WeakMap<
          (event: MessageEvent<unknown>) => void, (event: MessageEvent<unknown>) => void
        >();
        const endpoints = opening.endpoints.map((endpoint) =>
          endpoint.kind !== 'ai' || endpoint.availability === 'unavailable' ? endpoint : {
          ...endpoint,
          addMessageListener(listener: (event: MessageEvent<unknown>) => void) {
            const wrapped = (event: MessageEvent<unknown>) => {
              listener(event);
              if (hand) drive(hand);
            };
            listeners.set(listener, wrapped);
            endpoint.addMessageListener(wrapped);
          },
          removeMessageListener(listener: (event: MessageEvent<unknown>) => void) {
            const wrapped = listeners.get(listener);
            if (wrapped) endpoint.removeMessageListener(wrapped);
          },
        });
        if (previous && !retryableContinuation) {
          if (!previous.coordinator.revoke()) return failedOpening = fail('PREVIOUS_HAND_CLOSE_FAILED');
          current = undefined;
        }
        coordinator = host.createCoordinator({
          openingKey: opening.openingKey, seatMap: opening.seatMap, endpoints, challengeId,
          funding, randomSource, ruleRevision: profile.ruleRevision,
          smallBlind_u: profile.smallBlind_u, bigBlind_u: profile.bigBlind_u,
          requestTerminal(signal) {
            if (hand) receiveTerminal(hand, signal);
            else queuedTerminal = signal;
          },
          onFailure(failure) {
            if (failure.kind !== 'handoff' || failure.code === 'DELIVERY_UNCONFIRMED') return;
            if (hand) hand.terminal.reject('TERMINAL_INVALID_ELIGIBILITY');
            else terminalFailed = true;
          },
        });
        coordinator.lifecycle.beginOpening();
        const opened = coordinator.open(opening.grant);
        if (!opened.ok) return retryableContinuation ? fail(opened.code) : failedOpening = fail(opened.code);
        openingCommitted = true;
        const { version } = opened.status;
        const identity = Object.freeze({ challengeId, sessionKey: version.sessionKey, handId: version.handId });
        committedIdentity = identity;
        coordinator.lifecycle.revokeOpening();
        const terminal = createTerminalSettlementRuntime(coordinator, identity, profile.ruleRevision,
          opening.seatMap.definition.version, ownsProfile, () => hand !== undefined && current === hand);
        hand = {
          identity, coordinator, humanEndpoint: human[0]?.endpoint, terminal, checkingReceipt: false,
          receiptConflict: false, deliveryUnconfirmed: false, readyNotified: false, dispatching: false,
        };
        const boundHand = hand;
        current = hand;
        if (version.ruleRevision !== profile.ruleRevision || !ownsProfile()) {
          terminal.reject('TERMINAL_RULE_MISMATCH');
          if (previous) frozenContinuation = identity;
          return fail('RULE_PROFILE_MISMATCH');
        }
        if (previous && retryableContinuation && !previous.coordinator.revoke()) {
          frozenContinuation = identity;
          return fail('PREVIOUS_HAND_CLOSE_FAILED');
        }
        if (terminalFailed) terminal.reject('TERMINAL_INVALID_ELIGIBILITY');
        if (terminal.readState().status !== 'REJECTED') {
          coordinator.lifecycle.beginHand();
          if (settlement) {
            try {
              const receiptPort = settlement.bind(identity, terminal.planPort, () => {
                receiveTerminal(boundHand);
                confirmSettlement(boundHand);
              });
              if (receiptPort && !receiptPorts.has(receiptPort)) {
                receiptPorts.add(receiptPort);
                boundHand.receiptPort = receiptPort;
              }
            } catch {
              // A failed binding leaves the hand without a D confirmation capability.
            }
          }
          if (queuedTerminal) receiveTerminal(hand, queuedTerminal);
          drive(hand);
          confirmSettlement(hand);
        }
        if (retryableContinuation && terminal.readState().status === 'REJECTED') {
          frozenContinuation = identity;
          return fail('CONTINUATION_ADMISSION_FAILED');
        }
        return Object.freeze({ ok: true, identity });
      } catch {
        hand?.terminal.reject('TERMINAL_SOURCE_CONFLICT');
        if (openingCommitted) {
          frozenContinuation = committedIdentity;
          return fail('CONTINUATION_ADMISSION_FAILED');
        }
        return retryableContinuation ? fail('OPENING_FAILED') : failedOpening = fail('OPENING_FAILED');
      } finally {
        if (!openingCommitted && coordinator) {
          try {
            const committed = continuationOpening?.readCommittedOpening?.();
            if (committed) {
              frozenContinuation = committed;
              previous?.coordinator.revoke();
            } else {
              coordinator.revoke();
            }
          } catch {
            if (retryableContinuation) frozenContinuation = previous.identity;
          }
        }
      }
    }

    function startNextHand(expected: HandIdentity & Partial<ExpectedPreviousHand>): OpeningResult {
      if (!expected || typeof expected !== 'object') return fail('STALE_PREVIOUS_HAND');
      const requestKey = JSON.stringify([expected.challengeId, expected.sessionKey, expected.handId]);
      const replay = continuationResults.get(requestKey);
      if (replay) return matchesPrevious(expected, replay.expected) ? replay.result : fail('STALE_PREVIOUS_HAND');
      if (frozenContinuation) return fail('CONTINUATION_FROZEN');
      const hand = current;
      if (!hand) return failedOpening ?? fail('PREVIOUS_HAND_NOT_SETTLED');
      if (openingReserved || checkingContinue || hand.checkingReceipt) return fail('OPENING_IN_PROGRESS');
      checkingContinue = true;
      try {
        const { challengeId, sessionKey, handId, planId, handRevision, bettingRevision, ruleRevision, seatMapVersion } = expected;
        const request = { challengeId, sessionKey, handId, planId, handRevision, bettingRevision, ruleRevision, seatMapVersion };
        if (!sameHand(request, hand.identity)) return fail('STALE_PREVIOUS_HAND');
        const state = hand.terminal.readState();
        if (state.status === 'REJECTED') return fail('TERMINAL_REJECTED');
        if (state.status !== 'READY') return fail('PREVIOUS_HAND_NOT_SETTLED');
        if (!matchesPrevious(request, expectedPrevious(state.plan))) {
          return fail(!hand.commit && planId === undefined && handRevision === undefined &&
            bettingRevision === undefined && ruleRevision === undefined && seatMapVersion === undefined
            ? 'PREVIOUS_HAND_NOT_SETTLED' : 'STALE_PREVIOUS_HAND');
        }
        confirmSettlement(hand);
        if (hand.terminal.readState().status === 'REJECTED') return fail('TERMINAL_REJECTED');
        if (!hand.commit) return fail('PREVIOUS_HAND_NOT_SETTLED');
        if (hand.receiptConflict) return fail('SETTLEMENT_RECEIPT_CONFLICT');
        if (hand.matchOutcome && hand.matchOutcome !== 'MATCH_CONTINUES') return fail(hand.matchOutcome);
        if (hand.coordinator.lifecycle.requestHandPermit() === undefined) return fail('CONTINUATION_NOT_ALLOWED');
        if (hand.terminal.readState().status === 'REJECTED') return fail('TERMINAL_REJECTED');
        if (hand.receiptConflict) return fail('SETTLEMENT_RECEIPT_CONFLICT');
        if (!prepareContinuation) {
          if (canContinue?.(hand.identity) !== true) return fail('CONTINUATION_NOT_ALLOWED');
          const result = open(Object.freeze({}), hand);
          if (result.ok) continuationResults.set(requestKey, Object.freeze({
            expected: expectedPrevious(state.plan), result,
          }));
          return result;
        }
        const continuation = prepareContinuation(hand.identity, hand.commit);
        if (continuation.outcome !== 'MATCH_CONTINUES') {
          hand.matchOutcome = continuation.outcome;
          return fail(continuation.outcome);
        }
        const result = open(Object.freeze({}), hand, continuation.opening);
        if (result.ok) continuationResults.set(requestKey, Object.freeze({
          expected: expectedPrevious(state.plan), result,
        }));
        return result;
      } catch {
        return fail(frozenContinuation ? 'CONTINUATION_FROZEN' : 'CONTINUATION_NOT_ALLOWED');
      } finally {
        checkingContinue = false;
      }
    }

    const facade = Object.freeze<ChallengeHandLifecycleFacade>({
      requestOpenHand(intent) {
        if (openingReserved || checkingContinue) return fail('OPENING_IN_PROGRESS');
        if (current) return fail(current.terminal.readState().status === 'REJECTED'
          ? 'TERMINAL_REJECTED' : 'HAND_ALREADY_OPENED');
        if (failedOpening) return failedOpening;
        openingReserved = true;
        try {
          const safeIntent = sanitizeOpeningIntent(intent);
          return safeIntent ? open(safeIntent) : fail('RULE_PROFILE_MISMATCH');
        } catch {
          return fail('RULE_PROFILE_MISMATCH');
        } finally {
          openingReserved = false;
        }
      },
      requestContinue: startNextHand,
      requestAction(requestId, selection) {
        if (frozenContinuation) return fail('CONTINUATION_FROZEN');
        const hand = current;
        if (!hand?.humanEndpoint) return fail('UNAUTHORIZED');
        const state = hand.terminal.readState();
        if (state.status === 'REJECTED') return fail('TERMINAL_REJECTED');
        if (state.status !== 'WAITING') return fail('HAND_TERMINAL');
        const result = hand.coordinator.submitHuman(hand.humanEndpoint, requestId, selection);
        drive(hand);
        return result.ok ? Object.freeze({ ok: true, duplicate: result.duplicate }) : fail(result.code);
      },
      readStatus() {
        if (frozenContinuation) return Object.freeze({ identity: frozenContinuation, phase: 'FROZEN' });
        if (!current) return;
        const { identity, terminal, commit, receiptConflict, deliveryUnconfirmed } = current;
        const state = terminal.readState();
        if (state.status === 'REJECTED') return Object.freeze({ identity, phase: 'REJECTED', code: state.code });
        if (state.status === 'WAITING') return Object.freeze({ identity, phase: 'WAITING' });
        return Object.freeze({
          identity, phase: commit ? 'SETTLED' : 'READY', expectedPrevious: expectedPrevious(state.plan),
          ...(current.matchOutcome === undefined ? {} : { matchOutcome: current.matchOutcome }),
          code: receiptConflict ? 'SETTLEMENT_RECEIPT_CONFLICT' : deliveryUnconfirmed ? 'DELIVERY_UNCONFIRMED' : undefined,
        });
      },
      readPublic: () => frozenContinuation ? undefined : current?.coordinator.readPublic(),
      readOwnHand() {
        if (frozenContinuation || !current?.humanEndpoint) return;
        const result = current.coordinator.uiAccess(current.humanEndpoint)?.ownHand.read();
        return result?.ok ? result.value : undefined;
      },
      readEvents: (after) => (!frozenContinuation && current?.coordinator.readEvents(after)) ||
        { ok: false, code: 'SESSION_CLOSED' },
    });
    challenges.add(challengeId);
    applicationChallenge ??= facade;
    return Object.freeze({ ok: true as const, facade,
      freezeContinuation(identity: HandIdentity) { frozenContinuation = identity; } });
  }

  const facade = Object.freeze<ChallengeHandLifecycleFacade>({
    requestOpenHand: (intent) => applicationChallenge?.requestOpenHand(intent) ?? fail('OPENING_DEPENDENCIES_UNAVAILABLE'),
    requestContinue: (expected) => applicationChallenge?.requestContinue(expected) ?? fail('PREVIOUS_HAND_NOT_SETTLED'),
    requestAction: (requestId, selection) => applicationChallenge?.requestAction(requestId, selection) ?? fail('UNAUTHORIZED'),
    readStatus: () => applicationChallenge?.readStatus(),
    readPublic: () => applicationChallenge?.readPublic(),
    readOwnHand: () => applicationChallenge?.readOwnHand(),
    readEvents: (after) => applicationChallenge?.readEvents(after) ?? { ok: false, code: 'SESSION_CLOSED' },
  });
  return Object.freeze({ facade, registerChallenge });
}
