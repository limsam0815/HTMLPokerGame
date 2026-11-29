import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { ChallengeHandLifecycleFacade } from './challenge-hand-lifecycle';

export const HandFlowRuntimeContext = createContext<ChallengeHandLifecycleFacade | undefined>(undefined);

export function useHandFlowRuntime(): ChallengeHandLifecycleFacade {
  const runtime = useContext(HandFlowRuntimeContext);
  if (!runtime) throw new Error('The application hand flow runtime is missing.');
  return runtime;
}
