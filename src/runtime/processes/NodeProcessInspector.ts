import { browsersIn, cwdsIn, inside, orphanBrowsersIn, type FoundBrowser } from '../browser/agentBrowser';
import { homeIn, STARTED_BY, type ProcessInspector } from './ProcessSpawner';
import { execFile, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

function execFileText(file: string, args: string[], options: { maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', ...options }, (error, stdout) => {
      resolve({ ok: !error, stdout: typeof stdout === 'string' ? stdout : '' });
    });
  });
}

let linuxBootSec: number | null | undefined;
let linuxClkTck: number | undefined;

function linuxBootAndTck(): { btime: number; clk: number } | undefined {
  if (linuxBootSec === undefined) {
    try {
      const m = /^btime\s+(\d+)/m.exec(readFileSync('/proc/stat', 'utf8'));
      linuxBootSec = m ? Number(m[1]) : null;
    } catch {
      linuxBootSec = null;
    }
  }
  if (linuxBootSec === null) {
    return undefined;
  }
  if (linuxClkTck === undefined) {
    const res = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' });
    const parsed = res.status === 0 ? Number(res.stdout.trim()) : NaN;
    linuxClkTck = Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
  }
  return { btime: linuxBootSec, clk: linuxClkTck };
}

/**
 * Inspects a Linux process via `/proc/<pid>/stat` and `/proc/<pid>/cmdline`.
 * Returns `{ startedAt, command }` when live, `null` when gone or a zombie (no `ps` fallback needed),
 * or `undefined` when `/proc` is unavailable or unparseable (caller falls back to `ps`).
 */
function linuxInspect(pid: number): { startedAt: number; command: string } | null | undefined {
  const info = linuxBootAndTck();
  if (!info) {
    return undefined;
  }
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? null : undefined;
  }
  const rp = stat.lastIndexOf(')');
  if (rp < 0) {
    return undefined;
  }
  const fields = stat.slice(rp + 2).split(' ');
  // field 0 is state ('Z' = zombie), field 19 is starttime in clock ticks since boot
  if (!fields[0] || fields[0].startsWith('Z')) {
    return null;
  }
  const startTicks = Number(fields[19]);
  if (!Number.isFinite(startTicks)) {
    return undefined;
  }
  let command = '';
  try {
    command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+$/, '').replace(/\0/g, ' ');
  } catch {
    // (kernel thread or already exiting)
  }
  if (!command) {
    const lp = stat.indexOf('(');
    command = lp >= 0 ? stat.slice(lp + 1, rp) : '';
  }
  return { startedAt: (info.btime + Math.floor(startTicks / info.clk)) * 1000, command };
}

function linuxProcRows(): [number, number, number][] | undefined {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const rows: [number, number, number][] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const rp = stat.lastIndexOf(')');
      if (rp < 0) {
        continue;
      }
      const fields = stat.slice(rp + 2).split(' ');
      const ppid = Number(fields[1]);
      const pgid = Number(fields[2]);
      if (Number.isFinite(ppid) && Number.isFinite(pgid)) {
        rows.push([Number(name), ppid, pgid]);
      }
    } catch {
      // (process exited while scanning)
    }
  }
  return rows;
}

export class NodeProcessInspector implements ProcessInspector {
  inspect(pid: number): { startedAt: number; command: string } | undefined {
    if (process.platform === 'win32') {
      return undefined; // not supported yet: a process on Windows is never taken for an orphan
    }
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return undefined;
      }
    }
    if (process.platform === 'linux') {
      const fast = linuxInspect(pid);
      if (fast !== undefined) {
        return fast ?? undefined;
      }
    }
    const ps = spawnSync('ps', ['-o', 'lstart=', '-o', 'stat=', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    const line = ps.status === 0 ? ps.stdout.trim() : '';
    // lstart is five fields: "Thu Nov 19 08:28:56 2026"
    const match = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\S+)\s+(.*)$/s.exec(line);
    if (!match || match[2].startsWith('Z')) {
      return undefined; // gone, or a zombie: exited and only waiting to be reaped
    }
    const startedAt = Date.parse(match[1]);
    return Number.isNaN(startedAt) ? undefined : { startedAt, command: match[3] };
  }

  groupAlive(pid: number): boolean {
    if (process.platform === 'win32') {
      return false;
    }
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private straysFromRows(pid: number, rows: [number, number, number][]): { pid: number; startedAt: number }[] {
    const children = new Map<number, number[]>();
    for (const [child, parent] of rows) {
      children.set(parent, [...(children.get(parent) ?? []), child]);
    }
    const groupOf = new Map(rows.map(([child, , group]) => [child, group]));
    const under: number[] = [];
    const walk = (at: number, depth: number) => {
      for (const child of depth < 30 ? (children.get(at) ?? []) : []) {
        under.push(child);
        walk(child, depth + 1);
      }
    };
    walk(pid, 0);
    return under.filter((child) => groupOf.get(child) !== pid).flatMap((child) => ((seen) => (seen ? [{ pid: child, startedAt: seen.startedAt }] : []))(this.inspect(child)));
  }

  private parseStrays(pid: number, stdout: string): { pid: number; startedAt: number }[] {
    const rows = stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter((row): row is [number, number, number] => row.length === 3 && row.every(Number.isFinite));
    return this.straysFromRows(pid, rows);
  }

  strays(pid: number): { pid: number; startedAt: number }[] {
    if (process.platform === 'win32') {
      return [];
    }
    if (process.platform === 'linux') {
      const rows = linuxProcRows();
      if (rows) {
        return this.straysFromRows(pid, rows);
      }
    }
    const ps = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    if (ps.status !== 0) {
      return [];
    }
    return this.parseStrays(pid, ps.stdout);
  }

  async straysAsync(pid: number): Promise<{ pid: number; startedAt: number }[]> {
    if (process.platform === 'win32') {
      return [];
    }
    if (process.platform === 'linux') {
      const rows = linuxProcRows();
      if (rows) {
        return this.straysFromRows(pid, rows);
      }
    }
    const ps = await execFileText('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid='], { env: { ...process.env, LC_ALL: 'C' } });
    if (!ps.ok) {
      return [];
    }
    return this.parseStrays(pid, ps.stdout);
  }

  browsers(home: string, copies?: string): FoundBrowser[] {
    if (process.platform === 'win32') {
      return [];
    }
    // (-E: each command with its environment, so a browser that is not hardened, Playwright's Chromium and headless
    // shell, is known by the profile root it inherited from its agent; an installed Chrome shows none. About 400 KB)
    const ps = spawnSync('ps', ['-A', '-E', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    if (ps.status !== 0) {
      return [];
    }
    const found = browsersIn(ps.stdout, home);
    const orphans = copies ? orphanBrowsersIn(ps.stdout, home) : [];
    if (copies && orphans.length) {
      // (where each runs, in one look, only for these: lsof says 1 when one of them has gone meanwhile, and still lists the rest)
      const lsof = spawnSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', orphans.map((one) => one.pid).join(',')], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
      const cwds = cwdsIn(lsof.stdout ?? '');
      for (const one of orphans) {
        const cwd = cwds.get(one.pid);
        if (cwd && inside(cwd, copies)) {
          found.push({ ...one, cwd });
        }
      }
    }
    return found;
  }

  async browsersAsync(home: string, copies?: string): Promise<FoundBrowser[]> {
    if (process.platform === 'win32') {
      return [];
    }
    const ps = await execFileText('ps', ['-A', '-E', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'command='], { maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    if (!ps.ok) {
      return [];
    }
    const found = browsersIn(ps.stdout, home);
    const orphans = copies ? orphanBrowsersIn(ps.stdout, home) : [];
    if (copies && orphans.length) {
      const lsof = await execFileText('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', orphans.map((one) => one.pid).join(',')], { env: { ...process.env, LC_ALL: 'C' } });
      const cwds = cwdsIn(lsof.stdout);
      for (const one of orphans) {
        const cwd = cwds.get(one.pid);
        if (cwd && inside(cwd, copies)) {
          found.push({ ...one, cwd });
        }
      }
    }
    return found;
  }

  carriesHome(pid: number, home: string): boolean | undefined {
    if (process.platform === 'linux') {
      try {
        return homeIn(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'), home);
      } catch {
        return undefined;
      }
    }
    if (process.platform !== 'darwin') {
      return undefined;
    }
    // (-E: its command, then its environment, each `KEY=value` after a space; shown for a process of this user that is
    // not one of the system's own. A value may hold spaces, so this home is looked for as a whole entry, followed by the
    // end or by the next entry)
    const ps = spawnSync('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    const line = ps.status === 0 ? ps.stdout.replace(/\n+$/, '') : '';
    const entry = ` ${STARTED_BY}=`;
    if (!line.includes(entry)) {
      return undefined;
    }
    const rest = line.slice(line.lastIndexOf(entry) + entry.length);
    return rest === home || (rest.startsWith(`${home} `) && /^ [A-Za-z_][A-Za-z0-9_]*=/.test(rest.slice(home.length)));
  }

  killOne(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    try {
      process.kill(process.platform === 'win32' ? pid : -pid, signal);
      return true;
    } catch {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  }
}
