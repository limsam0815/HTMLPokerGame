interface TestWorkerRequest {
  readonly requestId: string;
}

self.addEventListener('message', ({ data }: MessageEvent<TestWorkerRequest>) => {
  self.postMessage({ workerProbe: true, data });
  self.postMessage({ requestId: data.requestId, selection: { actionType: 'fold' }, actorId: 'human' });
  self.postMessage({ requestId: data.requestId, selection: { actionType: 'call' } });
  self.postMessage({ requestId: data.requestId, selection: { actionType: 'call' } });
});
