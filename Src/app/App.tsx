import { APP_META } from './app-meta';
import type { ChallengeHandLifecycleFacade } from './challenge-hand-lifecycle';
import { HandFlowRuntimeContext } from './hand-flow-runtime';

interface AppProps {
  readonly handFlowRuntime: ChallengeHandLifecycleFacade;
}

export function App({ handFlowRuntime }: AppProps) {
  return (
    <HandFlowRuntimeContext.Provider value={handFlowRuntime}>
      <main class="initialization-page">
        <section class="initialization-panel" aria-labelledby="page-title">
          <p class="eyebrow">工程基础设施 · 阶段 2.1</p>
          <h1 id="page-title">{APP_META.projectName}</h1>
          <p class="status">{APP_META.initializationStatus}</p>
          <p>{APP_META.currentState}</p>
          <p class="purpose">{APP_META.purpose}</p>
        </section>
      </main>
    </HandFlowRuntimeContext.Provider>
  );
}

