import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, MemoryRouter, useLocation, useNavigate } from 'react-router';
import { appBootSchema } from '../../src/shared/contracts/appBoot';
import { validate } from '../../src/shared/validate';
import { connect, type Bridge } from './bridge';
import { hostAdapter, type HostRoute } from './hostAdapter';
import { installWebClient } from './webClient';
import { DialogHost } from './dialogs';
import { pressTiming } from './kit/Button';
import { ChatView } from './chat/ChatView';
import { RelayRoot, routeFromOpen } from './shell/Shell';
import { urlForRoute } from './shell/routes';
import { ScreenGuard, factsOf, type FailureFacts } from './failures';
import { Viewer } from './viewer/Viewer';

const RunView = lazy(() => import(/* webpackChunkName: "run-view" */ './board/RunView').then((m) => ({ default: m.RunView })));
const AgentEditor = lazy(() => import(/* webpackChunkName: "agent-editor" */ './team/AgentEditor').then((m) => ({ default: m.AgentEditor })));
const TopicEditor = lazy(() => import(/* webpackChunkName: "topic-editor" */ './cockpit/TopicEditor').then((m) => ({ default: m.TopicEditor })));
const TeamMap = lazy(() => import(/* webpackChunkName: "team-map" */ './team/TeamMap').then((m) => ({ default: m.TeamMap })));

/**
 * Use `BrowserRouter` in web and Electron environments served over `http:`/`https:`,
 * and `MemoryRouter` in VS Code webviews (`vscode-webview:`) and plain-Node tests.
 */
export function shouldUseBrowserRouter(): boolean {
  if (typeof window === 'undefined' || hostAdapter().kind === 'vscode') {
    return false;
  }
  const proto = window.location?.protocol;
  return proto === 'http:' || proto === 'https:';
}

export function AppRouter({ children, initialEntries }: { children: ReactNode; initialEntries?: string[] }) {
  return shouldUseBrowserRouter() ? (
    <BrowserRouter>{children}</BrowserRouter>
  ) : (
    <MemoryRouter initialEntries={initialEntries}>{children}</MemoryRouter>
  );
}

export function CockpitHost({
  bridge,
  popped,
  version,
  initial,
}: {
  bridge: Bridge;
  popped: boolean;
  version?: string;
  initial: HostRoute;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const locRef = useRef(location);
  locRef.current = location;
  const navRef = useRef(navigate);
  navRef.current = navigate;
  const [route, setRoute] = useState<HostRoute & { seq: number }>(() => ({ ...initial, seq: 0 }));
  const routeRef = useRef(route);
  routeRef.current = route;
  useEffect(() => {
    return hostAdapter().onRouteChange?.((next) => {
      if (next.url) {
        const current = `${locRef.current.pathname}${locRef.current.search}`;
        if (current !== next.url) {
          navRef.current(next.url, { replace: next.replace ?? false });
        }
      }
      const prev = routeRef.current;
      const prevScope = prev.everyProject ? 'all' : (prev.projectId ?? '');
      const nextScope = next.everyProject ? 'all' : (next.projectId ?? '');
      if (prevScope === nextScope) {
        return;
      }
      bridge.reset?.();
      const updated: HostRoute & { seq: number } = {
        projectId: next.projectId,
        everyProject: next.everyProject,
        open: next.open,
        seq: prev.seq + 1,
      };
      routeRef.current = updated;
      setRoute(updated);
    });
  }, [bridge]);
  const key = `${route.everyProject ? 'all' : route.projectId ?? 'none'}:${route.seq}`;
  return (
    <RelayRoot
      key={key}
      bridge={bridge}
      popped={popped}
      version={version}
      open={route.open}
      projectId={route.projectId}
      everyProject={route.everyProject}
    />
  );
}

/** The one webview application for every Relay surface (brief, section 11.1), routed by what the host booted it with. */
const container = typeof document === 'undefined' ? null : document.getElementById('root');
if (container) {
  let boot: unknown;
  try {
    boot = JSON.parse(container.dataset.boot ?? 'null');
  } catch {
    boot = null;
  }
  const checked = validate(appBootSchema, boot);
  const root = createRoot(container);
  if (!checked.ok) {
    root.render(<p role="alert">Relay could not start this view ({checked.issues.join('; ')}).</p>);
  } else {
    installWebClient({ projectId: checked.value.projectId, everyProject: checked.value.everyProject === true, version: checked.value.version, assetTag: checked.value.assetTag });
    const bridge = connect();
    const { route, sessionId, runId, popped, agentName, scope, topicName, file, src, line, pdfWorker, version } = checked.value;
    const initialEntries =
      route === 'cockpit'
        ? [urlForRoute(routeFromOpen(checked.value.open, checked.value.projectId, checked.value.everyProject === true))]
        : ['/'];
    // A failure anywhere on this screen is noted in Relay's log, with no content (see failures.tsx). The
    // same failure is noted once, not on every repeat.
    const noted = new Set<string>();
    const report = (facts: FailureFacts, fatal: boolean) => {
      const key = `${facts.where}:${facts.fingerprint}:${fatal}`;
      if (noted.has(key) || noted.size > 50) {
        return;
      }
      noted.add(key);
      bridge.failed({ route, fatal, ...facts });
    };
    // A press slow to show what it did is noted in Relay's Health, at most once a minute per screen
    let lastSlow = 0;
    pressTiming.report = (ms) => {
      if (Date.now() - lastSlow > 60_000) {
        lastSlow = Date.now();
        bridge.slow(route, ms);
      }
    };
    window.addEventListener('error', (event) => report(factsOf(event.error ?? event.message), false));
    window.addEventListener('unhandledrejection', (event) => report(factsOf(event.reason), false));
    root.render(
      <AppRouter initialEntries={initialEntries}>
        <ScreenGuard report={report}>
        <Suspense fallback={<p className="rl-muted rl-mid">Loading…</p>}>
        {route === 'viewer' && file && src ? (
          <Viewer bridge={bridge} file={file} src={src} line={line} sessionId={sessionId} pdfWorker={pdfWorker} />
        ) : route === 'cockpit' ? (
          <CockpitHost
            bridge={bridge}
            popped={popped === true}
            version={version}
            initial={{ open: checked.value.open, projectId: checked.value.projectId, everyProject: checked.value.everyProject === true }}
          />
        ) : route === 'topic' && topicName ? (
          <TopicEditor bridge={bridge} topicName={topicName} />
        ) : route === 'teammap' ? (
          <TeamMap bridge={bridge} agentName={agentName} />
        ) : route === 'agent' ? (
          <AgentEditor bridge={bridge} agentName={agentName} scope={scope} />
        ) : route === 'run' && runId ? (
          <RunView bridge={bridge} runId={runId} />
        ) : (
          // A tab that is shown again goes back to the chat it had, not to "New chat"
          <ChatView bridge={bridge} sessionId={sessionId ?? bridge.remembered} />
        )}
        </Suspense>
        <DialogHost bridge={bridge} />
        </ScreenGuard>
      </AppRouter>,
    );
  }
}
