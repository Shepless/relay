import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import { FakeNode, noop } from './routerTestDom';

export { noop };
export const NOW = new Date(2026, 10, 20, 18, 0).getTime();

export function click(node: FakeNode) {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

export function setTextareaValue(textarea: FakeNode, text: string) {
  const protoDescriptor = Object.getOwnPropertyDescriptor(FakeNode.prototype, 'value');
  if (protoDescriptor?.set) {
    protoDescriptor.set.call(textarea, text);
  } else {
    textarea.value = text;
  }
  textarea.selectionStart = text.length;
  textarea.selectionEnd = text.length;
  textarea.dispatchEvent({ type: 'input', bubbles: true });
}

export const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

export function makeSlice(file: string, title: string, extra: Partial<PlanSlice> = {}): PlanSlice {
  return {
    specPath: `.relay/milestones/M5/${file}`,
    specFile: file,
    title,
    hasSpec: true,
    step: 1,
    needs: [],
    unlocks: [],
    status: 'agreed',
    checked: false,
    blockedOn: [],
    acceptance: { total: 2 },
    report: null,
    noTests: false,
    runId: null,
    sessionId: null,
    line: 'Plan · ready to build',
    ...extra,
  };
}

export function makePlan(): Plan {
  const s1 = makeSlice('01-routes.md', 'Router URLs');
  const s2 = makeSlice('02-tabs.md', 'Split Settings');
  const milestone: PlanMilestone = {
    id: 'M5',
    tag: 'M5',
    title: 'Web Navigation',
    status: 'In progress',
    tone: 'working',
    hint: '',
    summary: [],
    roadmapPath: '.relay/milestones/M5/roadmap.md',
    total: 2,
    done: 0,
    canPlan: false,
    ready: [s1.specPath, s2.specPath],
    serial: false,
    next: null,
    planning: null,
    slices: [s1, s2],
    record: { branch: 'milestone/M5', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
  };
  return {
    title: 'Demo Roadmap',
    hasRoadmap: true,
    hasProject: true,
    planning: null,
    parallel: true,
    limit: 3,
    check: 'npm test',
    problems: [],
    total: 2,
    done: 0,
    milestones: [milestone],
    core: { on: true, main: 'main', baseline: null, need: null, outside: [] },
  };
}

export function createShellBridge(opts: { projectId?: string; drafts?: Record<string, string>; dashboard?: unknown; fileHistory?: unknown[]; /** Lead's chat holds a reply that touched milestone M5 (a link under it). */ reply?: boolean; onHost?: (name: HostRequestName, params: unknown) => void } = {}) {
  const serverDrafts = new Map<string, string>(Object.entries(opts.drafts ?? {}));
  const samplePlan = makePlan();
  if (opts.dashboard) {
    samplePlan.milestones[0].slices[0] = {
      ...samplePlan.milestones[0].slices[0],
      status: 'building',
      runId: 'run-q',
      chatId: 'chat-q',
      record: { state: 'building', runId: 'run-q', reason: null, branch: null, baseBranch: null, worktree: null, mergeCommit: null, mergedAt: null, startedAt: NOW, attempts: 1 } as never,
    };
  }
  const projectsPayload = {
    shown: opts.projectId ?? 'proj-1',
    project: opts.projectId ?? 'proj-1',
    projects: [
      { id: 'proj-1', name: 'Demo', root: '/work/demo', up: true, needs: 0, working: 0, problem: null },
      { id: 'proj-2', name: 'Second', root: '/work/second', up: true, needs: 0, working: 0, problem: null },
    ],
  };

  const viewSnapshots: Record<string, unknown> = {
    plan: samplePlan,
    dashboard: opts.dashboard ?? { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] },
    ...(opts.fileHistory ? { 'fileHistory:src/index.ts': opts.fileHistory } : {}),
    proposals: [],
    sessions: [
      { id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true },
    ],
    projectChat: { sessionId: 'lead-1', agent: 'Lead', problem: null },
    adding: null,
    team: {
      runners: ['Claude Code'],
      topics: [],
      agents: [
        { name: 'Lead', description: 'Coordinator', icon: null, effort: null, mode: null, tier: 'deep', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: 'auto', isDefault: true, nativeSubagents: true, source: 'builtin', canReset: false, checks: [] },
        { name: 'Coder', description: 'Builder', icon: null, effort: null, mode: null, tier: 'standard', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: 'auto', isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [] },
      ],
      catalog: {},
    },
    subs: [{ name: 'Claude Code', runnerKind: 'claude', command: 'npx', args: [], limits: [], signedIn: true, status: 'ok' }],
    knowledge: { topics: [{ name: 'architecture', title: 'Architecture', scope: 'project', files: [], owners: [], agents: [], upkeep: null, given: [] }] },
    git: { branch: 'main', main: 'main', ahead: 0, behind: 0, dirty: [], commits: [] },
    health: { now: [], earlier: [], checkedAt: NOW, file: null },
    productServices: [],
    product: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false } },
  };

  const bridge: Bridge = {
    remembered: undefined,
    resetEpoch: 0,
    request: async (name: string, params: any) => {
      if (name === 'session.transcript') {
        const sid = String(params?.sessionId ?? 'lead-1');
        return {
          ok: true,
          value: {
            session: { id: sid, agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null },
            turns: opts.reply ? [{ id: 't1', sessionId: sid, ordinal: 1, source: 'user', state: 'ended', stopReason: null, createdAt: NOW, startedAt: NOW, endedAt: NOW, treeBefore: null, treeAfter: null }] : [],
            items: opts.reply
              ? [
                  { kind: 'user_message', payload: { text: 'plan M5' } },
                  { kind: 'assistant_message', payload: { text: 'M5 is planned.' } },
                  { kind: 'notice', payload: { noticeKind: 'touched', touched: [{ kind: 'milestone', id: 'M5' }] } },
                ].map((one, at) => ({ sessionId: sid, itemId: `i${at + 1}`, turnId: 't1', ordinal: at + 1, revision: 1, hidden: false, createdAt: NOW, updatedAt: NOW, ...one }))
              : [],
            draft: serverDrafts.get(sid) ?? '',
            nextBefore: null,
          },
        } as never;
      }
      if (name === 'session.setDraft') {
        serverDrafts.set(String(params?.sessionId), String(params?.text ?? ''));
        return { ok: true, value: {} } as never;
      }
      if (name === 'session.workers') {
        return { ok: true, value: [] } as never;
      }
      if (name === 'session.work') {
        return {
          ok: true,
          value: {
            sessionId: String(params?.sessionId ?? 'lead-1'),
            title: 'Lead',
            runId: null,
            active: false,
            root: { sessionId: String(params?.sessionId ?? 'lead-1'), agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] },
            loops: [],
            updatedAt: NOW,
            stage: 'your_turn',
            why: '',
            asks: false,
            asking: [],
            startedAt: NOW,
            endedAt: null,
          },
        } as never;
      }
      if (name === 'agents.list') {
        return { ok: true, value: [{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }] } as never;
      }
      return { ok: true, value: {} } as never;
    },
    host: async (name: HostRequestName, params: unknown) => {
      opts.onHost?.(name, params);
      if (name === 'host.said.get') {
        return { ok: true, value: { messages: [] } } as never;
      }
      if (name === 'host.setup.get') {
        return { ok: true, value: { root: '/work/demo', open: false, openedAt: 0, hidden: false, items: [] } } as never;
      }
      if (name === 'host.run.get') {
        return { ok: true, value: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false } } } as never;
      }
      if (name === 'host.app.get') {
        return { ok: true, value: { startAtLogin: true, notify: true } } as never;
      }
      if (name === 'host.theme.get') {
        return { ok: true, value: { theme: 'original' } } as never;
      }
      if (name === 'host.release.settings') {
        return { ok: true, value: { byItself: false, pullRequests: false, recipe: null, proved: '', saved: null, suggestion: null } } as never;
      }
      if (name === 'host.tests.get') {
        return { ok: true, value: { last: null, budgetMinutes: 3, command: 'npm test', over: false } } as never;
      }
      if (name === 'host.team.get') {
        return {
          ok: true,
          value: {
            runners: ['Claude Code'],
            agents: [
              { name: 'Lead' },
              { name: 'Coder' },
            ],
            catalog: {},
          },
        } as never;
      }
      if (name === 'host.team.read') {
        return {
          ok: true,
          value: {
            edit: {
              name: 'Lead',
              own: { agent: 'Claude Code', model: 'fable' },
              effective: { agent: 'Claude Code', model: 'fable' },
              instructions: 'Lead instructions.',
              source: 'builtin',
            },
          },
        } as never;
      }
      if (name === 'host.window.get') {
        return { ok: true, value: {} } as never;
      }
      if (name === 'host.viewer.inRelay') {
        const reqPath = (params as { path?: string } | undefined)?.path ?? 'src/index.ts';
        return { ok: true, value: { file: reqPath, src: 'file:///work/demo/' + reqPath, pdfWorker: '' } } as never;
      }
      return { ok: true, value: {} } as never;
    },
    peekView: (view: string) => viewSnapshots[view],
    watchView: (view: string, listener: (value: unknown) => void) => {
      if (view !== 'none' && view in viewSnapshots) {
        listener(viewSnapshots[view]);
      }
      return noop;
    },
    layer: () => ({ settle: noop }),
    onChanges: () => noop,
    onStream: () => noop,
    on: () => noop,
    onRefresh: () => noop,
    onShow: () => noop,
    onShowFile: () => noop,
    onShowSection: () => noop,
    onShowSlice: () => noop,
    onSay: () => noop,
    onAsk: () => noop,
    onSettled: () => noop,
    answer: noop,
    slow: noop,
    wantModels: noop,
    failed: noop,
    showing: noop,
  };

  return { bridge, projectsPayload, serverDrafts };
}
