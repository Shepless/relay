// How a playbook step's output names the records it kept (`PlaybookRunner` writes a `Kept <type> "<title>": <path>` line
// per record into the step's summary). Its own module so the trigger runs and the files list read it without either
// reaching the playbook runner, which reaches back into the session.

/** A record a playbook step kept. */
interface KeptRecord { readonly type: 'report' | 'design' | 'screenshot'; readonly title: string; readonly path: string }

const KEPT = /^Kept (report|design|screenshot) "([^"]+)": (\S+)$/gm;

/** The records `summary` (a step's output summary) names as kept, in order. */
export const keptIn = (summary: string | null): KeptRecord[] =>
  [...(summary ?? '').matchAll(KEPT)].map(([, type, title, path]) => ({ type: type as KeptRecord['type'], title: title!, path: path! }));
