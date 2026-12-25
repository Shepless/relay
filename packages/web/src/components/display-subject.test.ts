import { expect, test } from 'vitest';
import { plainTitle, displaySubject, remainingMarkdown } from './display-subject';

test('plainTitle drops inline Markdown syntax and keeps the words', () => {
  expect(plainTitle('I just added **relay** (`/home/relay`)')).toBe('I just added relay (/home/relay)');
  expect(plainTitle('## Fix the *flaky* test_one and snake_case_name')).toBe('Fix the flaky test_one and snake_case_name');
  expect(plainTitle('> ~~old~~ [the docs](https://x.dev/a_b) __right now__')).toBe('old the docs right now');
  expect(plainTitle('plain title')).toBe('plain title');
  expect(plainTitle('Delete the `__init__.py` file?')).toBe('Delete the __init__.py file?');
  expect(plainTitle('**Rename `*.ts` and `_a_`**')).toBe('Rename *.ts and _a_');
  expect(plainTitle('## Keep __init__.py and RELAY_INSTALL_DIR')).toBe('Keep __init__.py and RELAY_INSTALL_DIR');
  expect(displaySubject('Fix src/user_profile.ts. Then ship', '')).toBe('Fix src/user_profile.ts.');
});

test('terminal dots in a code span stay literal in titles and derived subjects', () => {
  const question = 'Approve `git diff main..`';
  expect(plainTitle(question)).toBe('Approve git diff main..');
  expect(displaySubject(question, '')).toBe('Approve git diff main..');
});

test('only removes a fully represented heading and preserves indented Markdown', () => {
  const source = '\n## **Read**  [this](url)\n\n    code';
  const title = displaySubject(source, 'Review');
  expect(title).toBe('Read this');
  expect(remainingMarkdown(source, title)).toBe('    code');
  const paragraph = 'Read this. Then check the rest.';
  expect(displaySubject(paragraph, 'Review')).toBe('Read this.');
  expect(remainingMarkdown(paragraph, 'Read this.')).toBe(paragraph);
});

test('shortens at a word boundary, normalizes stops and uses a clean fallback', () => {
  expect(displaySubject('One, two three', '', 8)).toBe('One…');
  expect(displaySubject('See this....', '')).toBe('See this…');
  expect(displaySubject('### ** **', '**Review**')).toBe('Review');
  expect(displaySubject('Review.... Then ship', 'Workflow')).toBe('Review…');
});
