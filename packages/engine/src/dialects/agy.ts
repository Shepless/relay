// Antigravity over ACP: its model and thinking level are found by ACP category, and it has no speed option. It
// reports ACP usage, and a resumed session is re-sent in full, so resuming saves nothing: the generic ACP dialect.
import type { RunnerDialect } from '@relay-v3/contract';
import { genericAcpDialect } from './acp';

export const agy: RunnerDialect = {
  ...genericAcpDialect('agy'),
  // Asks before edits and commands. `plan` is no stricter and changes what the model is told to do.
  noTools: { mode: 'default' },
};
