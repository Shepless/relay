// TEMPORARY (removed with legacy-aliases.ts by M46/08): tests that call a tool module's handlers directly, rather
// than through the ToolServer, reach them by their legacy names as the ToolServer's calls do.
import { composeTools, type ToolParts } from './actions';
import { fromLegacy, LEGACY_NAMES, type ToolCall } from './legacy-aliases';
import type { ToolHandler } from './server';

/** The handlers of `parts`, answering legacy names as well. */
export function withLegacyNames(...parts: readonly ToolParts[]): Record<string, ToolHandler> {
  const handlers = composeTools(...parts);
  const forward = (name: string): ToolHandler => (args, caller) => {
    const call = fromLegacy(name, args) as ToolCall;
    const handler = handlers[call.name];
    if (!handler) throw new Error(`${call.name} is not served here`);
    return handler(call.args, caller);
  };
  return { ...handlers, ...Object.fromEntries(LEGACY_NAMES.map((name) => [name, forward(name)])) };
}
