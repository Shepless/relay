import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SliceUsage as Usage } from '../../../src/shared/contracts/efficiency';
import { drawerFromSearch } from '../shell/routeDrawers';
import { SLICE_TABS } from '../shell/Slices';
import { SliceUsage } from './SliceUsage';
import { usageTotal } from './useSliceUsage';

const usage = (over: Partial<Usage> = {}): Usage => ({
  sliceId: 's1',
  tokens: { input: 1_500_000, cached: 15_000_000, written: 20_000, output: 477_000 },
  tokensRecorded: true,
  stepMinutes: { build: 10, test: 4, review: 5, merge: 1 },
  minutes: 20,
  heldMinutes: 0,
  retries: 1,
  tries: [
    { n: 1, tokens: 900_000, minutes: 12, outcome: 'sent_back' },
    { n: 2, tokens: 700_000, minutes: 8, outcome: 'merged' },
  ],
  findings: [
    { try: 1, kind: 'style', text: 'Rename it' },
    { try: 1, kind: 'bug', text: 'Off by one' },
    { try: 1, kind: null, text: 'Odd' },
  ],
  ...over,
});
const html = (u: Usage | null | undefined, merged = true) => renderToStaticMarkup(<SliceUsage usage={u} merged={merged} />);

suite('The Usage tab of a slice', () => {
  test('?tab=usage opens it, the last tab; without tab, Overview', () => {
    assert.deepEqual(drawerFromSearch('?slice=a.md&tab=usage'), { kind: 'slice', specPath: 'a.md', tab: 'usage' });
    assert.deepEqual(drawerFromSearch('?slice=a.md'), { kind: 'slice', specPath: 'a.md', tab: 'overview' });
    assert.equal(SLICE_TABS[SLICE_TABS.length - 1][0], 'usage');
  });

  test('findings group by kind in the fixed order; kinds with none sit in one faint line; no kind is Not sorted', () => {
    const out = html(usage());
    assert.ok(out.indexOf('Bug · 1') < out.indexOf('Style · 1'), 'Bug before Style');
    assert.match(out, /None for: Missing test, Missed file, Did not meet the check/);
    assert.ok(out.indexOf('Style · 1') < out.indexOf('Not sorted · 1'));
    assert.match(out, /Try 1: Off by one/);
  });

  test('a merged slice with one try says Merged first try in place of Tries and Why it was sent back', () => {
    const out = html(usage({ retries: 0, tries: [{ n: 1, tokens: 1, minutes: 1, outcome: 'merged' }], findings: [] }));
    assert.match(out, /Merged first try/);
    assert.doesNotMatch(out, /<h3>Tries|Why it was sent back/);
    assert.match(html(usage()), /<h3>Tries<\/h3>/);
  });

  test('the total is the sum of the four parts, said once', () => {
    assert.equal(usageTotal(usage()), 16_997_000);
    assert.match(html(usage()), /17\.0M tokens/);
  });

  test('a slice with no token records says so and draws no zero', () => {
    const out = html(usage({ tokensRecorded: false, tokens: { input: 0, cached: 0, written: 0, output: 0 } }));
    assert.match(out, /No tokens were recorded/);
    assert.doesNotMatch(out, /0 tokens/);
  });

  test('time shows held minutes when there are some; loading and none are said', () => {
    assert.match(html(usage({ heldMinutes: 3 })), /includes 3 min held/);
    assert.doesNotMatch(html(usage()), /held/);
    assert.match(html(undefined), /Loading/);
    assert.match(html(null), /Nothing has been spent/);
  });
});
