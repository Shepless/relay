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
const any: Check = () => true;
const none: Check = args => args.length === 0;
const noArg = (...bad: RegExp[]): Check => args => !args.some(a => bad.some(b => b.test(a)));
const subIn = (subs: string[], rest: Check = any): Check => args => !!args[0] && subs.includes(args[0]) && rest(args.slice(1));

const GIT_BAD = /^(--output|-c$|-c.|--config-env|--exec-path|--git-dir|--work-tree|-C$|-C.|--ext-diff|--textconv|-o$|-o.|--upload-pack|--receive-pack|--open-files-in-pager|-O)/;
const git: Check = args => {
  if (args.some(a => GIT_BAD.test(a))) { return false; }
  const [sub, ...rest] = args[0] === '--no-pager' ? args.slice(1) : args;
  const flags = rest.filter(a => a.startsWith('-'));
  const positional = rest.filter(a => !a.startsWith('-'));
  switch (sub) {
    case 'status': case 'log': case 'diff': case 'show': case 'rev-parse': case 'ls-files': case 'blame': case 'shortlog': case 'describe': return true;
    // (listing only: a name would create a branch or tag, these flags change them)
    case 'branch': return !positional.length && flags.every(f => /^(-a|--all|-r|--remotes|-v|-vv|--verbose|-l|--list|--show-current|--no-color|--color|--merged|--no-merged|--contains|--sort=.*)$/.test(f));
    case 'tag': return !positional.length && flags.every(f => /^(-l|--list|-n\d*|--sort=.*|--contains|--merged|--no-merged)$/.test(f));
    // (not `remote show`: it contacts the remote)
    case 'remote': return !positional.length && flags.every(f => /^(-v|--verbose)$/.test(f));
    default: return false;
  }
};
const DOCKER_READ = ['ps', 'images', 'logs', 'version', 'info', 'top', 'port', 'ls'];
// (not inspect or compose config: they print environment variables, secrets included)
const COMPOSE_READ = ['ps', 'logs', 'ls', 'images', 'top', 'version'];
/** `docker compose [-f x.yml] [-p name] ps`: the global options, then a sub-command that only looks. */
const compose: Check = args => {
  let i = 0;
  while (i < args.length && /^(-f|--file|-p|--project-name)$/.test(args[i])) { i += 2; }
  return subIn(COMPOSE_READ)(args.slice(i));
};
const docker: Check = args => {
  if (args[0] === 'compose') { return compose(args.slice(1)); }
  if (args[0] === 'stats') { return args.includes('--no-stream'); }
  return subIn(DOCKER_READ)(args);
};
// (ps's BSD-style `e`, as in `ps eww`, shows each process's environment, secrets included)
const ps: Check = args => args.every(a => a.startsWith('-') || !/e/.test(a));

const READ: Record<string, Check> = {
  ls: any, cat: any, head: any, tail: any, wc: any, stat: any, file: any, du: any, df: any, free: any, uptime: none, uname: any, whoami: none, id: any,
  grep: any, egrep: any, fgrep: any, rg: noArg(/^--pre/, /^--search-zip$/, /^-z$/), pgrep: any, lsblk: any, which: any, echo: any, pwd: none, nproc: none, lscpu: none,
  sensors: none, ping: any, dig: any, nslookup: any, cut: any, jq: noArg(/\benv\b/, /^--(raw|slurp)file/), test: any, true: none, diff: noArg(/^--to-file/, /^--from-file/), md5sum: any, sha256sum: any,
  basename: any, dirname: any, tr: any, column: any, realpath: any, readlink: any, last: any, w: any, vmstat: any, iostat: any, netstat: any,
  date: none, hostname: none,
  'nvidia-smi': args => args.every(a => /^(-L|--list-gpus|-q|--query|--query-gpu=[\w.,]+|--format=[\w,]+|-i|\d+)$/.test(a)),
  tree: noArg(/^-o/, /^--output/),
  sort: noArg(/^-o/, /^--output/, /^--compress-program/, /^-[a-zA-Z]*o/),
  uniq: args => args.filter(a => !a.startsWith('-')).length <= 1,
  journalctl: noArg(/^--vacuum/, /^--rotate/, /^--flush/, /^--relinquish/, /^--setup-keys/, /^--sync/, /^--update-catalog/),
  ss: noArg(/^-[a-zA-Z]*K/, /^--kill/),
  ip: args => {
    const a = args.filter(x => !/^(-br|-brief|-4|-6|-s|-c|-color)$/.test(x));
    return !a.length || (['a', 'addr', 'address'].includes(a[0]) && (a.length === 1 || a[1] === 'show')) || (['l', 'link'].includes(a[0]) && (a.length === 1 || a[1] === 'show'))
      || (['r', 'route'].includes(a[0]) && (a.length === 1 || a[1] === 'show'));
  },
  find: args => args.every(a => !a.startsWith('-') || /^-(name|iname|type|maxdepth|mindepth|mtime|mmin|size|newer|path|ipath|not|print|empty|readable)$/.test(a)),
  top: args => args.some(a => /^-b/.test(a)),
  git, docker,
  'docker-compose': compose,
  systemctl: subIn(['status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-timers', 'list-unit-files']),
  ps,
};
// Secrets stay out of the chat: naming them asks too (globs are refused, so `.e*` cannot hide one)
const SECRETS = /(^|[\s/'"=])\.env(\.|\b)|secret|password|passwd|shadow|id_rsa|id_ed25519|id_ecdsa|\.pem\b|\.key\b|token|credential|\.netrc|\.pgpass|environ\b/i;
// Shell syntax that could run, write or hide anything: newlines, chaining, background, expansions,
// redirections, subshells, globs
const SHELL = /[\r\n&;`$<>(){}*?[\]\\!]|\|\|/;

/** A pipe segment's words, quotes removed (an empty list when quoting is unbalanced). */
function words(segment: string): string[] | undefined {
  const out: string[] = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment))) {
    if (m[3] !== undefined && /['"]/.test(m[3])) { return undefined; } // (a quote inside a word: not read)
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

/**
 * Whether a command only looks (reads logs, status, files): it then runs without asking.
 * Conservative: any shell syntax beyond plain words and pipes, sudo, environment
 * assignments, secrets, and any command or argument not known to only look make it a
 * change, which asks you first.
 */
export function isReadOnly(command: string): boolean {
  const c = command.trim();
  if (!c || SHELL.test(c) || SECRETS.test(c)) { return false; }
  for (const segment of c.split('|')) {
    const w = words(segment);
    if (!w?.length) { return false; }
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
