import { render } from 'preact';
import './styles.css';
import { App } from './app.tsx';

const root = document.getElementById('app');
if (!root) {
  throw new Error('#app not found');
}
render(<App />, root);
