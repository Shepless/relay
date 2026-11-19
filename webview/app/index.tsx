import { createRoot } from 'react-dom/client';
import { appBootSchema } from '../../src/shared/contracts/appBoot';
import { validate } from '../../src/shared/validate';

/**
 * The one webview application for every Relay surface (brief, section 11.1). Phase 0: it only
 * reads and checks what the host booted it with; the screens arrive in phases 3 and 7.
 */
function App({ boot }: { boot: unknown }) {
  const checked = validate(appBootSchema, boot);
  if (!checked.ok) {
    return <p role="alert">Relay could not start this view ({checked.issues.join('; ')}).</p>;
  }
  return <p>Relay {checked.value.route}</p>;
}

const container = document.getElementById('root');
if (container) {
  let boot: unknown;
  try {
    boot = JSON.parse(container.dataset.boot ?? 'null');
  } catch {
    boot = null;
  }
  createRoot(container).render(<App boot={boot} />);
}
