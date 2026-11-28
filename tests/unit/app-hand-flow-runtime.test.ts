import { render, type ComponentProps, type VNode } from 'preact';
import { expect, it, vi } from 'vitest';
import { App } from '../../Src/app/App';
import { HandFlowRuntimeContext } from '../../Src/app/hand-flow-runtime';
import { createHandFlowRuntimeHost } from '../../Src/domain/hand/HandFlowCoordinator';
import { createHandFlowTestRuntime, prepareHandFlowFixture } from '../fixtures/hand-flow-fixture';

vi.mock(import('preact'), async (importOriginal) => ({
  ...await importOriginal(),
  render: vi.fn(),
}));

vi.mock(import('../../Src/domain/hand/HandFlowCoordinator'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createHandFlowRuntimeHost: vi.fn(actual.createHandFlowRuntimeHost),
  };
});

it('injects one application Host and shares its challenge factory and active endpoint registry', async () => {
  const runtime = createHandFlowTestRuntime();
  const createHost = vi.mocked(createHandFlowRuntimeHost);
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
  expect(render).toHaveBeenCalledTimes(1);
  const [[page, renderRoot]] = vi.mocked(render).mock.calls;
  expect(renderRoot).toBe(root);
  const app = page as VNode<ComponentProps<typeof App>>;
  expect(app.type).toBe(App);
  const createdHost = createHost.mock.results[0].value;
  expect(app.props.handFlowRuntimeHost).toBe(createdHost);

  const provider = App(app.props);
  expect(provider.type).toBe(HandFlowRuntimeContext.Provider);
  const injectedHost = provider.props.value as typeof createdHost;
  expect(injectedHost).toBe(createdHost);
  expect(createHost).toHaveBeenCalledTimes(1);

  const first = prepareHandFlowFixture(2, {}, 'ai-1', { runtime, openingKey: 'app-first' });
  const second = prepareHandFlowFixture(2, {}, 'ai-1', { runtime, openingKey: 'app-second' });
  const firstWorker = first.workerChannels.get('ai-1');
  if (!firstWorker) throw new Error('The first table must have a Worker endpoint.');
  const contested = prepareHandFlowFixture(2, {}, 'ai-1', {
    runtime, openingKey: 'app-contested', workerChannel: () => firstWorker,
  });

  const firstTable = injectedHost.createCoordinator(first.options);
  const secondTable = injectedHost.createCoordinator(second.options);
  const contestedTable = injectedHost.createCoordinator(contested.options);
  try {
    firstTable.lifecycle.beginOpening();
    secondTable.lifecycle.beginOpening();
    contestedTable.lifecycle.beginOpening();
    expect(firstTable.open(first.grant)).toMatchObject({ ok: true });
    expect(secondTable.open(second.grant)).toMatchObject({ ok: true });
    expect(runtime.readCommittedBlinds).toHaveBeenCalledTimes(2);
    const [[, firstScope], [, secondScope]] = runtime.readCommittedBlinds.mock.calls;
    expect(firstScope).toBe(secondScope);
    expect(firstTable.getStatus().version.sessionKey).not.toBe(secondTable.getStatus().version.sessionKey);

    expect(contestedTable.open(contested.grant)).toEqual({ ok: false, code: 'ENDPOINT_IN_USE' });
    expect(runtime.readCommittedBlinds).toHaveBeenCalledTimes(2);
    expect(contested.workerTransports.get('ai-1')?.addMessageListener).not.toHaveBeenCalled();
    expect(contestedTable.readEvents(null)).toEqual({ ok: false, code: 'SESSION_CLOSED' });
    expect(firstTable.readEvents(null)).toMatchObject({
      ok: true, events: [{ type: 'HoleCardsDealt', handId: first.handId }],
    });
    expect(secondTable.readEvents(null)).toMatchObject({
      ok: true, events: [{ type: 'HoleCardsDealt', handId: second.handId }],
    });
  } finally {
    contestedTable.revoke();
    secondTable.revoke();
    firstTable.revoke();
  }
});
