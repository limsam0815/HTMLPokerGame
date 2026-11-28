interface TestWorkerDecision {
  readonly requestId: string;
}

type TestWorkerRequest = TestWorkerDecision | { readonly workerBarrier: true };

let previousRequestId: string | undefined;

self.addEventListener('message', ({ data }: MessageEvent<TestWorkerRequest>) => {
  if ('workerBarrier' in data) {
    self.postMessage({ workerBarrier: true });
    return;
  }
  self.postMessage({ workerProbe: true, data });
  if (previousRequestId !== undefined) {
    self.postMessage({ requestId: previousRequestId, selection: { actionType: 'call' } });
  }
  self.postMessage({ requestId: data.requestId, selection: { actionType: 'fold' }, actorId: 'human' });
  self.postMessage({ requestId: data.requestId, selection: { actionType: 'call' } });
  self.postMessage({ requestId: data.requestId, selection: { actionType: 'call' } });
  previousRequestId = data.requestId;
});
