import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from 'react-router';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { RelayRoot } from './Shell';
import { chatCacheOf } from '../chat/ChatView';
import { FakeNode, installFakeDom } from './routerTestDom';
import { NOW, click, createShellBridge, flushMicrotasks, noop, setTextareaValue } from './routerTestKit';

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

  function installProjects(payload: unknown) {
    dom.win.relayApp = {
      projects: {
        get: () => payload,
        on: () => noop,
        switchTo: undefined,
        add: noop,
        line: () => ({ postMessage: noop, onMessage: noop, getState: () => null, setState: noop }),
      },
    };
  }

  function createProbe(ref: { current: { path: string; type: string; back(): void; forward(): void; go(url: string): void } | null }) {
    return function RouterProbe() {
      const loc = useLocation();
      const navType = useNavigationType();
      const nav = useNavigate();
      ref.current = {
        path: `${loc.pathname}${loc.search}`,
        type: navType,
        back: () => nav(-1),
        forward: () => nav(1),
        go: (url: string) => nav(url),
      };
      return null;
    };
  }

  const railButtonsIn = (group: 'project' | 'global') => {
    const groupNode = container.findAll((node) => node.getAttribute('data-rail-group') === group)[0];
    assert.ok(groupNode, `Expected [data-rail-group="${group}"]`);
    return groupNode.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb'));
  };

  const railButtonByLabel = (label: string) => {
    const found = container.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb') && node.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent === label)[0];
    assert.ok(found, `Expected rail button "${label}"`);
    return found;
  };

  test('deep links open exact views, invalid/deleted IDs fall back via replace, and unsent chat drafts survive Back/Forward', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    // Deep link to App Preview > How it runs
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1/preview/how']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/preview/how');
    assert.equal(dom.doc.title, 'How It Runs · App Preview · Demo · Relay');
    const howTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'How it runs')[0];
    assert.equal(howTab?.getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('npm start'));

    // Invalid project ID falls back via replace to first valid project
    await act(async () => {
      probe.current.go('/p/deleted-proj/board');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(probe.current.type, 'REPLACE');

    // Deleted slice drawer falls back via replace to base route without drawer
    await act(async () => {
      probe.current.go('/p/proj-1/board?slice=.relay%2Fmilestones%2FM5%2F99-gone.md');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board');
    assert.equal(probe.current.type, 'REPLACE');

    // An old `?milestone=` link, on any project page, becomes the Roadmap at that milestone via replace (no drawer)
    await act(async () => {
      probe.current.go('/p/proj-1/git?milestone=M5');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap/M5');
    assert.equal(probe.current.type, 'REPLACE');
    assert.equal(container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Milestone')[0], undefined, 'no milestone drawer');

    // A milestone no longer in the plan shows the default one, via replace
    await act(async () => {
      probe.current.go('/p/proj-1/roadmap/M99');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');
    assert.equal(probe.current.type, 'REPLACE');

    // The Lead strip's milestone opens it on the Roadmap
    await act(async () => {
      probe.current.go('/p/proj-1');
      await flushMicrotasks();
    });
    const moreOnLead = container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('Open more'))[0];
    assert.ok(moreOnLead, 'the Lead strip has Open more…');
    await act(async () => {
      click(moreOnLead);
      await flushMicrotasks();
    });
    const stripMilestone = container.findAll((n) => n.className === 'k-st-ms')[0];
    assert.ok(stripMilestone, 'the Lead strip lists M5');
    await act(async () => {
      click(stripMilestone);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap/M5');
    assert.equal(probe.current.type, 'PUSH');

    // Missing agent falls back via replace to /agents
    await act(async () => {
      probe.current.go('/agents/GhostAgent');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/agents');
    assert.equal(probe.current.type, 'REPLACE');

    // Navigate to Lead (/p/proj-1), type an unsent draft, navigate to Roadmap, and hit Back -> draft is preserved
    await act(async () => {
      click(railButtonByLabel('Lead'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    const composer = container.querySelector('[aria-label="Message"]');
    assert.ok(composer, 'Lead composer mounted');
    await act(async () => {
      setTextareaValue(composer, 'Unsent Lead draft across navigation');
    });
    assert.equal(composer.value, 'Unsent Lead draft across navigation');
    assert.equal(chatCacheOf(bridge).drafts.get('lead-1'), 'Unsent Lead draft across navigation', 'draft cached on type');

    await act(async () => {
      click(railButtonByLabel('Roadmap'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    const restored = container.querySelector('[aria-label="Message"]');
    assert.ok(restored, 'Lead composer re-mounted after Back');
    assert.equal(restored.value, 'Unsent Lead draft across navigation');

    await act(async () => {
      probe.current.forward();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');
  });

  test('lastScope persists proj-2 and all sentinel across /agents refresh and deleted-project fallback calls switchTo', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    const switchCalls: Array<[string, string | undefined, { history?: boolean; replace?: boolean } | undefined]> = [];
    dom.win.relayApp = {
      projects: {
        get: () => projectsPayload,
        on: () => noop,
        switchTo: (to: string, open?: string, opts?: { history?: boolean; replace?: boolean }) => {
          switchCalls.push([to, open, opts]);
        },
        add: noop,
        line: () => ({ postMessage: noop, onMessage: noop, getState: () => null, setState: noop }),
      },
    };
    dom.win.sessionStorage.setItem('relay.lastProjectId', 'proj-2');
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    // Refreshing /agents with server fallback projectId="proj-1" restores proj-2 from sessionStorage
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/agents']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Lead', 'App Preview', 'Roadmap', 'Knowledge', 'Git', 'Project Settings'],
    );
    assert.equal(container.findAll((n) => n.className.includes('rl-switch-name') || n.textContent.includes('Second')).length > 0, true);

    // Visiting /all persists 'all' sentinel so moving to /agents stays inAllMode instead of resurrecting props.projectId
    await act(async () => {
      probe.current.go('/all');
      await flushMicrotasks();
    });
    assert.equal(dom.win.sessionStorage.getItem('relay.lastProjectId'), 'all');
    await act(async () => {
      probe.current.go('/agents');
      await flushMicrotasks();
    });
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Home'],
    );

    // Invalid project ID fallback calls switchTo with { history: false } and replaces route to first valid project
    await act(async () => {
      probe.current.go('/p/deleted-proj/board');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(probe.current.type, 'REPLACE');
    assert.ok(switchCalls.some(([to, , opts]) => to === 'proj-1' && opts?.history === false));
  });

  test('a reply link to a milestone opens it on the Roadmap, not in a drawer', async () => {
    const { bridge, projectsPayload } = createShellBridge({ reply: true });
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
      await flushMicrotasks();
    });
    const link = container.findAll((n) => n.tagName === 'A' && n.className.includes('c-chip') && n.textContent.includes('Web Navigation'))[0];
    assert.ok(link, 'the reply has a link to the milestone');
    await act(async () => {
      click(link);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap/M5');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(container.findAll((n) => n.getAttribute('role') === 'dialog').length, 0, 'no drawer');
  });

  test('Needs you question cards open ?need= drawer with single SlideOver and close on Browser Back; FileModal tab syncs ?file=&tab=history via replace', async () => {
    const dashboard = {
      needsYou: [
        {
          kind: 'answer',
          text: 'Pick approach?',
          question: 'Pick approach for routing?',
          own: true,
          agent: 'Lead',
          sessionId: 'chat-q',
          chatId: 'chat-q',
          runId: 'run-q',
          questionId: 'q1',
          gateId: null,
          at: NOW - 60_000,
          options: [{ id: 'a', label: 'Option A' }],
        },
      ],
      yourTurn: [],
      now: [],
      recent: [],
      usage: [],
    };
    const { bridge, projectsPayload } = createShellBridge({
      dashboard,
      fileHistory: [{ at: NOW - 30_000, who: 'Coder', slice: '.relay/milestones/M5/01-routes.md', why: 'Updated routes' }],
    });
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });

    // Click the Needs-you row in Lead's context strip -> pushes ?need=slice:... and mounts single SlideOver (<QuestionDrawer>)
    const side = container.findAll((n) => n.className.split(/\s+/).includes('k-side'))[0];
    const qCard = side?.findAll((n) => n.tagName === 'BUTTON' && n.className.split(/\s+/).includes('k-st-row'))[0];
    assert.ok(qCard, 'Question card rendered');
    await act(async () => {
      click(qCard);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1?need=slice%3A.relay%2Fmilestones%2FM5%2F01-routes.md');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(container.findAll((n) => n.className.split(/\s+/).includes('k-slide')).length, 1, 'Exactly one SlideOver open');
    assert.ok(container.textContent.includes('Pick approach for routing?'));

    // Browser Back closes QuestionDrawer first
    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(container.findAll((n) => n.className.split(/\s+/).includes('k-slide')).length, 0);

    // Invalid ?need= strips cleanly via replace
    await act(async () => {
      probe.current.go('/p/proj-1?need=slice%3A.relay%2Fmilestones%2FM5%2Fmissing.md');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(probe.current.type, 'REPLACE');

    // FileModal switching The file -> History updates ?file=...&tab=history via replace
    await act(async () => {
      probe.current.go('/p/proj-1?file=src%2Findex.ts');
      await flushMicrotasks();
    });
    const historyTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('History'))[0];
    assert.ok(historyTab, 'FileModal History tab rendered');
    await act(async () => {
      click(historyTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1?file=src%2Findex.ts&tab=history');
    assert.equal(probe.current.type, 'REPLACE');
  });
});
