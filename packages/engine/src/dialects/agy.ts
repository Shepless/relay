// Antigravity over ACP: its model and thinking level are found by ACP category, and it has no speed option. It
// reports ACP usage, and a resumed session is re-sent in full, so resuming saves nothing: the generic ACP dialect.
import type { RunnerDialect } from '@relay-v3/contract';
import { genericAcpDialect } from './acp';

/** Every kind of permission agy checks. A `deny` rule holds even when agy is launched with `--dangerously-skip-permissions`. */
const EVERY_TOOL = ['command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'];

/** More levels up than any folder is deep: `--cli_dir_name` is joined to agy's data folder, wherever that is, and `..` stops at the root. */
const TO_ROOT = '../'.repeat(64);

export const agy: RunnerDialect = {
  ...genericAcpDialect('agy'),
  // No mode is enough: agy runs what the owner's saved `allow` rules cover unasked, and edits files in its folder. Started on
  // these settings instead it refuses the call itself; its sign-in and conversations live elsewhere and still work (run live
  // on 1.6.4). A web search has no rule to deny it: like any call, it ends the attempt once announced.
  noTools: {
    mode: 'default',
    settings: {
      file: 'settings.json',
      content: JSON.stringify({ toolPermission: 'strict', permissions: { allow: [], deny: EVERY_TOOL } }),
      args: (dir) => ['--cli_dir_name', `${TO_ROOT}${dir.replace(/^\/+/u, '')}`],
    },
  },
};
