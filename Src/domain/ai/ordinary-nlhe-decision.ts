import { cardKey, type Card, type CardFace } from '../cards/Card';
import { createStandardCards } from '../cards/CardFactory';
import { readRandomIndex, type RandomSource } from '../cards/RandomSource';
import { calculateSettlement, type PotStructureInput, type PotStructurePlayerInput } from '../settlement/SettlementCalculator';

type HoleCards<T extends CardFace> = readonly [T, T];

export interface SimulatedTerminal extends PotStructureInput {
  readonly board: readonly CardFace[];
  readonly players: readonly (PotStructurePlayerInput & { readonly holeCards?: HoleCards<CardFace> })[];
}

export function evaluateWorldNetReturn(
  terminal: SimulatedTerminal,
  actorId: string,
  contributionAtDecision_u: number,
) {
  const actor = terminal.players.find(({ playerId }) => playerId === actorId);
  if (!actor || !Number.isSafeInteger(contributionAtDecision_u) || contributionAtDecision_u < 0 ||
      contributionAtDecision_u > actor.handContribution_u) {
    throw new RangeError('The decision contribution must belong to the actor and precede settlement.');
  }
  const board = terminal.board.map(standardCard);
  if (![0, 3, 4, 5].includes(board.length)) throw new RangeError('Invalid terminal board length.');
  const used = [...board];
  const players = terminal.players.map(({ playerId, handContribution_u, status, holeCards }) => {
    const contribution = { playerId, handContribution_u, status };
    if (!holeCards) return contribution;
    if (holeCards.length !== 2) throw new RangeError('Each simulated hand must have two hole cards.');
    const pair = holeCards.map(standardCard);
    used.push(...pair);
    // D01 needs hand ranks only for contested layers. An incomplete board cannot be compared.
    return { ...contribution, hand: board.length === 5 ? [...board, ...pair] : undefined };
  });
  if (new Set(used).size !== used.length) throw new RangeError('Terminal cards overlap.');
  const settled = calculateSettlement({ players, positionSnapshot: terminal.positionSnapshot });
  const { payout_u, refund_u } = settled.playerTotals.find(({ playerId }) => playerId === actorId)!;
  const newContribution_u = actor.handContribution_u - contributionAtDecision_u;
  return Object.freeze({ payout_u, refund_u, newContribution_u, netReturn_u: payout_u + refund_u - newContribution_u });
}

type OpponentProposal = (random: RandomSource) => HoleCards<CardFace>;
export interface JointWorld {
  readonly opponentHands: readonly HoleCards<Card>[];
  readonly board: readonly Card[];
}

// Only simulated worlds need this catalog. The prior-only Worker imports the EV guard and Softmax.
let catalog: { cards: readonly Card[]; byFace: ReadonlyMap<string, Card> } | undefined;
function simulationDeck() {
  if (!catalog) {
    const cards = createStandardCards();
    catalog = { cards, byFace: new Map(cards.map((card) => [card.id, card])) };
  }
  return catalog;
}

function standardCard(face: CardFace): Card {
  const card = simulationDeck().byFace.get(cardKey(face));
  if (!card) throw new RangeError('A simulated card must belong to the standard deck.');
  return card;
}

/** Each proposal draws from its own range, without learning preceding proposals' cards. */
export function sampleJointWorld(
  ownHoleCards: HoleCards<CardFace>,
  communityCards: readonly CardFace[],
  proposals: readonly OpponentProposal[],
  random: RandomSource,
  attemptLimit: number,
): JointWorld | null {
  if (ownHoleCards.length !== 2 || ![0, 3, 4, 5].includes(communityCards.length) ||
      proposals.length < 1 || proposals.length > 8 || !Number.isSafeInteger(attemptLimit) || attemptLimit < 0) {
    throw new RangeError('Invalid known cards, opponent count or joint proposal budget.');
  }
  const knownBoard = communityCards.map(standardCard);
  const known = new Set([...ownHoleCards.map(standardCard), ...knownBoard]);
  if (known.size !== ownHoleCards.length + knownBoard.length) throw new RangeError('Known cards overlap.');

  for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
    const hands = proposals.map((propose): HoleCards<Card> => {
      const pair = propose(random);
      if (pair.length !== 2) throw new RangeError('Opponent range must propose two cards.');
      return Object.freeze([standardCard(pair[0]), standardCard(pair[1])]);
    });
    const used = new Set([...known, ...hands.flat()]);
    if (used.size !== known.size + 2 * hands.length) continue;

    const remaining = simulationDeck().cards.filter((card) => !used.has(card));
    const board = [...knownBoard];
    while (board.length < 5) {
      const index = readRandomIndex(random, remaining.length);
      board.push(remaining[index]);
      remaining[index] = remaining[remaining.length - 1];
      remaining.pop();
    }
    return Object.freeze({ opponentHands: Object.freeze(hands), board: Object.freeze(board) });
  }
  return null;
}

export interface RawEv<Action> {
  readonly action: Action;
  readonly rawEv_u: number;
}

/** Monte Carlo mean for accepted worlds. A zero-sample ability requires a separate model. */
export function meanWorldReturns<Action, World>(
  actions: readonly Action[],
  worlds: Iterable<World>,
  netReturn: (action: Action, world: World) => number,
): readonly RawEv<Action>[] {
  if (!actions.length) throw new RangeError('An EV estimate requires candidates.');
  const means = actions.map(() => 0);
  let count = 0;
  for (const world of worlds) {
    count += 1;
    actions.forEach((action, index) => {
      const value = netReturn(action, world);
      if (!Number.isSafeInteger(value)) throw new RangeError('A settled world return must be an integer amount in u.');
      means[index] += (value - means[index]) / count;
    });
  }
  if (count === 0) throw new RangeError('An empty sample has no mean return.');
  return Object.freeze(actions.map((action, i) => Object.freeze({ action, rawEv_u: means[i] })));
}

interface EvGuardParameters {
  readonly publicScale_u: number;
  readonly bigBlind_u: number;
  readonly delta: number;
  readonly rho_bb: number;
}

interface GuardedEv<Action> extends RawEv<Action> {
  readonly loss_u: number;
  readonly normalizedEv: number;
}

export function guardRawEvCandidates<Action>(
  candidates: readonly RawEv<Action>[],
  { publicScale_u, bigBlind_u, delta, rho_bb }: EvGuardParameters,
) {
  if (!candidates.length || !Number.isFinite(publicScale_u) || publicScale_u <= 0 ||
      !Number.isSafeInteger(bigBlind_u) || bigBlind_u <= 0 ||
      !Number.isFinite(delta) || delta < 0 || !Number.isFinite(rho_bb) || rho_bb < 0 ||
      candidates.some(({ rawEv_u }) => !Number.isFinite(rawEv_u) || Math.abs(rawEv_u) > Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Invalid raw EV candidates, public scale or guard parameters.');
  }
  const values = candidates.map(({ rawEv_u }) => rawEv_u);
  const bestEv_u = Math.max(...values);
  const normalization_u = Math.max(publicScale_u, bestEv_u - Math.min(...values));
  const lossCap_u = Math.min(delta * publicScale_u, rho_bb * bigBlind_u);
  if (!Number.isFinite(lossCap_u)) throw new RangeError('The loss cap must be finite.');

  const retained: GuardedEv<Action>[] = [];
  for (const { action, rawEv_u } of candidates) {
    const loss_u = Math.max(0, bestEv_u - rawEv_u);
    if (loss_u <= lossCap_u) {
      retained.push(Object.freeze({ action, rawEv_u, loss_u, normalizedEv: (rawEv_u - bestEv_u) / normalization_u }));
    }
  }
  return Object.freeze({ bestEv_u, normalization_u, lossCap_u, retained: Object.freeze(retained) });
}

/** Preferences come from the actor's profile and apply only after the raw-EV guard. */
export function sampleGuardedAction<Action>(
  guarded: ReturnType<typeof guardRawEvCandidates<Action>>,
  preference: (candidate: GuardedEv<Action>) => number,
  temperature: number,
  random: RandomSource,
): Action {
  if (!guarded.retained.length || !Number.isFinite(temperature) || temperature <= 0) {
    throw new RangeError('Softmax needs guarded actions and a positive finite temperature.');
  }
  const scores = guarded.retained.map((candidate) => candidate.normalizedEv + preference(candidate));
  if (scores.some((score) => !Number.isFinite(score))) throw new RangeError('Invalid score.');
  const maximum = Math.max(...scores);
  const weights = scores.map((score) => Math.exp((score - maximum) / temperature));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const denominator = 2 ** 32;
  const quantile = readRandomIndex(random, denominator) / denominator;
  let cumulative = 0;
  for (let index = 0; index < weights.length; index += 1) {
    cumulative += weights[index];
    if (quantile * total < cumulative) return guarded.retained[index].action;
  }
  throw new RangeError('Softmax failed to select a guarded action.');
}
