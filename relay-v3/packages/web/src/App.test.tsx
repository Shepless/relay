import { LIFECYCLE_STATES } from '@relay-v3/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { App } from './App';

test('the app renders the contract lifecycle states in order', () => {
  const html = renderToStaticMarkup(<App />);
  expect([...html.matchAll(/<li>([^<]+)<\/li>/g)].map((m) => m[1])).toEqual([...LIFECYCLE_STATES]);
});
