import type { Item } from './contracts/journal';
import { previewOf } from './blobRef';

/**
 * A step (a tool call) as the app's chat needs it: what it was, in whose words, on which file and how it stands.
 * What the tool was given in full and everything it gave back (most of a long chat's bytes) is left out: the app's
 * chat draws a step as one line (`stepOf` and `stepTitle`), never its output. Any other item is as it is.
 */
const STEP_KEYS = ['title', 'runnerTool', 'toolKind', 'state', 'locations'];
/** (of what the tool was given: the agent's own line for it, and what Relay's own tools are named by) */
const INPUT_KEYS = ['toolSummary', 'description', 'pack', 'slice', 'path', 'file', 'agent', 'title'];

export function slimItem(item: Item): Item {
  if (item.kind !== 'tool_call') {
    return item;
  }
  const payload: Record<string, unknown> = {};
  for (const key of STEP_KEYS) {
    if (item.payload[key] !== undefined) {
      payload[key] = item.payload[key];
    }
  }
  const input = item.payload.rawInput;
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const kept: Record<string, unknown> = {};
    for (const key of INPUT_KEYS) {
      // (a line of words or a path: never a file's whole text under one of these names)
      // (one moved to a file, as it was over 64 KB: the start the row keeps, which is longer than what is kept here)
      const value = previewOf((input as Record<string, unknown>)[key]);
      if (typeof value === 'string') {
        kept[key] = value.length > 2000 ? value.slice(0, 2000) : value;
      }
    }
    payload.rawInput = kept;
  }
  return { ...item, payload };
}
