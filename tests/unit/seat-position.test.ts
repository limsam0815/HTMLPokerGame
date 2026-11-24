import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEAT_MAP_DEFINITION,
  D03_AI_SEAT_ORDER,
  D03_CLOCKWISE_ORDER,
  SeatMap,
  type PhysicalSeatId,
  type P08SeatMapConfig,
  type SeatMapPlayer,
} from '../../Src/domain/seat-map';
import {
  actionOrder,
  createPositionSnapshot,
  nextButtonPlayer,
  potEligiblePlayerIds,
  postflopPositionsInActionOrder,
  preflopPositionsInActionOrder,
  selectInitialButton,
  type PlayerActionState,
} from '../../Src/domain/positions';

function players(count: number): SeatMapPlayer[] {
  return [
    { playerId: 'human', kind: 'human' },
    ...Array.from({ length: count - 1 }, (_, index) => ({
      playerId: `ai-${index + 1}`,
      kind: 'ai' as const,
      rosterSlot: index + 1,
    })),
  ];
}

function makeSeatMap(count: number): SeatMap {
  return SeatMap.create(players(count));
}

function p08Config(overrides: Partial<P08SeatMapConfig> = {}): P08SeatMapConfig {
  return {
    seat_map_version: 'D03-B-V1.0',
    player_count: 2,
    ai_count: 1,
    seat_order: ['P4'],
    roster: [{ ai_id: 'D00_N1_AI01', slot: 1, seat_binding: 'P4' }],
    ...overrides,
  };
}

function allActive(snapshot: ReturnType<typeof createPositionSnapshot>): PlayerActionState[] {
  return snapshot.assignments.map((assignment) => ({ playerId: assignment.playerId, status: 'active' as const }));
}

describe('D03 SeatMap', () => {
  it('keeps the nine physical seats and approved clockwise ring', () => {
    expect(DEFAULT_SEAT_MAP_DEFINITION.physicalSeats).toEqual(D03_CLOCKWISE_ORDER);
    expect(D03_CLOCKWISE_ORDER).toEqual(['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8']);
    expect(D03_AI_SEAT_ORDER).toEqual(['P4', 'P5', 'P2', 'P7', 'P3', 'P6', 'P1', 'P8']);
    expect(makeSeatMap(2).clockwiseSeat('P8')).toBe('P0');
  });

  it.each([
    [2, ['P0', 'P4']],
    [3, ['P0', 'P4', 'P5']],
    [4, ['P0', 'P4', 'P5', 'P2']],
    [5, ['P0', 'P4', 'P5', 'P2', 'P7']],
    [6, ['P0', 'P4', 'P5', 'P2', 'P7', 'P3']],
    [7, ['P0', 'P4', 'P5', 'P2', 'P7', 'P3', 'P6']],
    [8, ['P0', 'P4', 'P5', 'P2', 'P7', 'P3', 'P6', 'P1']],
    [9, ['P0', 'P4', 'P5', 'P2', 'P7', 'P3', 'P6', 'P1', 'P8']],
  ])('maps %i players to the D03 seats', (count, seats) => {
    const seatMap = makeSeatMap(count);
    expect(seatMap.assignments.map((assignment) => assignment.physicalSeatId)).toEqual(seats);
    expect(new Set(seatMap.assignments.map((assignment) => assignment.playerId)).size).toBe(count);
  });

  it('rejects duplicate players, invalid counts, wrong human seat, and invalid roster slots', () => {
    expect(() => SeatMap.create([{ playerId: 'human', kind: 'human' }])).toThrow(/between two and nine/);
    expect(() => SeatMap.create(players(10))).toThrow(/between two and nine/);
    expect(() => SeatMap.create([
      { playerId: 'human', kind: 'human' },
      { playerId: 'human', kind: 'ai' },
    ])).toThrow(/PlayerId/);
    expect(() => SeatMap.create([
      { playerId: 'human', kind: 'human', seatBinding: 'P1' },
      { playerId: 'ai-1', kind: 'ai', rosterSlot: 1 },
    ])).toThrow(/human seat/);
    expect(() => SeatMap.create([
      { playerId: 'human', kind: 'human' },
      { playerId: 'ai-1', kind: 'ai', rosterSlot: 2 },
    ])).toThrow(/contiguous/);
  });

  it('validates P08 roster seat bindings and rejects a binding mismatch', () => {
    const seatMap = SeatMap.fromP08Roster('human', [
      { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'P4' },
      { ai_id: 'D00_N2_AI02', slot: 2, seat_binding: 'P5' },
    ]);
    expect(seatMap.assignmentForPlayer('D00_N2_AI01').physicalSeatId).toBe('P4');
    const singleSeatConfig = SeatMap.fromP08Config('human', p08Config());
    expect(singleSeatConfig.playerCount).toBe(2);
    expect(() => SeatMap.fromP08Config('human', p08Config({ seat_order: 'P4' }))).toThrow(/seat_order must be an array/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'P5' },
    ])).toThrow(/wrong physical seat/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'DEALER' },
    ])).toThrow(/valid seat_binding/);
    const configSeatMap = SeatMap.fromP08Config('human', p08Config({
      player_count: 3,
      ai_count: 2,
      seat_order: ['P4', 'P5'],
      roster: [
        { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'P4' },
        { ai_id: 'D00_N2_AI02', slot: 2, seat_binding: 'P5' },
      ],
    }));
    expect(configSeatMap.assignments.map((assignment) => assignment.physicalSeatId)).toEqual(['P0', 'P4', 'P5']);
    expect(() => SeatMap.fromP08Config('human', p08Config({ seat_map_version: 'D03-V1.0' }))).toThrow(/seat_map_version/);
  });

  const invalidSeatOrderCases: ReadonlyArray<[string, Partial<P08SeatMapConfig>]> = [
    ['null', { seat_order: null }],
    ['undefined', { seat_order: undefined }],
    ['object', { seat_order: {} }],
    ['number', { seat_order: 4 }],
    ['invalid seat id', { seat_order: ['P9'] }],
    ['duplicate seats', { player_count: 3, ai_count: 2, seat_order: ['P4', 'P4'], roster: [
      { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'P4' },
      { ai_id: 'D00_N2_AI02', slot: 2, seat_binding: 'P5' },
    ] }],
    ['wrong order', { player_count: 3, ai_count: 2, seat_order: ['P5', 'P4'], roster: [
      { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'P4' },
      { ai_id: 'D00_N2_AI02', slot: 2, seat_binding: 'P5' },
    ] }],
    ['missing seat', { player_count: 3, ai_count: 2, seat_order: ['P4'] }],
    ['extra seat', { seat_order: ['P4', 'P5'] }],
  ];

  it.each(invalidSeatOrderCases)('rejects %s in seat_order', (_name, overrides) => {
    expect(() => SeatMap.fromP08Config('human', p08Config(overrides))).toThrow();
  });

  it('rejects invalid or conflicting P08 counts and roster fields', () => {
    expect(() => SeatMap.fromP08Config('human', p08Config({ player_count: 1 }))).toThrow(/player_count/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ player_count: 2.5 }))).toThrow(/player_count/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ player_count: undefined }))).toThrow(/player_count/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ ai_count: 2 }))).toThrow(/ai_count/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ ai_count: undefined }))).toThrow(/ai_count/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ seat_map_version: undefined }))).toThrow(/seat_map_version/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ roster: null }))).toThrow(/roster must be an array/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ roster: undefined }))).toThrow(/roster must be an array/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ roster: [] }))).toThrow(/roster length/);
    expect(() => SeatMap.fromP08Config('human', p08Config({ roster: [null] }))).toThrow(/roster entries must be objects/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: 1, slot: 1, seat_binding: 'P4' },
    ])).toThrow(/string ai_id/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: 'D00_N1_AI01', slot: 1, seat_binding: undefined },
    ])).toThrow(/valid seat_binding/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: 'D00_N1_AI01', slot: 1.5, seat_binding: 'P4' },
    ])).toThrow(/integer slot/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: ' ', slot: 1, seat_binding: 'P4' },
    ])).toThrow(/PlayerId/);
    expect(() => SeatMap.fromP08Roster('human', [
      { ai_id: 'D00_N1_AI01', slot: 1, seat_binding: 'P4' },
      { ai_id: 'D00_N1_AI01', slot: 2, seat_binding: 'P5' },
    ])).toThrow(/PlayerId/);
    // @ts-expect-error Runtime validation must reject a null config object.
    expect(() => SeatMap.fromP08Config('human', null)).toThrow(/config must be an object/);
    // @ts-expect-error Runtime validation must reject a missing config object.
    expect(() => SeatMap.fromP08Config('human', undefined)).toThrow(/config must be an object/);
  });

  it('skips empty seats while preserving physical clockwise order', () => {
    const seatMap = makeSeatMap(5);
    expect(seatMap.clockwiseAssignments('P0').map((assignment) => assignment.physicalSeatId)).toEqual([
      'P0',
      'P2',
      'P4',
      'P5',
      'P7',
    ]);
    expect(seatMap.nextOccupiedSeat('P5')).toBe('P7');
    expect(seatMap.nextOccupiedSeat('P7')).toBe('P0');
  });

  it('rejects unsupported versions and non-D03 seat orders', () => {
    expect(() => SeatMap.create(players(2), {
      ...DEFAULT_SEAT_MAP_DEFINITION,
      version: 'D03-V2.0',
    })).toThrow(/Unsupported SeatMapDefinition version/);
    expect(() => SeatMap.create(players(2), {
      ...DEFAULT_SEAT_MAP_DEFINITION,
      aiSeatOrder: ['P1', 'P5', 'P2', 'P7', 'P3', 'P6', 'P4', 'P8'] as PhysicalSeatId[],
    })).toThrow(/approved D03 fill sequence/);
    expect(() => SeatMap.fromP08Config('human', {
      seat_map_version: 'D03-B-V1.0',
      player_count: 3,
      ai_count: 2,
      seat_order: ['P4', 'P2'],
      roster: [
        { ai_id: 'D00_N2_AI01', slot: 1, seat_binding: 'P4' },
        { ai_id: 'D00_N2_AI02', slot: 2, seat_binding: 'P2' },
      ],
    })).toThrow(/approved D03 fill sequence/);
  });

  it('rejects duplicate physical seats and a reversed clockwise ring', () => {
    expect(() => SeatMap.create(players(2), {
      ...DEFAULT_SEAT_MAP_DEFINITION,
      physicalSeats: ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P7'],
    })).toThrow(/nine unique physical seats/);
    expect(() => SeatMap.create(players(2), {
      ...DEFAULT_SEAT_MAP_DEFINITION,
      clockwiseOrder: [...D03_CLOCKWISE_ORDER].reverse(),
    })).toThrow(/approved D03 physical seat order/);
  });
});

describe('D03 positions and D01 action order', () => {
  it.each([
    [2, ['BTN/SB', 'BB'], ['BTN/SB', 'BB'], 'human', 'ai-1'],
    [3, ['BTN', 'SB', 'BB'], ['BTN', 'SB', 'BB'], 'human', 'ai-1'],
    [4, ['BTN', 'SB', 'BB', 'CO'], ['CO', 'BTN', 'SB', 'BB'], 'ai-2', 'ai-3'],
    [5, ['BTN', 'SB', 'BB', 'UTG', 'CO'], ['UTG', 'CO', 'BTN', 'SB', 'BB'], 'ai-2', 'ai-3'],
    [6, ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'], ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 'ai-1', 'ai-3'],
    [7, ['BTN', 'SB', 'BB', 'UTG', 'LJ', 'HJ', 'CO'], ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 'ai-1', 'ai-3'],
    [8, ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'LJ', 'HJ', 'CO'], ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 'ai-5', 'ai-7'],
    [9, ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO'], ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'], 'ai-5', 'ai-7'],
  ])('assigns the approved %i-player position table', (count, labels, actionLabels, preflopFirst, postflopFirst) => {
    const snapshot = createPositionSnapshot(makeSeatMap(count), 'human');
    const playerIdsForLabels = (positionLabels: readonly string[]) => positionLabels.map((label) => {
      const assignment = snapshot.assignments.find((candidate) => candidate.displayLabel === label);
      if (!assignment) throw new Error(`Missing position label: ${label}`);
      return assignment.playerId;
    });
    expect(snapshot.assignments.map((assignment) => assignment.displayLabel)).toEqual(labels);
    expect(snapshot.preflopFirstActor).toBe(preflopFirst);
    expect(snapshot.postflopFirstActor).toBe(postflopFirst);
    expect(preflopPositionsInActionOrder(count)).toEqual(actionLabels);
    expect(actionOrder(snapshot, 'preflop', allActive(snapshot))).toEqual(playerIdsForLabels(actionLabels));
    const postflopLabels = postflopPositionsInActionOrder(count);
    expect(postflopLabels).toEqual(count === 2 ? ['BB', 'BTN/SB'] : [...labels.slice(1), labels[0]]);
    expect(actionOrder(snapshot, 'postflop', allActive(snapshot))).toEqual(playerIdsForLabels(postflopLabels));
  });

  it('handles two-player BTN/SB identity and flips action order by street', () => {
    const snapshot = createPositionSnapshot(makeSeatMap(2), 'human');
    expect(snapshot.positionForPlayer('human').positions).toEqual(['BTN', 'SB']);
    expect(snapshot.positionForPlayer('ai-1').positions).toEqual(['BB']);
    expect(actionOrder(snapshot, 'preflop', allActive(snapshot))).toEqual(['human', 'ai-1']);
    expect(actionOrder(snapshot, 'postflop', allActive(snapshot))).toEqual(['ai-1', 'human']);
  });

  it('uses the same frozen snapshot after Fold and All-in states change', () => {
    const seatMap = makeSeatMap(9);
    const snapshot = createPositionSnapshot(seatMap, 'ai-3');
    const original = snapshot.assignments.map((assignment) => ({
      playerId: assignment.playerId,
      physicalSeatId: assignment.physicalSeatId,
      positions: assignment.positions,
    }));
    const states = allActive(snapshot).map((state): PlayerActionState => {
      if (state.playerId === 'ai-1') return { ...state, status: 'all-in' };
      if (state.playerId === 'human' || state.playerId === 'ai-4') return state;
      return { ...state, status: 'folded' };
    });
    expect(actionOrder(snapshot, 'preflop', states)).toEqual(['ai-4', 'human']);
    expect(actionOrder(snapshot, 'postflop', states)).toEqual(['ai-4', 'human']);
    expect(potEligiblePlayerIds(snapshot, states)).toEqual(['ai-1', 'ai-4', 'human']);
    expect(snapshot.participantCount).toBe(9);
    expect(snapshot.buttonPlayerId).toBe('ai-3');
    expect(snapshot.positionsForPlayer('ai-5')).toEqual(['SB']);
    expect(snapshot.positionsForPlayer('ai-1')).toEqual(['BB']);
    expect(snapshot.assignments.map((assignment) => ({
      playerId: assignment.playerId,
      physicalSeatId: assignment.physicalSeatId,
      positions: assignment.positions,
    }))).toEqual(original);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.assignments)).toBe(true);
    expect(Object.isFrozen(snapshot.clockwisePlayerIds)).toBe(true);
    expect(Object.isFrozen(snapshot.positionForPlayer('ai-1'))).toBe(true);
    expect(Object.isFrozen(snapshot.positionsForPlayer('ai-1'))).toBe(true);
  });

  it('rotates the button through occupied physical seats and skips empties', () => {
    const seatMap = makeSeatMap(5);
    expect(nextButtonPlayer(seatMap, 'ai-2')).toBe('ai-4');
    expect(nextButtonPlayer(seatMap, 'ai-3')).toBe('ai-1');
  });

  it('alternates the heads-up button and keeps both identities in their original seats', () => {
    const seatMap = makeSeatMap(2);
    const current = createPositionSnapshot(seatMap, 'human');
    const next = createPositionSnapshot(seatMap, nextButtonPlayer(seatMap, current.buttonPlayerId));

    expect(next.buttonPlayerId).toBe('ai-1');
    expect(next.buttonSeatId).toBe('P4');
    expect(next.positionsForPlayer('ai-1')).toEqual(['BTN', 'SB']);
    expect(next.positionsForPlayer('human')).toEqual(['BB']);
    expect(nextButtonPlayer(seatMap, next.buttonPlayerId)).toBe('human');
    expect(actionOrder(next, 'preflop')).toEqual(['ai-1', 'human']);
    expect(actionOrder(next, 'postflop')).toEqual(['human', 'ai-1']);
    expect(next.positionForPlayer('human').physicalSeatId).toBe(current.positionForPlayer('human').physicalSeatId);
    expect(next.positionForPlayer('ai-1').physicalSeatId).toBe(current.positionForPlayer('ai-1').physicalSeatId);
    expect(current.positionsForPlayer('human')).toEqual(['BTN', 'SB']);
    expect(next.assignments.map((assignment) => assignment.physicalSeatId)).toEqual(['P4', 'P0']);
  });

  it('selects the initial button from real occupied participants only', () => {
    const seatMap = makeSeatMap(5);
    expect(selectInitialButton(seatMap, { nextInt: () => 0 })).toBe('human');
    expect(selectInitialButton(seatMap, { nextInt: (maxExclusive) => maxExclusive - 1 })).toBe('ai-4');
  });

  it.each([2, 3, 4, 5, 6, 7, 8, 9])('maps every legal random index to an occupied participant in a %i-player game', (count) => {
    const seatMap = makeSeatMap(count);
    const participants = seatMap.clockwiseAssignments();

    participants.forEach((participant, index) => {
      let receivedMaxExclusive: number | undefined;
      const selectedPlayerId = selectInitialButton(seatMap, {
        nextInt(maxExclusive) {
          receivedMaxExclusive = maxExclusive;
          return index;
        },
      });
      expect(receivedMaxExclusive).toBe(count);
      expect(selectedPlayerId).toBe(participant.playerId);
      expect(seatMap.isOccupied(seatMap.assignmentForPlayer(selectedPlayerId).physicalSeatId)).toBe(true);
      expect(selectInitialButton(seatMap, { nextInt: () => index })).toBe(selectedPlayerId);
    });
  });

  it.each([2, 3, 4, 5, 6, 7, 8, 9])('rejects invalid random indices in a %i-player game', (count) => {
    const seatMap = makeSeatMap(count);
    const invalidIndices = [-1, count, count + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

    for (const invalidIndex of invalidIndices) {
      expect(() => selectInitialButton(seatMap, {
        nextInt(maxExclusive) {
          expect(maxExclusive).toBe(count);
          return invalidIndex;
        },
      })).toThrow(/invalid index/);
    }
  });

  it.each([2, 3, 4, 5, 6, 7, 8, 9])('keeps full baseline action order correct for every BTN in a %i-player game', (count) => {
    const seatMap = makeSeatMap(count);
    const participants = seatMap.clockwiseAssignments();
    const roleLabelsByCount: Record<number, readonly string[]> = {
      2: ['BTN/SB', 'BB'],
      3: ['BTN', 'SB', 'BB'],
      4: ['BTN', 'SB', 'BB', 'CO'],
      5: ['BTN', 'SB', 'BB', 'UTG', 'CO'],
      6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
      7: ['BTN', 'SB', 'BB', 'UTG', 'LJ', 'HJ', 'CO'],
      8: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'LJ', 'HJ', 'CO'],
      9: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO'],
    };
    const roleLabels = roleLabelsByCount[count];
    const expectedPreflopLabels = count === 2 ? roleLabels : [...roleLabels.slice(3), ...roleLabels.slice(0, 3)];
    const expectedPostflopLabels = count === 2 ? [...roleLabels].reverse() : [...roleLabels.slice(1), ...roleLabels.slice(0, 1)];

    participants.forEach((button, buttonIndex) => {
      const snapshot = createPositionSnapshot(seatMap, button.playerId);
      const expectedClockwise = [...participants.slice(buttonIndex), ...participants.slice(0, buttonIndex)];
      const idsForLabels = (labels: readonly string[]) => labels.map((label) => {
        const assignment = snapshot.assignments.find((candidate) => candidate.displayLabel === label);
        if (!assignment) throw new Error(`Missing position label: ${label}`);
        return assignment.playerId;
      });

      expect(snapshot.clockwisePlayerIds).toEqual(expectedClockwise.map((assignment) => assignment.playerId));
      expect(actionOrder(snapshot, 'preflop')).toEqual(idsForLabels(expectedPreflopLabels));
      expect(actionOrder(snapshot, 'postflop')).toEqual(idsForLabels(expectedPostflopLabels));
      expect(actionOrder(snapshot, 'preflop')).toEqual(idsForLabels(expectedPreflopLabels));
      expect(actionOrder(snapshot, 'postflop')).toEqual(idsForLabels(expectedPostflopLabels));
    });
  });

  it('keeps All-in players pot-eligible while excluding them and Folded players from action', () => {
    const snapshot = createPositionSnapshot(makeSeatMap(3), 'human');
    const states: PlayerActionState[] = [
      { playerId: 'human', status: 'active' },
      { playerId: 'ai-1', status: 'all-in' },
      { playerId: 'ai-2', status: 'folded' },
    ];
    expect(actionOrder(snapshot, 'preflop', states)).toEqual(['human']);
    expect(potEligiblePlayerIds(snapshot, states)).toEqual(['human', 'ai-1']);
  });

  it('rejects action states that duplicate or omit a hand participant', () => {
    const snapshot = createPositionSnapshot(makeSeatMap(3), 'human');
    expect(() => actionOrder(snapshot, 'preflop', [
      { playerId: 'human', status: 'active' },
      { playerId: 'human', status: 'active' },
      { playerId: 'ai-1', status: 'active' },
    ])).toThrow(/exactly one|Duplicate/);
  });
});
