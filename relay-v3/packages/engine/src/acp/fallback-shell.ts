// The legacy read-only shell allowlist: which diagnostic commands a look-only (or Lead) session may run when the host
// gives no kernel sandbox (non-Linux, no Landlock, or a reachable Docker socket — see `sandbox/detect.ts`). A shell line
// is read word by word as the shell would, and only known programs with arguments known only to read pass.

/** `2>&1`, `>&2` and `>/dev/null` as words of their own: the only redirections a diagnostic command may make. */
const HARMLESS_REDIRECT = /(?<=^|[\s;&|])\d*>(?:&\d|\s*\/dev\/null)(?=$|[\s;&|])/g;
/** A `$` the shell expands in double quotes (a variable, `${`, `$(`): its words would not be the words judged. */
const EXPANDS = /\$[\w{(@*#?!$'"-]/;
// One piece of a shell line: a single- or double-quoted string, an escaped character, a separator, a space, plain text,
// or anything else (a redirection, a subshell's bracket, a quote left open, an expanding `$`), which no diagnostic
// command makes. Plain text's `$` is only ever a literal one, expanding nothing.
const TOKEN = /'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\([^]?)|([;&|\n])|(\s)|((?:[^'"\\;&|\n<>()\s$]|\$(?![\w{(@*#?!$'"-]))+)|[^]/g;

/** A shell line's commands as they are read, word by word. */
class ShellLine {
  readonly commands: string[][] = [];
  private words: string[] = [];
  private word: string | null = null;

  add(piece: string): void {
    this.word = (this.word ?? '') + piece;
  }

  endWord(): void {
    if (this.word !== null) this.words.push(this.word);
    this.word = null;
  }

  endCommand(): void {
    this.endWord();
    if (this.words.length > 0) this.commands.push(this.words);
    this.words = [];
  }
}

/** Reads one `TOKEN` match into `line`, as the shell would; false when it is one no diagnostic command has. */
function take(line: ShellLine, [, single, double, escaped, separator, space, plain]: RegExpMatchArray): boolean {
  if (single !== undefined) line.add(single);
  else if (double !== undefined && !EXPANDS.test(double)) line.add(double.replace(/\\([$`"\\\n])/g, (_, char: string) => (char === '\n' ? '' : char)));
  else if (escaped !== undefined && escaped !== '') line.add(escaped === '\n' ? '' : escaped);
  else if (separator !== undefined) line.endCommand();
  else if (space !== undefined) line.endWord();
  else if (plain !== undefined) line.add(plain);
  else return false;
  return true;
}

// The commands of a shell line, each as its words with quotes and escapes removed as the shell removes them, split at
// `;`, `&`, `|` and new lines outside quotes; null when the line substitutes a command, expands a variable, redirects
// (beside `HARMLESS_REDIRECT`), opens a subshell or leaves a quote open: what it runs is then not what is read here.
function commandsOf(command: string): string[][] | null {
  if (/\$\(|`/.test(command)) return null;
  const line = new ShellLine();
  for (const match of command.replace(HARMLESS_REDIRECT, ' ').matchAll(TOKEN)) if (!take(line, match)) return null;
  line.endCommand();
  return line.commands;
}

/** A program's known-reading flags: any other flag, in a cluster or alone, is not known to only read. */
interface Flags {
  /** Short flags taking no value. */
  readonly short?: string;
  /** Short flags taking a value: the rest of their cluster, or the next word. */
  readonly shortValued?: string;
  readonly long?: readonly string[];
  readonly longValued?: readonly string[];
  /** Which values a flag (by its letter or long name) may take, when not any. */
  readonly value?: Readonly<Record<string, (value: string) => boolean>>;
  /** Which operands (the words not flags) the program may take, when not any. */
  readonly operands?: (operands: readonly string[]) => boolean;
}

const valueOk = (spec: Flags, flag: string, value: string | undefined): boolean => value !== undefined && (spec.value?.[flag]?.(value) ?? true);

/** How many words after long flag `flag` (`name` or `name=value`) its value takes (0 or 1), or -1 when it is not known to read. */
function longFlagWords(spec: Flags, flag: string, next: string | undefined): number {
  const [name = '', ...inline] = flag.split('=');
  if (inline.length === 0 && spec.long?.includes(name)) return 0;
  if (!spec.longValued?.includes(name)) return -1;
  if (inline.length > 0) return valueOk(spec, name, inline.join('=')) ? 0 : -1;
  return valueOk(spec, name, next) ? 1 : -1;
}

/** How many words after flag word `arg` (a long flag, or a cluster of short ones) its value takes, or -1 when not known to read. */
function flagWords(spec: Flags, arg: string, next: string | undefined): number {
  if (arg.startsWith('--')) return longFlagWords(spec, arg.slice(2), next);
  for (let letter = 1; letter < arg.length; letter += 1) {
    const flag = arg[letter] ?? '';
    if (spec.short?.includes(flag)) continue;
    if (!spec.shortValued?.includes(flag)) return -1;
    const attached = arg.slice(letter + 1);
    if (attached !== '') return valueOk(spec, flag, attached) ? 0 : -1;
    return valueOk(spec, flag, next) ? 1 : -1;
  }
  return 0;
}

/** Whether `args` use only `spec`'s flags, each with an allowed value, and allowed operands. */
function onlyFlags(spec: Flags, args: readonly string[]): boolean {
  const operands: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (arg === '--') {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      operands.push(arg);
      continue;
    }
    const taken = flagWords(spec, arg, args[at + 1]);
    if (taken < 0) return false;
    at += taken;
  }
  return spec.operands?.(operands) ?? true;
}

const reads = (): boolean => true;
const flagsOf = (spec: Flags) => (args: readonly string[]): boolean => onlyFlags(spec, args);
const isGet = (method: string): boolean => /^(?:GET|HEAD)$/.test(method);

const GIT_READS = new Set(['log', 'status', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'describe', 'shortlog', 'rev-list', 'grep']);
/** `--output` to a file, or `git grep`'s `-O`/`--open-files-in-pager` (or any unambiguous `--op...` prefix), which runs a program of its caller's choosing. */
const GIT_WRITES = /^--output(?:=|$)/, GREP_RUNS = /^(?:-[^-]*O|--op)/;
/** `git [-C dir] [--no-pager]` and a subcommand that only reads, never `--output` to a file nor `grep -O` running a program. */
function gitReads(args: readonly string[]): boolean {
  let at = 0;
  while (args[at] === '-C' || args[at] === '--no-pager') at += args[at] === '-C' ? 2 : 1;
  const [sub = '', ...rest] = args.slice(at);
  const acts = sub === 'grep' ? [GIT_WRITES, GREP_RUNS] : [GIT_WRITES];
  return !rest.some((arg) => acts.some((pattern) => pattern.test(arg))) && gitSubReads(sub, rest[0]);
}
/** Whether git subcommand `sub`, its next word `next`, only reads. */
function gitSubReads(sub: string, next: string | undefined): boolean {
  if (GIT_READS.has(sub)) return true;
  if (sub === 'reflog') return next === undefined || next === 'show' || next.startsWith('-'); // `show`, named or implied
  return (sub === 'stash' || sub === 'worktree') && next === 'list';
}

const DOCKER_READS = new Set(['ps', 'logs', 'inspect', 'images', 'top', 'version', 'info']);
const COMPOSE_READS = new Set(['ps', 'logs', 'top', 'version', 'images', 'config']);
/** `docker` or `docker compose [-f file|-p name]` and a subcommand that only reads, never with `-o`/`--output`. */
function dockerReads(args: readonly string[]): boolean {
  if (args.some((arg) => /^(?:-[^-]*o|--output)/.test(arg))) return false;
  if (args[0] !== 'compose') return DOCKER_READS.has(args[0] ?? '');
  let at = 1;
  while (/^(?:-f|-p|--file|--project-name|--project-directory)$/.test(args[at] ?? '')) at += 2;
  return COMPOSE_READS.has(args[at] ?? '');
}

const FIND_VALUED = ['-name', '-iname', '-path', '-ipath', '-wholename', '-regex', '-iregex', '-type', '-xtype', '-maxdepth', '-mindepth', '-mtime', '-mmin', '-newer', '-size', '-user', '-group', '-perm'];
const FIND_BARE = ['-H', '-L', '-P', '-empty', '-readable', '-print', '-print0', '-prune', '-ls', '-o', '-or', '-a', '-and', '-not', '-follow', '-xdev', '-depth'];
/** `find` with only tests and printing actions: never `-delete`, `-exec`, `-fls`, `-fprint` or any other. */
function findReads(args: readonly string[]): boolean {
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (FIND_VALUED.includes(arg)) at += 1;
    else if (arg.startsWith('-') && !FIND_BARE.includes(arg)) return false;
  }
  return true;
}

const SQLITE_OPTIONS = new Set(['-readonly', '-header', '-noheader', '-column', '-csv', '-json', '-line', '-list', '-box', '-table', '-markdown', '-batch', '-bail']);
/** SQL functions of the sqlite3 shell that write or run something. */
const SQL_ACTS = /\b(?:writefile|load_extension|edit|fts3_tokenizer)\s*\(/i;
/** PRAGMAs that only report, never set, each with whether it may name what it reports on in parentheses: a setter's
 * `PRAGMA name(value)` is its `PRAGMA name = value`, so those take no argument at all. */
const PRAGMA_READS: Readonly<Record<string, boolean>> = {
  quick_check: true, integrity_check: true, foreign_key_check: true, table_info: true, table_xinfo: true, index_list: true, index_info: true,
  index_xinfo: true, foreign_key_list: true, database_list: false, journal_mode: false, user_version: false, schema_version: false,
  page_count: false, page_size: false, freelist_count: false,
};
/** `PRAGMA [schema.]name` or `PRAGMA [schema.]name(word)`: never an `=`, nor any other form. */
const PRAGMA_FORM = /^pragma\s+(?:\w+\s*\.\s*)?(\w+)\s*(\(\s*(?:\w+|'\w+'|"\w+")\s*\))?$/i;
/** One SQL statement that only reads: a SELECT or a reporting PRAGMA. */
function statementReads(statement: string): boolean {
  if (/^select\b/i.test(statement)) return true;
  const [, name = '', argument] = PRAGMA_FORM.exec(statement) ?? [];
  const takesArgument = Object.hasOwn(PRAGMA_READS, name.toLowerCase()) ? PRAGMA_READS[name.toLowerCase()] : undefined;
  return takesArgument !== undefined && (argument === undefined || takesArgument);
}
/** One SQL argument: `.tables` or `.schema`, or SELECT and reporting PRAGMA statements calling nothing that writes. */
function sqlReads(sql: string): boolean {
  if (sql.startsWith('.')) return /^\.(?:tables|schema)(?:\s+[\w%*]+)?\s*$/.test(sql);
  if (SQL_ACTS.test(sql)) return false;
  const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
  return statements.length > 0 && statements.every(statementReads);
}
/** `sqlite3 [display options] db sql...`: its SQL given (never read from stdin), and only reading. */
function sqliteReads(args: readonly string[]): boolean {
  if (args.some((arg) => arg.startsWith('-') && !SQLITE_OPTIONS.has(arg.replace(/^--/, '-')))) return false;
  const [db, ...sql] = args.filter((arg) => !arg.startsWith('-'));
  return db !== undefined && sql.length > 0 && sql.every(sqlReads);
}

// Each program a diagnostic command may run, and which of its arguments are known only to read. A program that cannot
// cheaply be proven read-only (sed, tree, date, file) is not here.
const PROGRAMS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  ...Object.fromEntries(['cd', 'ls', 'stat', 'ps', 'pgrep', 'grep', 'cat', 'head', 'tail', 'wc', 'du', 'df', 'pwd', 'which', 'uname', 'uptime', 'free', 'lsof', 'jq', 'cut', 'tr', 'echo', 'true', 'false']
    .map((program) => [program, reads])),
  git: gitReads,
  docker: dockerReads,
  find: findReads,
  sqlite3: sqliteReads,
  curl: flagsOf({
    short: 'sSfLiIvk', shortValued: 'mHX', long: ['silent', 'show-error', 'fail', 'location', 'include', 'head', 'verbose', 'insecure', 'compressed'],
    longValued: ['max-time', 'connect-timeout', 'header', 'request'], value: { X: isGet, request: isGet },
  }),
  sort: flagsOf({
    short: 'bdfgiMhnRrsuVzc', shortValued: 'kt', longValued: ['key', 'field-separator'],
    long: ['reverse', 'numeric-sort', 'unique', 'ignore-case', 'human-numeric-sort', 'version-sort', 'stable', 'general-numeric-sort', 'month-sort', 'random-sort', 'check'],
  }),
  uniq: flagsOf({
    short: 'cdDuiz', shortValued: 'fsw', long: ['count', 'repeated', 'unique', 'ignore-case'], longValued: ['skip-fields', 'skip-chars', 'check-chars'],
    operands: (operands) => operands.length <= 1, // a second operand is the file it writes
  }),
  // Socket listing only: never `-K`/`--kill`, `-D`/`--diag` (writes a file), `-F`/`--filter` (reads one), `-E` (waits forever), `-N` (netns).
  ss: flagsOf({
    short: 'hVHOnralTomepiMsbZz46tuwdxS0', shortValued: 'fA',
    long: ['help', 'version', 'no-header', 'oneline', 'numeric', 'resolve', 'all', 'listening', 'threads', 'options', 'extended', 'memory', 'processes',
      'info', 'tos', 'cgroup', 'tipcinfo', 'mptcp', 'summary', 'bpf', 'context', 'contexts', 'ipv4', 'ipv6', 'tcp', 'udp', 'dccp', 'raw', 'unix', 'sctp',
      'packet', 'vsock', 'tipc', 'xdp', 'inet-sockopt'],
    longValued: ['family', 'query'],
  }),
  rg: flagsOf({
    short: 'inlcwvFSsHNoULu', shortValued: 'egtTABCm',
    long: ['files', 'hidden', 'no-ignore', 'ignore-case', 'smart-case', 'case-sensitive', 'line-number', 'no-line-number', 'count', 'files-with-matches',
      'fixed-strings', 'word-regexp', 'invert-match', 'json', 'vimgrep', 'no-heading', 'heading', 'with-filename', 'no-filename', 'only-matching', 'multiline', 'follow'],
    longValued: ['glob', 'iglob', 'type', 'type-not', 'max-count', 'context', 'before-context', 'after-context', 'regexp', 'max-depth', 'max-columns'],
  }),
};

/** Whether `command` only looks: at least one command, and each a known program with arguments known only to read. */
export function diagnoses(command: string): boolean {
  const commands = commandsOf(command);
  return commands !== null && commands.length > 0
    && commands.every(([program = '', ...args]) => Object.hasOwn(PROGRAMS, program) && (PROGRAMS[program]?.(args) ?? false));
}
