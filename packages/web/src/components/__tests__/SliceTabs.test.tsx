// @vitest-environment jsdom
import { sliceStatusOf, type RpcOutput, type SessionId, type SliceId } from '@relay-v3/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { SliceTabPanel, type Run, type SliceTab } from '../SliceTabs';

type Detail = RpcOutput<'pipeline.slice'>;

function render(tab: SliceTab, runs: Run[] = [], overrides: Partial<Detail> = {}, headCommit?: string) {
  const detail: Detail = {
    sliceId: 'slice' as SliceId, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, currentStep: 'test', workflowSlug: 'feature',
    steps: [], tasksDone: [], evidence: [], more: false,
    checks: [{ checkId: 'rail', n: 1, status: 'unknown', reason: 'Run `test`', evidence: [], ruledAt: 1, ruledBy: 'review' }],
    revisions: [],
    events: [5, 11].map(at => ({ kind: 'step', detail: 'active', at })),
    ...overrides,
  };
  const socket = new RelaySocket(() => ({ send() {}, close() {} }), { timer: () => () => undefined });
  const host = document.createElement('div');
  try {
    host.innerHTML = renderToStaticMarkup(<TransportProvider socket={socket}>
      <SliceTabPanel projectId="project" tab={tab} notice={null} branch={null} detail={detail} status={sliceStatusOf(detail)}
        diff={headCommit ? { source: 'worktree', baseCommit: null, headCommit, worktree: null, totalFiles: 3, truncatedFiles: true,
          totalAdditions: 0, totalDeletions: 0, slices: [], files: [] } : null}
        plan={'## Outcome\n\nUse `S1`\n\n## Tasks\n\n- [ ] Add `rail`\n\n## Acceptance\n\n- [ ] Show `node` (proof: tests | id: rail)'}
        runs={runs} deps={[]} onOpenSlice={() => undefined} onError={() => undefined} onOpenTranscript={() => undefined} />
    </TransportProvider>);
    return host;
  } finally {
    socket.close();
  }
}

test('Plan and Checks keep code spans inside matte sections', () => {
  const codes = (tab: SliceTab) => Array.from(render(tab).querySelectorAll('section.bg-card.border-hairline code'), code => code.textContent);
  expect(codes('plan')).toEqual(['S1', 'rail', 'node']);
  expect(codes('checks')).toContain('test');
});

test('Timeline connects S1 nodes, keeps unmatched history and puts model and transcript together', () => {
  const timeline = render('timeline', [{
    runId: 'run' as Run['runId'], sliceId: null, sessionId: null, step: 'test', startedAt: 10, endedAt: null, status: 'running',
    steps: [
      { name: 'build', type: 'agent', status: 'succeeded', startedAt: 10, endedAt: 10010, sessionId: 'session' as SessionId,
        model: 'sonnet', runner: 'claude', effort: 'high', inputTokens: 100 },
      { name: 'test', type: 'command', status: 'running', startedAt: 10010 },
    ],
  }]);
  expect(timeline.textContent?.match(/Step · active/g)).toHaveLength(1);
  const nodes = timeline.querySelectorAll('[data-step] .size-4[data-tone]');
  expect(Array.from(nodes, node => node.getAttribute('data-tone'))).toEqual(['done', 'active']);
  const header = timeline.querySelector('[data-step="build"] header')!;
  expect(header.querySelector('[data-provider-logo="claude"]')).toBeTruthy();
  expect(header.textContent).toContain('Buildsonnet · high10sTranscript');
  expect(header.lastElementChild?.classList.contains('ml-auto')).toBe(true);
  expect(timeline.querySelector('[data-step-tokens]')?.parentElement?.parentElement?.className).toContain('ring-0');
});

test('Timeline marks only the current owner gate as held without a gate dispatch', () => {
  const timeline = render('timeline', [{
    runId: 'run' as Run['runId'], sliceId: null, sessionId: null, step: 'test', startedAt: 10, endedAt: null, status: 'running',
    steps: [{ name: 'test', type: 'command', status: 'succeeded', startedAt: 11, endedAt: 20 }],
  }], {
    currentStep: 'human_gate', hold: { code: 'waiting_owner', reason: 'Waiting for approval at human_gate', since: 20 },
    events: [20, 5].map(at => ({ kind: 'gate', detail: 'active', at })),
  });
  expect(timeline.querySelector('[data-step="test"] + [data-step="human_gate"] [data-tone="needs_user"]')).toBeTruthy();
  expect(timeline.textContent).toContain('At gate');
  expect(timeline.textContent).not.toContain('Running');
  expect(timeline.textContent?.match(/Gate · active/g)).toHaveLength(1);
});

test('Timeline pairs the current diff count and short commit only on the latest successful edit', () => {
  const build = { name: 'build', type: 'agent', status: 'succeeded', startedAt: 11 };
  const runs: Run[] = [{
    runId: 'current' as Run['runId'], sliceId: null, sessionId: null, step: 'test', startedAt: 10, endedAt: null, status: 'running',
    steps: [build, { name: 'repair', type: 'repair', status: 'succeeded', startedAt: 12 },
      { name: 'test', type: 'command', status: 'running', startedAt: 13 }],
  }, {
    runId: 'past' as Run['runId'], sliceId: null, sessionId: null, step: 'build', startedAt: 1, endedAt: 9, status: 'stopped',
    steps: [{ ...build, startedAt: 2 }],
  }];
  const revision = { n: 2, at: 10, commit: 'abcdef123', current: true, met: 0, total: 1, outcome: null, outcomeText: null };
  const detail = { revisions: [revision, { ...revision, n: 1, at: 1, current: false, commit: '123456789' }] };
  const timeline = render('timeline', runs, detail, revision.commit);
  const commit = timeline.querySelector('[data-step="repair"] code');
  expect(commit?.textContent).toBe('abcdef1');
  expect(commit?.parentElement?.textContent).toContain('3 files changed');
  expect(timeline.textContent?.match(/files changed/g)).toHaveLength(1);
  expect(timeline.querySelector('[data-step="build"] code')?.textContent).toBe('1234567');
  expect(render('timeline', runs, detail, 'other').textContent).not.toContain('files changed');
});
