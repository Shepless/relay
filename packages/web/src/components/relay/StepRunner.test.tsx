import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { formatEffortName, formatModelName, ModelBadge, StepRunner } from './StepRunner';

const html = (stepType: string | undefined) =>
  renderToStaticMarkup(<StepRunner stepType={stepType} model="claude-opus-4" runner="claude" effort="High" />);

test.each([
  ['gemini-helium', 'Gemini Helium'],
  ['opus', 'Opus'],
  ['claude-opus-4-6', 'Claude Opus 4.6'],
  ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
  ['gpt-5.4', 'GPT-5.4'],
  ['gpt-6.3-astra', 'GPT-6.3 Astra'],
  ['o4-mini', 'O4 Mini'],
  ['Gemini Helium', 'Gemini Helium'],
  ['Claude Opus 4.6', 'Claude Opus 4.6'],
  ['GPT-6.3 Astra', 'GPT-6.3 Astra'],
  ['  ', ''],
] as const)('formatModelName(%s) -> %s', (input, expected) => {
  expect(formatModelName(input)).toBe(expected);
});

test.each([
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'XHigh'],
  ['Xhigh', 'XHigh'],
  ['max', 'Max'],
  ['High', 'High'],
  ['Extra high', 'Extra high'],
  ['extra-high', 'Extra high'],
] as const)('formatEffortName(%s) -> %s', (input, expected) => {
  expect(formatEffortName(input)).toBe(expected);
});

test('ModelBadge displays brand icon, formatted model and effort, and raw slug tooltip', () => {
  const out = renderToStaticMarkup(<ModelBadge model="gemini-helium" runner="agy" effort="xhigh" />);
  expect(out).toContain('data-provider-logo="agy"');
  expect(out).toContain('title="gemini-helium"');
  expect(out).toContain('>Gemini Helium<');
  expect(out).toContain(' · XHigh');
});

test.each(['command', 'merge'])('a %s step shows the Relay mark and "Run by Relay", never the previous model', (type) => {
  const out = html(type);
  expect(out).toContain('Run by </span>Relay');
  expect(out).toContain('aria-hidden');
  expect(out).not.toContain('claude-opus-4');
  expect(out).not.toContain('Claude Opus 4');
  expect(out).not.toContain('High');
});

test.each(['agent', 'review', 'repair', 'gate', undefined])('a %s step keeps the formatted model badge and raw title', (type) => {
  const out = html(type);
  expect(out).toContain('title="claude-opus-4"');
  expect(out).toContain('>Claude Opus 4<');
  expect(out).toContain(' · High');
  expect(out).not.toContain('Run by');
});

test('a gate with no model shows nothing', () => {
  expect(renderToStaticMarkup(<StepRunner stepType="gate" model={undefined} runner={undefined} />)).toBe('');
});
