// What the add-project wizard shows of a folder before it is added: whether it is a git repository, and its name,
// branch and check command as its manifest declares them. Read-only, and async so a slow disk never stalls the server.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { checkRepository, git } from './projects';

export interface FolderInspection {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly checkCommand: string | null;
}

/** `~` and `~/…` mean the server host's home; anything else is returned as given. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') return home;
  return path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

const read = (path: string): Promise<string | null> => readFile(path, 'utf8').catch(() => null);
const firstGroup = (text: string, pattern: RegExp): string | null => pattern.exec(text)?.[1]?.trim() || null;

interface Manifest {
  readonly name: string | null;
  readonly check: string | null;
}

/** Manifests in the order they decide: the first one present that names a check command wins it, the first name wins the name. */
const MANIFESTS: readonly { readonly file: string; readonly parse: (text: string) => Manifest }[] = [
  {
    file: 'package.json',
    parse: (text) => {
      try {
        const json = JSON.parse(text) as { name?: unknown; scripts?: Record<string, unknown> };
        const scripts = json.scripts ?? {};
        const name = typeof json.name === 'string' ? json.name.trim() : '';
        const has = (script: string): boolean => {
          const body = scripts[script];
          return typeof body === 'string' && body.trim() !== '';
        };
        return { name: name || null, check: has('check') ? 'npm run check' : has('test') ? 'npm test' : null };
      } catch {
        return { name: null, check: null };
      }
    },
  },
  { file: 'Cargo.toml', parse: (text) => ({ name: firstGroup(text, /^\s*name\s*=\s*"([^"]+)"/m), check: 'cargo test' }) },
  { file: 'go.mod', parse: (text) => ({ name: firstGroup(text, /^module\s+(\S+)/m)?.split('/').pop() ?? null, check: 'go test ./...' }) },
  { file: 'pyproject.toml', parse: (text) => ({ name: firstGroup(text, /^\s*name\s*=\s*"([^"]+)"/m), check: 'pytest' }) },
  { file: 'Makefile', parse: (text) => ({ name: null, check: /^check:/m.test(text) ? 'make check' : /^test:/m.test(text) ? 'make test' : null }) },
];

/** Inspects the git repository's top folder at `path` (`~` expanded); throws, naming why, when it is not one. */
export async function inspectFolder(path: string, home?: string): Promise<FolderInspection> {
  const top = await checkRepository(expandHome(path, home));
  const branch = (await git(top, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '')).trim();
  let name: string | null = null;
  let check: string | null = null;
  for (const { file, parse } of MANIFESTS) {
    const text = await read(join(top, file));
    if (text === null) continue;
    const found = parse(text);
    name ??= found.name;
    check ??= found.check;
  }
  return { path: top, name: name ?? basename(top), branch: branch && branch !== 'HEAD' ? branch : null, checkCommand: check };
}
