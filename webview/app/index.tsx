import { createRoot } from 'react-dom/client';
import { appBootSchema } from '../../src/shared/contracts/appBoot';
import { validate } from '../../src/shared/validate';
import { connect } from './bridge';
import { RunView } from './board/RunView';
import { SettingsView } from './board/SettingsView';
import { ChatView } from './chat/ChatView';
import { Cockpit } from './cockpit/Cockpit';
import { AgentEditor } from './team/AgentEditor';
import { TopicEditor } from './cockpit/TopicEditor';
import { PlanMap } from './cockpit/PlanMap';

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
    const bridge = connect();
    const { route, sessionId, runId, popped, agentName, scope, topicName, milestoneId } = checked.value;
    root.render(
      route === 'cockpit' ? (
        <Cockpit bridge={bridge} popped={popped === true} />
      ) : route === 'topic' && topicName ? (
        <TopicEditor bridge={bridge} topicName={topicName} />
      ) : route === 'map' && milestoneId ? (
        <PlanMap bridge={bridge} milestoneId={milestoneId} />
      ) : route === 'agent' ? (
        <AgentEditor bridge={bridge} agentName={agentName} scope={scope} />
      ) : route === 'run' && runId ? (
        <RunView bridge={bridge} runId={runId} />
      ) : route === 'settings' ? (
        <SettingsView bridge={bridge} />
      ) : (
        // A tab that is shown again goes back to the chat it had, not to "New chat"
        <ChatView bridge={bridge} sessionId={sessionId ?? bridge.remembered} />
      ),
    );
  }
}
