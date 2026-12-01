import * as path from 'node:path';

/**
 * Browsers close with their agent (the owner, 2026-11-30: four headless Chromes agents had started ran for eight days
 * at about 20% CPU each). Every agent is given a profile root of its own, a folder under Relay's (`<relay home>/
 * agent-profiles/<chat>`), through its environment (`profileEnv`), for its scripts to keep a browser's profile in.
 * When its chat or job ends, the browsers that are its are ended (`ProcessRegistry.endBrowsers`), found three ways:
 * - by a `--user-data-dir` under its profile root;
 * - by the profile root its environment carries from the agent that started it, where macOS shows it (`ps -E`): it
 *   shows Playwright's own Chromium and headless shell's (ad hoc signed; measured 2026-12-01), wherever the browser
 *   runs and whoever its parent is now, never an installed Google Chrome's;
 * - by where the browser runs, for one whose script put its profile elsewhere and has since ended, leaving the browser
 *   to launchd (its parent is pid 1): a browser keeps the folder it was started in, the agent's own, and one started
 *   in a copy of Relay's (`<relay home>/worktrees/…`) is an agent's.
 * A Chrome the owner opened themselves has none of them (it runs in `/`), so it is never touched.
 */

/** The variable that carries an agent's profile root: inherited by everything it starts. */
export const PROFILES_VAR = 'RELAY_BROWSER_PROFILES';

/** One agent's own profile root, under `home` (`<relay home>/agent-profiles`). */
export function profileRootOf(home: string, sessionId: string): string {
  return path.join(home, sessionId);
}

/** What every agent's process is given (the one agent environment, `Runtime.agentEnv`). */
export function profileEnv(home: string, sessionId: string): Record<string, string> {
  return { [PROFILES_VAR]: profileRootOf(home, sessionId) };
}

/** A browser process an agent started, as Relay finds it. */
export interface FoundBrowser {
  pid: number;
  startedAt: number;
  /** The agent's chat, from the profile root its profile is under. */
  sessionId?: string;
  /** Where it runs, for one found by that (its parent gone, it runs inside Relay's copies): the agent's folder. */
  cwd?: string;
}

/** A program that is a Chrome or Chromium browser (not its helpers: they end with it). */
const BROWSER = /(?:^|\/)(?:chrome-headless-shell|headless_shell|chrome|chromium|google chrome(?: for testing| canary| beta| dev)?|microsoft edge|brave browser)(?:\.exe)?$/i;

/** A browser's main process in a process listing (`ps -A -E -ww -o pid=,ppid=,lstart=,command=`), with its parent. */
interface Listed {
  pid: number;
  ppid: number;
  startedAt: number;
  command: string;
}

/**
 * The browsers' main processes in the listing: its program told apart from its arguments by the browser's own name,
 * since a path may hold spaces ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), and from the
 * environment `ps -E` puts after them. Not their helpers (`--type=`): they end with it.
 */
function browserMains(listing: string): Listed[] {
  const found: Listed[] = [];
  for (const line of listing.split('\n')) {
    // (lstart is five fields: "Thu Nov 19 08:28:56 2026")
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const command = match[4];
    const program = /^(.*?)(?=\s+-|\s+[A-Z_][A-Z0-9_]*=|$)/.exec(command)?.[1] ?? '';
    const startedAt = Date.parse(match[3]);
    if (BROWSER.test(program.trim()) && !/\s--type=/.test(command) && !Number.isNaN(startedAt)) {
      found.push({ pid: Number(match[1]), ppid: Number(match[2]), startedAt, command });
    }
  }
  return found;
}

/**
 * The browsers in the listing that an agent started: with its profile under its profile root (`home/<chat>`), or with
 * that root in the environment it inherited from the agent (shown by `ps -E` for a browser that is not hardened).
 */
export function browsersIn(listing: string, home: string): FoundBrowser[] {
  const marked = new RegExp(`(?:--user-data-dir=|\\s${PROFILES_VAR}=)${escape(home)}[\\\\/]([^\\s\\\\/]+)`);
  return browserMains(listing).flatMap((one) => ((by) => (by ? [{ pid: one.pid, startedAt: one.startedAt, sessionId: by[1] }] : []))(marked.exec(one.command)));
}

/**
 * The browsers in the listing whose parent is gone (launchd's, pid 1) and that carry no agent's profile root: the ones
 * to look at by where they run (`ProcessRegistry.endBrowsers`). One still under a process is that process's to end.
 */
export function orphanBrowsersIn(listing: string, home: string): { pid: number; startedAt: number }[] {
  const marked = browsersIn(listing, home).map((one) => one.pid);
  return browserMains(listing)
    .filter((one) => one.ppid === 1 && !marked.includes(one.pid))
    .map((one) => ({ pid: one.pid, startedAt: one.startedAt }));
}

/** Each process's working folder, from `lsof -a -d cwd -Fn -p <pids>` (lines `p<pid>`, `fcwd`, `n<path>`). */
export function cwdsIn(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
    } else if (line.startsWith('n') && pid !== undefined && !cwds.has(pid)) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

/**
 * Whether `folder` is `root` or inside it, written either way macOS gives a folder under `/private` (`/var/folders/…`
 * and `/private/var/folders/…` are the same folder; lsof gives the second).
 */
export function inside(folder: string, root: string): boolean {
  const plain = (text: string) => path.resolve(text).replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, '');
  const [at, under] = [plain(folder), plain(root)];
  return at === under || at.startsWith(under.endsWith(path.sep) ? under : `${under}${path.sep}`);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
