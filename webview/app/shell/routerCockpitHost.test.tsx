import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { connect } from '../bridge';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import type * as IndexMod from '../index';
import type * as WebClientMod from '../webClient';
import { FakeNode, installFakeDom } from './routerTestDom';
import { NOW, click, flushMicrotasks, makePlan, noop, setTextareaValue } from './routerTestKit';

suite('Shell React Router navigation, rail reorganization, drawers, and fallbacks', () => {
  let dom: ReturnType<typeof installFakeDom>;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    dom = installFakeDom('vscode-webview:');
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(container as unknown as Element);
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    delete dom.win.relayApp;
    registerHostAdapter(null);
    dom.restore();
  });

  const railButtonByLabel = (label: string) => {
    const found = container.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb') && node.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent === label)[0];
    assert.ok(found, `Expected rail button "${label}"`);
    return found;
  };

  test('CockpitHost + AppRouter (http:) keeps bridge resetEpoch, RelayRoot mount, and unsent drafts across intra-project popstate and only resets on project change', async () => {
    const savedLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const savedHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
    const savedWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const sentFrames: Array<Record<string, unknown>> = [];
    const sockets: any[] = [];
    const entries: Array<{ state: unknown; url: string }> = [{ state: { idx: 0 }, url: '/p/proj-1' }];
    let histIdx = 0;

    const syncLocationFrom = (url: string) => {
      const parsed = new URL(url, 'http://localhost');
      dom.win.location.pathname = parsed.pathname;
      dom.win.location.search = parsed.search;
    };

    dom.win.location.protocol = 'http:';
    syncLocationFrom('/p/proj-1');
    dom.win.location.assign = noop;
    dom.win.location.reload = noop;
    dom.win.navigator = {};
    dom.win.localStorage = { getItem: () => null, setItem: noop, removeItem: noop };
    const docRoot = dom.doc.documentElement;
    docRoot.dataset.relayWeb = '1';
    dom.win.history = {
      get state() {
        return entries[histIdx]?.state ?? null;
      },
      pushState(state: unknown, _title: string, url?: string) {
        if (url) {
          entries.splice(histIdx + 1);
          entries.push({ state, url });
          histIdx = entries.length - 1;
          syncLocationFrom(url);
        }
      },
      replaceState(state: unknown, _title: string, url?: string) {
        entries[histIdx] = { state, url: url ?? entries[histIdx].url };
        if (url) {
          syncLocationFrom(url);
        }
      },
      go(delta: number) {
        const nextIdx = histIdx + delta;
        if (nextIdx >= 0 && nextIdx < entries.length) {
          histIdx = nextIdx;
          syncLocationFrom(entries[histIdx].url);
          dom.doc.dispatchEvent({ type: 'popstate', state: entries[histIdx].state });
        }
      },
    };
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              ch: 'projects',
              value: {
                shown: 'proj-1',
                project: 'proj-1',
                projects: [
                  { id: 'proj-1', name: 'Demo', root: '/work/demo', up: true, needs: 0, working: 0, problem: null },
                  { id: 'proj-2', name: 'Second', root: '/work/second', up: true, needs: 0, working: 0, problem: null },
                ],
              },
            }),
          });
        });
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sentFrames.push(msg);
        if (msg.ch === 'main' && msg.data && typeof msg.data === 'object') {
          const inner = msg.data as { type?: string; id?: number; name?: string; params?: { sessionId?: string } };
          if (inner.type === 'request' && typeof inner.id === 'number') {
            const reply = (value: unknown) =>
              queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ ch: 'main', data: { type: 'response', id: inner.id, response: { ok: true, value } } }) }));
            if (inner.name === 'session.transcript') {
              reply({ session: { id: inner.params?.sessionId ?? 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null }, turns: [], items: [], draft: '', nextBefore: null });
            } else if (inner.name === 'session.workers') {
              reply([]);
            } else if (inner.name === 'session.work') {
              reply({ sessionId: 'lead-1', title: 'Lead', runId: null, active: false, root: { sessionId: 'lead-1', agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] }, loops: [], updatedAt: NOW, stage: 'your_turn', why: '', asks: false, asking: [], startedAt: NOW, endedAt: null });
            } else if (inner.name === 'host.setup.get') {
              reply({ root: '/work/demo', open: false, openedAt: 0, hidden: false, items: [] });
            } else if (inner.name === 'host.run.get') {
              reply({ recipe: null, problem: null, targets: [], backups: [], run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false } });
            } else if (inner.name === 'host.team.get') {
              reply({ runners: ['Claude Code'], agents: [{ name: 'Lead' }], catalog: {} });
            } else if (inner.name === 'agents.list') {
              reply([{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }]);
            } else {
              reply({});
            }
          }
        }
      }
      close() {}
    }

    Object.defineProperty(globalThis, 'location', { value: dom.win.location, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'history', { value: dom.win.history, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: dom.win.navigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: dom.win.localStorage, configurable: true, writable: true });
    registerHostAdapter(null);

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { installWebClient } = require('../webClient') as typeof WebClientMod;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { AppRouter, CockpitHost } = require('../index') as typeof IndexMod;

      assert.equal(installWebClient({ projectId: 'proj-1', everyProject: false }), true);
      const bridge = connect();

      const sock = sockets[0];
      await act(async () => {
        root.render(
          <AppRouter>
            <CockpitHost bridge={bridge} popped={false} initial={{ projectId: 'proj-1', everyProject: false }} />
          </AppRouter>,
        );
        await flushMicrotasks(8);
      });

      // Push initial watched project snapshots over fake WebSocket
      await act(async () => {
        const emitView = (view: string, value: unknown) =>
          sock.onmessage?.({ data: JSON.stringify({ ch: 'main', data: { type: 'view', view, version: 1, value } }) });
        emitView('plan', makePlan());
        emitView('dashboard', { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] });
        emitView('proposals', []);
        emitView('sessions', [{ id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true }]);
        emitView('projectChat', { sessionId: 'lead-1', agent: 'Lead', problem: null });
        emitView('adding', null);
        await flushMicrotasks(8);
      });

      const composer = container.querySelector('[aria-label="Message"]');
      assert.ok(composer, 'Lead composer mounted inside CockpitHost + BrowserRouter');
      await act(async () => {
        setTextareaValue(composer, 'BrowserRouter intra-project draft');
      });

      const resetCallsBefore = sentFrames.filter((f) => f.ch === 'projects:switch').length;
      const epochBefore = bridge.resetEpoch ?? 0;
      const hostWindowGetCount = () =>
        sentFrames.filter(
          (f) => f.ch === 'main' && typeof f.data === 'object' && f.data !== null && (f.data as { name?: string }).name === 'host.window.get',
        ).length;
      const windowGetsBefore = hostWindowGetCount();

      // Navigate within proj-1 (Lead -> Roadmap) and back via Browser Back (popstate)
      await act(async () => {
        click(railButtonByLabel('Roadmap'));
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1/roadmap');
      assert.equal(hostWindowGetCount(), windowGetsBefore, 'Navigation within project does not re-call host.window.get');

      await act(async () => {
        dom.win.history.go(-1);
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore, 'Intra-project popstate must not call bridge.reset()');
      assert.equal(sentFrames.filter((f) => f.ch === 'projects:switch').length, resetCallsBefore, 'Intra-project popstate must not resend projects:switch');
      assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'BrowserRouter intra-project draft', 'Unsent draft survives popstate');

      // Navigate to global /agents and Back via popstate -> still same project scope
      await act(async () => {
        click(railButtonByLabel('Agents'));
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/agents');
      await act(async () => {
        dom.win.history.go(-1);
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore, 'Returning from /agents via popstate must not reset bridge');

      // Cross-project switchTo('proj-2') notifies webClient, resets bridge once, and pushes history
      await act(async () => {
        (dom.win.relayApp as { projects: { switchTo(to: string): void } }).projects.switchTo('proj-2');
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-2');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore + 1, 'Cross-project switch must call bridge.reset() once');
      assert.ok(sentFrames.some((f) => f.ch === 'projects:switch' && f.to === 'proj-2'));

      // Browser Back from /p/proj-2 -> /p/proj-1 triggers cross-project switch back to proj-1
      await act(async () => {
        dom.win.history.go(-1);
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore + 2);
      assert.ok(sentFrames.some((f) => f.ch === 'projects:switch' && f.to === 'proj-1'));
    } finally {
      sockets.length = 0;
      const restoreProp = (name: string, desc: PropertyDescriptor | undefined) => {
        if (desc) {
          Object.defineProperty(globalThis, name, desc);
        } else {
          delete (globalThis as any)[name];
        }
      };
      restoreProp('location', savedLoc);
      restoreProp('history', savedHist);
      restoreProp('WebSocket', savedWs);
      restoreProp('navigator', savedNav);
      restoreProp('localStorage', savedStorage);
      delete dom.win.relayApp;
      registerHostAdapter(null);
    }
  });
});
