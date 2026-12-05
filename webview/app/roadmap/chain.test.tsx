import * as assert from 'node:assert/strict';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { SliceUsage } from '../../../src/shared/contracts/efficiency';
import type { Decision, Investigation, Trace } from '../../../src/shared/contracts/trace';
import type { SliceEntry } from '../shell/model';
import { bridge, createSpatialDom, entry, noop, NOW, sliceAct } from '../shell/shellTestKit';
import { SlicePage } from '../shell/Slices';
import { chainAddress, chainRoute, SliceChain, type ChainTo } from './Chain';

const decision: Decision = { id: 'v1/d2', n: 2, date: '2026-12-04', sentence: 'Keep the queue in SQLite.', reason: 'One store.', investigationId: 'v1/i1' };
const question: Investigation = { id: 'v1/i1', n: 1, question: 'Where should the queue live?', mode: 'look', state: 'answered', agent: 'Architect', working: null, sessionId: null, askedIn: null, answer: 'In the store.', shortAnswer: 'The store', reportPath: null, startedAt: 1, answeredAt: 2, tokens: null, minutes: null };
const other: Investigation = { ...question, id: 'v1/i3', n: 3, question: 'Is the grid fast enough?' };
const TRACE: Trace = { investigations: [question, other], decisions: [decision], investigationTokens: null };
const usage = (total: number, minutes: number): SliceUsage => ({ sliceId: 's', tokens: { input: total, cached: 0, written: 0, output: 0 }, tokensRecorded: true, stepMinutes: {} as never, minutes, heldMinutes: 0, retries: 0, tries: [], findings: [] });

/** A sample slice with what its plan says it came from. */
const from = (n: string, extra: Partial<SliceEntry['slice']>): SliceEntry => {
  const one = entry(n);
  return { ...one, slice: { ...one.slice, ...extra } };
};

const click = (node: any) => node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

/** Mounts the chain, and gives what its links asked for. */
async function mounted(one: SliceEntry, given: SliceUsage | null, run: (dom: ReturnType<typeof createSpatialDom>, went: (ChainTo | 'usage')[]) => Promise<void>) {
  const dom = createSpatialDom(390, 800);
  const went: (ChainTo | 'usage')[] = [];
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root: Root = createRoot(dom.container as unknown as Element);
  try {
    await act(async () => root.render(<SliceChain entry={one} trace={TRACE} usage={given} onChain={(to) => went.push(to)} onUsage={() => went.push('usage')} />));
    await run(dom, went);
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
}

const byClass = (dom: ReturnType<typeof createSpatialDom>, name: string): any[] => dom.container.findAll((node: any) => typeof node.className === 'string' && node.className.split(' ').includes(name));
const html = (one: SliceEntry, given: SliceUsage | null = null) => renderToStaticMarkup(<SliceChain entry={one} trace={TRACE} usage={given} onChain={noop} onUsage={noop} />);

suite('A slice\'s chain: Came from and Led to', () => {
  test('chain-from: the decision with its question under it; only a question; or "Nothing recorded"', () => {
    const both = html(from('04', { fromDecision: 'v1/d2' }));
    assert.match(both, /Came from.*Keep the queue in SQLite\..*↳ ◇ .*Where should the queue live\?/);
    const only = html(from('04', { fromInvestigation: 'v1/i3' }));
    assert.match(only, /Came from.*Is the grid fast enough\?/);
    assert.doesNotMatch(only, /Keep the queue|↳/);
    assert.match(html(entry('04')), /Came from<\/dt><dd><span class="rl-muted chain-none">Nothing recorded<\/span>/);
  });

  test('chain-to: a merged slice shows its commit, which opens the commit view, and its cost, which opens Usage', async () => {
    await mounted(entry('01'), usage(1_200_000, 34), async (dom, went) => {
      const [commit] = byClass(dom, 'chain-commit');
      const [cost] = byClass(dom, 'chain-cost');
      assert.match(commit.textContent, /^Commit 3f2a91c/);
      assert.match(cost.textContent, /^1\.2M tokens · 34 min/);
      await act(async () => click(commit));
      await act(async () => click(cost));
      assert.deepEqual(went, [{ kind: 'commit', hash: '3f2a91c' }, 'usage']);
    });
  });

  test('chain-building: a slice being built reads "No commit yet" and its tokens so far', () => {
    const page = html(entry('07'), usage(1_100_000, 12));
    assert.match(page, /Led to.*No commit yet.* · .*1\.1M tokens so far/);
    assert.doesNotMatch(page, /Commit /);
    assert.match(html(entry('07')), /Led to.*No commit yet/);
    assert.match(html(entry('04')), /Led to.*Nothing yet/);
  });

  test('chain-decision: a decision\'s or a question\'s link goes to its address on the Roadmap', async () => {
    await mounted(from('04', { fromDecision: 'v1/d2' }), null, async (dom, went) => {
      await act(async () => click(byClass(dom, 'chain-decision')[0]));
      await act(async () => click(byClass(dom, 'chain-question')[0]));
      assert.deepEqual(went, [
        { kind: 'decision', id: 'v1/d2' },
        { kind: 'investigation', id: 'v1/i1' },
      ]);
    });
    assert.deepEqual(chainAddress('M13/d2'), { milestone: 'M13', item: { kind: 'decision', n: 2 } });
    assert.deepEqual(chainAddress('M13/i11'), { milestone: 'M13', item: { kind: 'investigation', n: 11 } });
    assert.equal(chainAddress('M13'), undefined);
    // (what Shell navigates to: the milestone and the item on the Roadmap, with no drawer, so the decision is the one marked)
    assert.deepEqual(chainRoute('M13/d2', 'p1'), { kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'M13', item: { kind: 'decision', n: 2 } });
    assert.equal(chainRoute('M13/d2', 'p1')?.drawer, undefined);
    assert.equal(chainRoute('nope', 'p1'), undefined);
  });

  test('chain-kind: the kind mark sits beside the status chip, with no effort or size; the chain shows under the steps', () => {
    const page = renderToStaticMarkup(<SlicePage bridge={bridge} entry={from('07', { kind: 'bug', fromDecision: 'v1/d2' })} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} projectRoot="/w" onChain={noop} />);
    assert.match(page, /<span class="k-chip[^"]*">[^<]*<\/span><span class="k-kd k-kd-bug" role="img" aria-label="bug"/);
    assert.doesNotMatch(page, /effort|size:/i);
    assert.ok(page.indexOf('Came from') < page.indexOf('k-tabs'), 'the chain is above the tabs');
    assert.match(page, /Came from.*Decision v1\/d2/, 'its id until the trace arrives');
    const plain = renderToStaticMarkup(<SlicePage bridge={bridge} entry={entry('07')} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.doesNotMatch(plain, /Came from/, 'no chain without a project folder to read it from');
  });
});
