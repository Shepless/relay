import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { relayDir } from '../utils/RelayHome';

/**
 * Servers agents can run commands on over SSH (`remote_run`): your home server, a staging
 * box. Described in `.relay/remotes.json` (a project's) or `~/.relay/remotes.json` (every
 * project), by name:
 *
 *   { "homeserver": { "ssh": "homeserver", "root": "/opt/wan-editor",
 *                     "notes": "docker compose; logs: docker compose logs backend",
 *                     "policy": "read-only" } }
 *
 * `ssh` is a host from ~/.ssh/config (key login). `policy`: read-only (default: commands
 * that only look run at once, anything else asks you), ask (everything asks), trusted
 * (everything runs).
 */

export type RemotePolicy = 'read-only' | 'ask' | 'trusted';
export interface Remote { name: string; ssh: string; root?: string; notes?: string; policy: RemotePolicy; file: string }

export function remotesFiles(workspaceFolders: string[], home = os.homedir()): string[] {
  return [nodePath.join(relayDir(home), 'remotes.json'), ...workspaceFolders.map(ws => nodePath.join(ws, '.relay', 'remotes.json'))];
}

const STRICTNESS: Record<RemotePolicy, number> = { trusted: 0, 'read-only': 1, ask: 2 };
/** An ssh host (from ~/.ssh/config, or user@host[:port]); never an option. */
const SSH_HOST = /^[A-Za-z0-9_.@:-]+$/;
export const isSshHost = (ssh: string) => SSH_HOST.test(ssh) && !ssh.startsWith('-');

/**
 * Every server. A project's file cannot make a server trusted (an agent that can write files
 * could otherwise give itself every command), and a project's entry for a shared server
 * keeps the stricter of the two policies. `sharedFiles`: the files that are the user's own
 * (default: ~/.relay/remotes.json).
 */
export function loadRemotes(files: string[], sharedFiles = [nodePath.join(relayDir(), 'remotes.json')]): { remotes: Map<string, Remote>; errors: string[] } {
  const remotes = new Map<string, Remote>();
  const errors: string[] = [];
  for (const file of files) {
    const shared = sharedFiles.includes(file);
    let json: Record<string, Partial<Remote>>;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e: any) { if (e?.code !== 'ENOENT') { errors.push(`${file}: ${e?.message ?? e}`); } continue; }
    for (const [name, r] of Object.entries(json ?? {})) {
      if (!r?.ssh) { errors.push(`${file}: "${name}" has no ssh host`); continue; }
      const ssh = String(r.ssh).trim();
      if (!isSshHost(ssh)) { errors.push(`${file}: "${name}": "${ssh}" is not an ssh host (a name from ~/.ssh/config or user@host)`); continue; }
      let policy: RemotePolicy = (['read-only', 'ask', 'trusted'] as const).includes(r.policy as RemotePolicy) ? r.policy as RemotePolicy : 'read-only';
      if (!shared && policy === 'trusted') {
        errors.push(`${file}: "${name}": a project's remotes.json cannot make a server trusted (set that in ~/.relay/remotes.json); it asks instead`);
        policy = 'ask';
      }
      const before = remotes.get(name);
      if (before && STRICTNESS[before.policy] > STRICTNESS[policy]) { policy = before.policy; }
      remotes.set(name, { name, ssh, root: r.root ? String(r.root) : undefined, notes: r.notes ? String(r.notes) : undefined, policy, file });
    }
  }
  return { remotes, errors };
}

/** Add or replace a server in a remotes file. */
export function saveRemote(file: string, r: Omit<Remote, 'file' | 'name'> & { name: string }): void {
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
  json[r.name] = { ssh: r.ssh, ...(r.root ? { root: r.root } : {}), ...(r.notes ? { notes: r.notes } : {}), policy: r.policy };
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

// Commands that only look, each with the arguments it may take. Anything else (or anything
// this check cannot read) asks first. An allowlist by construction: shell syntax that could
// run or write anything (expansions, redirections, chaining, globs, subshells) is refused
// before a command is looked at, so the only way through is a known command, used to look.
type Check = (args: string[]) => boolean;
const none: Check = args => args.length === 0;

/**
 * A command's known read-only options; any other option (an abbreviation, a typo, one that
 * writes or runs something) makes the command ask. `short`: single-letter flags (combinable,
 * `-la`); `val`: letters that take a value (`-n 5`, `-n5`); `long`: `--name` flags, a trailing
 * `=` also allowing `--name=value`; `longVal`: `--name value` / `--name=value`; `num`: `-20`.
 * Exact names only, so GNU-style abbreviations (`--out` for `--output`) are refused.
 */
interface Flags { short?: string; val?: string; long?: string[]; longVal?: string[]; num?: boolean; pos?: (positional: string[]) => boolean; vals?: Record<string, RegExp>; extra?: RegExp }
/** A value taken from the next word: never an option (`-n --rotate`), so an option cannot swallow the next flag. */
const valueWord = (w: string | undefined) => w !== undefined && (!w.startsWith('-') || /^-\d+$/.test(w));
const flags = (f: Flags): Check => args => {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { positional.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (f.longVal?.includes(name)) {
        if (eq < 0 && !valueWord(args[++i])) { return false; }
        const v = eq < 0 ? args[i] : a.slice(eq + 1);
        if (f.vals?.[name] && !f.vals[name].test(v)) { return false; }
        continue;
      }
      if (f.long?.includes(eq < 0 ? name : `${name}=`)) { continue; }
      return false;
    }
    if (a.length > 1 && a.startsWith('-')) {
      if (f.num && /^-\d+$/.test(a)) { continue; }
      if (f.extra?.test(a)) { continue; }
      for (let j = 1; j < a.length; j++) {
        if (f.val?.includes(a[j])) {
          const attached = j < a.length - 1;
          if (!attached && !valueWord(args[++i])) { return false; }
          const v = attached ? a.slice(j + 1) : args[i];
          if (f.vals?.[a[j]] && !f.vals[a[j]].test(v)) { return false; }
          break;
        }
        if (!f.short?.includes(a[j])) { return false; }
      }
      continue;
    }
    positional.push(a);
  }
  return f.pos ? f.pos(positional) : true;
};
/** Positional words first, the sub-command from a list, then that sub-command's options. */
const subs = (table: Record<string, Check>): Check => args => {
  const sub = args[0];
  return !!sub && Object.prototype.hasOwnProperty.call(table, sub) && table[sub](args.slice(1));
};

const LOG_FLAGS: Flags = {
  short: 'p', val: 'nSG', num: true,
  long: ['oneline', 'graph', 'decorate', 'decorate=', 'all', 'stat', 'shortstat', 'numstat', 'name-only', 'name-status', 'pretty=', 'format=', 'abbrev-commit',
    'date=', 'reverse', 'first-parent', 'no-merges', 'merges', 'follow', 'patch', 'color', 'no-color', 'relative-date', 'since=', 'until=', 'after=', 'before=',
    'author=', 'grep=', 'max-count=', 'no-patch', 'summary', 'topo-order', 'date-order', 'branches', 'tags', 'remotes', 'cherry-pick', 'left-right', 'boundary'],
};
const DIFF_FLAGS: Flags = {
  // (one path at most: with two outside a worktree git diffs the folders as --no-index would)
  // (`-U` takes its count attached only: `-U5`; no --no-index: it reads any file on the server)
  short: 'pwbRM', extra: /^-U\d+$/, pos: p => p.length <= 1,
  long: ['stat', 'shortstat', 'numstat', 'name-only', 'name-status', 'cached', 'staged', 'word-diff', 'word-diff=', 'color', 'no-color', 'ignore-all-space',
    'ignore-space-change', 'unified=', 'patch', 'minimal', 'patience', 'histogram', 'summary', 'find-renames', 'check', 'merge-base'],
};
const git: Check = args => subs({
  status: flags({ short: 'sbuv', long: ['short', 'branch', 'porcelain', 'porcelain=', 'untracked-files', 'untracked-files=', 'ignored', 'long', 'show-stash', 'verbose'] }),
  log: flags(LOG_FLAGS),
  diff: flags(DIFF_FLAGS),
  show: flags({ ...LOG_FLAGS, short: 'pwb', long: [...LOG_FLAGS.long!, ...DIFF_FLAGS.long!] }),
  'rev-parse': flags({ long: ['abbrev-ref', 'short', 'short=', 'verify', 'show-toplevel', 'is-inside-work-tree', 'symbolic-full-name'] }),
  'ls-files': flags({ short: 'cdmisz', long: ['cached', 'deleted', 'modified', 'others', 'ignored', 'stage', 'exclude-standard', 'full-name'] }),
  blame: flags({ short: 'lswcfn', val: 'L', long: ['show-name', 'show-number', 'date='] }),
  shortlog: flags({ short: 'nse', long: ['summary', 'numbered', 'email', 'all'] }),
  describe: flags({ long: ['tags', 'always', 'abbrev=', 'long', 'dirty', 'all'] }),
  // (listing only: a name would create a branch or tag, these flags change them)
  branch: flags({ short: 'arvl', long: ['all', 'remotes', 'verbose', 'list', 'show-current', 'no-color', 'color', 'merged', 'no-merged', 'contains', 'sort='], pos: p => !p.length }),
  tag: flags({ short: 'l', long: ['list', 'sort=', 'contains', 'merged', 'no-merged'], pos: p => !p.length }),
  // (names only: not `remote show`, it contacts the remote; not -v, URLs can hold tokens)
  remote: none,
})(args[0] === '--no-pager' ? args.slice(1) : args);

// (not docker/compose `top` or `inspect`, nor compose `config`: they take ps options that
// print each process's environment, or print environment variables themselves)
const DOCKER_LOGS = flags({ short: 't', val: 'n', long: ['timestamps', 'details', 'no-color', 'no-log-prefix'], longVal: ['tail', 'since', 'until'] });
const COMPOSE: Record<string, Check> = {
  ps: flags({ short: 'aq', long: ['all', 'quiet', 'services'], longVal: ['status', 'format', 'filter'] }),
  logs: DOCKER_LOGS,
  ls: flags({ short: 'aq', long: ['all', 'quiet'], longVal: ['format', 'filter'] }),
  images: flags({ short: 'q', long: ['quiet'] }),
  version: none,
};
/** `docker compose [-f x.yml] [-p name] ps`: the global options, then a sub-command that only looks. */
const compose: Check = args => {
  let i = 0;
  while (i < args.length && /^(-f|--file|-p|--project-name)$/.test(args[i])) { i += 2; }
  return subs(COMPOSE)(args.slice(i));
};
const docker: Check = args => subs({
  compose,
  ps: flags({ short: 'aqsl', val: 'n', long: ['all', 'quiet', 'size', 'no-trunc', 'latest'], longVal: ['filter', 'format', 'last'] }),
  images: flags({ short: 'aq', long: ['all', 'quiet', 'digests', 'no-trunc'], longVal: ['filter', 'format'] }),
  logs: DOCKER_LOGS,
  version: none, info: none, port: flags({}),
  stats: args => args.includes('--no-stream') && flags({ short: 'a', long: ['no-stream', 'all', 'no-trunc'], longVal: ['format'] })(args),
})(args);

// ps: either BSD style (`ps aux`, `ps auxww`) without `e`, or pure POSIX dash groups. Anything
// mixed asks: procps retries a failed SysV parse as BSD options (`ps -auxe`, `ps -xe`), where
// `e` prints each process's environment, secrets included (and FreeBSD's `ps -e` does too)
const PS_TAIL = flags({ val: 'o', longVal: ['sort', 'format'], long: ['no-headers', 'headers', 'forest'], vals: { o: /^[\w,%:=-]+$/ }, pos: p => p.every(a => /^\d+$/.test(a)) });
const ps: Check = args => {
  if (args.length && /^[auxfFlwH]+$/.test(args[0])) { return PS_TAIL(args.slice(1)); }
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-[fFlwHA]+$/.test(a)) { continue; }
    if (/^-[puo]$/.test(a) || /^-[fFlwHA]+o$/.test(a) || /^--(format|sort)$/.test(a)) {
      if ((args[++i] ?? '-').startsWith('-') || !/^[\w,%:=.-]+$/.test(args[i])) { return false; }
      continue;
    }
    if (/^--(no-headers|headers|forest)$/.test(a)) { continue; }
    return false;
  }
  return true;
};

const top: Check = args => args.some(a => /^-[a-zA-Z]*b/.test(a)) && flags({ short: 'bcHiSE1', val: 'ndpoOuUw', num: true })(args);
const systemctl: Check = flags({
  short: 'la', val: 'nt', long: ['no-pager', 'all', 'full', 'failed', 'no-legend', 'plain', 'type=', 'state='], longVal: ['lines'],
  pos: p => ['status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-timers', 'list-unit-files'].includes(p[0] ?? ''),
});
// (not -r / -R / --recursive: they ignore .gitignore and read .env files whole)
const GREP = flags({
  short: 'iIvwxcnlLHhoqsEFGPaz', val: 'ABCme', num: true,
  long: ['ignore-case', 'invert-match', 'word-regexp', 'line-regexp', 'count', 'line-number', 'files-with-matches', 'files-without-match', 'with-filename',
    'no-filename', 'only-matching', 'quiet', 'silent', 'no-messages', 'extended-regexp', 'fixed-strings', 'basic-regexp',
    'perl-regexp', 'color', 'color=', 'colour', 'colour=', 'text', 'null'],
  longVal: ['after-context', 'before-context', 'context', 'max-count', 'regexp', 'include', 'exclude', 'exclude-dir'],
});

const READ: Record<string, Check> = {
  ls: flags({ short: 'aAlhtrSR1dFiGnopsucBgkLHQ', long: ['all', 'almost-all', 'human-readable', 'color', 'color=', 'full-time', 'directory', 'recursive', 'reverse', 'si', 'inode', 'classify', 'no-group', 'numeric-uid-gid', 'size', 'group-directories-first', 'sort=', 'time-style='] }),
  cat: flags({ short: 'nAbeEsTvt', long: ['number', 'show-all', 'number-nonblank', 'squeeze-blank', 'show-ends', 'show-tabs', 'show-nonprinting'] }),
  head: flags({ short: 'qvz', val: 'nc', num: true, long: ['quiet', 'silent', 'verbose'], longVal: ['lines', 'bytes'] }),
  tail: flags({ short: 'qvz', val: 'nc', num: true, long: ['quiet', 'silent', 'verbose'], longVal: ['lines', 'bytes'] }),
  wc: flags({ short: 'lwcmL', long: ['lines', 'words', 'bytes', 'chars', 'max-line-length'] }),
  stat: flags({ short: 'Lft', val: 'c', long: ['dereference', 'file-system', 'terse'], longVal: ['format', 'printf'] }),
  // (not -C / -m / --compile / --magic-file: they compile or load magic files)
  file: flags({ short: 'bLhiNkz', long: ['brief', 'mime', 'mime-type', 'mime-encoding', 'dereference', 'no-dereference', 'keep-going', 'uncompress'] }),
  du: flags({ short: 'ahsckxLHbmS', val: 'd', long: ['human-readable', 'summarize', 'all', 'total', 'apparent-size', 'one-file-system', 'si', 'time'], longVal: ['max-depth'] }),
  df: flags({ short: 'hTiklaPH', val: 'tx', long: ['human-readable', 'si', 'inodes', 'local', 'all', 'portability', 'print-type', 'output', 'output='] }),
  free: flags({ short: 'hbkmgtwlL', val: 'sc', long: ['human', 'wide', 'total', 'si', 'bytes', 'kibi', 'mebi', 'gibi'] }),
  uptime: flags({ short: 'ps', long: ['pretty', 'since'] }),
  uname: flags({ short: 'asnrvmpio', long: ['all'] }),
  whoami: none,
  id: flags({ short: 'ugGnr' }),
  grep: GREP, egrep: GREP, fgrep: GREP,
  // (not rg: it searches folders recursively, credential files included; grep on named files does not)
  pgrep: flags({ short: 'lafxnoic', val: 'uUPgt', long: ['list-name', 'list-full', 'full', 'exact', 'newest', 'oldest', 'count'] }),
  lsblk: flags({ short: 'afmpbdlnrSJ', val: 'o', long: ['all', 'fs', 'perms', 'bytes', 'list', 'json'], longVal: ['output'] }),
  which: flags({ short: 'a' }),
  echo: flags({ short: 'neE' }),
  pwd: none, nproc: none, lscpu: none, sensors: none, true: none, date: none, hostname: none,
  cut: flags({ short: 's', val: 'bcdf', long: ['complement', 'only-delimited'], longVal: ['bytes', 'characters', 'delimiter', 'fields'] }),
  // (not `env` / --rawfile / --slurpfile: they read the environment or other files)
  jq: flags({ short: 'rcSjaCMs', long: ['raw-output', 'compact-output', 'sort-keys', 'join-output', 'ascii-output', 'color-output', 'monochrome-output', 'slurp', 'tab'], pos: p => !p.some(a => /\benv\b|input_filename|\$__loc__/.test(a)) }),
  test: args => args.every(a => !a.startsWith('-') || /^-(eq|ne|lt|le|gt|ge|nt|ot|ef|[bcdefghknprsStuwxzLaoO])$/.test(a)),
  // (not -r / --recursive or -N / --new-file: they print whole files, .env included)
  diff: flags({ short: 'uqyiwbBaestTpc', val: 'UCx', long: ['unified', 'unified=', 'brief', 'side-by-side', 'ignore-case', 'ignore-all-space', 'ignore-space-change', 'ignore-blank-lines', 'text', 'color', 'color='], longVal: ['exclude'] }),
  md5sum: flags({ short: 'bctwz', long: ['binary', 'check', 'text', 'quiet', 'status', 'strict', 'warn', 'tag'] }),
  sha256sum: flags({ short: 'bctwz', long: ['binary', 'check', 'text', 'quiet', 'status', 'strict', 'warn', 'tag'] }),
  basename: flags({ short: 'az', val: 's', long: ['multiple', 'zero'], longVal: ['suffix'] }),
  dirname: flags({ short: 'z', long: ['zero'] }),
  realpath: flags({ short: 'esmqzLP', long: ['canonicalize-existing', 'canonicalize-missing', 'quiet', 'strip', 'no-symlinks', 'zero'] }),
  readlink: flags({ short: 'fenmqsvz', long: ['canonicalize', 'canonicalize-existing', 'canonicalize-missing', 'no-newline', 'quiet', 'silent', 'verbose', 'zero'] }),
  tr: flags({ short: 'cdst', long: ['complement', 'delete', 'squeeze-repeats', 'truncate-set1'] }),
  column: flags({ short: 'tnx', val: 'socN', long: ['table', 'json'], longVal: ['separator', 'output-separator', 'table-columns'] }),
  last: flags({ short: 'FiwaxRd', val: 'nst', num: true }),
  w: flags({ short: 'hsfiou', long: ['no-header', 'short', 'from', 'ip-addr', 'old-style'] }),
  vmstat: flags({ short: 'adfmsSDwt', val: 'S', long: ['active', 'disk', 'stats', 'wide', 'timestamp'], pos: p => p.every(a => /^\d+$/.test(a)) }),
  iostat: flags({ short: 'cdhkmNtxyz', val: 'p', pos: p => p.every(a => /^[\w-]+$/.test(a)) }),
  netstat: flags({ short: 'tulpnaeirsWx46', long: ['tcp', 'udp', 'listening', 'program', 'numeric', 'all', 'extend', 'interfaces', 'route', 'statistics', 'wide'] }),
  'nvidia-smi': args => args.every(a => /^(-L|--list-gpus|-q|--query|--query-gpu=[\w.,]+|--format=[\w,]+|-i|\d+)$/.test(a)),
  // (not -o: it writes a file; tree reads letter clusters its own way, so -L/-I/-P stand alone)
  tree: args => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^-[adfFhilpsugDCn]+$/.test(a) || /^--(dirsfirst|noreport|prune|du)$/.test(a)) { continue; }
      if (a === '-L') { if (!/^\d+$/.test(args[++i] ?? '')) { return false; } continue; }
      if (a === '-I' || a === '-P') { if (!valueWord(args[++i]) || /^-/.test(args[i])) { return false; } continue; }
      if (a.startsWith('-')) { return false; }
    }
    return true;
  },
  // (not -o / --output, -T, --compress-program: they write files or run programs)
  sort: flags({ short: 'bdfgiMhnRrVsucmz', val: 'kt', long: ['numeric-sort', 'human-readable-sort', 'reverse', 'unique', 'ignore-case', 'version-sort', 'general-numeric-sort', 'month-sort', 'stable', 'check'], longVal: ['key', 'field-separator'] }),
  // (one file at most: a second one is written)
  uniq: flags({ short: 'cdDiuz', val: 'fsw', long: ['count', 'repeated', 'unique', 'ignore-case', 'zero-terminated'], longVal: ['skip-fields', 'skip-chars', 'check-chars'], pos: p => p.length <= 1 }),
  // (no --vacuum*, --rotate, --flush and the like: they change the journal)
  journalctl: flags({
    // (no -I: a boolean in systemd 257+, so `-I --rotate` would pass)
    short: 'xreakqlmb', val: 'unpSUtoDM', num: true, vals: { n: /^(\+?\d+|all)$/, lines: /^(\+?\d+|all)$/ },
    long: ['no-pager', 'no-hostname', 'utc', 'reverse', 'system', 'user', 'catalog', 'list-boots', 'disk-usage', 'dmesg', 'quiet', 'all', 'full', 'merge', 'boot', 'boot=', 'no-full'],
    longVal: ['unit', 'user-unit', 'since', 'until', 'lines', 'priority', 'output', 'identifier', 'grep'],
  }),
  // (not -K / --kill)
  ss: flags({ short: 'tulpnaxwrseomiH46', long: ['tcp', 'udp', 'listening', 'processes', 'numeric', 'all', 'unix', 'extended', 'memory', 'info', 'summary', 'no-header'] }),
  ip: args => {
    const a = args.filter(x => !/^(-br|-brief|-4|-6|-s|-c|-color)$/.test(x));
    return !a.length || (['a', 'addr', 'address'].includes(a[0]) && (a.length === 1 || a[1] === 'show')) || (['l', 'link'].includes(a[0]) && (a.length === 1 || a[1] === 'show'))
      || (['r', 'route'].includes(a[0]) && (a.length === 1 || a[1] === 'show'));
  },
  find: args => args.every(a => !a.startsWith('-') || /^-(name|iname|type|maxdepth|mindepth|mtime|mmin|size|newer|path|ipath|not|print|empty|readable)$/.test(a)),
  zpool: subs({ status: flags({ short: 'vxPLtDg', val: 'T' }), list: flags({ short: 'HpvPLg', val: 'oT' }), iostat: flags({ short: 'vlLPyHpg', val: 'T' }) }),
  zfs: subs({ list: flags({ short: 'rHpd', val: 'otsSd' }), get: flags({ short: 'rHp', val: 'dost' }) }),
  top, git, docker, systemctl, ps,
  'docker-compose': compose,
};
// Secrets stay out of the chat: naming them asks too (globs are refused, so `.e*` cannot hide one)
const SECRETS = /(^|[\s/'"=])\.env([._-]|\b)|secret|password|passwd|shadow|id_rsa|id_ed25519|id_ecdsa|\.pem\b|\.key\b|token|credential|\.netrc|\.pgpass|environ\b/i;
// Credential and history files, by path segment: `~/.ssh/x`, `../.aws/credentials`, `.env.production`
const SENSITIVE_SEGMENT = /^(\.env([._-].*)?|\.ssh|\.aws|\.kube|\.gnupg|\.docker|\.npmrc|\.pypirc|\.netrc|\.git-credentials|.*\.env(\..*)?|\.envrc|hosts\.yml|credentials(\.json)?|tokens?\.json|auth\.json|\.pgpass|\.my\.cnf|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*_history|\.history|authorized_keys|known_hosts|shadow|gshadow|sudoers|.*\.(pem|key|p12|pfx|kdbx))$/i;
/** Whether a word names a credential or history file, or a process's own files under /proc. */
function sensitive(word: string): boolean {
  const segs = word.split(/[/=:]+/).filter(s => s && s !== '.');
  const p = segs.indexOf('proc');
  if (p >= 0 && (/^(\d+|self|thread-self)$/.test(segs[p + 1] ?? '') || segs.includes('..'))) { return true; }
  return segs.some(seg => SENSITIVE_SEGMENT.test(seg));
}
// Shell syntax that could run, write or hide anything: newlines, chaining, background, expansions,
// redirections, subshells, globs; and every control character
const SHELL = /[\x00-\x1f\x7f&;`$<>(){}*?[\]\\!]|\|\|/;

/**
 * A pipe segment's words, quotes removed; undefined when quoting is unbalanced or a quote
 * touches anything but a space (`--out"put=x"`, `'a''b'`): the shell would join those into
 * one word this check could not read the same way.
 */
function words(segment: string): string[] | undefined {
  const out: string[] = [];
  // (ASCII space and tab only: the shell does not split on NBSP or other Unicode spaces)
  if (/[^\x00-\x7f]['"]|['"][^\x00-\x7f]/.test(segment)) { return undefined; }
  const re = /'([^']*)'|"([^"]*)"|([^ \t]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment))) {
    if (m[3] !== undefined && /['"]/.test(m[3])) { return undefined; } // (a quote inside a word: not read)
    if (m[3] === undefined) {
      const before = segment[m.index - 1];
      const after = segment[re.lastIndex];
      if ((before !== undefined && !/[ \t]/.test(before)) || (after !== undefined && !/[ \t]/.test(after))) { return undefined; }
    }
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

/**
 * Whether a command only looks (reads logs, status, files): it then runs without asking.
 * Conservative: any shell syntax beyond plain words and pipes, sudo, environment
 * assignments, secrets and credential paths, and any command or option not known to only
 * look make it a change, which asks you first. Network tools (ping, dig) ask too.
 */
export function isReadOnly(command: string): boolean {
  const c = command.trim();
  if (!c || SHELL.test(c) || SECRETS.test(c)) { return false; }
  for (const segment of c.split('|')) {
    const w = words(segment);
    if (!w?.length || w.some(sensitive)) { return false; }
    const [cmd, ...args] = w;
    // (no VAR=value before the command: it can make git, pagers or editors run anything)
    if (/=/.test(cmd)) { return false; }
    const check = Object.prototype.hasOwnProperty.call(READ, cmd) ? READ[cmd] : undefined;
    if (!check || !check(args)) { return false; }
  }
  return true;
}

/** Run a command on a server over SSH (key login only: a password prompt fails at once). */
export function runRemote(r: Remote, command: string, timeoutMs = 120_000, sshPath = 'ssh'): Promise<{ ok: boolean; output: string; code: number | null; ms: number }> {
  const started = Date.now();
  const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const full = r.root ? `cd ${quoted(r.root)} && ${command}` : command;
  return new Promise(resolve => {
    execFile(sshPath || 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', r.ssh, full], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = `${stdout}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim();
      const tail = text.length > 30_000 ? `…(first ${text.length - 30_000} characters left out)\n${text.slice(-30_000)}` : text;
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : null) : 0;
      let output = tail;
      if (err && /Permission denied|publickey|password/i.test(text)) { output = `${tail}\n\nSSH could not log in with a key. Set up key login for ${r.ssh} (ssh-copy-id), then try again.`; }
      if (err && (err as any).killed) { output = `${tail}\n\nStopped after ${Math.round(timeoutMs / 1000)} s.`; }
      resolve({ ok: !err, output: output || '(no output)', code, ms: Date.now() - started });
    });
  });
}
