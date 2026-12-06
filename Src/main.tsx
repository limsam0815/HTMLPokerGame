import { render } from 'preact';
import { App } from './app/App';
import { createProductionChallengeStarter } from './app/production-challenge';
import './presentation/styles/base.css';

const root = document.getElementById('app');

if (!root) {
  throw new Error('Application root element was not found.');
}

const challengeStarter = createProductionChallengeStarter();
render(<App startChallenge={challengeStarter.start} />, root);

