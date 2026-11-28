import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { HandFlowRuntimeHost } from '../domain/hand/HandFlowCoordinator';

export type { HandFlowRuntimeHost };

export const HandFlowRuntimeContext = createContext<HandFlowRuntimeHost | undefined>(undefined);

export function useHandFlowRuntimeHost(): HandFlowRuntimeHost {
  const host = useContext(HandFlowRuntimeContext);
  if (!host) throw new Error('The application hand flow runtime Host is missing.');
  return host;
}
