import {
  buildTerminalSettlement, type FinancialSettlementPlan, type TerminalSettlementErrorCode,
} from '../domain/hand/TerminalSettlement';
import type { HandFlowCoordinator, TerminalHandOff } from '../domain/hand/HandFlowCoordinator';
import type { HandEvent } from '../domain/hand/HandTypes';

export interface HandIdentity {
  readonly challengeId: string;
  readonly sessionKey: string;
  readonly handId: string;
}

type PlanState =
  | { readonly status: 'WAITING' }
  | { readonly status: 'READY'; readonly plan: FinancialSettlementPlan }
  | { readonly status: 'REJECTED'; readonly code: TerminalSettlementErrorCode };

export interface SettlementPlanReadPort {
  read(): PlanState | { readonly status: 'UNAUTHORIZED' | 'STALE_SOURCE' };
}

function validTerminalEvents(events: readonly HandEvent[], last: HandEvent, handoff: TerminalHandOff): boolean {
  const firstSeq = last.seq - last.offset;
  const sessionKey = handoff.version.sessionKey;
  if (firstSeq < 1 || events.length !== last.offset + 1 || events.at(-1) !== last ||
      events.some((event, offset) => event.handId !== handoff.version.handId ||
        event.seq !== firstSeq + offset || event.offset !== offset || event.mode !== last.mode ||
        event.id !== `${sessionKey}:${event.seq}` || event.batchId !== `${sessionKey}:${firstSeq}` ||
        event.handRevision !== handoff.version.handRevision ||
        event.bettingRevision !== handoff.version.bettingRevision)) return false;
  if (handoff.kind === 'UncontestedWin') {
    return last.mode === 'Action' && events.length === 1 && last.type === 'ActionCommitted' &&
      last.action.endReason === 'won-by-fold';
  }
  const streets = ['preflop', 'flop', 'turn', 'river'] as const;
  const origin = streets.indexOf(handoff.betting.street);
  if (origin < 0 || last.mode !== (origin === 3 ? 'Showdown' : 'AutoRunout') ||
      events.length !== streets.length - origin || events[0].type !== 'HoleCardsRevealed') return false;
  return events.slice(1).every((event, index) => event.type === 'StreetDealt' && event.street === streets[origin + index + 1]);
}

export function createTerminalSettlementRuntime(
  coordinator: HandFlowCoordinator,
  identity: HandIdentity,
  ruleRevision: string,
  seatMapVersion: string,
  ownsProfile: () => boolean,
  isCurrent: () => boolean,
) {
  let state: PlanState = Object.freeze({ status: 'WAITING' });
  let preparing = false;
  let acceptedSource: TerminalHandOff | undefined;
  const ports = new WeakMap<SettlementPlanReadPort, HandIdentity>();
  const planPort: SettlementPlanReadPort = Object.freeze({
    read(this: SettlementPlanReadPort): ReturnType<SettlementPlanReadPort['read']> {
      if (ports.get(this) !== identity) return Object.freeze({ status: 'UNAUTHORIZED' });
      if (!isCurrent() || !ownsProfile()) return Object.freeze({ status: 'STALE_SOURCE' });
      return state;
    },
  });
  ports.set(planPort, identity);

  function reject(code: TerminalSettlementErrorCode): void {
    if (!isCurrent() || state.status === 'REJECTED') return;
    state = Object.freeze({ status: 'REJECTED', code });
    coordinator.lifecycle.revokeHand();
  }

  function receive(signal?: TerminalHandOff): void {
    if (!isCurrent() || preparing || state.status === 'REJECTED') return;
    preparing = true;
    try {
      const handoff = coordinator.getTerminalHandoff();
      if (signal !== undefined && signal !== handoff) return;
      if (state.status === 'READY') {
        if (!ownsProfile()) reject('TERMINAL_RULE_MISMATCH');
        else if (handoff !== acceptedSource) reject('TERMINAL_SOURCE_CONFLICT');
        return;
      }
      if (!handoff) return;
      const current = coordinator.getStatus();
      const events = coordinator.readEvents({
        sessionKey: identity.sessionKey, seq: handoff.cursor.seq - 1,
      });
      if (!ownsProfile() || handoff.version.ruleRevision !== ruleRevision ||
          current.version.ruleRevision !== ruleRevision) {
        reject('TERMINAL_RULE_MISMATCH');
        return;
      }
      if (current.health !== 'ACTIVE' ||
          current.next !== (handoff.kind === 'UncontestedWin' ? 'UncontestedWin' : 'ReadyToSettle') ||
          handoff.version !== current.version || handoff.hand !== current.hand ||
          handoff.version.handId !== identity.handId || handoff.version.sessionKey !== identity.sessionKey ||
          handoff.hand.positionSnapshot.seatMapVersion !== seatMapVersion ||
          handoff.cursor.sessionKey !== current.cursor.sessionKey || handoff.cursor.seq !== current.cursor.seq ||
          !events.ok || events.nextCursor.sessionKey !== current.cursor.sessionKey ||
          events.nextCursor.seq !== current.cursor.seq || events.events.length !== 1) {
        reject('TERMINAL_SOURCE_CONFLICT');
        return;
      }
      const [last] = events.events;
      const batch = coordinator.readEvents({ sessionKey: identity.sessionKey, seq: last.seq - last.offset - 1 });
      if (!batch.ok || !validTerminalEvents(batch.events, last, handoff)) {
        reject('TERMINAL_SOURCE_CONFLICT');
        return;
      }
      const result = buildTerminalSettlement(identity.challengeId, handoff);
      if (!isCurrent() || state.status !== 'WAITING') return;
      if (result.ok) {
        acceptedSource = handoff;
        state = Object.freeze({ status: 'READY', plan: result.plan });
      } else reject(result.code);
    } catch {
      reject('TERMINAL_SOURCE_CONFLICT');
    } finally {
      preparing = false;
    }
  }

  return { planPort, readState: () => state, receive, reject };
}
