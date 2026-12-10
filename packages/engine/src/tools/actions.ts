// How the tool modules' shares become the ToolServer's handlers: a tool of several actions is served by handlers for
// each action, which may come from different modules (a slice is planned in one, removed by an owner's card in
// another), and its one handler sends each call to its `action`'s.
import type { ToolHandler } from './server';

/** Handlers for some of a tool's actions, each given the call's arguments without `action`. */
type ActionHandlers = Readonly<Record<string, ToolHandler>>;

/** A tool module's share of the tools: a whole tool's handler, or handlers for some of a tool's actions. */
export type ToolParts = Readonly<Record<string, ToolHandler | ActionHandlers>>;

/** One handler for `tool`, sending each call to its `action`'s handler. */
const byAction = (tool: string, actions: ActionHandlers): ToolHandler => (args, caller) => {
  const { action, ...rest } = args;
  const run = typeof action === 'string' && Object.hasOwn(actions, action) ? actions[action] : undefined;
  if (!run) throw new Error(`${tool} has no action ${JSON.stringify(action)} in this engine: give one of ${Object.keys(actions).join(', ')}`);
  return run(rest, caller);
};

/** The handlers of every tool `parts` serve; a tool, or one action of it, served twice is a wiring fault and throws. */
export function composeTools(...parts: readonly ToolParts[]): Record<string, ToolHandler> {
  const whole: Record<string, ToolHandler> = {};
  const byTool: Record<string, Record<string, ToolHandler>> = {};
  const twice = (what: string): never => { throw new Error(`${what} is served twice`); };
  for (const [tool, served] of parts.flatMap((part) => Object.entries(part))) {
    if (typeof served === 'function') {
      if (Object.hasOwn(whole, tool) || Object.hasOwn(byTool, tool)) twice(tool);
      whole[tool] = served;
      continue;
    }
    if (Object.hasOwn(whole, tool)) twice(tool);
    const actions = (byTool[tool] ??= {});
    for (const [action, handler] of Object.entries(served)) {
      if (Object.hasOwn(actions, action)) twice(`${tool} ${action}`);
      actions[action] = handler;
    }
  }
  return { ...whole, ...Object.fromEntries(Object.entries(byTool).map(([tool, actions]) => [tool, byAction(tool, actions)])) };
}
