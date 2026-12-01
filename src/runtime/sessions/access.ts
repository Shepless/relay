import type { AcpDialect } from '../acp/dialects';
import { TOOLS } from '../orchestration/tools';

/**
 * What an agent may do, as Relay sees it. This is Relay's own setting and the only one a user
 * chooses; which of an AI tool's modes goes with it is the tool's table, never the user's choice.
 *
 * - read: looks, runs commands and reports back; may not change files
 * - auto: changes files without asking
 * - ask:  each thing it wants to do is a card for the user
 */
export type Access = 'read' | 'auto' | 'ask';

/** What Relay knows about something an AI tool asks to do. */
export interface Asked {
  /** The kind of action, when the tool says: read, edit, delete, move, search, execute, think, fetch, other. */
  toolKind?: string;
  title: string;
  /** The tool's own name, when the AI tool gives it apart from the title ("mcp__relay__roadmap_status"). */
  toolName?: string;
  /** For a shell command (kind `execute`): the command line, when the AI tool gives it apart from the title. */
  command?: string;
}

/** The name every AI tool is given for Relay's own tool server (`Runtime`, `mcpServersFor`). */
export const RELAY_SERVER = 'relay';

const RELAY_TOOLS: ReadonlySet<string> = new Set(TOOLS.map((tool) => tool.name));
// How AI tools name a tool of that server, measured: "relay: roadmap_status" and "mcp__relay__roadmap_status"
// (Claude Code, whether the tool was loaded at the start or found later with ToolSearch),
// "Run mcp_relay_roadmap_status" (Antigravity), "relay.roadmap_status" and "relay/roadmap_status" (others).
const NAMED = new RegExp(`^(?:(?:run|call|use|tool)[: ]\\s*)?(?:mcp[_.:/ -]+)?${RELAY_SERVER}[_.:/ -]+([a-z][a-z0-9_]*)(?=$|[\\s(])`, 'i');
// ("roadmap_status (relay MCP Server)", as Gemini's tools say it)
const NAMED_AFTER = new RegExp(`^([a-z][a-z0-9_]*) \\(${RELAY_SERVER} mcp server\\)`, 'i');

/**
 * The tool of Relay's own server that is being asked about, when it is one. A call of one of them is never the
 * owner's to allow: who may call which, and what each refuses, is the tool server's own rule (`toolsFor`).
 * Never something the AI tool says is a command or a change to a file, whatever its title.
 */
export function relayTool(asked: Asked): string | undefined {
  if (asked.toolKind && /^(edit|delete|move|execute)$/i.test(asked.toolKind)) {
    return undefined;
  }
  for (const said of [asked.toolName, asked.title]) {
    const name = said ? (NAMED.exec(said.trim()) ?? NAMED_AFTER.exec(said.trim()))?.[1] : undefined;
    if (name && RELAY_TOOLS.has(name)) {
      return name;
    }
  }
  return undefined;
}

/** True for an action that changes files, by its kind when the tool gives one, else by how it is titled. */
export function changesFiles(asked: Asked): boolean {
  return asked.toolKind ? /^(edit|delete|move)$/i.test(asked.toolKind) : /^(edit|write|create|delete|remove|move|rename)\b/i.test(asked.title);
}

/**
 * The one rule for every permission request, whatever the tool:
 * one of Relay's own tools is allowed, at every level; otherwise a read-only agent is refused what
 * changes files, and a shell command that is not plainly one that only reads (`readsOnly`), and is
 * allowed everything else; an agent on auto is allowed; an agent that asks has its request shown to
 * the user. (A shell command can write anywhere, outside the project too, where no check after the
 * reply sees it: it is refused when asked, 2026-11-30.)
 */
export function decide(access: Access, asked: Asked): 'allow' | 'refuse' | 'ask' {
  if (relayTool(asked)) {
    return 'allow';
  }
  if (access === 'read') {
    return changesFiles(asked) || (/^execute$/i.test(asked.toolKind ?? '') && !readsOnly(asked.command ?? asked.title)) ? 'refuse' : 'allow';
  }
  return access === 'auto' ? 'allow' : 'ask';
}

/** Commands that only look, whatever they are given (besides the flags `WRITING_FLAGS` names). */
const READERS: ReadonlySet<string> = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'wc', 'find', 'pwd', 'echo', 'printf', 'which', 'whereis', 'file', 'stat', 'du', 'df', 'tree',
  'sort', 'uniq', 'cut', 'tr', 'nl', 'diff', 'cmp', 'comm', 'jq', 'sed', 'date', 'cd', 'test', '[', 'true', 'false', 'basename', 'dirname', 'realpath', 'readlink',
  'md5', 'md5sum', 'shasum', 'sha256sum', 'xxd', 'hexdump', 'od', 'strings', 'ps', 'whoami', 'uname', 'id', 'hostname', 'type', 'column', 'fold', 'rev', 'seq', 'sleep', 'lsof',
  // (the shell's `read`, in `while read line; do … done`: it sets a variable from its input)
  'read',
]);
/** Flags that make a reader write: `find -delete`, `sed -i`, `sort -o`. */
const WRITING_FLAGS: Record<string, RegExp> = {
  find: /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/,
  sed: /^(-i.*|--in-place.*|-[a-zA-Z]*i[a-zA-Z]*)$/,
  sort: /^(-o.*|--output.*)$/,
  tree: /^-o$/,
};
/** What git does that only reads. */
const GIT_READS: ReadonlySet<string> = new Set(['log', 'status', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'describe', 'shortlog', 'cat-file', 'rev-list', 'merge-base', 'reflog', 'whatchanged', 'name-rev', 'for-each-ref', 'show-ref', 'var', 'help', 'version']);
/** What docker does that only reads. */
const DOCKER_READS: ReadonlySet<string> = new Set(['ps', 'logs', 'inspect', 'images', 'version', 'info', 'stats', 'top', 'port']);
/** A redirect of output: its operator (`>`, `2>>`, `2>&`, `&>`) and where it goes. */
interface Redirect {
  op: string;
  target: string;
}
// (a redirect that writes nothing: to nowhere, or onto the other output stream)
const harmless = (redirect: Redirect) => redirect.op !== '<>' && (redirect.target === '/dev/null' || (redirect.op.endsWith('&') && /^(\d|-)$/.test(redirect.target)));
/**
 * The shell's own words that only shape a compound command: a loop (`for f in *.md; do … done`, `while read l; do …
 * done`), a test (`if … then … fi`), `!`. What they run is read as the commands it is; they run nothing themselves.
 */
const LEADING = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', 'time']);
const CLOSING = new Set(['done', 'fi']);

/**
 * A command line cut into its commands and the operators between them, quotes kept as written. Null when it holds
 * something that runs a command of its own that cannot be read here: `$(…)`, backticks, `<(…)`, a here-document.
 */
function commandsOf(line: string): { words: string[]; redirects: Redirect[] }[] | null {
  const out: { words: string[]; redirects: Redirect[] }[] = [];
  let words: string[] = [];
  let redirects: Redirect[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  // (the input redirect whose file the next word names: read as any word is, quotes and all, then set aside. Cut
  // short at the first space or `;` instead, `cat < "a;echo x" ; rm -rf y; echo '"' \'` was read as two harmless
  // commands, quotes shifted by one, and `rm -rf y` hidden inside the second)
  let input: '<' | '<>' | null = null;
  const endWord = () => {
    if (word && input) {
      if (input === '<>') {
        redirects.push({ op: '<>', target: word });
      }
      input = null;
    } else if (word) {
      words.push(word);
    }
    word = '';
  };
  const endCommand = () => {
    endWord();
    if (words.length || redirects.length) {
      out.push({ words, redirects });
    }
    words = [];
    redirects = [];
  };
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        word += char;
      }
      continue;
    }
    if (char === '`' || (char === '$' && line[index + 1] === '(')) {
      return null;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\' && index + 1 < line.length) {
        word += line[++index];
      } else {
        word += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '\\' && index + 1 < line.length) {
      word += line[++index];
      continue;
    }
    if (char === '<' && (line[index + 1] === '(' || line[index + 1] === '<')) {
      return null;
    }
    if (char === '<') {
      // An input redirect (`done < list.txt`, `<&3`) only reads; `<>` opens its file for writing too. Its file is the
      // next word (`input`); one with none before the next operator is not read here
      endWord();
      if (input) {
        return null;
      }
      const writes = line[index + 1] === '>';
      if (writes || line[index + 1] === '&') {
        index++;
      }
      input = writes ? '<>' : '<';
      continue;
    }
    if (input && !word && (char === '>' || char === ';' || char === '|' || char === '&' || char === '\n' || char === '(' || char === ')' || char === '{' || char === '}')) {
      return null;
    }
    if (char === '>' || (char === '&' && line[index + 1] === '>')) {
      // A redirect: the fd before it, the operator, and where it goes
      let said = /^\d$/.test(word) ? word : '';
      if (said) {
        word = '';
      }
      endWord();
      if (char === '&') {
        said += '&';
        index++;
      }
      said += '>';
      if (line[index + 1] === '>') {
        said += '>';
        index++;
      }
      if (line[index + 1] === '&') {
        said += '&';
        index++;
      }
      while (line[index + 1] === ' ') {
        index++;
      }
      let target = '';
      while (index + 1 < line.length && !/[\s;&|]/.test(line[index + 1])) {
        target += line[++index];
      }
      redirects.push({ op: said, target });
      continue;
    }
    if (char === ';' || char === '|' || char === '&' || char === '\n' || char === '(' || char === ')' || char === '{' || char === '}') {
      endCommand();
      continue;
    }
    if (/\s/.test(char)) {
      endWord();
      continue;
    }
    word += char;
  }
  if (quote) {
    return null;
  }
  endCommand();
  return input ? null : out;
}

/**
 * True only for a shell command that plainly only reads: every command in it is one that looks (`READERS`, git's and
 * docker's reading commands, sqlite3 opened read only), with no flag that makes it write, and nothing is written by a
 * redirect. A compound command is read as the commands in it: loops and tests (`for f in *.md; do echo "$f"; head -n 45
 * "$f"; done`, `while read l; do … done < list`, `if … then … fi`), `;`, `&&` and pipes. Anything else, or anything
 * that cannot be read here, is taken to write: a read-only agent is refused it.
 */
export function readsOnly(line: string): boolean {
  const commands = commandsOf(line.trim());
  if (!commands || !commands.length) {
    return false;
  }
  return commands.every(({ words: said, redirects }) => {
    if (!redirects.every(harmless)) {
      return false;
    }
    // (the shell's own words around a command: what is left is the command they run, or nothing)
    const start = said.findIndex((word) => !LEADING.has(word));
    const words = start < 0 ? [] : said.slice(start);
    if (!words.length || (words.length === 1 && CLOSING.has(words[0]))) {
      return true;
    }
    // (`for f in a b c`: it only names what the loop goes over)
    if (words[0] === 'for') {
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] ?? '') && (words.length === 2 || words[2] === 'in');
    }
    // (variables set for it, or on their own: `M=/a/b; cat $M/x`)
    const rest = words.slice(words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)));
    if (words.every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) {
      return true;
    }
    const [first, ...args] = rest;
    const name = first.replace(/^.*\//, '');
    if (name === 'git') {
      let subIndex = -1;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('-')) {
          subIndex = i;
          break;
        }
        // Reject global config/hook/path override flags before the subcommand
        if (/^(-c|--config-env|--exec-path|--git-dir)(=|$)/.test(arg) || arg.startsWith('-c')) {
          return false;
        }
        if (arg === '-C' || arg === '--work-tree' || arg === '--namespace' || arg === '--super-prefix') {
          i += 1;
        }
      }
      const sub = subIndex < 0 ? undefined : args[subIndex];
      const after = subIndex < 0 ? [] : args.slice(subIndex + 1);
      if (sub === 'diff' || sub === 'log' || sub === 'show') {
        if (after.some((arg) => /^(-o|--output(=|$))/.test(arg))) {
          return false;
        }
      }
      if (sub === 'branch' || sub === 'tag' || sub === 'remote' || sub === 'stash' || sub === 'worktree' || sub === 'config') {
        // (only as a listing: `git branch`, `git branch -a`, `git tag -l`, `git remote -v`, `git stash list`, `git config --get x`)
        return sub === 'stash' || sub === 'worktree' ? after[0] === 'list' : sub === 'config' ? after.some((arg) => /^--(get|get-all|list|get-regexp)$|^-l$/.test(arg)) : after.every((arg) => /^-(a|r|l|v|vv|-list|-all|-verbose|-remotes|-show-current|-contains|-merged|-no-merged)$/.test(arg));
      }
      return !!sub && GIT_READS.has(sub);
    }
    if (name === 'docker') {
      const sub = args.find((arg) => !arg.startsWith('-'));
      return !!sub && (DOCKER_READS.has(sub) || (sub === 'compose' && ['ps', 'logs', 'config', 'ls', 'images', 'top'].includes(args[args.indexOf(sub) + 1] ?? '')));
    }
    if (name === 'sqlite3') {
      const ro = args.includes('-readonly') || args.some((arg) => /mode=ro\b/.test(arg));
      if (!ro) {
        return false;
      }
      // Reject -cmd/-init flags and dot-commands (.shell, .system, .output, .once, etc.)
      if (args.some((arg) => /^--?(cmd|init)(=|$)/.test(arg) || /\n\s*\./.test(arg))) {
        return false;
      }
      const positional = args.filter((arg) => !arg.startsWith('-'));
      if (positional[0] && /^\s*\.[A-Za-z]/.test(positional[0]) && !/[\\/]/.test(positional[0])) {
        return false;
      }
      if (positional.slice(1).some((arg) => /^\s*\./.test(arg))) {
        return false;
      }
      return true;
    }
    if (!READERS.has(name)) {
      return false;
    }
    const writing = WRITING_FLAGS[name];
    // (sed's own `w file` command, alone or after a substitution, writes too)
    if (name === 'sed' && args.some((arg) => /(^|[;}\n])\s*[wW](\s+\S|$)|\/[gpiIme0-9]*w(\s+\S|$)/.test(arg))) {
      return false;
    }
    return !writing || !args.some((arg) => writing.test(arg));
  });
}

/**
 * The tool's modes that fit each level, best first, for a tool Relay has no table for: its own
 * read-only mode or the mode that asks before acting for an agent that may only read, its
 * automatic mode for auto. Never a planning mode: there an agent writes a plan and waits for it to
 * be approved instead of doing what it was asked.
 */
const USUAL: Record<Access, string[]> = { read: ['read-only', 'readonly', 'read_only', 'default'], auto: ['auto'], ask: ['default'] };

/** The mode to put a chat's tool in for a level: the first one in the tool's table that it offers; none when it offers none of them. */
export function modeFor(access: Access, dialect: Pick<AcpDialect, 'modes'>, offered: string[]): string | undefined {
  const wanted = dialect.modes?.[access] ?? USUAL[access];
  return wanted.map((id) => offered.find((candidate) => candidate.toLowerCase() === id.toLowerCase())).find(Boolean);
}
