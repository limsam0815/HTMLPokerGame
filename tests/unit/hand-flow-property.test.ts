import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { createHandFlowFixture } from '../fixtures/hand-flow-fixture';

const SEAT_BINDING_SEED = 0x2b06b2;
const ACTION_REJECTION_SEED = 0x0606b2;

describe('hand-flow coordinator properties', () => {
  it('opens fixed endpoint bindings for every supported table size', () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 9 }), (playerCount) => {
      const fixture = createHandFlowFixture(playerCount);
      const hand = fixture.coordinator.readPublic();
      const position = hand.positionSnapshot;
      expect(hand.participantIds).toHaveLength(playerCount);
      expect(position.participantCount).toBe(playerCount);
      expect(fixture.endpoints).toHaveLength(playerCount);
      expect(fixture.endpoints.map(({ playerId }) => playerId).sort())
        .toEqual([...hand.participantIds].sort());
      expect(new Set(fixture.endpoints.map(({ endpoint }) => endpoint)).size).toBe(playerCount);
      expect(fixture.coordinator.uiAccess(fixture.endpoints[0].endpoint)).toBeDefined();
      expect(fixture.endpoints.slice(1).map(({ endpoint }) => fixture.coordinator.uiAccess(endpoint)))
        .toEqual(Array.from({ length: playerCount - 1 }, () => undefined));
      expect(hand.revealedHoleCards).toEqual([]);
    }), { seed: SEAT_BINDING_SEED, numRuns: 200 });
  });

  it('rejects actor identity fields without committing any state or event', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 8 }), (claimedSeat) => {
      const fixture = createHandFlowFixture();
      const request = fixture.requestHumanDecision();
      const before = fixture.coordinator.getStatus();
      const eventsBefore = fixture.coordinator.readEvents(null);
      const forged = {
        actionType: 'call',
        actorId: `ai-${claimedSeat}`,
      } as unknown as Parameters<typeof fixture.coordinator.submitHuman>[2];

      expect(fixture.coordinator.submitHuman(fixture.endpoints[0].endpoint, request.requestId, forged))
        .toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(fixture.coordinator.getStatus()).toEqual(before);
      expect(fixture.coordinator.readEvents(null)).toEqual(eventsBefore);
    }), { seed: ACTION_REJECTION_SEED, numRuns: 200 });
  });
});
