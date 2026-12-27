import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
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
  return { dataDir, recordsDir, repoDir, worktreeDir, log, inputs, staged };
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
  const assemble = promptAssembler(conn, { recordsDir, globalRules: async () => "Be plain.", projectRules: async () => '' });
  const text = await assemble({ sessionId: 'x', instructions: 'Role', task, inputs });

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
});
