import { expect, test } from 'vitest';
import {
  missingInstallableTools, parseServerFrame, workerAgentInput, workerCheckInput, workerCheckReport, WORKER_PROVISIONABLE_TOOLS, parseWorkerFrame, WORKER_LIMITS,
  type JobId, type ServerFrame, type WorkerCapabilities, type WorkerFrame, type WorkerId,
} from './index';

const workerId = '11111111-1111-4111-8111-111111111111' as WorkerId;
const jobId = '22222222-2222-4222-8222-222222222222' as JobId;
const sha = 'a'.repeat(40);

const capabilities: WorkerCapabilities = {
  os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_000,
  tools: [{ name: 'git', version: '2.51.0', ready: true }, { name: 'openscad', ready: false, problem: 'render failed' }],
  browser: { ready: true },
  webgl: { ready: false, problem: 'no 3D context' },
};

const auth = { type: 'auth', protocol: 1, workerId, credential: 'secret-credential', capabilities } as const;
const done = { type: 'job.done', jobId, status: 'succeeded', inputCommit: sha, resultCommit: null, exitCode: 0 } as const;
const check = {
  type: 'job.start', jobId, runId: '33333333-3333-4333-8333-333333333333', inputCommit: sha,
  work: { kind: 'check', checks: [{ cwd: '.', command: 'npm test' }], timeoutMs: 60_000 },
} as const;

const fromWorker = (frame: unknown) => parseWorkerFrame(JSON.stringify(frame));
const fromServer = (frame: unknown) => parseServerFrame(JSON.stringify(frame));

test('every frame is read in its own direction only', () => {
  const telemetry = { cpuPercent: 12.5, memUsedMb: 2048, memTotalMb: 8192, load1m: 0.4 };
  const up: unknown[] = [auth, { type: 'heartbeat' }, { type: 'heartbeat', telemetry }, { type: 'job.output', jobId, stream: 'stderr', chunk: '\0'.repeat(WORKER_LIMITS.chunk) }, done,
    { type: 'job.tool', jobId, callId: 1, path: '/call', token: 't', chunk: '{}', last: true },
    { type: 'tool_installed', requestId: 'r', tool: 'codex', ok: false, error: 'npm failed', capabilities },
    { type: 'update_result', requestId: 'r', ok: false, error: 'not published yet', retryable: true },
    { type: 'provision_result', requestId: 'r', ok: false, results: [{ tool: 'browser', status: 'failed', error: 'no admin access' }], capabilities: { ...capabilities, provision: true } },
  ];
  const down: unknown[] = [
    { type: 'auth.ok' }, check, { ...check, work: { kind: 'agent', runner: 'claude' } }, { type: 'job.input', jobId, chunk: '{}\n' }, { type: 'job.cancel', jobId },
    { type: 'job.tool.result', jobId, callId: 1, status: 200, chunk: '{}', last: true },
    { type: 'install_tool', requestId: 'r', tool: 'agy' }, { type: 'install_tool', requestId: 'r', tool: 'copilot' }, { type: 'provision', requestId: 'r', tools: ['copilot'] }, { type: 'provision', requestId: 'r' }, { type: 'provision', requestId: 'r', tools: ['cargo', 'browser'] }, { type: 'update', requestId: 'r', version: '3.93.0' },
  ];
  for (const frame of up) {
    expect(fromWorker(frame)).toEqual({ ok: true, frame: frame as WorkerFrame });
    expect(fromServer(frame).ok).toBe(false);
  }
  for (const frame of down) {
    expect(fromServer(frame)).toEqual({ ok: true, frame: frame as ServerFrame });
    expect(fromWorker(frame).ok).toBe(false);
  }
});

test('unknown frames, bad IDs, bad commit hashes and oversized frames are refused', () => {
  const up: unknown[] = [
    null, [], { type: 'shell' }, { type: 'heartbeat', extra: 1 }, { type: 'heartbeat', telemetry: { cpuPercent: 101, memUsedMb: 1, memTotalMb: 1, load1m: 0 } }, { type: 'heartbeat', telemetry: { cpuPercent: 1, memUsedMb: 1, memTotalMb: 0, load1m: 0 } }, { ...auth, protocol: 2 }, { ...auth, workerId: 'box-1' },
    { ...done, jobId: jobId.replace('2', 'A') }, { ...done, inputCommit: sha.slice(1) }, { ...done, inputCommit: `${sha}a` },
    { ...done, resultCommit: 'A'.repeat(40) }, { ...done, resultCommit: 'main' },
    { type: 'job.output', jobId, stream: 'stdout', chunk: 'x'.repeat(WORKER_LIMITS.chunk + 1) },
  ];
  for (const frame of up) expect(fromWorker(frame).ok, JSON.stringify(frame)?.slice(0, 200)).toBe(false);
  const down: unknown[] = [
    { type: 'job.cancel', jobId: '../x' }, { ...check, runId: '1' }, { ...check, inputCommit: 'HEAD' }, { ...check, work: { kind: 'deploy' } },
    { ...check, work: { ...check.work, checks: [] } }, { ...check, work: { ...check.work, checks: [{ cwd: '../up', command: 'x' }] } },
    { type: 'install_tool', requestId: 'r', tool: 'left-pad' }, { type: 'provision', requestId: 'r', tools: ['node'] },
  ];
  for (const frame of down) expect(fromServer(frame).ok, JSON.stringify(frame)).toBe(false);
  expect(parseWorkerFrame('{')).toEqual({ ok: false, reason: 'frame is not JSON' });
  expect(parseWorkerFrame(' '.repeat(WORKER_LIMITS.frame + 1))).toEqual({ ok: false, reason: 'frame too large' });
  const refused = fromWorker({ ...auth, workerId: 'box-1' });
  expect(refused).toEqual({ ok: false, reason: '$.workerId: expected worker id' });
});

test('capability profiles are strict', () => {
  const tool = { name: 'git', ready: true };
  for (const bad of [
    { ...capabilities, cloud: 'some-vendor' }, { ...capabilities, tools: [tool, tool] }, { ...capabilities, tools: [{ ...tool, name: 'webgl' }] },
    { ...capabilities, browser: undefined },
  ]) expect(fromWorker({ ...auth, capabilities: bad }).ok, JSON.stringify(bad)).toBe(false);
});

test('what is missing counts only the allowed tools that failed their probe', () => {
  expect(missingInstallableTools(capabilities, ['git', 'browser', 'openscad', 'copilot'])).toEqual(['openscad', 'copilot']);
  // past bug: with every installable tool ready, an unready webgl alone left "Install all missing" offered as a no-op
  const allReady = { ...capabilities, tools: WORKER_PROVISIONABLE_TOOLS.filter((tool) => tool !== 'browser').map((name) => ({ name, ready: true })) };
  expect(missingInstallableTools(allReady, WORKER_PROVISIONABLE_TOOLS)).toEqual([]);
});

test('job payloads carry the project Setup and its local files, never a build recipe, and name the project safely', () => {
  const setup = { machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] };
  const payload = { setup, staged: [{ path: '.env', kind: 'file', size: 3 }] };
  expect(workerCheckInput.safeParse({ ...payload, parallel: false, projectId: 'project-1' }).ok).toBe(true);
  expect(workerAgentInput.safeParse({ ...payload, inputs: [] }).ok).toBe(true);
  expect(workerCheckInput.safeParse({ parallel: false, recipe: { install: [], copy: [], link: [] }, staged: [] }).ok).toBe(false);
  expect(workerCheckInput.safeParse({ ...payload, parallel: false, projectId: '../escape' }).ok).toBe(false);
});

test('a check keeps its optional name on the way to a worker and back', () => {
  const named = { cwd: 'web', command: 'npm test', name: 'unit' };
  const unnamed = { cwd: '.', command: 'npm run lint' };
  const start = (checks: unknown[]) => ({ ...check, work: { ...check.work, checks } });
  const report = (checks: unknown[]) => ({
    ran: checks.map((item) => ({
      check: item,
      result: { passed: true, classification: 'passed', exitCode: 0, signal: null, output: '', summary: 'Passed', counts: null, durationMs: 1 },
    })),
    collided: false,
  });

  expect(fromServer(start([named, unnamed]))).toStrictEqual({ ok: true, frame: start([named, unnamed]) });
  expect(workerCheckReport.safeParse(report([named, unnamed]))).toStrictEqual({ ok: true, value: report([named, unnamed]) });
  for (const name of ['', ' unit ', 'Unit', 'two words']) {
    expect(fromServer(start([{ ...named, name }])).ok, name).toBe(false);
    expect(workerCheckReport.safeParse(report([{ ...named, name }])).ok, name).toBe(false);
  }
});
