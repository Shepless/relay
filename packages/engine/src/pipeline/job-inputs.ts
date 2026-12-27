// What a remote job's prompt may name. Each file it points at is copied into the job's folder (flat, as the worker file
// routes serve it) and every main-computer path is rewritten to where the worker has it. A file that cannot be staged
// is a `MissingInputError`: the step stays on the main computer rather than run without it.
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { assertSavedRecord, projectFileLocation, projectUploadsDir } from '../tools/records';

/** Where a worker puts a job's input files, from the working folder its agent runs in: outside it, so never committed. */
const WORKER_INPUTS_DIR = '../inputs';

export class MissingInputError extends Error {
  constructor(path: string, options?: ErrorOptions) {
    super(`A remote job cannot be given ${path}`, options);
    this.name = 'MissingInputError';
  }
}

export interface JobInputs {
  /** Stages project file `path` ("docs/x.md", "uploads/a.pdf") and answers what the worker's prompt calls it. */
  add(path: string): Promise<string>;
  /** `text` with every path into this computer's project rewritten, staging the files it names. */
  rewrite(text: string): Promise<string>;
  /** The names of the files staged so far, for the worker to fetch from the job's folder. */
  staged(): readonly string[];
}

interface JobInputsOptions {
  readonly recordsDir: string;
  readonly repoDir: string;
  /** The step's build worktree on this computer, when it has one. */
  readonly worktreeDir?: string | undefined;
  readonly jobDir: string;
}

/** A folder of this computer's, and what a prompt's path into it becomes on the worker (`rest` is '' or starts with "/"). */
interface Root {
  readonly dir: string;
  readonly map: (rest: string) => Promise<string> | string;
}

/** A path ends at white space, a comma, a quote or a bracket; punctuation that closes a sentence is not part of it. */
const PATH_TAIL = /^(?:\/[^\s,`'"()<>[\]{}|]*)?/;
/** Nor is the place in the file it points to: `:12`, `:12:5`, `:3-9` or `#top` (but `brief#2.pdf` is a name). */
const TRAILING = /(?:#[\w-]+|(?::\d+(?:-\d+)?)+)?[.:;!?*]*$/;
/** Inside a longer path (`packages/srv/app`) it is another folder; after a flag (`-I/srv/app`) or an escaped line break it is not. */
const NOT_INSIDE_PATH = String.raw`(?:(?<![\w.-])|(?<=(?:^|\s)-[A-Za-z]|\\[nrt]))`;
/** The folder's name goes on (`repo-old`, `repo.bak`): another folder, not this one. */
const NOT_LONGER_NAME = String.raw`(?![\w-]|\.\w)`;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function jobInputs({ recordsDir, repoDir, worktreeDir, jobDir }: JobInputsOptions): JobInputs {
  /** Each source file's name in the job's folder, so a file named twice is copied once. */
  const names = new Map<string, Promise<string>>();
  const staged: string[] = [];

  const copy = async (file: string, n: number, check: () => Promise<boolean>): Promise<string> => {
    if (!(await check())) throw new MissingInputError(file);
    const name = `${n}-${basename(file).replace(/[^A-Za-z0-9._-]/g, '-').slice(-100)}`;
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    // The file may be unreadable, or gone since the check.
    await copyFile(file, join(jobDir, name)).catch((cause: unknown) => {
      throw new MissingInputError(file, { cause });
    });
    staged.push(name);
    return name;
  };
  /** Numbers `file` before anything is awaited, so files added at once are named in the order asked, not as the disk answers. */
  const stage = async (file: string, check: () => Promise<boolean>): Promise<string> => {
    let name = names.get(file);
    if (name === undefined) names.set(file, (name = copy(file, names.size + 1, check)));
    return `${WORKER_INPUTS_DIR}/${await name}`;
  };

  const add = async (path: string): Promise<string> => {
    const location = projectFileLocation(recordsDir, path);
    if (location === undefined) throw new MissingInputError(path);
    return stage(location.file, () => assertSavedRecord(recordsDir, path).then(() => true, () => false));
  };

  /** A file in Git's own folder (a failed check's full log) is in no checkout, so it is staged like a record. */
  const addGitFile = (file: string): Promise<string> => stage(file, () =>
    Promise.all([realpath(join(repoDir, '.git')), realpath(file)])
      .then(async ([git, real]) => real.startsWith(git + sep) && (await stat(real)).isFile()).catch(() => false));

  const inCheckout = (rest: string): string => rest.slice(1) || (rest === '' ? '.' : './');
  const unstageable = (dir: string) => (rest: string): never => {
    throw new MissingInputError(dir + rest);
  };

  const roots = (): Root[] => {
    const dataDir = dirname(recordsDir);
    return [
      { dir: recordsDir, map: (rest) => add(rest.slice(1)) },
      { dir: projectUploadsDir(recordsDir), map: (rest) => add(`uploads${rest}`) },
      { dir: join(repoDir, '.git'), map: (rest) => addGitFile(join(repoDir, '.git', rest)) },
      ...(worktreeDir === undefined ? [] : [{ dir: worktreeDir, map: inCheckout }]),
      { dir: repoDir, map: inCheckout },
      { dir: dataDir, map: unstageable(dataDir) },
    ];
  };

  /** Git names folders by their real path, so a root reached through a link is looked for both ways. */
  const spelled = async (): Promise<Root[]> => {
    const all = await Promise.all(roots().map(async (root) => {
      const real = await realpath(root.dir).catch(() => root.dir);
      return real === root.dir ? [root] : [root, { ...root, dir: real }];
    }));
    // The longest first: a worktree or the records folder is inside the data folder.
    return all.flat().sort((a, b) => b.dir.length - a.dir.length);
  };

  const rewrite = async (text: string): Promise<string> => {
    const known = await spelled();
    const found = new RegExp(`${NOT_INSIDE_PATH}(?:${known.map((root) => escape(root.dir)).join('|')})${NOT_LONGER_NAME}`, 'g');
    let out = '';
    let done = 0;
    for (const match of text.matchAll(found)) {
      if (match.index < done) continue;
      const root = known.find((each) => each.dir === match[0]);
      if (root === undefined) continue;
      const tail = PATH_TAIL.exec(text.slice(match.index + match[0].length))?.[0] ?? '';
      const rest = tail.replace(TRAILING, '');
      out += text.slice(done, match.index) + await root.map(rest);
      done = match.index + match[0].length + rest.length;
    }
    return out + text.slice(done);
  };

  return { add, rewrite, staged: () => [...staged] };
}
