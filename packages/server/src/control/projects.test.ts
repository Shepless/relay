import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cloneRepository, checkRepository, listFolder } from './projects';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

let dir: string;
let root: string;
let origin: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'clone-')));
  root = join(dir, 'projects');
  origin = join(dir, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(origin, 'a.txt'), 'a');
  git(origin, 'add', '.');
  git(origin, 'commit', '--quiet', '-m', 'one');
  git(origin, 'branch', 'dev');
  // the allowed remotes are mapped onto the local repository, so no network is touched
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git',
    GIT_CONFIG_KEY_1: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_1: 'git@example.test:o/r.git',
  });
});

afterEach(() => {
  vi.useRealTimers();
  // Restored in place: replacing `process.env` would detach it from the environment child processes inherit.
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(dir, { recursive: true, force: true });
});

test('clones https and git@ remotes into projectsRoot/<folder>, on the named branch when given', async () => {
  const https = await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root, branch: 'dev' });
  expect(https).toBe(join(root, 'r'));
  expect(git(https, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('dev');
  const ssh = await cloneRepository({ url: 'git@example.test:o/r.git', projectsRoot: root, folder: 'second' });
  expect(existsSync(join(ssh, 'a.txt'))).toBe(true);
});

test.each([
  ['file:///etc/passwd', undefined],
  ['ext::sh -c touch% /tmp/x', undefined],
  ['--upload-pack=touch /tmp/x', undefined],
  ['/local/path', undefined],
  ['https://example.test/o/r.git', '../escape'],
  ['https://example.test/o/r.git', 'a/b'],
])('refuses %s with folder %s and leaves nothing behind', async (url, folder) => {
  await expect(cloneRepository({ url, projectsRoot: root, folder })).rejects.toThrow();
  expect(readdirSync(dir)).toEqual(['origin']);
});

test('refuses an option-like branch and an existing or dangling-link destination, keeping what is there', async () => {
  const url = 'https://example.test/o/r.git';
  await expect(cloneRepository({ url, projectsRoot: root, branch: '--upload-pack=x' })).rejects.toThrow('not a valid branch');
  await cloneRepository({ url, projectsRoot: root });
  await expect(cloneRepository({ url, projectsRoot: root })).rejects.toThrow('already exists');
  expect(existsSync(join(root, 'r', 'a.txt'))).toBe(true);
  symlinkSync(join(dir, 'missing'), join(root, 'link'));
  await expect(cloneRepository({ url, projectsRoot: root, folder: 'link' })).rejects.toThrow('already exists');
  expect(readdirSync(root).sort()).toEqual(['link', 'r']);
});

test('a failed clone removes its folder and never shows credentials', async () => {
  process.env['GIT_CONFIG_COUNT'] = '0';
  const error = await cloneRepository({ url: 'https://user:secret@127.0.0.1:1/o/r.git', projectsRoot: root }).catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain('secret');
  expect(readdirSync(root)).toEqual([]);
});

test('an ssh sign-in failure says Relay cannot prompt and removes its folder', async () => {
  process.env['GIT_CONFIG_COUNT'] = '0';
  process.env['GIT_SSH_COMMAND'] = `sh -c 'echo "Permission denied (publickey)." >&2; exit 255'`;
  await expect(cloneRepository({ url: 'git@example.test:o/r.git', projectsRoot: root })).rejects.toMatchObject({ payload: { reason: 'repository_needs_sign_in' } });
  expect(readdirSync(root)).toEqual([]);
});

test('git runs without the sidecar token, though the server holds it', async () => {
  const bin = join(dir, 'bin');
  const dump = join(dir, 'env.txt');
  mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  // a wrapper that records what the child inherited, then runs the real git
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nenv >> '${dump}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  Object.assign(process.env, { PATH: `${bin}:${process.env['PATH']}`, RELAY_DOCKER_TOKEN: 'sentinel-1', updater_token: 'sentinel-2' });

  await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root });

  const seen = readFileSync(dump, 'utf8');
  expect(seen).toContain('GIT_TERMINAL_PROMPT=0');
  expect(seen).not.toMatch(/sentinel-/);
});

test('listFolder flags git repositories without running git, and sorts repositories before folders before files', async () => {
  const base = join(dir, 'browse');
  mkdirSync(join(base, 'zeta', '.git'), { recursive: true });
  mkdirSync(join(base, 'alpha'));
  writeFileSync(join(base, 'a.txt'), 'a');
  const listing = await listFolder(base);
  expect(listing).toEqual({
    path: base,
    homeDir: homedir(),
    isGitRepo: false,
    entries: [{ name: 'zeta', isDir: true, isGitRepo: true }, { name: 'alpha', isDir: true, isGitRepo: false }, { name: 'a.txt', isDir: false }],
  });
  expect((await listFolder(join(base, 'zeta'))).isGitRepo).toBe(true);
});

test('a clone is stopped once git goes silent, not for taking long while it reports progress', async () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const script = (body: string): void => writeFileSync(join(bin, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env['PATH'] = `${bin}:${process.env['PATH']}`;
  const url = 'https://example.test/o/r.git';

  // Like the real git, which reports the download only when asked for progress and not also told to be quiet.
  script(`case " $* " in *' --quiet '*|*' -q '*) say=: ;; *' --progress '*) say=printf ;; *) say=: ;; esac
for i in 1 2 3; do while [ ! -e '${dir}'/go$i ]; do sleep 0.01; done; $say 'Receiving objects: %s0%%\\r' $i >&2; : > '${dir}'/said$i; done`);
  // The silence limit runs on a fake clock, moved 500 ms between reports: three silences under the limit, well over it together.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let settled = false;
  const slow = cloneRepository({ url, projectsRoot: root, folder: 'slow' }, 600).finally(() => (settled = true));
  for (const i of [1, 2, 3]) {
    await vi.advanceTimersByTimeAsync(500);
    writeFileSync(join(dir, `go${i}`), '');
    // A turn of the event loop reads git's pipe, which was written before the marker appeared.
    do await new Promise(setImmediate);
    while (!settled && !existsSync(join(dir, `said${i}`)));
    await new Promise(setImmediate);
  }
  await slow;
  vi.useRealTimers();

  script('exec sleep 30');
  await expect(cloneRepository({ url, projectsRoot: root, folder: 'hung' }, 600)).rejects.toThrow('Cloning timed out');
  expect(readdirSync(root)).toEqual(['slow']);
});

// Captured from Node 22 and git 2.43 on Linux (LC_ALL=C), verbatim.
const CAPTURED_CLONE_FAILURES: readonly [string, string, string?][] = [
  ["fatal: repository 'https://github.com/relay-nope/missing.git/' not found", 'repository_not_found'],
  ['fatal: Could not resolve host: github.invalid', 'repository_not_found'],
  ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'repository_needs_sign_in'],
  ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'repository_needs_sign_in'],
  ['fatal: Remote branch nope not found in upstream origin', 'repository_not_found', 'nope'],
];

test.each(CAPTURED_CLONE_FAILURES)('a failed clone that git reports as "%s" is explained as %s, with the raw text only in the details', async (stderr, reason, branch) => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncat >&2 <<'EOF'\n${stderr}\nEOF\nexit 128\n`, { mode: 0o755 });
  process.env['PATH'] = `${bin}:${process.env['PATH']}`;
  const error = await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root, branch }).catch((e: unknown) => e);
  expect(error).toMatchObject({ name: 'ProblemError', payload: { reason, detail: stderr, ...(branch && { params: { branch } }) } });
  expect((error as Error).message).not.toMatch(/fatal|exit|git@/);
  expect(readdirSync(root)).toEqual([]);
});

test('a clone that breaks off mid-download shows git\'s error in the details, without the progress before it', async () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // Captured from git 2.39.5 (LC_ALL=C) with the sending side cut off; repeated progress states left out.
  const printed = "Cloning into 'c2'...\nremote: Enumerating objects: 53, done.        \nremote: Counting objects:  98% (52/53)        \rremote: Counting objects: 100% (53/53), done.        \n"
    + 'remote: Compressing objects: 100% (3/3), done.        \nReceiving objects:   1% (1/53)\rReceiving objects:   3% (2/53)\r';
  const failure = 'fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output';
  writeFileSync(join(dir, 'stderr.txt'), `${printed}${failure}\n`);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncat '${join(dir, 'stderr.txt')}' >&2\nexit 128\n`, { mode: 0o755 });
  process.env['PATH'] = `${bin}:${process.env['PATH']}`;
  await expect(cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root })).rejects.toMatchObject({ payload: { reason: 'something_went_wrong', detail: failure } });
});

test('a missing, unreadable or non-repository folder is explained in plain English, and a missing git is told apart from a missing folder', async () => {
  const missing = join(dir, 'my-ap');
  // `ENOENT: no such file or directory, scandir '<dir>/my-ap'` from node
  await expect(listFolder(missing)).rejects.toMatchObject({ payload: { reason: 'folder_missing', params: { folder: missing } } });
  await expect(checkRepository(missing)).rejects.toMatchObject({ payload: { reason: 'folder_missing' } });

  const plain = join(dir, 'plain');
  mkdirSync(plain);
  await expect(checkRepository(plain)).rejects.toMatchObject({ code: 'notFound', message: `No git repository at ${plain}.` });

  const locked = join(dir, 'locked');
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    // root reads anything, so the refusal can only be proved for an ordinary user
    if (process.getuid?.() !== 0) await expect(listFolder(locked)).rejects.toMatchObject({ payload: { reason: 'folder_not_allowed', detail: expect.stringContaining('EACCES') } });
  } finally {
    chmodSync(locked, 0o755);
  }

  // `spawn git ENOENT` means a missing git only while the folder exists
  const empty = join(dir, 'no-programs');
  mkdirSync(empty);
  process.env['PATH'] = empty;
  await expect(checkRepository(origin)).rejects.toMatchObject({ payload: { reason: 'git_missing', detail: 'spawn git ENOENT' } });
});
