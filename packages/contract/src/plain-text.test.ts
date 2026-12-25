import { expect, test } from 'vitest';
import { cleanPlainText } from './plain-text';

test.each([
  'Set RELAY_INSTALL_DIR in src/user_profile.ts',
  '__init__.py and __main__ in C# code',
  'Guard __DEV__ builds with __RELAY_BUILD_VERSION__, __FILE__ and __LINE__',
  'Move __Fixtures__/a.ts to src/__tests__/a.ts',
  'Match **/*.ts and **/*.js, **/dist and build/**, or **/node_modules/**',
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

test.each([
  ['**.env** file', '.env file'],
  ['**src/** folder', 'src/ folder'],
  ['Read **/etc/hosts** first', 'Read /etc/hosts first'],
  ['**./run.sh** fails', './run.sh fails'],
  ['**Save**/**Cancel** buttons', 'Save/Cancel buttons'],
  ['**Match src/**/*.ts** only', 'Match src/**/*.ts only'],
  ['~~.env~~ and __src/__ and __Important__', '.env and src/ and Important'],
  ['***Both*** and ~~**nested**~~ and **__DEV__**', 'Both and nested and __DEV__'],
])('removes whole emphasis around and next to paths: %s', (markdown, text) => {
  expect(cleanPlainText(markdown)).toBe(text);
});

test('keeps Python snake-case names, leading underscores included', () => {
  const text = 'Call _commit_replacements, update_fast_tracking, worker_control and notify_dispatch';
  expect(cleanPlainText(text)).toBe(text);
});
