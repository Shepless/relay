import type { RefreshRule } from './contracts/product';

/**
 * The refresh of a running product after a merge, in words and in rules: which rules a merge's files match, what each
 * did, the one line said afterwards, and the rules as the Run page's "After a merge" field writes them, one a line.
 * The one place each of these is decided (the engine's `ProductRefresh` and the Run page both read it).
 */

/** Whether a path from the project folder matches a glob: `**` any folders, `*` any name, `?` one letter; a path with no wildcard is that file or folder; `"*"` alone is any change. */
export function globMatches(pattern: string, file: string): boolean {
  const glob = pattern.trim().replace(/^\.\//, '');
  const path = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (glob === '*' || glob === '**') {
    return true;
  }
  if (!/[*?]/.test(glob)) {
    const plain = glob.replace(/\/+$/, '');
    return path === plain || path.startsWith(`${plain}/`);
  }
  let re = '';
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at];
    if (char === '*' && glob[at + 1] === '*') {
      // (`**/` is any folders, none too; a last `**` is anything below)
      re += glob[at + 2] === '/' ? '(?:.*/)?' : '.*';
      at += glob[at + 2] === '/' ? 2 : 1;
    } else if (char === '*') {
      re += '[^/]*';
    } else if (char === '?') {
      re += '[^/]';
    } else {
      re += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}${glob.endsWith('/') ? '.*' : ''}$`).test(path);
}

/** A rule's globs, as a list. */
export const whenOf = (rule: Pick<RefreshRule, 'when'>): string[] => (Array.isArray(rule.when) ? rule.when : [rule.when]);

/** The rules any of a merge's files match, in their order. */
export function rulesMatching(rules: readonly RefreshRule[], files: readonly string[]): RefreshRule[] {
  return rules.filter((rule) => whenOf(rule).some((glob) => files.some((file) => globMatches(glob, file))));
}

/** What a rule did, in a few words: its own, else from what it does. */
export function refreshDid(rule: RefreshRule): string {
  if (rule.what?.trim()) {
    return rule.what.trim();
  }
  if (rule.run) {
    return `ran ${rule.run}`;
  }
  return rule.restart === 'all' ? 'restarted the product' : `restarted ${andList(rule.restart ?? [])}`;
}

/** "a", "a and b", "a, b and c". */
export function andList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** The one line said once a refresh is done: "Refreshed after 03 merged: reloaded the Blender daemons, restarted physics · 12 s". */
export function refreshLine(input: { after: string; did: readonly string[]; ms: number }): string {
  return `Refreshed after ${input.after} merged: ${input.did.join(', ')} · ${Math.max(1, Math.round(input.ms / 1000))} s`;
}

/** The line said while it runs. */
export const refreshingLine = (after: string): string => `Refreshing after ${after} merged…`;

/** The quiet line while a refresh waits because the product refused it as busy (`refusedAsBusy`). */
export const REFRESH_WAITS_LINE = 'Refresh waits: generation jobs are running';

/** The exit code a refresh command may use to say "busy, try again later" (sysexits' EX_TEMPFAIL). */
export const BUSY_EXIT = 75;

/**
 * Whether a refresh command refused because the product is busy, not because it is broken: it exited with `BUSY_EXIT`,
 * or what it printed says work is still running (wan-editor's reload-daemons.sh: "Not restarting: 2 generation job(s)
 * still running. Wait for them to finish, then retry.", exit 1). Such a refusal waits and is tried again.
 */
export function refusedAsBusy(done: { code: number | null; timedOut?: boolean; tail: string }): boolean {
  if (done.timedOut || done.code === 0 || done.code === null) {
    return false;
  }
  return done.code === BUSY_EXIT || /\bjobs?(?:\(s\))? (?:are |is )?still running\b|\bstill running\b.*\b(?:retry|try again)\b|\bbusy\b.*\b(?:retry|try again|later)\b/i.test(done.tail);
}

/** A merged slice as a refresh names it: its number ("03", from its plan's file), else its title in quotes. */
export function sliceLabel(specPath: string | undefined, title: string): string {
  const number = specPath ? /^(\d+)/.exec(specPath.split('/').pop() ?? '')?.[1] : undefined;
  return number ?? `"${title}"`;
}

/**
 * The rules as the "After a merge" field writes them, one a line: `<globs, by commas>: run <command>`, `restart <services>`
 * or `restart all`, then ` # <what it does>` when it says. Empty when there are none.
 */
export function refreshText(rules: readonly RefreshRule[] | undefined): string {
  return (rules ?? [])
    .map((rule) => {
      const action = rule.run ? `run ${rule.run}` : rule.restart === 'all' ? 'restart all' : `restart ${(rule.restart ?? []).join(' ')}`;
      return `${whenOf(rule).join(', ')}: ${action}${rule.what ? ` # ${rule.what}` : ''}`;
    })
    .join('\n');
}

/** The rules from what the "After a merge" field says (`refreshText`'s form); a problem in a line when a line cannot be read. Blank: none. */
export function parseRefresh(text: string): { rules: RefreshRule[] | undefined; problem: string | null } {
  const rules: RefreshRule[] = [];
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const [index, line] of lines.entries()) {
    const colon = line.indexOf(': ');
    const said = colon > 0 ? line.slice(colon + 2) : '';
    const hash = said.lastIndexOf(' # ');
    const action = (hash >= 0 ? said.slice(0, hash) : said).trim();
    const what = hash >= 0 ? said.slice(hash + 3).trim() : '';
    const when = colon > 0 ? line.slice(0, colon).split(',').map((glob) => glob.trim()).filter(Boolean) : [];
    const restart = /^restart\s+(.+)$/.exec(action)?.[1]?.trim();
    const run = /^run\s+(.+)$/.exec(action)?.[1]?.trim();
    if (!when.length || (!restart && !run)) {
      return { rules: undefined, problem: `Line ${index + 1} is not a rule: write "paths: run a command", "paths: restart a service" or "paths: restart all".` };
    }
    rules.push({ when: when.length === 1 ? when[0] : when, ...(run ? { run } : { restart: restart === 'all' ? ('all' as const) : (restart as string).split(/[\s,]+/).filter(Boolean) }), ...(what ? { what } : {}) });
  }
  return { rules: lines.length ? rules : undefined, problem: null };
}

/**
 * Whether the product reloads by itself when its files change, so a merge needs nothing done to it: a dev server that
 * watches its files (vite, uvicorn `--reload`, nodemon, `next dev` …), named by its start command or the package
 * script that command runs. A product run with Docker Compose is never taken to: its services may load code once.
 */
export function reloadsByItself(start: string, scripts: Record<string, string> = {}): boolean {
  if (/\bdocker[ -]compose\b/.test(start)) {
    return false;
  }
  const script = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/.exec(start)?.[1];
  const text = `${start} ${script ? (scripts[script] ?? '') : ''}`;
  return /\b(vite|nodemon|next dev|nuxt dev|webpack(?:-dev-server| serve)|tsx watch|ts-node-dev|watchexec)\b|--reload\b|--watch\b/.test(text);
}
