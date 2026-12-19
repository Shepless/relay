import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { StepRunner } from './StepRunner';

const html = (stepType: string | undefined) =>
  renderToStaticMarkup(<StepRunner stepType={stepType} model="claude-opus-4" runner="claude" effort="High" />);

test.each(['command', 'merge'])('a %s step shows the Relay mark and "Run by Relay", never the previous model', (type) => {
  const out = html(type);
  expect(out).toContain('Run by </span>Relay');
  expect(out).toContain('aria-hidden');
  expect(out).not.toContain('claude-opus-4');
  expect(out).not.toContain('High');
});

test.each(['agent', 'review', 'repair', 'gate', undefined])('a %s step keeps the model badge', (type) => {
  const out = html(type);
  expect(out).toContain('claude-opus-4');
  expect(out).toContain(' · High');
  expect(out).not.toContain('Run by');
});

test('a gate with no model shows nothing', () => {
  expect(renderToStaticMarkup(<StepRunner stepType="gate" model={undefined} runner={undefined} />)).toBe('');
});
