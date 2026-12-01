import type { RandomSource } from '../domain/cards';
import { createFundingCommitBridge } from '../domain/funding/FundingCommitBridge';
import type { HandFundingIdentity } from '../domain/funding/FundingTypes';
import type { EventCursor } from '../domain/hand';
import { createPositionSnapshot, type PositionSnapshot } from '../domain/positions';
import { isPhysicalSeatId, type PhysicalSeatId, type SeatMap } from '../domain/seat-map';

type Refusal = { readonly ok: false; readonly code: string };
type OpenResult = Refusal | { readonly ok: true; readonly identity: HandFundingIdentity };
type OpeningIntent = { readonly seatIds?: readonly PhysicalSeatId[] };

interface OpeningProfile {
  readonly ruleRevision: string;
  readonly smallBlind_u: number;
  readonly bigBlind_u: number;
}

interface Coordinator {
  readonly lifecycle: { requestHandPermit(): number | undefined; revokeHand(): void };
  getStatus(): { readonly cursor: EventCursor; readonly version: Pick<HandFundingIdentity, 'sessionKey' | 'handId'> };
  requestDecision(playerId: string): void;
  advance(after?: EventCursor): unknown;
}

interface CoordinatorInput {
  readonly challengeId: string;
  readonly openingKey: string;
  readonly seatMap: SeatMap;
  readonly funding: object;
  readonly endpoints: readonly {
    readonly seatId: PhysicalSeatId; readonly playerId: string; readonly endpoint: object; readonly kind: 'human' | 'ai';
  }[];
}

interface Host<Input, Runtime> {
  createCoordinator(input: Input): Runtime;
}

interface Facade {
  requestOpenHand(intent?: OpeningIntent): OpenResult;
  readStatus(): { readonly identity: HandFundingIdentity; readonly phase: string } | undefined;
}

function reject(code: string): Refusal {
  return Object.freeze({ ok: false, code });
}

function invalidAdapterAccess() {
  return Object.freeze({ ok: false as const, code: 'INVALID_FUNDING_STATE' as const });
}

function sameHand(left: HandFundingIdentity | undefined, right: HandFundingIdentity): boolean {
  return !!left && left.challengeId === right.challengeId && left.sessionKey === right.sessionKey &&
    left.handId === right.handId;
}

// The trusted entry supplies the real host and C factory. Only the facade is passed to the application.
export function createChallengeFunding<Input extends CoordinatorInput, Runtime extends Coordinator, Public extends Facade>(
  options: {
    readonly host: Host<Input, Runtime>;
    readonly createLifecycle: (host: Host<Input, Runtime>) => {
      registerChallenge(config: {
        readonly challengeId: string;
        readonly funding: {
          readonly readCommittedBlinds: typeof invalidAdapterAccess;
          readonly prepareActionCheck: typeof invalidAdapterAccess;
          readonly verifyActionCheck: typeof invalidAdapterAccess;
        };
        readonly randomSource: RandomSource;
        prepareOpening(intent: OpeningIntent, profile: OpeningProfile): {
          readonly openingKey: string; readonly seatMap: SeatMap; readonly endpoints: Input['endpoints']; readonly grant: object;
        };
        canContinue(): false;
        readonly settlement: {
          bind(identity: HandFundingIdentity, planPort: object, notify: () => void): { read(): { readonly status: 'PENDING' } };
          verifyFunding(): false;
          verifyPublication(): false;
        };
      }): Refusal | { readonly ok: true; readonly facade: Public };
    };
    readonly configurationId: string;
    readonly configurationVersion: string;
    readonly ruleRevision: string;
    readonly randomSource: RandomSource;
    readonly challengeId: string;
    readonly seatMap: SeatMap;
    readonly position: PositionSnapshot;
    readonly endpoints: Input['endpoints'];
    readonly startingStacks: Readonly<Record<string, number>>;
    readonly openingKey: string;
    readonly handId: string;
    readonly onBind?: (identity: HandFundingIdentity) => void;
  },
) {
  const { host, createLifecycle, challengeId, configurationId, configurationVersion, ruleRevision, randomSource,
    seatMap, endpoints, startingStacks, openingKey, handId, onBind } = options;
  const position = createPositionSnapshot(seatMap, options.position.buttonPlayerId);
  const fundsAdapter = Object.freeze({
    readCommittedBlinds: invalidAdapterAccess,
    prepareActionCheck: invalidAdapterAccess,
    verifyActionCheck: invalidAdapterAccess,
  });
  if (endpoints.length !== seatMap.assignments.length || new Set(endpoints.map(({ endpoint }) => endpoint)).size !== endpoints.length ||
      seatMap.assignments.some(({ playerId, physicalSeatId, kind }) => !endpoints.some((endpoint) =>
        endpoint.playerId === playerId && endpoint.seatId === physicalSeatId && endpoint.kind === kind))) {
    throw new Error('Funding endpoints must match the fixed seats.');
  }
  const funding = createFundingCommitBridge(challengeId, fundsAdapter, {
    configurationId, configurationVersion, ruleRevision, seatMap, position, openingKey, handId,
    players: seatMap.assignments.map(({ playerId, physicalSeatId, kind }) => ({
      playerId, physicalSeatId, playerKind: kind, initial_u: startingStacks[playerId],
    })),
  });
  const seats = seatMap.assignments.map(({ physicalSeatId }) => physicalSeatId);
  const decisions: { readonly playerId: string; readonly cursor: EventCursor }[] = [];
  let runtime: Runtime | undefined;
  let binding: { readonly identity: HandFundingIdentity; readonly epoch: number } | undefined;
  let admitted = false;
  let blocked = false;
  let opening = false;
  let original: OpenResult | undefined;
  let originalIntent: string | undefined;

  const lifecycle = createLifecycle({
    createCoordinator(input) {
      if (blocked || input.funding !== fundsAdapter || input.challengeId !== challengeId ||
          input.openingKey !== openingKey || input.seatMap !== seatMap) throw new Error('Invalid funding runtime.');
      const coordinator = host.createCoordinator(input);
      runtime = coordinator;
      return Object.freeze({
        ...coordinator,
        requestDecision(playerId: string) {
          if (blocked) return;
          if (admitted) coordinator.requestDecision(playerId);
          else decisions.push({ playerId, cursor: coordinator.getStatus().cursor });
        },
        advance(after?: EventCursor) {
          return !blocked && (admitted || binding) ? coordinator.advance(after) : undefined;
        },
      });
    },
  });
  const registration = lifecycle.registerChallenge({
    challengeId, randomSource, funding: fundsAdapter,
    prepareOpening(intent, profile) {
      if (!opening || blocked || profile.ruleRevision !== ruleRevision ||
          (intent.seatIds && (intent.seatIds.length !== seats.length || intent.seatIds.some((seat) => !seats.includes(seat))))) {
        throw new Error('Invalid funding opening.');
      }
      return { openingKey, seatMap, endpoints, grant: funding.prepareGrant(profile.smallBlind_u, profile.bigBlind_u) };
    },
    canContinue: () => false,
    settlement: Object.freeze({
      bind(identity: HandFundingIdentity) {
        const evidence = funding.readOpeningEvidence();
        const epoch = runtime?.lifecycle.requestHandPermit();
        if (!opening || blocked || binding || !evidence || !sameHand(evidence.fundingReceipt.escrow, identity) ||
            evidence.ownerReceipt.version.sessionKey !== identity.sessionKey ||
            evidence.ownerReceipt.version.handId !== identity.handId || epoch === undefined) {
          throw new Error('Invalid opening receipt binding.');
        }
        onBind?.(identity);
        const port = Object.freeze({ read: () => Object.freeze({ status: 'PENDING' as const }) });
        binding = Object.freeze({ identity, epoch });
        return port;
      },
      verifyFunding: () => false as const,
      verifyPublication: () => false as const,
    }),
  });
  if (!registration.ok) {
    funding.lock();
    throw new Error(registration.code);
  }
  const c = registration.facade;

  function lockOpening(): Refusal {
    blocked = true;
    funding.lock();
    runtime?.lifecycle.revokeHand();
    decisions.length = 0;
    return reject('FUNDING_ADMISSION_FAILED');
  }

  function requestOpenHand(intent?: OpeningIntent): OpenResult {
    if (blocked) return reject('FUNDING_ADMISSION_FAILED');
    if (opening) return reject('OPENING_IN_PROGRESS');
    opening = true;
    try {
      if (intent !== undefined && (!intent || typeof intent !== 'object' ||
          Reflect.ownKeys(intent).some((key) => key !== 'seatIds'))) return reject('RULE_PROFILE_MISMATCH');
      const selected = intent?.seatIds;
      if (selected !== undefined && (!Array.isArray(selected) || selected.length !== seats.length ||
          new Set(selected).size !== seats.length || !selected.every(isPhysicalSeatId) ||
          selected.some((seat) => !seats.includes(seat)))) return reject('RULE_PROFILE_MISMATCH');
      const canonical = JSON.stringify(selected === undefined ? null : [...selected].sort());
      if (original) return originalIntent === canonical ? original : reject('IDEMPOTENCY_CONFLICT');
      const result = c.requestOpenHand(selected === undefined ? undefined : { seatIds: Object.freeze([...selected]) });
      const receipt = funding.readOpeningReceipt();
      if (!receipt) return result.ok ? lockOpening() : result;
      const status = c.readStatus();
      const active = runtime?.getStatus();
      if (!result.ok || !runtime || !binding || !sameHand(receipt.escrow, result.identity) ||
          !sameHand(binding.identity, result.identity) || !sameHand(status?.identity, result.identity) ||
          status?.phase === 'REJECTED' || active?.version.sessionKey !== result.identity.sessionKey ||
          active.version.handId !== result.identity.handId || runtime.lifecycle.requestHandPermit() !== binding.epoch ||
          !funding.admit(result.identity.sessionKey)) return lockOpening();
      admitted = true;
      original = result;
      originalIntent = canonical;
    } catch {
      return funding.readOpeningReceipt() ? lockOpening() : reject('OPENING_FAILED');
    } finally {
      opening = false;
    }

    // C may reserve dispatch before returning. Deliver only intents that still match its current cursor.
    for (const { playerId, cursor } of decisions.splice(0)) {
      try {
        const current = runtime?.getStatus().cursor;
        if (runtime && current?.sessionKey === cursor.sessionKey && current.seq === cursor.seq &&
            runtime.lifecycle.requestHandPermit() === binding?.epoch) runtime.requestDecision(playerId);
      } catch {
        // A notification failure cannot change the completed opening.
      }
    }
    return original;
  }

  // The trusted caller retains read-only audit functions outside the public facade.
  const facade = Object.freeze({
    ...c, requestOpenHand,
    requestContinue: () => reject(blocked ? 'FUNDING_ADMISSION_FAILED' : 'CONTINUATION_NOT_ALLOWED'),
  });
  return Object.freeze({
    facade, readFunding: funding.readFunding, readOpeningReceipt: funding.readOpeningReceipt,
    readOpeningEvidence: funding.readOpeningEvidence, readOwnerRevision: funding.readOwnerRevision,
    readCoordinatorRevision: funding.readCoordinatorRevision,
  });
}
