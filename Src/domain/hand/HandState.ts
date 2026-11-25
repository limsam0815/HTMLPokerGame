import { cardKey, Deck, type Card } from '../cards';
import { createPositionSnapshot, PositionSnapshot } from '../positions';
import { SeatMap, type PlayerId } from '../seat-map';
import {
  HandError,
  type HandCommand,
  type HoleCards,
  type PlayerHandView,
  type PublicHandView,
  type RevealedHoleCards,
  type RevealHoleCardsCommand,
  type StartHandInput,
} from './HandTypes';

interface HandSnapshot {
  readonly deck: Deck;
  readonly holeCards: ReadonlyMap<PlayerId, HoleCards>;
  readonly burnCards: readonly Card[];
  readonly view: PublicHandView;
}

const streetDeals = {
  flop: { previousStreet: 'preflop', boardCount: 0, burnCount: 0, drawCount: 3 },
  turn: { previousStreet: 'flop', boardCount: 3, burnCount: 1, drawCount: 1 },
  river: { previousStreet: 'turn', boardCount: 4, burnCount: 2, drawCount: 1 },
} as const;

const handConstructorKey = Symbol('HandState constructor');

function validatePositionSnapshot(seatMap: SeatMap, snapshot: PositionSnapshot): void {
  if (!(seatMap instanceof SeatMap) || !(snapshot instanceof PositionSnapshot) ||
      !seatMap.assignments.some(({ playerId }) => playerId === snapshot.buttonPlayerId)) {
    throw new HandError('POSITION_MISMATCH', 'A SeatMap and its opening position snapshot are required.');
  }

  const expected = createPositionSnapshot(seatMap, snapshot.buttonPlayerId);
  const matches = snapshot.seatMapVersion === expected.seatMapVersion &&
    snapshot.buttonSeatId === expected.buttonSeatId &&
    snapshot.participantCount === expected.participantCount &&
    snapshot.preflopFirstActor === expected.preflopFirstActor &&
    snapshot.postflopFirstActor === expected.postflopFirstActor &&
    snapshot.clockwisePlayerIds.length === expected.participantCount &&
    expected.clockwisePlayerIds.every((id, index) => id === snapshot.clockwisePlayerIds[index]) &&
    expected.assignments.every((assignment, index) => {
      const actual = snapshot.assignments[index];
      return actual !== undefined && actual.playerId === assignment.playerId && actual.physicalSeatId === assignment.physicalSeatId &&
        actual.displayLabel === assignment.displayLabel && actual.isButton === assignment.isButton &&
        actual.isSmallBlind === assignment.isSmallBlind && actual.isBigBlind === assignment.isBigBlind &&
        actual.positions.length === assignment.positions.length &&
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

function validateCardInventory(state: HandSnapshot): void {
  const cards = [
    ...state.deck.cards,
    ...Array.from(state.holeCards.values()).flat(),
    ...state.burnCards,
    ...state.view.communityCards,
  ];
  if (new Set(cards.map(cardKey)).size !== cards.length) {
    throw new HandError('DUPLICATE_CARD', 'The hand contains a duplicate card face.');
  }
  if (cards.length !== 52) {
    throw new HandError('INVALID_CARD_STATE', 'The hand must account for all 52 cards.');
  }
}

/** The owner stays with the hand coordinator, which supplies read-only views to consumers. */
export class HandState {
  #current: HandSnapshot;

  private constructor(buildKey: symbol, snapshot: HandSnapshot) {
    if (buildKey !== handConstructorKey) throw new TypeError('Use HandState.start() to open a hand.');
    this.#current = snapshot;
    Object.freeze(this);
  }

  /** Opens the dealt preflop state after the coordinator has committed the blinds. */
  public static start({ handId, seatMap, positionSnapshot, randomSource }: StartHandInput): HandState {
    if (typeof handId !== 'string' || handId.trim() === '') {
      throw new HandError('INVALID_HAND_ID', 'A non-empty hand ID is required.');
    }
    validatePositionSnapshot(seatMap, positionSnapshot);
    const participantIds = positionSnapshot.clockwisePlayerIds;
    const count = participantIds.length;
    const { drawn, deck } = drawCards(Deck.standard().shuffle(randomSource), 2 * count);
    const holeCards = new Map<PlayerId, HoleCards>();
    // D01 §2.2: each round starts left of BTN (SB at 3–9 seats, BB heads-up).
    const dealOrder = [...participantIds.slice(1), positionSnapshot.buttonPlayerId];
    dealOrder.forEach((id, index) => {
      holeCards.set(id, Object.freeze([drawn[index], drawn[index + count]]));
    });

    const snapshot = Object.freeze({
      deck,
      holeCards,
      burnCards: Object.freeze([]),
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
    validateCardInventory(snapshot);
    return new HandState(handConstructorKey, snapshot);
  }

  public get handId(): string { return this.#current.view.handId; }
  public get revision(): number { return this.#current.view.revision; }
  public get street(): PublicHandView['street'] { return this.#current.view.street; }
  public get positionSnapshot(): PositionSnapshot { return this.#current.view.positionSnapshot; }
  public get participantIds(): readonly PlayerId[] { return this.#current.view.participantIds; }
  public get remainingCardCount(): number { return this.#current.deck.remainingCount; }

  public publicView(): PublicHandView {
    return this.#current.view;
  }

  /** The coordinator selects the authenticated viewer before handing off the projection. */
  public playerViewFor(viewerId: PlayerId): PlayerHandView {
    return Object.freeze({ ...this.#current.view, viewerId, ownHoleCards: this.#holeCardsFor(viewerId) });
  }

  public dealFlop(command: HandCommand): PublicHandView { return this.#dealStreet(command, 'flop'); }
  public dealTurn(command: HandCommand): PublicHandView { return this.#dealStreet(command, 'turn'); }
  public dealRiver(command: HandCommand): PublicHandView { return this.#dealStreet(command, 'river'); }

  #dealStreet(command: HandCommand, target: keyof typeof streetDeals): PublicHandView {
    this.#validateCommand(command);
    const current = this.#current;
    const step = streetDeals[target];
    if (current.view.street !== step.previousStreet) {
      throw new HandError('INVALID_STREET', `Cannot deal ${target} from ${current.view.street}.`);
    }
    if (current.view.communityCards.length !== step.boardCount || current.burnCards.length !== step.burnCount) {
      throw new HandError('INVALID_BOARD', 'The current board and burn counts do not match the street.');
    }

    const { deck, drawn: [burn, ...communityCards] } = drawCards(current.deck, 1 + step.drawCount);
    const next = Object.freeze({
      ...current,
      deck,
      burnCards: Object.freeze([...current.burnCards, burn]),
      view: Object.freeze({
        ...current.view,
        revision: current.view.revision + 1,
        street: target,
        communityCards: Object.freeze([...current.view.communityCards, ...communityCards]),
      }),
    });
    validateCardInventory(next);
    this.#current = next;
    return next.view;
  }

  public revealHoleCards(command: RevealHoleCardsCommand): readonly RevealedHoleCards[] {
    this.#validateCommand(command);
    const { playerIds, eligiblePlayerIds, bettingState } = command;
    if (bettingState?.handId !== this.handId || bettingState.positionSnapshot !== this.positionSnapshot ||
        bettingState.street !== this.street || bettingState.roundStatus !== 'complete') {
      throw new HandError('INVALID_REVEAL', 'A completed betting state for this hand, street and position snapshot is required.');
    }
    if (bettingState.endReason !== 'no-further-betting-possible' &&
        !(this.street === 'river' && bettingState.endReason === 'actions-complete')) {
      throw new HandError('INVALID_REVEAL', 'Revealing requires a betting result for runout or river showdown.');
    }

    const players = bettingState.players;
    if (!Array.isArray(players) || players.length !== this.participantIds.length) {
      throw new HandError('INVALID_REVEAL', 'Betting statuses must account for every hand participant once.');
    }
    const statuses = new Map(players.filter(Boolean).map((player) => [player.playerId, player.status]));
    if (this.participantIds.some((id) => {
      const status = statuses.get(id);
      return status !== 'active' && status !== 'all-in' && status !== 'folded';
    })) {
      throw new HandError('INVALID_REVEAL', 'Betting statuses must account for every hand participant once.');
    }
    this.#validatePlayerList(eligiblePlayerIds);
    this.#validatePlayerList(playerIds);
    const eligible = new Set(eligiblePlayerIds);
    if (this.participantIds.filter((id) => statuses.get(id) !== 'folded').length < 2 ||
        eligiblePlayerIds.some((id) => statuses.get(id) === 'folded') ||
        playerIds.some((id) => !eligible.has(id))) {
      throw new HandError('INVALID_REVEAL', 'Only authorized participants in a contested hand may reveal hole cards.');
    }

    const current = this.#current;
    const revealed = new Set(current.view.revealedPlayerIds);
    if (playerIds.some((id) => revealed.has(id))) {
      throw new HandError('ALREADY_REVEALED', 'The reveal request includes a player whose cards are already public.');
    }
    const newReveals = playerIds.map((id) => Object.freeze({ playerId: id, cards: this.#holeCardsFor(id) }));
    const view = Object.freeze({
      ...current.view,
      revision: current.view.revision + 1,
      revealedPlayerIds: Object.freeze([...current.view.revealedPlayerIds, ...playerIds]),
      revealedHoleCards: Object.freeze([...current.view.revealedHoleCards, ...newReveals]),
    });
    this.#current = Object.freeze({ ...current, view });
    return view.revealedHoleCards;
  }

  #validateCommand(command: HandCommand): void {
    if (command?.handId !== this.handId) {
      throw new HandError('HAND_MISMATCH', 'The command does not target the current hand.');
    }
    if (command.expectedRevision !== this.revision) {
      throw new HandError('STALE_STATE', 'The hand revision has changed.');
    }
  }

  #validatePlayerList(playerIds: readonly PlayerId[]): void {
    if (!Array.isArray(playerIds) || playerIds.length === 0 || new Set(playerIds).size !== playerIds.length) {
      throw new HandError('INVALID_REVEAL', 'Reveal and eligibility lists must contain distinct players.');
    }
    for (const id of playerIds) this.#holeCardsFor(id);
  }

  #holeCardsFor(playerId: PlayerId): HoleCards {
    const cards = this.#current.holeCards.get(playerId);
    if (!cards) throw new HandError('UNKNOWN_PLAYER', 'The player is outside the current hand.');
    return cards;
  }
}
