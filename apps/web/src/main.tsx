import { render } from 'preact';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import { App } from './app.tsx';

const root = document.getElementById('app');
if (!root) {
  throw new Error('#app not found');
}
render(<App />, root);
