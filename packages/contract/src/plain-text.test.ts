import { expect, test } from 'vitest';
import { cleanPlainText } from './plain-text';

test.each([
  'Set RELAY_INSTALL_DIR in src/user_profile.ts',
  '__init__.py and __main__ in C# code',
  'Match src/**/*.test.ts, *.js and lib/*',
  'Open C:\\Users\\_tmp_\\a_b.txt',
  'Say "**not** _bold_" and \'__Keep__\' here',
  'Call handlers[0](value), then 2**8 * 3',
  "The users' files aren't the devs' files",
])('leaves literals as written: %s', (text) => {
  expect(cleanPlainText(text)).toBe(text);
});

test('removes real headings, links and word-boundary emphasis, around literals too', () => {
  expect(cleanPlainText('## **Fix** the _flaky_ [C# test](https://x.dev/a_b_).')).toBe('Fix the flaky C# test.');
  expect(cleanPlainText('> *Rename* **src/user_profile.ts** and ~~old~~ `__init__.py`')).toBe('Rename src/user_profile.ts and old __init__.py');
});
