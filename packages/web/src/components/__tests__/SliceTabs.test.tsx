// @vitest-environment jsdom
import { sliceStatusOf, type RpcOutput, type SessionId, type SliceId } from '@relay-v3/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { SliceTabPanel, type Run, type SliceTab } from '../SliceTabs';

function render(tab: SliceTab, runs: Run[] = []) {
  const detail: RpcOutput<'pipeline.slice'> = {
    sliceId: 'slice' as SliceId, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, currentStep: 'test', workflowSlug: 'feature',
    steps: [], tasksDone: [], evidence: [], more: false,
    checks: [{ checkId: 'rail', n: 1, status: 'unknown', reason: 'Run `test`', evidence: [], ruledAt: 1, ruledBy: 'review' }],
    revisions: [{ n: 1, at: 10, commit: 'abcdef123', current: true, met: 0, total: 1, outcome: null, outcomeText: null }],
    events: [5, 11].map(at => ({ kind: 'step', detail: 'active', at })),
  };
  const socket = new RelaySocket(() => ({ send() {}, close() {} }), { timer: () => () => undefined });
  const host = document.createElement('div');
  try {
    host.innerHTML = renderToStaticMarkup(<TransportProvider socket={socket}>
      <SliceTabPanel projectId="project" tab={tab} notice={null} branch={null} detail={detail} status={sliceStatusOf(detail)}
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
      { name: 'gate', type: 'gate', status: 'waiting', startedAt: 10011 },
    ],
  }]);
  expect(timeline.textContent?.match(/Step · active/g)).toHaveLength(1);
  expect(timeline.querySelector('code')?.textContent).toBe('abcdef1');
  const nodes = timeline.querySelectorAll('[data-step] .size-4[data-tone]');
  expect(Array.from(nodes, node => node.getAttribute('data-tone'))).toEqual(['done', 'active', 'needs_user']);
  const header = timeline.querySelector('[data-step="build"] header')!;
  expect(header.querySelector('[data-provider-logo="claude"]')).toBeTruthy();
  expect(header.textContent).toContain('Buildsonnet · high10sTranscript');
  expect(header.lastElementChild?.classList.contains('ml-auto')).toBe(true);
  expect(timeline.querySelector('[data-step-tokens]')?.parentElement?.parentElement?.className).toContain('ring-0');
});
