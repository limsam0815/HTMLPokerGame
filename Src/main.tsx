import { render } from 'preact';
import { App } from './app/App';
import { createChallengeHandLifecycle } from './app/challenge-hand-lifecycle';
import { createHandFlowRuntimeHost } from './domain/hand/HandFlowCoordinator';
import './presentation/styles/base.css';

const root = document.getElementById('app');

if (!root) {
  throw new Error('Application root element was not found.');
}

const handFlowRuntimeHost = createHandFlowRuntimeHost();
const lifecycle = createChallengeHandLifecycle(handFlowRuntimeHost);
render(<App handFlowRuntime={lifecycle.facade} />, root);

