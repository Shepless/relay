import { createRoot } from 'react-dom/client';
import { appBootSchema } from '../../src/shared/contracts/appBoot';
import { validate } from '../../src/shared/validate';
import { connect } from './bridge';
import { ChatView } from './chat/ChatView';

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
    root.render(<ChatView bridge={bridge} sessionId={checked.value.sessionId} />);
  }
}
