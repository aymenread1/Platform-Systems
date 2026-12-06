// Must stay the first import: turns zod's eval probe off before any schema exists (FIX-28).
import './lib/no-eval.ts';
import { render } from 'preact';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import { App } from './app.tsx';
import { initLocale } from './lib/i18n.ts';

const root = document.getElementById('app');
if (!root) {
  throw new Error('#app not found');
}
// FR-25: the saved language is on <html lang dir> before the first paint.
initLocale();
render(<App />, root);
