import { render, type ComponentProps, type VNode } from 'preact';
import { expect, it, vi } from 'vitest';
import { App } from '../../Src/app/App';
import { createChallengeHandLifecycle } from '../../Src/app/challenge-hand-lifecycle';
import { HandFlowRuntimeContext } from '../../Src/app/hand-flow-runtime';
import { createHandFlowRuntimeHost } from '../../Src/domain/hand/HandFlowCoordinator';
import { createHandFlowTestRuntime, prepareHandFlowFixture } from '../fixtures/hand-flow-fixture';

vi.mock(import('preact'), async (importOriginal) => ({
  ...await importOriginal(),
  render: vi.fn(),
}));

vi.mock(import('../../Src/domain/hand/HandFlowCoordinator'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createHandFlowRuntimeHost: vi.fn(actual.createHandFlowRuntimeHost) };
});

vi.mock(import('../../Src/app/challenge-hand-lifecycle'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createChallengeHandLifecycle: vi.fn(actual.createChallengeHandLifecycle) };
});

it('R01-A-01 injects the only startup Host and exercises real B2 through the App capability', async () => {
  const testFunding = createHandFlowTestRuntime();
  const createHost = vi.mocked(createHandFlowRuntimeHost);
  const createLifecycle = vi.mocked(createChallengeHandLifecycle);
  createHost.mockClear();
  const root = {};
  const getElementById = vi.fn().mockReturnValue(root);
  vi.stubGlobal('document', { getElementById });
  try {
    await import('../../Src/main');
  } finally {
    vi.unstubAllGlobals();
  }

  expect(getElementById).toHaveBeenCalledExactlyOnceWith('app');
  expect(createHost).toHaveBeenCalledTimes(1);
  expect(createLifecycle).toHaveBeenCalledExactlyOnceWith(createHost.mock.results[0].value);
  expect(render).toHaveBeenCalledTimes(1);
  const [[page, renderRoot]] = vi.mocked(render).mock.calls;
  expect(renderRoot).toBe(root);
  const app = page as VNode<ComponentProps<typeof App>>;
  expect(app.type).toBe(App);
  const lifecycle = createLifecycle.mock.results[0].value;
  const provider = App(app.props);
  expect(provider.type).toBe(HandFlowRuntimeContext.Provider);
  expect(provider.props.value).toBe(app.props.handFlowRuntime);
  const facade = app.props.handFlowRuntime;
  expect(facade).toBe(lifecycle.facade);
  expect(Object.isFrozen(facade)).toBe(true);
  expect(Object.keys(facade).sort()).toEqual([
    'readEvents', 'readOwnHand', 'readPublic', 'readStatus', 'requestAction', 'requestContinue', 'requestOpenHand',
  ]);
  expect(facade.requestOpenHand()).toEqual({ ok: false, code: 'OPENING_DEPENDENCIES_UNAVAILABLE' });

  const fixture = prepareHandFlowFixture(2, {}, 'human', { runtime: testFunding, openingKey: 'application-first' });
  const opening = vi.fn((_, profile) => {
    expect(profile).toMatchObject({ ruleRevision: 'D01-V1.0', smallBlind_u: 1, bigBlind_u: 2, displayPointsPerUnit: 10 });
    expect(profile.approvalReference).toContain('老板批准');
    return { ...fixture.options, grant: fixture.grant };
  });
  const registration = lifecycle.registerChallenge({
    challengeId: fixture.options.challengeId, funding: testFunding.funding, randomSource: testFunding.randomSource,
    prepareOpening: opening,
  });
  expect(registration.ok).toBe(true);
  const started = facade.requestOpenHand();
  if (!started.ok) throw new Error(started.code);
  expect(testFunding.readCommittedBlinds).toHaveBeenCalledOnce();
  expect(facade.readPublic()).toMatchObject({ handId: started.identity.handId, revealedHoleCards: [] });
  expect(facade.readOwnHand()).toMatchObject({ handId: started.identity.handId, viewerId: 'human' });
  expect(facade.readPublic()).not.toHaveProperty('ownHoleCards');
  expect(facade.requestContinue(started.identity)).toEqual({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });

  const [request] = fixture.humanDecision.mock.calls.at(-1) ?? [];
  expect(request).toBeDefined();
  expect(facade.requestAction(request.requestId, { actionType: 'fold' })).toEqual({ ok: true, duplicate: false });
  expect(facade.readEvents(null)).toMatchObject({
    ok: true, events: [{ type: 'HoleCardsDealt' }, { type: 'ActionCommitted', action: { actionType: 'fold' } }],
  });
  expect(facade.readStatus()).toMatchObject({ phase: 'READY', expectedPrevious: { ruleRevision: 'D01-V1.0' } });
  expect(facade.requestContinue(started.identity)).toEqual({ ok: false, code: 'PREVIOUS_HAND_NOT_SETTLED' });
  expect(opening).toHaveBeenCalledOnce();
  expect(testFunding.readCommittedBlinds).toHaveBeenCalledOnce();
  expect(createHost).toHaveBeenCalledTimes(1);
});
