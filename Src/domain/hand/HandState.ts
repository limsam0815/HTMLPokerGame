import { Card, Deck, cardKey, isValidRank, isValidSuit, type RandomSource } from '../cards';
import { createPositionSnapshot, PositionSnapshot } from '../positions';
import { SeatMap, type PlayerId } from '../seat-map';
import type { HandEventPayload, HoleCards, PlayerHandView, PublicHandView, RevealedHoleCards } from './HandTypes';

export interface HandState {
  readonly deck: Deck;
  readonly holeCards: readonly RevealedHoleCards[];
  readonly burnedCards: readonly Card[];
  readonly dealOrder: readonly PlayerId[];
  readonly view: PublicHandView;
}

interface OpeningHandInput {
  readonly handId: string;
  readonly seatMap: SeatMap;
  readonly positionSnapshot: PositionSnapshot;
  readonly randomSource: RandomSource;
}

export type HandErrorCode =
  | 'INVALID_HAND_ID'
  | 'POSITION_MISMATCH'
  | 'INVALID_STREET'
  | 'INVALID_BOARD'
  | 'INSUFFICIENT_CARDS'
  | 'DUPLICATE_CARD'
  | 'INVALID_CARD_STATE'
  | 'UNKNOWN_PLAYER'
  | 'INVALID_ELIGIBILITY';

export class HandError extends Error {
  public constructor(public readonly code: HandErrorCode, message: string) {
    super(message);
    this.name = 'HandError';
  }
}

const streetDeals = {
  flop: { previousStreet: 'preflop', drawCount: 3 },
  turn: { previousStreet: 'flop', drawCount: 1 },
  river: { previousStreet: 'turn', drawCount: 1 },
} as const;

const streetCounts = {
  preflop: { board: 0, burns: 0 },
  flop: { board: 3, burns: 1 },
  turn: { board: 4, burns: 2 },
  river: { board: 5, burns: 3 },
} as const;

export type DealStreet = keyof typeof streetDeals;

function hasFrozenShape(actual: object, expected: object): boolean {
  const expectedKeys = Reflect.ownKeys(expected);
  return Object.isFrozen(actual) && Reflect.ownKeys(actual).length === expectedKeys.length &&
    expectedKeys.every((key) => Object.hasOwn(actual, key));
}

function validatePositionSnapshot(seatMap: SeatMap, snapshot: PositionSnapshot): void {
  if (!(seatMap instanceof SeatMap) || !(snapshot instanceof PositionSnapshot) ||
      !seatMap.assignments.some(({ playerId }) => playerId === snapshot.buttonPlayerId)) {
    throw new HandError('POSITION_MISMATCH', 'A SeatMap and its opening position snapshot are required.');
  }

  const expected = createPositionSnapshot(seatMap, snapshot.buttonPlayerId);
  const matches = hasFrozenShape(snapshot, expected) &&
    snapshot.seatMapVersion === expected.seatMapVersion &&
    snapshot.buttonSeatId === expected.buttonSeatId &&
    snapshot.participantCount === expected.participantCount &&
    snapshot.preflopFirstActor === expected.preflopFirstActor &&
    snapshot.postflopFirstActor === expected.postflopFirstActor &&
    hasFrozenShape(snapshot.clockwisePlayerIds, expected.clockwisePlayerIds) &&
    expected.clockwisePlayerIds.every((id, index) => id === snapshot.clockwisePlayerIds[index]) &&
    hasFrozenShape(snapshot.assignments, expected.assignments) &&
    expected.assignments.every((assignment, index) => {
      const actual = snapshot.assignments[index];
      return actual !== undefined && hasFrozenShape(actual, assignment) &&
        actual.playerId === assignment.playerId && actual.physicalSeatId === assignment.physicalSeatId &&
        actual.displayLabel === assignment.displayLabel && actual.isButton === assignment.isButton &&
        actual.isSmallBlind === assignment.isSmallBlind && actual.isBigBlind === assignment.isBigBlind &&
        hasFrozenShape(actual.positions, assignment.positions) &&
        assignment.positions.every((position, offset) => position === actual.positions[offset]);
    });
  if (!matches) {
    throw new HandError('POSITION_MISMATCH', 'The frozen positions do not match the SeatMap participants and seats.');
  }
}

function drawCards(deck: Deck, count: number) {
  if (deck.remainingCount < count) {
    throw new HandError('INSUFFICIENT_CARDS', 'The hand deck cannot supply this deal.');
  }
  const result = deck.draw(count);
  if (result.drawn.length !== count || result.deck.remainingCount !== deck.remainingCount - count) {
    throw new HandError('INVALID_CARD_STATE', 'The deck returned an invalid draw.');
  }
  return result;
}

function validateBoard(state: HandState): void {
  const counts = streetCounts[state.view.street];
  if (state.view.communityCards.length !== counts.board || state.burnedCards.length !== counts.burns) {
    throw new HandError('INVALID_BOARD', 'The board and burn counts do not match the street.');
  }
}

function validateCardInventory(state: HandState): void {
  validateBoard(state);
  const { deck, holeCards, view, burnedCards } = state;
  if (holeCards.length !== view.participantIds.length ||
      holeCards.some(({ playerId, cards }, index) => playerId !== state.dealOrder[index] || cards.length !== 2) ||
      !(deck instanceof Deck) || !Object.isFrozen(deck) || !Object.isFrozen(deck.cards) ||
      deck.cards.length !== 52 - 2 * holeCards.length - burnedCards.length - view.communityCards.length) {
    throw new HandError('INVALID_CARD_STATE', 'The hand has an invalid card inventory.');
  }
  const cards = [...deck.cards, ...holeCards.flatMap(({ cards }) => cards), ...burnedCards, ...view.communityCards];
  if (cards.some((card) => !(card instanceof Card) || !Object.isFrozen(card) ||
      !isValidRank(card.rank) || !isValidSuit(card.suit) || card.id !== cardKey(card))) {
    throw new HandError('INVALID_CARD_STATE', 'The hand contains an invalid standard card face.');
  }
  if (new Set(cards.map(cardKey)).size !== cards.length) {
    throw new HandError('DUPLICATE_CARD', 'The hand contains a duplicate card face.');
  }

  const reveals = view.revealedHoleCards;
  if (view.revealedPlayerIds.length !== reveals.length || reveals.some((entry, index) =>
    entry.playerId !== view.revealedPlayerIds[index] || !holeCards.includes(entry)) ||
    new Set(view.revealedPlayerIds).size !== reveals.length) {
    throw new HandError('INVALID_ELIGIBILITY', 'The public reveal does not match the hand inventory.');
  }
}

export function prepareOpeningHand({ handId, seatMap, positionSnapshot, randomSource }: OpeningHandInput): HandState {
  if (typeof handId !== 'string' || handId.trim() === '') {
    throw new HandError('INVALID_HAND_ID', 'A non-empty hand ID is required.');
  }
  validatePositionSnapshot(seatMap, positionSnapshot);
  const participantIds = positionSnapshot.clockwisePlayerIds;
  const count = participantIds.length;
  const { drawn, deck } = drawCards(Deck.standard().shuffle(randomSource), 2 * count);
  // Each round starts left of the button, which is the big blind heads-up.
  const dealOrder = Object.freeze([...participantIds.slice(1), positionSnapshot.buttonPlayerId]);
  const holeCards = Object.freeze(dealOrder.map((playerId, index) => Object.freeze({
    playerId,
    cards: Object.freeze([drawn[index], drawn[index + count]] satisfies HoleCards),
  })));
  const hand = Object.freeze({
    deck,
    holeCards,
    dealOrder,
    burnedCards: Object.freeze([]),
    view: Object.freeze({
      handId,
      revision: 0,
      street: 'preflop',
      positionSnapshot,
      participantIds,
      communityCards: Object.freeze([]),
      revealedPlayerIds: Object.freeze([]),
      revealedHoleCards: Object.freeze([]),
    } satisfies PublicHandView),
  });
  validateCardInventory(hand);
  return hand;
}

export function readPlayerHand(hand: HandState, playerId: PlayerId): PlayerHandView {
  const entry = hand.holeCards.find((candidate) => candidate.playerId === playerId);
  if (!entry) throw new HandError('UNKNOWN_PLAYER', 'The player is outside the current hand.');
  return Object.freeze({ ...hand.view, viewerId: playerId, ownHoleCards: entry.cards });
}

export function prepareStreetDeal(base: HandState, target: DealStreet): {
  readonly hand: HandState;
  readonly event: Extract<HandEventPayload, { type: 'StreetDealt' }>;
} {
  const step = streetDeals[target];
  if (!step || base.view.street !== step.previousStreet) {
    throw new HandError('INVALID_STREET', 'The target is not the next street.');
  }
  validateBoard(base);
  const { deck, drawn: [burn, ...communityCards] } = drawCards(base.deck, 1 + step.drawCount);
  const hand = Object.freeze({
    ...base,
    deck,
    burnedCards: Object.freeze([...base.burnedCards, burn]),
    view: Object.freeze({
      ...base.view,
      street: target,
      communityCards: Object.freeze([...base.view.communityCards, ...communityCards]),
    }),
  });
  validateCardInventory(hand);
  const event = Object.freeze({ type: 'StreetDealt' as const, street: target, cards: Object.freeze(communityCards) });
  return Object.freeze({ hand, event });
}

export function prepareHoleReveal(base: HandState, eligible: readonly PlayerId[]): {
  readonly hand: HandState;
  readonly event: Extract<HandEventPayload, { type: 'HoleCardsRevealed' }>;
} {
  if (base.view.revealedPlayerIds.length || eligible.length < 2 || new Set(eligible).size !== eligible.length) {
    throw new HandError('INVALID_ELIGIBILITY', 'A contested hand must reveal its eligible players exactly once.');
  }
  const reveals = Object.freeze(eligible.map((playerId) => {
    const entry = base.holeCards.find((candidate) => candidate.playerId === playerId);
    if (!entry || entry.cards.length !== 2) {
      throw new HandError('INVALID_ELIGIBILITY', 'A reveal cannot include a player without two hole cards.');
    }
    return entry;
  }));
  const event = Object.freeze({ type: 'HoleCardsRevealed' as const, reveals });
  const hand = Object.freeze({
    ...base,
    view: Object.freeze({
      ...base.view,
      revealedPlayerIds: Object.freeze(reveals.map(({ playerId }) => playerId)),
      revealedHoleCards: reveals,
    }),
  });
  return Object.freeze({ hand, event });
}

export function finalizeHandCandidate(base: HandState, hand: HandState): HandState {
  if (hand === base || hand.view.handId !== base.view.handId || hand.view.revision !== base.view.revision ||
      hand.view.positionSnapshot !== base.view.positionSnapshot || hand.view.participantIds !== base.view.participantIds ||
      hand.holeCards !== base.holeCards || hand.dealOrder !== base.dealOrder ||
      !base.view.communityCards.every((card, index) => card === hand.view.communityCards[index]) ||
      !base.burnedCards.every((card, index) => card === hand.burnedCards[index])) {
    throw new HandError('INVALID_CARD_STATE', 'The candidate must preserve the previously dealt cards and hand identity.');
  }
  validateCardInventory(hand);
  return Object.freeze({ ...hand, view: Object.freeze({ ...hand.view, revision: base.view.revision + 1 }) });
}
