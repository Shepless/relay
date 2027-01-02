// Test-only: never imported by a program. Whether a process a test started is still running, on Linux and macOS alike.
import { readFileSync } from 'node:fs';

type ProcessState = 'live' | 'zombie' | 'dead';

/** Signal 0 decides everywhere; only Linux's procfs can also tell a zombie, waiting to be reaped, from a live process. */
function read(pid: number): ProcessState {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'dead';
    throw error; // a permission failure is not evidence that the process went
  }
  if (process.platform !== 'linux') return 'live';
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'dead';
    throw error;
  }
  return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z') ? 'zombie' : 'live';
}

/** `pid`'s state, trusted only while this very process still reads as live: a check that cannot see never says gone. */
export function processState(pid: number): ProcessState {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Not a process id: ${pid}`);
  if (read(process.pid) !== 'live') throw new Error('The process check cannot see a live process');
  return read(pid);
}
