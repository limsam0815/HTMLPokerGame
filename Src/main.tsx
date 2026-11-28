import { render } from 'preact';
import { App } from './app/App';
import './app/hand-flow-runtime';
import './presentation/styles/base.css';

const root = document.getElementById('app');

if (!root) {
  throw new Error('Application root element was not found.');
}

render(<App />, root);

