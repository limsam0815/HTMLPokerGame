import { render } from 'preact';
import { App } from './app/App';
import { createHandFlowRuntimeHost } from './domain/hand/HandFlowCoordinator';
import './presentation/styles/base.css';

const root = document.getElementById('app');

if (!root) {
  throw new Error('Application root element was not found.');
}

const handFlowRuntimeHost = createHandFlowRuntimeHost();
render(<App handFlowRuntimeHost={handFlowRuntimeHost} />, root);

