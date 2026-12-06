import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { Plan } from '../../../src/shared/contracts/plan';
import { NOW, MIN, noop, plan } from './shellTestFixtures';

// Shared fixtures for the shell screen tests (shell*.test.tsx): the sample plan and its slices, a fake bridge,
// and the small fake DOM the Spatial Focus tests mount the whole app into. A plain module, imported, never copied.

export { noop, MIN, NOW, record, slice, slices, milestone, plan, entries, entry, event, history, sliceAct, bridge } from './shellTestFixtures';
export { createSpatialDom } from './shellTestDom';

export function makeShellTestBridge(extra: { plan?: Plan; dashboard?: Partial<Dashboard>; requests?: string[] } = {}) {
  const samplePlan = extra.plan ?? plan();
  const views: Record<string, unknown> = {
    plan: samplePlan,
    dashboard: {
      needsYou: [{ kind: 'answer', text: 'Pick?', question: 'Keep strip per project?', own: true, agent: 'Coder', sessionId: 's-q', chatId: 's-q', runId: 'r-q', questionId: 'q1', gateId: null, at: NOW - MIN, options: [{ id: 'a', label: 'Yes' }] }],
      yourTurn: [], now: [], recent: [], usage: [],
      ...extra.dashboard,
    },
    proposals: [],
    sessions: [{ id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/w', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true }],
    projectChat: { sessionId: 'lead-1', agent: 'Lead', problem: null },
    adding: null,
    productServices: [],
    product: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: 'http://127.0.0.1:3000', reason: null, copied: false } },
    git: { branch: 'main', main: 'main', ahead: 0, behind: 0, dirty: [], commits: [] },
    knowledge: { topics: [] },
    team: { runners: [], topics: [], agents: [], catalog: {} },
    subs: [],
    health: { now: [], earlier: [], checkedAt: NOW, file: null },
  };
  const b = {
    request: async (name: string) => {
      extra.requests?.push(name);
      if (name === 'session.transcript') {
        return { ok: true, value: { session: { id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/w', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null }, turns: [], items: [], draft: '', nextBefore: null } };
      }
      if (name === 'session.workers') {
        return { ok: true, value: [] };
      }
      if (name === 'session.work') {
        return { ok: true, value: { sessionId: 'lead-1', title: 'Lead', runId: null, active: false, root: { sessionId: 'lead-1', agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] }, loops: [], updatedAt: NOW, stage: 'your_turn', why: '', asks: false, asking: [], startedAt: NOW, endedAt: null } };
      }
      if (name === 'agents.list') {
        return { ok: true, value: [{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }] };
      }
      return { ok: true, value: {} };
    },
    host: async (name: HostRequestName, params: any) => {
      if (name === 'host.window.get') {
        return { ok: true, value: {} };
      }
      if (name === 'host.setup.get') {
        return { ok: true, value: { root: '/w', open: false, openedAt: 0, hidden: false, items: [] } };
      }
      if (name === 'host.run.get') {
        return { ok: true, value: views.product };
      }
      if (name === 'host.viewer.inRelay') {
        return { ok: true, value: { file: params?.path ?? 'a.ts', src: 'const x = 1;', pdfWorker: '' } };
      }
      if (name === 'host.team.get') {
        return { ok: true, value: { runners: ['Claude Code'], agents: [{ name: 'Lead' }], catalog: {} } };
      }
      if (name === 'host.app.get') {
        return { ok: true, value: { startAtLogin: true, notify: true } };
      }
      if (name === 'host.theme.get') {
        return { ok: true, value: { theme: 'original' } };
      }
      return { ok: true, value: {} };
    },
    peekView: (v: string) => views[v],
    watchView: (v: string, fn: (val: unknown) => void) => {
      if (v !== 'none' && v in views) {
        fn(views[v]);
      }
      return noop;
    },
    onChanges: () => noop, onStream: () => noop, on: () => noop, onRefresh: () => noop,
    onShow: () => noop, onShowFile: () => noop, onShowSection: () => noop, onShowSlice: () => noop,
    onSay: () => noop, onAsk: () => noop, onSettled: () => noop, wantModels: noop,
  };
  return b as never;
}
