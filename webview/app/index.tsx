import { createRoot } from 'react-dom/client';
import { appBootSchema } from '../../src/shared/contracts/appBoot';
import { validate } from '../../src/shared/validate';
import { connect } from './bridge';
import { installWebClient } from './webClient';
import { DialogHost } from './dialogs';
import { pressTiming } from './kit/Button';
import { RunView } from './board/RunView';
import { ChatView } from './chat/ChatView';
import { RelayRoot } from './shell/Shell';
import { AgentEditor } from './team/AgentEditor';
import { TopicEditor } from './cockpit/TopicEditor';
import { ScreenGuard, factsOf, type FailureFacts } from './failures';
import { TeamMap } from './team/TeamMap';
import { Viewer } from './viewer/Viewer';

/** The one webview application for every Relay surface (brief, section 11.1), routed by what the host booted it with. */
const container = document.getElementById('root');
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
      <ScreenGuard report={report}>
      {route === 'viewer' && file && src ? (
        <Viewer bridge={bridge} file={file} src={src} line={line} sessionId={sessionId} pdfWorker={pdfWorker} />
      ) : route === 'cockpit' ? (
        <RelayRoot bridge={bridge} popped={popped === true} version={version} open={checked.value.open} projectId={checked.value.projectId} everyProject={checked.value.everyProject === true} />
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
      <DialogHost bridge={bridge} />
      </ScreenGuard>,
    );
  }
}
