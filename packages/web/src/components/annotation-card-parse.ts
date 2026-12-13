// Reads back the deterministic Markdown that the engine's `preview.annotate` handler (`views/preview-handlers.ts`) writes
// to Lead, so the owner's own message can be drawn as a card. Lead still receives the Markdown untouched; a message that
// is not exactly that shape parses to null and stays an ordinary bubble.

export type PinCategory = 'Bug' | 'Layout' | 'Performance' | 'Copy';

export interface AnnotationPin {
  readonly n: number;
  readonly category: PinCategory;
  /** The element's CSS selector; null where the pin boxed an area instead. */
  readonly selector: string | null;
  /** `W×H` of the boxed area, when there was no selector. */
  readonly box: string | null;
  readonly note: string;
}

export interface WebAnnotationView {
  readonly kind: 'web';
  readonly route: string;
  readonly viewport: string;
  readonly branch: string | null;
  readonly pins: readonly AnnotationPin[];
  readonly consoleErrors: readonly string[];
  readonly networkErrors: readonly string[];
  /** Why no screenshot was taken, when none was. */
  readonly noScreenshot: string | null;
}

export interface ConsoleAnnotationView {
  readonly kind: 'console';
  readonly tag: string;
  readonly fromLine: number;
  readonly toLine: number;
  readonly command: string | null;
  readonly branch: string | null;
  readonly exit: string | null;
  readonly note: string;
  readonly lines: readonly string[];
}

export type AnnotationView = WebAnnotationView | ConsoleAnnotationView;

const WEB_HEADER = /^\*\*Preview annotation\*\* · `([^`]*)` · `(\d+×\d+)`(?: · branch `([^`]*)`)?$/;
const CONSOLE_HEADER = /^\*\*Console annotation\*\* · (.+?) · lines (\d+)–(\d+)(?: · (.*))?$/;
const PIN = /^(\d+)\. \*\*\[(Bug|Layout|Performance|Copy)\]\*\* \((?:`([^`]*)`|`(\d+×\d+)` box)\) — ([\s\S]*)$/;
const NO_SCREENSHOT = /\n\n_No screenshot: ([\s\S]*)\. The callouts above are the owner's own\._$/;
const SECTION = /\n\n\*\*(Console errors|Failed requests)\*\*\n/g;

const unquote = (line: string): string => line.replace(/^- `/, '').replace(/`$/, '');

function pinOf(block: string): AnnotationPin | null {
  const match = PIN.exec(block.trim());
  if (match === null) return null;
  const [, n = '', category = '', selector, box, note = ''] = match;
  return { n: Number(n), category: category as PinCategory, selector: selector ?? null, box: box ?? null, note };
}

function pinsOf(body: string): AnnotationPin[] | null {
  const pins = body.split(/\n(?=\d+\. \*\*\[)/).map(pinOf);
  return pins.length === 0 || pins.some((pin) => pin === null) ? null : (pins as AnnotationPin[]);
}

/** The `Console errors` / `Failed requests` lists, from the alternating heading/body parts the SECTION split leaves. */
function sectionLists(parts: readonly string[]): Record<'Console errors' | 'Failed requests', string[]> {
  const lists = { 'Console errors': [] as string[], 'Failed requests': [] as string[] };
  for (let at = 1; at < parts.length; at += 2) {
    const heading = parts[at];
    if (heading === 'Console errors' || heading === 'Failed requests') lists[heading].push(...(parts[at + 1] ?? '').split('\n').map(unquote));
  }
  return lists;
}

function parseWeb(header: RegExpExecArray, rest: string): WebAnnotationView | null {
  const [, route = '', viewport = '', branch] = header;
  const skipped = NO_SCREENSHOT.exec(rest);
  const parts = (skipped === null ? rest : rest.slice(0, skipped.index)).split(SECTION);
  const pins = pinsOf(parts[0] ?? '');
  if (pins === null) return null;
  const lists = sectionLists(parts);
  return {
    kind: 'web', route, viewport, branch: branch ?? null, pins,
    consoleErrors: lists['Console errors'], networkErrors: lists['Failed requests'], noScreenshot: skipped?.[1] ?? null,
  };
}

/** The optional `command … · branch … · exit …` tail of a console header. */
function consoleMeta(meta: string): Pick<ConsoleAnnotationView, 'command' | 'branch' | 'exit'> {
  return {
    command: /command `(.+?)`(?= · branch `| · exit |$)/.exec(meta)?.[1] ?? null,
    branch: /branch `([^`]*)`/.exec(meta)?.[1] ?? null,
    exit: /exit (\S+)$/.exec(meta)?.[1] ?? null,
  };
}

function parseConsole(header: RegExpExecArray, rest: string): ConsoleAnnotationView | null {
  const [, tag = '', from = '', to = '', meta = ''] = header;
  // The log body never holds a fence (the engine swaps them out), so the last opening fence starts it.
  const open = rest.lastIndexOf('\n```\n');
  if (!rest.endsWith('\n```') || open < 0) return null;
  return {
    kind: 'console', tag, fromLine: Number(from), toLine: Number(to),
    ...consoleMeta(meta),
    note: rest.slice(0, open).trim(),
    lines: rest.slice(open + 5, -4).split('\n'),
  };
}

/** The structured annotation a user message carries, or null for any other message. */
export function parseAnnotation(text: string): AnnotationView | null {
  const split = text.indexOf('\n\n');
  const head = split < 0 ? text : text.slice(0, split);
  const rest = split < 0 ? '' : text.slice(split + 2);
  const web = WEB_HEADER.exec(head);
  if (web !== null) return parseWeb(web, rest);
  const log = CONSOLE_HEADER.exec(head);
  return log === null ? null : parseConsole(log, `\n\n${rest}`);
}
