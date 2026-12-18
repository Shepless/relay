// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { ApprovalCard, type WizardQuestion } from './ApprovalCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: { root: Root; host: HTMLElement }[] = [];
afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

const upload = async () => '';
const option = (label: string) => ({ label, description: '' });
const QUESTIONS: WizardQuestion[] = [
  { key: 'where', title: 'Where?', options: [option('Here'), option('There')] },
  { key: 'checks', title: 'Which checks?', questionKind: 'multi', options: ['Types, lint', 'Tests'].map(option) },
  { key: 'extra', title: 'Anything else?', options: [option('No')] },
];

function settled(props: { questions: WizardQuestion[]; resolved: string; answers?: Record<string, string>; settledExternally?: boolean }) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  mounted.push({ root, host });
  act(() => root.render(<ApprovalCard open={false} onResolved={() => {}} answer={async () => undefined} upload={upload} {...props} />));
  return host;
}

test('a settled multi-question card is a short strip that opens to each question beside its own answer, a multi answer as a bullet per option', () => {
  const host = settled({
    questions: QUESTIONS,
    resolved: 'Where? Here · Which checks? Types, lint, Tests',
    answers: { where: 'Here', checks: '- Types, lint\n- Tests' },
  });
  expect(host.querySelector('summary')?.textContent).toContain('Answered· 2 questions');
  expect(host.querySelector('summary')?.textContent).not.toContain('Here');
  const rows = Array.from(host.querySelectorAll('dl > div'));
  expect(rows.map((row) => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent])).toEqual([
    ['Where?', 'Here'],
    ['Which checks?', 'Types, lintTests'],
    ['Anything else?', 'Skipped'],
  ]);
  expect(Array.from(rows[1]!.querySelectorAll('li')).map((item) => item.textContent)).toEqual(['Types, lint', 'Tests']);
});

test('a single-question card, a multi card with only its optimistic summary, and an externally settled card keep the plain strip', () => {
  const single = settled({ questions: [QUESTIONS[0]!], resolved: 'Here', answers: { where: 'Here' } });
  expect(single.querySelector('summary')?.textContent).toContain('Answered· Here');
  expect(single.querySelector('dl')).toBeNull();
  expect(single.querySelector('[data-slot="settled"]')?.textContent).toBe('Where?Here');

  const optimistic = settled({ questions: QUESTIONS, resolved: 'Where? Here · Which checks? Tests' });
  const partial = settled({ questions: QUESTIONS, resolved: 'Where? Here', answers: { where: 'Here' } });
  expect(partial.querySelector('summary')?.textContent).toContain('Answered· Where? Here');
  expect(partial.querySelectorAll('dl > div')).toHaveLength(3);

  expect(optimistic.querySelector('summary')?.textContent).toContain('Answered· 3 questions');
  expect(optimistic.querySelector('dl')).toBeNull();
  expect(optimistic.querySelector('[data-slot="settled"]')?.textContent).toContain('Where? Here · Which checks? Tests');

  const unanswered = settled({ questions: QUESTIONS, resolved: '' });
  expect(unanswered.querySelector('summary')?.textContent).toContain('Where?');
  expect(unanswered.querySelector('summary')?.textContent).not.toContain('questions');

  const external = settled({ questions: QUESTIONS, resolved: 'Already removed', settledExternally: true, answers: { where: 'Here' } });
  expect(external.querySelector('summary')?.textContent).toContain('Settled· Already removed');
  expect(external.querySelector('dl')).toBeNull();
});
