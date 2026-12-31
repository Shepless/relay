import { EngineeringStandardsStore, OwnersStore } from '@relay-v3/storage';
import { GUIDE_INDEX } from '../guardrails/guides';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { DISPATCH } from '../acp/fixture';
import { ToolServer } from '../tools/server';
import { JobCaller } from './remote';
import { promptAssembler } from '../files/prompt';
import { addSlice, testProject } from './fixture';
import { jobInputs, MissingInputError } from './job-inputs';
import { buildSliceTask } from './slice-prompt';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project() {
  const root = mkdtempSync(join(tmpdir(), 'relay-job-inputs-'));
  dirs.push(root);
  const dataDir = join(root, 'data');
  const recordsDir = join(dataDir, 'records');
  const repoDir = join(root, 'repo');
  const worktreeDir = join(dataDir, 'worktrees', 'build', 'r1');
  const jobDir = join(root, 'job');
  const write = (file: string, text: string): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write(join(recordsDir, 'designs', 'home.html'), '<p>home</p>');
  write(join(recordsDir, 'docs', 'rules.md'), '---\nsummary: The rules\n---\n\nBody');
  write(join(dataDir, 'uploads', 'the brief.pdf'), 'pdf');
  const log = write(join(repoDir, '.git', 'worktrees', 'r1', 'relay-checks', 'check.log'), 'boom');
  mkdirSync(worktreeDir, { recursive: true });
  const inputs = jobInputs({ recordsDir, repoDir, worktreeDir, jobDir });
  const staged = (name: string): string => readFileSync(join(jobDir, name), 'utf8');
  return { dataDir, recordsDir, repoDir, worktreeDir, jobDir, log, inputs, staged };
}

test('a remote prompt names staged copies of its records, docs and logs, and no path on this computer', async () => {
  const { dataDir, recordsDir, repoDir, worktreeDir, log, inputs, staged } = project();
  const conn = testProject();
  addSlice(conn, 's1');
  for (const path of ['designs/home.html', 'uploads/the brief.pdf']) {
    conn.prepare("INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', ?, '', 1)").run(path);
  }
  const plan = `Match ${recordsDir}/designs/home.html. Edit ${worktreeDir}/src/a.ts:12, then run in ${repoDir}.`;
  const task = await buildSliceTask(conn, recordsDir, { id: 's1', title: 'T', plan }, 'build', `Full log: ${log}`, inputs);
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'build', job: 'Build', paths: ['src/a.ts'], protectedPatterns: ['compile('], pureRoots: [],
  }], new Map([['build', new Map([['compile(', 0]])]]));
  new EngineeringStandardsStore(conn, 'project').save(0, [{ do: `Edit ${worktreeDir}/src/a.ts:12`, dont: `Copy ${repoDir}/old.ts` }]);
  const assemble = promptAssembler(conn, {
    recordsDir, readHost: async () => ({ rev: 1, rows: [{ do: `Read ${recordsDir}/designs/home.html`, dont: 'Guess.' }] }),
  });
  const text = await assemble({ sessionId: 'x', instructions: 'Role', task, inputs });

  expect(text).toContain('| Read ../inputs/1-home.html | Guess. |\n| Edit src/a.ts:12 | Copy old.ts |');
  expect(text).toContain(GUIDE_INDEX);
  expect(text).toContain('- `Build` — `src/a.ts`');
  expect(text).not.toContain(dataDir);
  expect(text).not.toContain(repoDir);
  expect(text).toContain('- Design: ../inputs/1-home.html (from slice)');
  expect(text).toContain('- Upload: ../inputs/2-the-brief.pdf (from slice)');
  expect(text).toContain('Match ../inputs/1-home.html. Edit src/a.ts:12, then run in ..');
  expect(text).toContain('Full log: ../inputs/4-check.log');
  expect(text).toContain('# Project docs (read when relevant)\n\n- ../inputs/3-rules.md — The rules');
  expect(inputs.staged().toSorted()).toEqual(['1-home.html', '2-the-brief.pdf', '3-rules.md', '4-check.log']);
  expect(staged('1-home.html')).toBe('<p>home</p>');
  expect(staged('4-check.log')).toBe('boom');

  const unsafe = promptAssembler(conn, {
    recordsDir, readHost: async () => ({ rev: 2, rows: [{ do: `Read ${dataDir}/project.db`, dont: 'Guess.' }] }),
  });
  await expect(unsafe({ sessionId: 'x', instructions: 'Role', task, inputs })).rejects.toThrow(MissingInputError);
});

test('a path is known by where it starts and ends, and files added at once are numbered in the order asked', async () => {
  const { recordsDir, repoDir, inputs } = project();
  const [home, brief] = await Promise.all([inputs.add('designs/home.html'), inputs.add('uploads/the brief.pdf')]);
  expect([home, brief]).toEqual(['../inputs/1-home.html', '../inputs/2-the-brief.pdf']);
  const page = `${recordsDir}/designs/home.html`;
  for (const [text, expected] of [
    [`${page}:3-9, ${page}:12:5.`, `${home}:3-9, ${home}:12:5.`],
    [`${page}#top,${page}`, `${home}#top,${home}`],
    [`see packages${repoDir}/foo.ts`, `see packages${repoDir}/foo.ts`],
    [`file://${repoDir}/foo.ts -I${repoDir}/lib "a\\n${repoDir}/b.ts"`, 'file://foo.ts -Ilib "a\\nb.ts"'],
  ] as const) expect(await inputs.rewrite(text)).toBe(expected);
});

test('an input that cannot be staged fails the prompt, so the step stays local', async () => {
  const { dataDir, recordsDir, repoDir, inputs } = project();
  const conn = testProject();
  addSlice(conn, 's1');
  conn.prepare("INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', 'reports/gone.md', '', 1)").run();
  await expect(buildSliceTask(conn, recordsDir, { id: 's1', title: 'T', plan: 'P' }, 'build', 'Go', inputs)).rejects.toThrow(MissingInputError);
  for (const path of [`${recordsDir}/reports/gone.md`, `${dataDir}/project.db`, `${repoDir}/.git/gone.log`]) {
    await expect(inputs.rewrite(`Read ${path}`)).rejects.toThrow(MissingInputError);
  }
  // A file that passed the check but cannot be copied (here a folder has its place).
  const late = project();
  mkdirSync(join(late.jobDir, '1-home.html'), { recursive: true });
  await expect(late.inputs.add('designs/home.html')).rejects.toThrow(MissingInputError);
});

test('job-input-binding scopes the starting commit to the authenticated caller, even on the same dispatch', async () => {
  const server = new ToolServer({ task_done: (_, caller) => JobCaller.inputOf(caller) });
  const input = { inputCommit: 'a'.repeat(40), localPath: null };
  const job = new JobCaller('worker', DISPATCH, { preTurnHead: input.inputCommit, path: 'host' }, true);
  const lookup = (token: string) => server.call(token, 'task_done', { task: 1 });
  const token = server.grant(job);
  expect(await lookup(token)).toEqual({ ok: true, value: input });
  expect(await lookup(server.grant({ ...job }))).toEqual({ ok: true, value: undefined });
  job.expire();
  expect(await lookup(token)).toEqual({ ok: true, value: undefined });
});
