import * as path from 'node:path';

/**
 * Browsers close with their agent (the owner, 2026-11-30: four headless Chromes agents had started ran for eight days
 * at about 20% CPU each). Every agent is given a profile root of its own, a folder under Relay's (`<relay home>/
 * agent-profiles/<chat>`), through its environment (`profileEnv`): everything it starts inherits it, a browser
 * included, whichever browser it is and wherever its script put the browser's own profile. When its chat or job ends,
 * the browsers found by it are ended (`ProcessRegistry.endBrowsers`). A Chrome the owner opened themselves never
 * carries it, so it is never touched.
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
  /** The agent's chat, from the profile root it was started under. */
  sessionId: string;
}

/** A program that is a Chrome or Chromium browser (not its helpers: they end with it). */
const BROWSER = /(?:^|\/)(?:chrome-headless-shell|headless_shell|chrome|chromium|google chrome(?: for testing| canary| beta| dev)?|microsoft edge|brave browser)(?:\.exe)?$/i;

/**
 * The browsers among the processes listed (`ps -A -E -ww -o pid=,lstart=,command=`: each command with its environment)
 * that an agent started: by a `--user-data-dir` under the agent's profile root, or by the profile root their
 * environment carries from the agent that started them. Its program is told apart from its arguments by the
 * browser's own name, since a path may hold spaces ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome").
 */
export function browsersIn(listing: string, home: string): FoundBrowser[] {
  const found: FoundBrowser[] = [];
  const marked = new RegExp(`(?:--user-data-dir=|\\s${PROFILES_VAR}=)${escape(home)}[\\\\/]([^\\s\\\\/]+)`);
  for (const line of listing.split('\n')) {
    // (lstart is five fields: "Thu Nov 19 08:28:56 2026")
    const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const command = match[3];
    const program = /^(.*?)(?=\s+-|\s+[A-Z_][A-Z0-9_]*=|$)/.exec(command)?.[1] ?? '';
    if (!BROWSER.test(program.trim()) || /\s--type=/.test(command)) {
      continue;
    }
    const by = marked.exec(command);
    const startedAt = Date.parse(match[2]);
    if (by && !Number.isNaN(startedAt)) {
      found.push({ pid: Number(match[1]), startedAt, sessionId: by[1] });
    }
  }
  return found;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
