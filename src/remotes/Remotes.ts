import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';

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
  return [nodePath.join(home, '.relay', 'remotes.json'), ...workspaceFolders.map(ws => nodePath.join(ws, '.relay', 'remotes.json'))];
}

/** Every server, a project's winning over a shared one of the same name. */
export function loadRemotes(files: string[]): { remotes: Map<string, Remote>; errors: string[] } {
  const remotes = new Map<string, Remote>();
  const errors: string[] = [];
  for (const file of files) {
    let json: Record<string, Partial<Remote>>;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e: any) { if (e?.code !== 'ENOENT') { errors.push(`${file}: ${e?.message ?? e}`); } continue; }
    for (const [name, r] of Object.entries(json ?? {})) {
      if (!r?.ssh) { errors.push(`${file}: "${name}" has no ssh host`); continue; }
      const policy = (['read-only', 'ask', 'trusted'] as const).includes(r.policy as RemotePolicy) ? r.policy as RemotePolicy : 'read-only';
      remotes.set(name, { name, ssh: String(r.ssh), root: r.root ? String(r.root) : undefined, notes: r.notes ? String(r.notes) : undefined, policy, file });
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

// Commands that only look. Anything else (or anything this check cannot read) asks first.
const READ = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'stat', 'file', 'wc', 'du', 'df', 'free', 'uptime', 'uname',
  'hostname', 'whoami', 'id', 'date', 'ps', 'pgrep', 'journalctl', 'ss', 'netstat', 'lsblk', 'which', 'echo', 'pwd', 'nproc', 'lscpu', 'sensors',
  'nvidia-smi', 'ping', 'dig', 'nslookup', 'tree', 'sort', 'uniq', 'cut', 'jq', 'sed', 'test', 'true', 'diff', 'md5sum', 'sha256sum', 'basename', 'dirname',
  'docker', 'docker-compose', 'systemctl', 'git', 'curl', 'wget', 'top', 'ip', 'tr', 'column', 'realpath', 'readlink', 'last', 'w', 'vmstat', 'iostat']);
// (not config: compose config prints the resolved settings, secrets from .env included)
const DOCKER_READ = new Set(['ps', 'logs', 'inspect', 'images', 'stats', 'version', 'info', 'top', 'port', 'events', 'ls']);
const SYSTEMCTL_READ = new Set(['status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-timers', 'list-unit-files', 'show', 'cat']);
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'describe', 'remote', 'tag', 'ls-files', 'blame', 'shortlog']);

function words(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean).filter((w, i, all) => !(i < all.length - 1 && /^[A-Z_][A-Z0-9_]*=/.test(w) && all.slice(0, i).every(x => /^[A-Z_][A-Z0-9_]*=/.test(x))));
}

/**
 * Whether a command only looks (reads logs, status, files): it then runs without asking.
 * Conservative: redirections, command substitution, sudo, secrets files, and any command
 * or sub-command not known to be read-only make it a change, which asks you first.
 */
export function isReadOnly(command: string): boolean {
  const c = command.trim();
  if (!c || /[`]|\$\(|<\(|>\s*[^&]|>>|\btee\b|\bsudo\b|\bxargs\b|\bdoas\b/.test(c)) { return false; }
  // Secrets stay out of the chat: reading them asks too
  if (/(^|[\s/'"])\.env(\.|\b)|secret|password|passwd|shadow|id_rsa|id_ed25519|\.pem\b|\.key\b|token/i.test(c)) { return false; }
  for (const segment of c.split(/&&|\|\||;|\|/)) {
    const w = words(segment);
    if (!w.length) { continue; }
    const [cmd, sub, third] = w;
    if (!READ.has(cmd)) { return false; }
    if (cmd === 'docker') {
      if (sub === 'compose') { if (!third || !DOCKER_READ.has(third)) { return false; } } else if (!sub || !DOCKER_READ.has(sub)) { return false; }
    }
    if (cmd === 'docker-compose' && (!sub || !DOCKER_READ.has(sub))) { return false; }
    if (cmd === 'systemctl' && (!sub || !SYSTEMCTL_READ.has(sub))) { return false; }
    if (cmd === 'git' && (!sub || !GIT_READ.has(sub))) { return false; }
    if (cmd === 'sed' && w.some(x => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) { return false; }
    if (cmd === 'find' && w.some(x => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fls'].includes(x))) { return false; }
    if (cmd === 'curl' && w.some(x => /^(-X|--request|-d|--data.*|-F|--form|-T|--upload-file|-o|--output|-O|--remote-name)$/.test(x) && !/^(-X|--request)$/.test(x))) { return false; }
    if (cmd === 'curl' && w.some((x, i) => /^(-X|--request)$/.test(x) && !/^GET$/i.test(w[i + 1] ?? ''))) { return false; }
    if (cmd === 'wget' && !w.some(x => /^-q?O-$|^-O$/.test(x))) { return false; }
    if (cmd === 'top' && !w.includes('-b') && !w.some(x => /^-bn?\d*$/.test(x))) { return false; }
    if (cmd === 'ip' && sub && !['addr', 'a', 'route', 'r', 'link', 'l', '-br', '-4', '-6'].includes(sub)) { return false; }
  }
  return true;
}

/** Run a command on a server over SSH (key login only: a password prompt fails at once). */
export function runRemote(r: Remote, command: string, timeoutMs = 120_000, sshPath = 'ssh'): Promise<{ ok: boolean; output: string; code: number | null; ms: number }> {
  const started = Date.now();
  const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const full = r.root ? `cd ${quoted(r.root)} && ${command}` : command;
  return new Promise(resolve => {
    execFile(sshPath || 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', r.ssh, full], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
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
