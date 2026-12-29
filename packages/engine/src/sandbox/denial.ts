// Tells a safety-box refusal from an ordinary failure. The box (Landlock on Linux, Seatbelt on macOS) answers a path it
// hides with a plain permission error, so a command that dies on one would otherwise read as broken code and be
// "repaired" again and again. Found once, at the command runner, and said in words the owner can act on.
import { accessSync, constants } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { accessOf } from '@relay-v3/contract';
import { sandboxLauncher } from '@relay-v3/storage/sandbox';
import { stripAnsi } from '../pipeline/log-excerpt';
import type { JobBox } from './box';

const REFUSED = String.raw`(?:permission denied|operation not permitted)`;
/**
 * Where a permission error names its path: after the error and quoted (Node `EACCES: permission denied, open '/x'`,
 * Python `[Errno 13] Permission denied: '/x'`), quoted before it (`'/a b': Permission denied`), or bare before it
 * (`cat: /x: Permission denied`, Go `open /x: permission denied`). `Operation not permitted` is what Seatbelt says.
 */
const REFUSAL_FORMS = [
  new RegExp(String.raw`${REFUSED}[^'"\n]*?['"](\/[^'"\n]+)['"]`, 'gi'),
  new RegExp(String.raw`['"\`‘](\/[^'"\`’\n]+)['"\`’]: ${REFUSED}`, 'gi'),
  new RegExp(String.raw`(?:^|[\s:])(\/[^\s:'"\`]+): ${REFUSED}`, 'gim'),
];
/** Bounds the filesystem lookups one failed run may cost. */
const MAX_REFUSALS = 32;

/** Every absolute path a permission error in `output` names, in the order they appear. */
function refusedPaths(output: string): string[] {
  const found: Array<{ at: number; path: string }> = [];
  const text = stripAnsi(output);
  for (const form of REFUSAL_FORMS) {
    for (const match of text.matchAll(form)) {
      const path = match[1];
      if (path !== undefined && isAbsolute(path)) found.push({ at: match.index + match[0].indexOf(path), path });
    }
  }
  const ordered = found.sort((a, b) => a.at - b.at).map(({ path }) => path);
  return [...new Set(ordered)].slice(0, MAX_REFUSALS);
}

/** `path` and its nearest existing ancestor, both canonical (a path the job never created resolves through its folder). */
function located(path: string, host: JobBox['host']): { canonical: string; existing: string } {
  let existing = path;
  let rest = '';
  for (;;) {
    const real = host.realpath(existing);
    if (real !== null) return { canonical: rest === '' ? real : join(real, rest), existing: real };
    const parent = dirname(existing);
    if (parent === existing) return { canonical: path, existing: path };
    rest = rest === '' ? basename(existing) : join(basename(existing), rest);
    existing = parent;
  }
}

/** Whether Relay itself, outside any box, may change `path`: if so, only the box can have refused it. */
type HostWritable = (path: string) => boolean;
const hostWritable: HostWritable = (path) => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The path the safety box refused a command, else null. Only a box this host really enforces can refuse anything; and a
 * path is the box's doing only when its policy hides it, or keeps it read-only where Relay itself could change it. A
 * refusal on a path the box lets the job change, or one the OS would refuse anyway, is an ordinary fault, judged as before.
 */
export function boxDenial(output: string, box: Pick<JobBox, 'policy' | 'host'>, writable: HostWritable = hostWritable): string | null {
  const paths = refusedPaths(output);
  if (paths.length === 0 || sandboxLauncher(box.host) === null) return null;
  return paths.find((path) => {
    const { canonical, existing } = located(path, box.host);
    const access = accessOf(box.policy, canonical);
    return access === 'none' || (access === 'read' && writable(existing));
  }) ?? null;
}

/** What the owner is told: what was blocked, that the command itself is not at fault, and what can be done. */
export function denialMessage(path: string): string {
  return `The safety box blocked this command from using ${path}, which is outside what jobs may use or change. `
    + 'The code is not at fault, so it was not retried. Keep what the command needs inside the project, or ask for that location to be allowed.';
}
