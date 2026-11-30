/**
 * A heads-up before an agent uses an installed app (the owner, 2026-11-30). Agents may use the owner's apps, Chrome
 * included; what the owner wants is never to be surprised by macOS asking about Relay ("Relay" would like to control
 * …, "Relay" was prevented from modifying apps …), since everything an agent starts counts as Relay's. So when an agent
 * is about to start one, seen in its permission request or in its step's command, Relay says so first: a card in the
 * agent's chat and the same as a toast in the window, once per app per chat. It never waits and never blocks.
 *
 * THE rule for what counts (`installedAppOf`) and THE wording (`headsUpSaid`) are here, and nowhere else.
 */

/** What a step says it does: its title, its kind, its command line and its input, as the AI tool gave them. */
export interface Step {
  title?: string;
  toolKind?: string;
  /** The command line, when the tool gave it apart from its title (`commandOf`). */
  command?: string;
  /** The tool's input (a script it writes, `node -e …`). */
  input?: unknown;
}

/** The installed app a step is about to start, and whether it is for screenshots. */
export interface AppUse {
  app: string;
  screenshots: boolean;
}

/** A path in a folder of installed apps: /Applications, or the one in a home folder. */
const IN_APPS = /^(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/]+)?\/Applications\//i;
/** The app's name from its bundle: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" is Google Chrome. */
const BUNDLE = /\/Applications\/(?:[^/\n'"]+\/)*?([^/\n'"]+?)\.app(?:\/|$|['"\s])/i;
/** A program run from inside a bundle. */
const APP_PROGRAM = /\/Applications\/(?:[^/\n'"]+\/)*?[^/\n'"]+?\.app\/Contents\/MacOS\//i;
/** Playwright's names for an installed browser it can drive (`channel: 'chrome'`). */
const CHANNELS: Record<string, string> = { chrome: 'Google Chrome', 'chrome-beta': 'Google Chrome Beta', 'chrome-dev': 'Google Chrome Dev', 'chrome-canary': 'Google Chrome Canary', msedge: 'Microsoft Edge', 'msedge-beta': 'Microsoft Edge Beta', 'msedge-dev': 'Microsoft Edge Dev' };
const CHANNEL = /\bchannel\s*[:=]\s*['"]([a-z-]+)['"]/i;
/** A script naming an installed program to launch: `executablePath: '/Applications/…'`, `executable_path=…`. */
const EXECUTABLE = /\bexecutable_?path\s*[:=]\s*['"]((?:~|\/Users\/[^/'"]+)?\/Applications\/[^'"]+)['"]/i;
/** Bundle ids said to `open -b`, by the app's name. */
const BUNDLE_IDS: Record<string, string> = { 'com.google.chrome': 'Google Chrome', 'com.apple.safari': 'Safari', 'org.mozilla.firefox': 'Firefox', 'com.microsoft.edgemac': 'Microsoft Edge', 'com.brave.browser': 'Brave Browser' };
/** Words in front of a command that run it as it is. */
const RUNS = new Set(['sudo', 'exec', 'nohup', 'env', 'command', 'time', 'nice', 'caffeinate', 'timeout']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
/** Keys of a tool's input that hold its command line (read as a command, not as a script). */
const COMMAND_KEYS = new Set(['command', 'CommandLine', 'commandLine', 'cmd']);

const bundleName = (text: string) => BUNDLE.exec(text)?.[1];

/** A command's words, as a shell would split them (quoted text kept together, its quotes removed). Rough: nothing is expanded. */
function words(segment: string): string[] {
  const found: string[] = [];
  let word = '';
  let quote: string | undefined;
  let quoted = false;
  let escaped = false;
  for (const char of segment) {
    if (escaped) {
      word += char;
      escaped = false;
    } else if (char === '\\' && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        word += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      quoted = true;
    } else if (/\s/.test(char)) {
      if (word || quoted) {
        found.push(word);
      }
      word = '';
      quoted = false;
    } else {
      word += char;
    }
  }
  if (word || quoted) {
    found.push(word);
  }
  return found;
}

/** The app one command (nothing joined to it by `;`, `&&`, `|`) starts, or undefined. */
function appOfCommand(segment: string, depth: number): string | undefined {
  const all = words(segment);
  let at = 0;
  // (what goes in front of the command: VAR=value, sudo, exec, timeout 60…)
  while (at < all.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(all[at]) || RUNS.has(all[at]) || /^\d+[smh]?$/.test(all[at]) || (RUNS.has(all[at - 1]) && all[at].startsWith('-')))) {
    at++;
  }
  const [program = '', ...args] = all.slice(at);
  const name = program.split('/').pop() ?? '';
  // A program run from an app's bundle
  if (IN_APPS.test(program) && APP_PROGRAM.test(program)) {
    return bundleName(program);
  }
  if (name === 'open') {
    for (const [index, arg] of args.entries()) {
      if (args[index - 1] === '-a') {
        return bundleName(arg) ?? arg.split('/').pop()?.replace(/\.app$/i, '');
      }
      if (args[index - 1] === '-b') {
        return BUNDLE_IDS[arg.toLowerCase()] ?? arg;
      }
      if (IN_APPS.test(arg) && /\.app\/?$/i.test(arg)) {
        return bundleName(`${arg.replace(/\/$/, '')}/`);
      }
    }
    // (a web address alone opens the owner's own browser)
    return args.some((arg) => /^https?:\/\//i.test(arg)) ? 'your web browser' : undefined;
  }
  // AppleScript driving an app: `osascript -e 'tell application "Finder" …'`
  if (name === 'osascript') {
    return /\b(?:application|app)\s+(?:id\s+)?"([^"]+)"/i.exec(args.join(' '))?.[1] ?? /\b(?:application|app)\s+'([^']+)'/i.exec(segment)?.[1];
  }
  if (SHELLS.has(name) && depth < 3) {
    const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
    return flag >= 0 ? appOfLine(args.slice(flag + 1).join(' '), depth + 1) : undefined;
  }
  return undefined;
}

/** The app a command line starts: by its commands, then by a script it carries (`node -e …`, a heredoc). */
function appOfLine(line: string, depth = 0): string | undefined {
  for (const segment of line.split(/\n|;|&&|\|\||\||&|\$\(|`|\(|\)/)) {
    const app = appOfCommand(segment.trim(), depth);
    if (app) {
      return app;
    }
  }
  return appOfScript(line);
}

/** The installed app a script launches: Playwright's or puppeteer's installed Chrome, or a program of /Applications named to launch. */
function appOfScript(text: string): string | undefined {
  const channel = CHANNEL.exec(text)?.[1]?.toLowerCase();
  if (channel && CHANNELS[channel]) {
    return CHANNELS[channel];
  }
  const executable = EXECUTABLE.exec(text)?.[1];
  return executable ? (bundleName(executable) ?? executable) : undefined;
}

/** The strings of a tool's input that are not its command line, joined (what a script it writes or runs says). */
function scriptOf(input: unknown, depth = 0): string {
  if (typeof input === 'string') {
    return input;
  }
  if (!input || typeof input !== 'object' || depth > 4) {
    return '';
  }
  return Object.entries(input as Record<string, unknown>)
    .filter(([key]) => !COMMAND_KEYS.has(key))
    .map(([, value]) => scriptOf(value, depth + 1))
    .filter(Boolean)
    .join('\n')
    .slice(0, 400_000);
}

/**
 * THE rule: the installed app a step is about to start, or undefined. A command that starts one: `open -a …` (or a web
 * address, the owner's browser), a program from an app's bundle in /Applications, `osascript` driving an app, Playwright
 * or puppeteer launching an installed browser (`channel: 'chrome'`, an `executablePath` in /Applications) in a script
 * the command carries or the step writes. Never a plain command that only looks (`ls /Applications/…`).
 */
export function installedAppOf(step: Step): AppUse | undefined {
  const command = step.command ?? (step.toolKind === undefined || /^execute$/i.test(step.toolKind) ? step.title : undefined);
  const script = scriptOf(step.input);
  // (cheap first: nearly every step names none of these)
  if (!/Applications|open|osascript|channel|executable/i.test(`${command ?? ''}\n${script}`)) {
    return undefined;
  }
  const app = (command ? appOfLine(command) : undefined) ?? (script ? appOfScript(script) : undefined);
  return app ? { app, screenshots: /screenshot|\.png\b|\bshots?\b/i.test(`${command ?? ''}\n${script}`) } : undefined;
}

/** THE wording, said on the card in the chat and in the window's toast alike. */
export function headsUpSaid(agent: string, use: AppUse): string {
  return `${agent} is opening ${use.app}${use.screenshots ? ' to take screenshots' : ''}. macOS may ask about Relay using it: that is this. Allowing it is safe.`;
}

/** The notice's kind, and its item id in a chat: one per app, so it is said once. */
export const HEADS_UP_NOTICE = 'app_heads_up';
export const headsUpItemId = (app: string) => `${HEADS_UP_NOTICE}:${app.toLowerCase()}`;
