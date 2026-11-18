/**
 * Entry of resources/roadmap/flow.bundle.js: mounts the Plan flow diagram into its share of
 * the page (the board editor's `#root`, or the Cockpit's `#plan-root`), then says it is ready.
 */
import { createRoot } from 'react-dom/client';

import { createBridge } from './bridge';
import { PlanApp } from './PlanFlow';

const RelayUI = window.RelayUI;
const api = RelayUI?.pane('plan');
if (RelayUI && api?.root) {
  const bridge = createBridge(api);
  createRoot(api.root).render(<PlanApp bridge={bridge} />);
  RelayUI.askUntil(api, () => bridge.get().loaded);
}
