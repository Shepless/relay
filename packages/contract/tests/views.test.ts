import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  CHART_TYPES,
  chartSpec,
  type ChartSpec,
  DEFAULT_WORKFLOW_TEMPLATES,
  engineToServer,
  type EngineToServer,
  INBOX_HEAD_CAP,
  isImageRecordPath,
  isRecordPath,
  parseChartSpec,
  parseTableSpec,
  RECORD_FOLDER_KIND,
  RECORD_FOLDERS,
  recordKindOf,
  recordUrlOf,
  type ReleaseJobOutput,
  RPC_CATALOG,
  type RunId,
  serverToClient,
  type ServerToClient,
  serverToEngine,
  type ServerToEngine,
  type SessionId,
  type SliceId,
  streamDelta,
  type StreamDelta,
  streamSub,
  streamUnsub,
  tableSpec,
  viewPatch,
  type ViewPatch,
  viewSub,
  type ViewSub,
  viewUnsub,
} from '../src/index';

describe('views', () => {
  test('baseline view keeps legacy payloads valid and accepts optional structured failure fields', () => {
    const minimal = {
      type: 'view.patch',
      subId: 'b1',
      rev: 1,
      view: { name: 'baseline', value: { standing: 'passing', checkedAt: 10 } },
    };
    expect(viewPatch.parse(minimal)).toEqual(minimal);

    const unknown = {
      type: 'view.patch',
      subId: 'b1',
      rev: 2,
      view: { name: 'baseline', value: { standing: 'unknown', checkedAt: null } },
    };
    expect(viewPatch.parse(unknown)).toEqual(unknown);

    const failing = {
      type: 'view.patch',
      subId: 'b1',
      rev: 3,
      view: {
        name: 'baseline',
        value: {
          standing: 'failing',
          checkedAt: 20,
          checkLabel: 'Unit tests',
          highlights: ['FAIL packages/contract/src/views.test.ts', 'Expected 1 to equal 2'],
          detail: 'vitest run exited with status 1',
        },
      },
    };
    expect(viewPatch.parse(failing)).toEqual(failing);

    const cleared = {
      type: 'view.patch',
      subId: 'b1',
      rev: 4,
      view: {
        name: 'baseline',
        value: { standing: 'passing', checkedAt: 30, checkLabel: null, highlights: [], detail: null },
      },
    };
    expect(viewPatch.parse(cleared)).toEqual(cleared);

    expect(RPC_CATALOG['pipeline.baseline'].output.safeParse({
      standing: 'failing',
      checkedAt: 20,
      highlights: [123],
    }).ok).toBe(false);

    expect(RPC_CATALOG['pipeline.baseline'].output.safeParse({
      standing: 'failing',
      checkedAt: 20,
      unknownField: true,
    }).ok).toBe(false);

    expect(Object.keys(RPC_CATALOG).length).toBe(120);
  });
});

describe('envelopes', () => {
  const SLICE = '0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b' as SliceId;
  const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a' as RunId;
  const SESSION = '11111111-2222-4333-8444-555555555555' as SessionId;
  const feature = DEFAULT_WORKFLOW_TEMPLATES.feature;

  interface Parser {
    parse(value: unknown): unknown;
    safeParse(value: unknown): unknown;
  }

  /** True when `any` appears anywhere in a type: at its top, in an array's items or in any field. */
  type HasAny<T> = 0 extends 1 & T
    ? true
    : T extends readonly (infer E)[]
      ? HasAny<E>
      : T extends object
        ? true extends { [K in keyof T]-?: HasAny<T[K]> }[keyof T] ? true : false
        : false;

  /** Each valid message survives JSON and parses back equal; each malformed one is refused, with an issue at the path given. */
  function roundTrips(schema: Parser, valid: readonly unknown[], malformed: readonly (readonly [unknown, string])[]): void {
    for (const message of valid) expect(schema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
    for (const [message, path] of malformed) {
      expect(schema.safeParse(message), JSON.stringify(message)).toMatchObject({ ok: false, issues: expect.arrayContaining([expect.objectContaining({ path })]) });
    }
  }

  test('view and stream envelopes round-trip, refuse malformed payloads and type each view by its name', () => {
    const sub: ViewSub = { type: 'view.sub', subId: 'v1', view: { name: 'slice', projectId: 'relay', sliceId: SLICE } };
    const patch: ViewPatch = { type: 'view.patch', subId: 'v1', rev: 3, view: { name: 'baseline', value: { standing: 'passing', checkedAt: 5 } } };
    const delta: StreamDelta = { type: 'stream.delta', subId: 's1', seq: 0, stream: { name: 'checkLog', chunk: { lines: ['ok'] } } };
    roundTrips(viewSub, [
      sub,
      { type: 'view.sub', subId: 'v2', view: { name: 'workflows' } },
      { type: 'view.sub', subId: 'v3', view: { name: 'preview', projectId: 'relay' } },
      { type: 'view.sub', subId: 'v3', view: { name: 'preview', projectId: 'relay', sessionId: SESSION } },
      { type: 'view.sub', subId: 'v4', view: { name: 'projectWorkflows', projectId: 'relay' } },
    ], [
      [{ ...sub, view: { name: 'slice', projectId: 'relay', sliceId: 'S-1' } }, '$.view.sliceId'],
      [{ ...sub, view: { name: 'plan' } }, '$.view.projectId'],
      [{ ...sub, view: { name: 'workflows', projectId: 'relay' } }, '$.view.projectId'],
      [{ ...sub, view: { name: 'preview' } }, '$.view.projectId'],
      [{ ...sub, view: { name: 'projectWorkflows' } }, '$.view.projectId'],
      [{ ...sub, view: { name: 'everything' } }, '$.view.name'],
    ]);
    roundTrips(viewPatch, [patch, { type: 'view.patch', subId: 'v4', rev: 0, view: { name: 'projectWorkflows', value: { workflows: [] } } }], [
      [{ ...patch, rev: -1 }, '$.rev'],
      [{ ...patch, view: { name: 'baseline', value: { standing: 'green', checkedAt: 5 } } }, '$.view.value.standing'],
    ]);
    roundTrips(viewUnsub, [{ type: 'view.unsub', subId: 'v1' }], [[{ type: 'view.unsub', subId: '' }, '$.subId']]);

    roundTrips(streamSub, [
      { type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'relay', sessionId: SESSION, after: 12 } },
      { type: 'stream.sub', subId: 's2', stream: { name: 'previewLog', projectId: 'relay' } },
      { type: 'stream.sub', subId: 's2', stream: { name: 'previewLog', projectId: 'relay', sessionId: SESSION } },
      { type: 'stream.sub', subId: 's3', stream: { name: 'chat', projectId: 'relay', sessionId: SESSION, tail: 50 } },
    ], [
      [{ type: 'stream.sub', subId: 's3', stream: { name: 'chat', projectId: 'relay', sessionId: SESSION, tail: 0 } }, '$.stream.tail'],
      [{ type: 'stream.sub', subId: 's1', stream: { name: 'checkLog', projectId: 'relay' } }, '$.stream.runId'],
      [{ type: 'stream.sub', subId: 's2', stream: { name: 'previewLog' } }, '$.stream.projectId'],
      [{ type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'relay', sessionId: SESSION, after: 1.5 } }, '$.stream.after'],
    ]);
    roundTrips(streamDelta, [delta, {
      type: 'stream.delta', subId: 's3', seq: 4,
      stream: { name: 'pipeline', chunk: { events: [{ sliceId: SLICE, at: 9, kind: 'step', detail: 'build' }] } },
    }, {
      type: 'stream.delta', subId: 's3', seq: 0,
      stream: { name: 'chat', chunk: { items: [], more: false, hasMoreBefore: true, hasMoreAfter: false, oldestOrdinal: 51, newestOrdinal: 100 } },
    }], [
      [{ ...delta, stream: { name: 'chat', chunk: { lines: ['ok'] } } }, '$.stream.chunk.more'],
      [{ ...delta, seq: undefined }, '$.seq'],
    ]);
    roundTrips(streamUnsub, [{ type: 'stream.unsub', subId: 's1' }], [[{ type: 'stream.unsub', subId: 's1', extra: 1 }, '$.extra']]);

    // @ts-expect-error a view's value must be the one its name declares
    const wrongValue: ViewPatch = { ...patch, view: { name: 'baseline', value: { lines: [] } } };
    // @ts-expect-error a stream chunk must be the one its name declares
    const wrongChunk: StreamDelta = { ...delta, stream: { name: 'checkLog', chunk: { events: [] } } };
    void [wrongValue, wrongChunk]; // referenced so the @ts-expect-error lines above are the assertions
  });

  /** A test lease's budget under load: two pinned cores, a memory cap, lowered CPU and I/O priority. */
  const BUDGET = { cpuCores: 2, cpuSet: '2-3', memoryMb: 2048, nice: 10, ioniceClass: 'idle', hostLoad1m: 3.5, hostCpuPercent: 72.5, pressure: 'elevated' } as const;

  test('server-engine IPC and server-to-tab envelopes round-trip each message kind (sub.error included), the workflow and agent snapshots and lease renewal, and type relayed RPC by procedure', () => {
    const call: ServerToEngine = { type: 'rpc.call', callId: 7, call: { name: 'roadmap.tick', input: { sliceId: SLICE, task: 1, done: true } } };
    const failure = { sequence: 4, occurredAt: 12, detail: 'web exited' };
    const previews = { type: 'handoff.previews', failures: [failure, { ...failure, sequence: 7 }] };
    const pull = { type: 'handoff.pull', repo: 'o/r', prNumber: 8, generation: 3 };
    const pullAck = { ...pull, type: 'handoff.pullAck', outcome: 'pending' };
    roundTrips(serverToEngine, [
      previews, pull,
      { type: 'lifecycle.wake', projectId: 'relay' },
      { type: 'lifecycle.drain', reason: 'idle' },
      { type: 'lifecycle.shutdown' },
      { type: 'snapshot.config', config: { settings: { notify: true, leadDefault: { runner: 'claude', model: 'opus', effort: 'high' }, spillWatermarkPercent: 80 } } },
      { type: 'snapshot.config', config: { settings: { architectureModel: { runner: 'claude', model: 'haiku' } } } },
      { type: 'snapshot.config', config: { settings: { architectureModel: null } } },
      { type: 'snapshot.quota', quota: { subscriptions: [] } },
      { type: 'quota.carryOn', subscriptionId: 'claude-work' },
      { type: 'quota.carryOn' },
      { type: 'snapshot.workflows', workflows: [{ ...feature, id: 'w1' }], catalog: [{ runner: 'agy', model: 'gemini', available: false }] },
      { type: 'lease.grant', requestId: 'r1', leaseId: 'l1' },
      { type: 'lease.deny', requestId: 'r2', reason: 'memory' },
      { type: 'lease.deny', requestId: 'r3', reason: 'expired' },
      { type: 'lease.deny', requestId: 'r4', reason: 'wait_timeout' },
      { type: 'lease.grant', requestId: 'r7', leaseId: 'l4', workerId: 'w1' },
      { type: 'lease.cancel', leaseId: 'l4' },
      { type: 'worker.job', jobId: 'j1', frame: null },
      { type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: BUDGET },
      { type: 'lease.grant', requestId: 'r6', leaseId: 'l3', resourceBudget: { cpuCores: 1, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } },
      { type: 'preview.answer', callId: 3, answer: { tool: 'exec', output: { exitCode: 1, output: 'no such table' } } },
      { type: 'preview.error', callId: 4, error: { code: 'failed', message: 'preview is stopped' } },
      call,
      { type: 'view.sub', subId: 'v1', view: { name: 'plan', projectId: 'relay' } },
      { type: 'stream.unsub', subId: 's1' },
    ], [
      [{ ...previews, failures: [] }, '$.failures'],
      [{ ...previews, failures: Array.from({ length: 33 }, (_, i) => ({ ...failure, sequence: i + 1 })) }, '$.failures'],
      [{ ...previews, failures: [failure, failure] }, '$.failures'],
      [{ ...previews, failures: [...previews.failures].reverse() }, '$.failures'],
      [{ ...previews, failures: [{ ...failure, detail: 'é'.repeat(1025) }] }, '$.failures[0].detail'],
      [{ ...pull, projectId: 'other' }, '$.projectId'],
      [{ ...pull, generation: Number.MAX_SAFE_INTEGER + 1 }, '$.generation'],
      [{ type: 'lifecycle.drain', reason: 'bored' }, '$.reason'],
      [{ ...call, call: { name: 'roadmap.tick', input: { sliceId: SLICE } } }, '$.call.input.task'],
      [{ ...call, call: { name: 'roadmap.nope', input: {} } }, '$.call.name'],
      [{ type: 'lease.revoke', leaseId: 'l1' }, '$.type'],
      [{ type: 'snapshot.workflows', workflows: [{ ...feature, id: 'w1', steps: [{ ...feature.steps[0], models: ['claude/haiku'] }] }], catalog: [] }, '$.workflows[0].steps[0].models[0]'],
      [{ type: 'snapshot.config', config: { settings: { modelTiers: { fast: [] } } } }, '$.config.settings.modelTiers'],
      [{ type: 'snapshot.config', config: { settings: { spillWatermarkPercent: 101 } } }, '$.config.settings.spillWatermarkPercent'],
      [{ type: 'lease.deny', requestId: 'r2' }, '$.reason'],
      [{ type: 'lease.deny', requestId: 'r2', reason: 'timeout' }, '$.reason'],
      [{ type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: { ...BUDGET, cpuCores: 0 } }, '$.resourceBudget.cpuCores'],
      [{ type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: { ...BUDGET, nice: -5 } }, '$.resourceBudget.nice'],
      [{ type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: { ...BUDGET, ioniceClass: 'realtime' } }, '$.resourceBudget.ioniceClass'],
      [{ type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: { ...BUDGET, pressure: 'calm' } }, '$.resourceBudget.pressure'],
      [{ type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: { ...BUDGET, hostCpuPercent: 101 } }, '$.resourceBudget.hostCpuPercent'],
      [{ type: 'lease.grant', requestId: 'r5', leaseId: 'l2', resourceBudget: { cpuCores: 2, nice: 0, hostLoad1m: 1, hostCpuPercent: 5 } }, '$.resourceBudget.pressure'],
      [{ type: 'preview.answer', callId: 3, answer: { tool: 'logs', output: { exitCode: 0 } } }, '$.answer.output.lines'],
    ]);

    const answer: EngineToServer = { type: 'rpc.answer', callId: 7, answer: { name: 'pipeline.baseline', output: { standing: 'unknown', checkedAt: null } } };
    const pullPage = { generation: 2, offset: 100, total: 101 };
    const page = {
      type: 'sync.summary', summary: { title: 'Relay', active: 1, queued: 2, releaseReady: 1, updatedAt: 9 }, pullPage,
      openPulls: [{ repo: 'o/r', prNumber: 101, prKind: 'slice', localId: SLICE, title: 'T', url: 'https://github.com/o/r/pull/101', branch: 'b', headSha: null }],
    };
    const empty = { ...page, openPulls: [], pullPage: { generation: 3, offset: 0, total: 0 } };
    roundTrips(engineToServer, [
      page, empty,
      { type: 'lifecycle.ready', version: '3.0.0' },
      { type: 'lifecycle.drained' },
      { type: 'lifecycle.drained', schedule: { nextScheduleAt: null, hasPreviewTrigger: true } },
      { type: 'handoff.previewsAck', through: 7 }, pullAck,
      { type: 'sync.summary', summary: { title: 'Relay', active: 1, queued: 2, releaseReady: 1, updatedAt: 9 } },
      { type: 'sync.models', models: [{ runner: 'claude', model: 'opus', available: false }] },
      { type: 'sync.triggers', nextScheduleAt: 60_000, hasPreviewTrigger: true },
      { type: 'sync.triggers', nextScheduleAt: null, hasPreviewTrigger: false },
      { type: 'lease.request', requestId: 'r1', kind: 'test', runId: RUN },
      { type: 'lease.request', requestId: 'r7', kind: 'agent', runId: RUN, remoteTool: 'claude' },
      { type: 'lease.request', requestId: 'r8', kind: 'test', runId: RUN, remote: true },
      { type: 'lease.renew', requestId: 'r2', leaseId: 'l1', kind: 'agent' },
      { type: 'lease.release', leaseId: 'l1' },
      { type: 'worker.job', leaseId: 'l1', frame: { type: 'job.cancel', jobId: SESSION } },
      ...[
        { tool: 'exec', input: { service: 'db', command: 'psql -c "select 1"' } },
        { tool: 'control', input: { action: 'restartService', service: 'db' } },
        { tool: 'status', input: {} },
        { tool: 'logs', input: { lines: 10 } },
        { tool: 'snapshot', input: { path: '/' } },
        { tool: 'upstream', input: {} },
      ].flatMap(({ tool, input }) => [input, { ...input, sessionId: SESSION }].map((args) => ({
        type: 'preview.command', callId: 3, command: { tool, input: args },
      }))),
      answer,
      { type: 'rpc.error', callId: 7, error: { code: 'notFound', message: 'no such slice' } },
      { type: 'view.patch', subId: 'v1', rev: 0, view: { name: 'baseline', value: { standing: 'unknown', checkedAt: null } } },
      { type: 'stream.delta', subId: 's1', seq: 1, stream: { name: 'chat', chunk: { items: [{ kind: 'assistant_message', id: 1, ordinal: 1, turnId: 1, at: 2, streaming: false, text: 'hi' }], more: false } } },
    ], [
      [{ type: 'lifecycle.drained', schedule: { nextScheduleAt: 12 } }, '$.schedule.hasPreviewTrigger'],
      [{ type: 'handoff.previewsAck', through: 0 }, '$.through'],
      [{ ...page, pullPage: undefined }, '$'],
      [{ ...empty, pullPage: undefined }, '$'],
      [{ ...empty, openPulls: undefined }, '$'],
      [{ ...empty, pullPage: { ...empty.pullPage, offset: 1 } }, '$'],
      [{ ...page, openPulls: [] }, '$'],
      [{ ...page, pullPage: empty.pullPage }, '$'],
      [{ ...page, pullPage: { ...pullPage, offset: 101 } }, '$'],
      [{ ...page, openPulls: Array(101).fill(page.openPulls[0]) }, '$.openPulls'],
      [{ ...page, pullPage: { ...pullPage, generation: 0 } }, '$.pullPage.generation'],
      [{ ...page, pullPage: { ...pullPage, total: Number.MAX_SAFE_INTEGER + 1 } }, '$.pullPage.total'],
      [{ ...pullAck, generation: 0 }, '$.generation'],
      [{ ...pullAck, outcome: 'done' }, '$.outcome'],
      [{ ...answer, answer: { name: 'pipeline.baseline', output: { standing: 'unknown' } } }, '$.answer.output.checkedAt'],
      [{ type: 'lease.request', requestId: 'r1', kind: 'agent', runId: 'run-1' }, '$.runId'],
      [{ type: 'lease.request', requestId: 'r1', runId: RUN }, '$.kind'],
      [{ type: 'sync.triggers', nextScheduleAt: -1, hasPreviewTrigger: false }, '$.nextScheduleAt'],
      [{ type: 'lease.renew', requestId: 'r2', kind: 'agent' }, '$.leaseId'],
      [{ type: 'worker.job', leaseId: 'l1', frame: { type: 'auth.ok' } }, '$.frame'],
      [{ type: 'preview.command', callId: 5, command: { tool: 'control', input: { action: 'explode' } } }, '$.command.input.action'],
      [{ type: 'preview.command', command: { tool: 'status', input: {} } }, '$.callId'],
      [{ type: 'sync.models', models: [{ runner: 'Bad Runner!', model: 'x', available: true }] }, '$.models[0].runner'],
      [{ type: 'sync.sandbox', sandbox: { mode: 'fallback', landlockAbi: null, unrestrictedExecute: false, reasons: [] } }, '$.type'],
    ]);

    // What a tab is sent: the relayed answers, patches and deltas, and the server's own `sub.error`, and nothing engine-only.
    roundTrips(serverToClient, [
      answer,
      { type: 'rpc.error', callId: 7, error: { code: 'failed', message: 'The project engine stopped' } },
      { type: 'view.patch', subId: 'v1', rev: 0, view: { name: 'workflows', value: { workflows: [] } } },
      { type: 'stream.delta', subId: 's1', seq: 0, stream: { name: 'checkLog', chunk: { lines: ['ok'] } } },
      { type: 'sub.error', subId: 'v1', error: { code: 'notFound', message: 'The plan view is not served yet' } },
      { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.3.0', toVersion: '3.4.0', startedAt: 1_700_000_000_000, fromBootId: 'boot-1' },
    ], [
      [{ type: 'server.lifecycle', mode: 'rebooting', fromVersion: '3.3.0', toVersion: '3.3.0', startedAt: 1, fromBootId: 'b' }, '$.mode'],
      [{ type: 'server.lifecycle', mode: 'restarting', fromVersion: '3.3.0', toVersion: '3.3.0', startedAt: 1 }, '$.fromBootId'],
      [{ type: 'sub.error', subId: '', error: { code: 'failed', message: 'x' } }, '$.subId'],
      [{ type: 'sub.error', subId: 'v1', error: { code: 'gone', message: 'x' } }, '$.error.code'],
      [{ type: 'sub.error', subId: 'v1', error: { code: 'failed' } }, '$.error.message'],
      [{ type: 'sub.error', subId: 'v1' }, '$.error'],
      [{ type: 'lifecycle.ready', version: '3.0.0' }, '$.type'],
    ]);

    // @ts-expect-error a relayed call's input must be its procedure's input
    const wrongInput: ServerToEngine = { type: 'rpc.call', callId: 1, call: { name: 'roadmap.tick', input: { sliceId: SLICE } } };
    // @ts-expect-error a relayed answer's output must be its procedure's output
    const wrongOutput: EngineToServer = { type: 'rpc.answer', callId: 1, answer: { name: 'pipeline.baseline', output: { ok: true } } };
    // @ts-expect-error a preview answer's output must be its tool's output
    const wrongPreview: ServerToEngine = { type: 'preview.answer', callId: 1, answer: { tool: 'exec', output: { lines: [] } } };
    void [wrongInput, wrongOutput, wrongPreview]; // referenced so the @ts-expect-error lines above are the assertions

    expectTypeOf<HasAny<ViewSub> | HasAny<ViewPatch> | HasAny<StreamDelta> | HasAny<ServerToEngine> | HasAny<EngineToServer> | HasAny<ServerToClient>>().toEqualTypeOf<false>();
  });

  test('host.release.job is an engine-only host call: start, poll and cancel round-trip, malformed ones are refused, and no tab can call it', () => {
    const bare = { op: 'start', idempotencyKey: 'rel-1:build', phase: 'build', registry: 'ghcr.io/acme', image: 'relay', version: '3.0.1', commitId: 'abc123' };
    const start = { ...bare, dockerfile: 'docker/Dockerfile', context: 'docker' };
    const job: ReleaseJobOutput = {
      jobId: 'j1', phase: 'push', status: 'succeeded', image: 'ghcr.io/acme/relay:3.0.1', digest: 'sha256:00ff', outputTail: 'pushed', error: null, durationMs: 4200,
    };
    const call = (input: unknown) => ({ type: 'host.call', callId: 9, call: { name: 'host.release.job', input } });
    roundTrips(engineToServer, [call(start), call(bare), call({ ...bare, phase: 'push' }), call({ op: 'poll', jobId: 'j1' }), call({ op: 'cancel', jobId: 'j1' })], [
      [call({ ...start, phase: 'git' }), '$.call.input.phase'],
      [call({ ...start, idempotencyKey: undefined }), '$.call.input.idempotencyKey'],
      [call({ ...start, commitId: '' }), '$.call.input.commitId'],
      [call({ op: 'poll' }), '$.call.input.jobId'],
      [call({ op: 'restart', jobId: 'j1' }), '$.call.input.op'],
    ]);
    const answer = (output: unknown) => ({ type: 'host.answer', callId: 9, answer: { name: 'host.release.job', output } });
    roundTrips(serverToEngine, [answer(job), answer({ ...job, status: 'running', digest: null, durationMs: null })], [
      [answer({ ...job, status: 'done' }), '$.answer.output.status'],
      [answer({ ...job, phase: 'git' }), '$.answer.output.phase'],
      [answer({ ...job, digest: undefined }), '$.answer.output.digest'],
    ]);

    // A tab reaches the engine only through RPC_CATALOG, which never holds a sidecar job procedure.
    expect(Object.keys(RPC_CATALOG).filter((rpc) => rpc.startsWith('host.') || rpc.includes('release.job'))).toEqual([]);
    expect(serverToEngine.safeParse({ type: 'rpc.call', callId: 1, call: { name: 'host.release.job', input: { op: 'poll', jobId: 'j1' } } })).toMatchObject({ ok: false });
    expect(serverToClient.safeParse(answer(job))).toMatchObject({ ok: false });
    // @ts-expect-error a job's status is one of the sidecar's
    const wrongStatus: ReleaseJobOutput = { ...job, status: 'done' };
    expect(wrongStatus).toBeDefined();
  });

  test('host.mcp.resolve is an engine-only host call of 1 to 32 ids, and snapshot.mcp carries descriptors alone', () => {
    const call = (serverIds: unknown) => ({ type: 'host.call', callId: 3, call: { name: 'host.mcp.resolve', input: { serverIds } } });
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
    roundTrips(engineToServer, [call(['s1']), call(ids(32))], [
      [call(ids(33)), '$.call.input.serverIds'],
      [call([]), '$.call.input.serverIds'],
    ]);
    const server = { transport: 'http', id: 's1', slug: 'docs', url: 'https://m.example.com/mcp', headers: [{ name: 'X-Key', value: 'k' }] };
    const answer = (servers: unknown) => ({ type: 'host.answer', callId: 3, answer: { name: 'host.mcp.resolve', output: { servers } } });
    roundTrips(serverToEngine, [answer([server]), answer([])], [[answer([{ ...server, url: undefined }]), '$.answer.output.servers[0].url']]);
    roundTrips(serverToEngine, [{ type: 'snapshot.mcp', servers: [{ id: 's1', slug: 'docs', scope: 'all_agents' }] }], [
      [{ type: 'snapshot.mcp', servers: [{ id: 's1', slug: 'docs', scope: 'everyone' }] }, '$.servers[0].scope'],
    ]);
    expect(serverToEngine.safeParse({ type: 'rpc.call', callId: 1, call: { name: 'host.mcp.resolve', input: { serverIds: ['s1'] } } })).toMatchObject({ ok: false });
  });

  test('an engine cannot call Home triage, which is the owner\'s', () => {
    const call = { type: 'host.call', callId: 5, call: { name: 'global.inbox.triage', input: { op: 'unsnooze', kind: 'sign_in', entityId: 'claude', occurrence: '1' } } };
    expect(engineToServer.safeParse(call)).toMatchObject({ ok: false });
  });

  test('host calls validate integration bindings and channel-bound Inbox paging', () => {
    const call = (name: string, input: unknown) => ({ type: 'host.call', callId: 4, call: { name, input } });
    const pull = { prNumber: 7, title: 'Login', url: 'https://github.com/o/r/pull/7', branch: 'login' };
    const pulls = (output: unknown) => ({ type: 'host.answer', callId: 4, answer: { name: 'host.github.pulls', output } });
    roundTrips(serverToEngine, [
      pulls({ op: 'observed', watching: true, owners: [{ projectId: 'p-a', prNumber: 7, linked: false, adopted: true }] }),
      pulls({ op: 'owned' }), pulls({ op: 'refused', block: 'owned_elsewhere' }),
    ], [[pulls({ op: 'alerts', alerts: [] }), '$.answer.output.op']]);
    roundTrips(engineToServer, [
      call('host.github.pulls', { op: 'observe', repo: 'o/r', pulls: [{ ...pull, mine: false }] }),
      call('host.github.pulls', { op: 'own', repo: 'o/r', pull }),
      call('host.inbox', {}), call('integrations.mcp', { op: 'list' }), call('integrations.mcpBindings', { op: 'set', serverId: 's1', enabled: true })], [
      [call('host.github.pulls', { op: 'alerts' }), '$.call.input.op'],
      [call('host.inbox', { projectId: 'p-b' }), '$.call.input.projectId'],
      [call('host.inbox', { limit: INBOX_HEAD_CAP + 1 }), '$.call.input.limit'],
      [call('host.inbox', { snoozedAfter: { priority: 'high', occurredAt: 1, kind: 'sign_in', entityId: 'a', occurrence: '1' } }), '$.call.input.snoozedAfter.until'],
      [call('integrations.mcp', { op: 'oauthStart', id: 's1' }), '$.call.input.redirectOrigin'],
      [call('integrations.mcpBindings', { op: 'set', serverId: 's1' }), '$.call.input.enabled'],
    ]);
    const answer = { type: 'host.answer', callId: 4, answer: { name: 'integrations.mcpBindings', output: { bindings: [{ serverId: 's1', scope: 'all_agents' }] } } };
    roundTrips(serverToEngine, [answer], [[{ ...answer, answer: { ...answer.answer, output: { bindings: [{ serverId: 's1', scope: 'x' }] } } }, '$.answer.output.bindings[0].scope']]);
  });
});

describe('records', () => {
  test('a record path names one visible file directly inside its kind\'s folder, with that kind\'s extension', () => {
    expect(['designs/m60-v2.html', 'reports/audit notes.md', 'qa/home-mobile.png', 'qa/annotate-8.jpg', 'designs/a..b.html', 'docs/house-rules.md', 'uploads/Photo 1.JPG', 'uploads/data'].map(recordKindOf))
      .toEqual(['design', 'report', 'screenshot', 'screenshot', 'design', 'doc', 'upload', 'upload']);

    const refused = [
      '../designs/x.html', 'designs/../x.html', 'designs/..', '/designs/x.html', // climbing out or absolute
      'designs/sub/x.html', 'qa/a/b.png', // nested folders
      'designs/.x.html', 'reports/.md', // hidden files
      'designs\\x.html', 'reports/a\\b.md', // backslashes
      'designs/x.md', 'reports/x.html', 'qa/x.svg', 'qa/x.jpeg', 'designs/x.HTML', 'designs/x.html ', // wrong extensions
      'docs/x.html', 'docs/.md', 'uploads/.env', 'uploads/a/b.png', 'uploads/chat.png.relay-media', 'uploads/', '.relay-media/x', // docs and uploads
      'notes/x.md', 'designs/', 'designs/x\n.html', `designs/${'a'.repeat(201)}.html`, '',
    ];
    expect(refused.filter(isRecordPath)).toEqual([]);
  });

  test('a record URL encodes the project and each path segment, and every folder maps to the kind its files have', () => {
    expect(recordUrlOf('p a', 'reports/audit notes.md')).toBe('/api/file/p%20a@records/reports/audit%20notes.md');
    expect(recordUrlOf('p-a', 'qa')).toBe('/api/file/p-a@records/qa');
    expect(RECORD_FOLDERS.map((folder) => recordKindOf(`${folder}/x.${{ docs: 'md', reports: 'md', designs: 'html', qa: 'png', uploads: 'txt' }[folder]}`))).toEqual(RECORD_FOLDERS.map((folder) => RECORD_FOLDER_KIND[folder]));
  });

  test('uploads stay in the project\'s uploads folder, so their URL names it, not records', () => {
    expect(recordUrlOf('p a', 'uploads/Photo 1.png')).toBe('/api/file/p%20a@uploads/Photo%201.png');
    expect(recordUrlOf('p-a', 'uploads')).toBe('/api/file/p-a@uploads');
    expect(recordUrlOf('p-a', 'docs/rules.md')).toBe('/api/file/p-a@records/docs/rules.md');
  });

  test('only screenshots and uploads with a browser image extension are image records', () => {
    expect(['qa/a.png', 'qa/a.jpg', 'uploads/a.JPEG', 'uploads/a.webp', 'uploads/a.pdf', 'uploads/a.svg', 'reports/a.md', 'uploads/.png'].map(isImageRecordPath))
      .toEqual([true, true, true, true, false, false, false, false]);
    expect(isImageRecordPath('docs/a.png')).toBe(false);
  });
});

describe('chart', () => {
  const valid: ChartSpec = { type: 'bar', title: 'Slices merged', x: ['Mon', 'Tue'], series: [{ name: 'Merged', values: [3, 5] }] };
  const spec = (overrides: Record<string, unknown> = {}) => ({ ...valid, ...overrides });
  const eightSeries = Array.from({ length: 8 }, (_, index) => ({ name: `s${index + 1}`, values: [1, 2] }));

  test('every chart type accepts a well-formed spec, with an optional unit and up to 8 series (a donut only 1)', () => {
    for (const type of CHART_TYPES) {
      const raw = JSON.stringify(spec({ type, unit: 'slices', series: type === 'donut' ? valid.series : eightSeries }));
      expect(parseChartSpec(raw), type).toEqual({ ok: true, spec: JSON.parse(raw) });
    }
    expect(parseChartSpec(JSON.stringify(spec({ type: 'line', series: [{ name: 'Delta', values: [-2, 4.5] }] }))).ok).toBe(true);
  });

  test('a spec that breaks the contract is refused with the field and the reason', () => {
    const cases: readonly [unknown, string][] = [
      [spec({ type: 'radar' }), '$.type: expected one of'],
      [spec({ title: '' }), '$.title: expected at least 1 characters'],
      [spec({ unit: 3 }), '$.unit: expected string'],
      [spec({ x: [] }), '$.x: expected at least 1 label'],
      [spec({ series: [] }), '$.series: expected 1 to 8 series'],
      [spec({ series: [...eightSeries, { name: 's9', values: [1, 2] }] }), '$.series: expected 1 to 8 series'],
      [spec({ series: [{ name: '', values: [1, 2] }] }), '$.series[0].name: expected at least 1 characters'],
      [spec({ series: [{ name: 'Merged', values: [1] }] }), '$.series[0].values: expected 2 values (one per x label), got 1'],
      [spec({ series: [{ name: 'Merged', values: [1, '2'] }] }), '$.series[0].values[1]: expected finite number'],
      [spec({ type: 'donut', series: [{ name: 'Share', values: [1, -1] }] }), '$.series[0].values: expected no negative values in a donut chart'],
      [spec({ type: 'stacked-bar', series: [{ name: 'Share', values: [-1, 1] }] }), 'expected no negative values in a stacked-bar chart'],
      [spec({ type: 'donut', series: eightSeries.slice(0, 2) }), '$.series: expected exactly 1 series in a donut chart'],
      [spec({ colour: 'red' }), '$.colour: unknown key'],
    ];
    for (const [input, reason] of cases) {
      const result = parseChartSpec(JSON.stringify(input));
      expect(result.ok, reason).toBe(false);
      if (!result.ok) expect(result.reason).toContain(reason);
    }
    // JSON has no NaN or Infinity, so a non-finite number can only reach the schema itself.
    expect(chartSpec.safeParse(spec({ series: [{ name: 'Merged', values: [1, Number.POSITIVE_INFINITY] }] })).ok).toBe(false);
  });

  test('text that is not JSON is refused as such', () => {
    const result = parseChartSpec('{ type: bar');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/^chart spec is not valid JSON: /);
    expect(parseChartSpec('').ok).toBe(false);
  });

  test('row-based and parallel-array shorthands are read as the canonical spec', () => {
    const hbar = (x: string[], series: { name: string; values: number[] }[], type = 'hbar') => ({ ok: true, spec: { type, title: 'Slices', x, series } });
    const parse = (input: unknown) => parseChartSpec(JSON.stringify(input));
    const one = [{ name: 'Slices', values: [3, 5] }];
    expect(parse({ type: 'hbar', title: 'Slices', subtitle: 'ignored', data: [{ label: 'A', value: 3 }, { label: 'B', value: 5 }] })).toEqual(hbar(['A', 'B'], one));
    expect(parse({ type: 'hbar', title: 'Slices', data: [{ name: 'A', y: 3 }, { name: 'B', y: 5 }] })).toEqual(hbar(['A', 'B'], one));
    expect(parse({ type: 'hbar', title: 'T', label: 'Slices', data: [{ x: 'A', value: 3 }, { x: 'B', value: 5 }] })).toEqual({ ok: true, spec: { type: 'hbar', title: 'T', x: ['A', 'B'], series: one } });
    expect(parse({ type: 'line', title: 'Slices', labels: ['A', 'B'], values: [3, 5] })).toEqual(hbar(['A', 'B'], one, 'line'));
    expect(parse({ type: 'bar', title: 'Slices', data: [{ label: 'A', done: 3, held: 1 }, { label: 'B', done: 5, held: 2 }] })).toEqual(
      hbar(['A', 'B'], [{ name: 'done', values: [3, 5] }, { name: 'held', values: [1, 2] }], 'bar'),
    );
  });

  test('pie is read as donut, in shorthand and canonical specs alike', () => {
    expect(parseChartSpec(JSON.stringify({ type: 'pie', title: 'Share', data: [{ label: 'A', value: 1 }] }))).toMatchObject({ ok: true, spec: { type: 'donut' } });
    expect(parseChartSpec(JSON.stringify(spec({ type: 'pie' })))).toMatchObject({ ok: true, spec: { type: 'donut' } });
  });

  test('shorthand that cannot be a chart is still refused', () => {
    const cases: readonly [unknown, string][] = [
      [{ type: 'bar', title: 'T', data: [] }, '$.x: expected at least 1 label'],
      [{ type: 'bar', title: 'T', data: [{ label: 'A', value: 'x' }] }, '$.series[0].values[0]: expected finite number'],
      [{ type: 'bar', title: 'T', data: [{ label: 'A', value: 1 }, { label: 'B' }] }, '$.series[0].values[1]: expected finite number'],
      [{ type: 'bar', title: 'T', data: [{ value: 1 }] }, '$.x[0]: expected string'],
      [{ type: 'bar', title: 'T', data: [3] }, '$.data: unknown key'],
      [{ type: 'donut', title: 'T', data: [{ label: 'A', value: -1 }] }, 'expected no negative values in a donut chart'],
      [{ type: 'pie', title: 'T', data: [{ label: 'A', value: -1 }] }, 'expected no negative values in a donut chart'],
      [{ type: 'stacked-bar', title: 'T', labels: ['A', 'B'], values: [1, -1] }, 'expected no negative values in a stacked-bar chart'],
      [{ type: 'bar', title: 'T', labels: ['A', 'B'], values: [1] }, 'expected 2 values (one per x label), got 1'],
      [{ type: 'bar', title: 'T', labels: ['A'] }, '$.labels: unknown key'],
      [spec({ data: [{ label: 'A', value: 1 }] }), '$.data: unknown key'],
    ];
    for (const [input, reason] of cases) {
      const result = parseChartSpec(JSON.stringify(input));
      expect(result.ok, reason).toBe(false);
      if (!result.ok) expect(result.reason).toContain(reason);
    }
  });

  test('stat rows align optional metadata without consuming legacy numeric series', () => {
    const base = { type: 'stat', title: 'Latency' };
    const rows = [{ label: 'A', value: 4 }, { label: 'B', value: 2, delta: '-58%', tone: 'good', sparkline: [5, 2] }];
    const expected = { ...base, x: ['A', 'B'], series: [{ name: 'Latency', values: [4, 2] }],
      deltas: ['', '-58%'], tones: ['neutral', 'good'], sparklines: [[], [5, 2]] };
    for (const key of ['items', 'data']) {
      expect(parseChartSpec(JSON.stringify({ ...base, [key]: rows }))).toEqual({ ok: true, spec: expected });
    }
    expect(parseChartSpec(JSON.stringify({ ...base, data: [{ label: 'A', delta: 3 }] }))).toEqual({
      ok: true, spec: { ...base, x: ['A'], series: [{ name: 'delta', values: [3] }] },
    });
  });

  test('plain stat items default to neutral metrics while plain data remains a timeline', () => {
    const base = { type: 'stat', title: 'Latency' };
    const rows = [{ label: 'A', value: 4 }, { label: 'B', value: 2 }];
    const timeline = { ...base, x: ['A', 'B'], series: [{ name: 'Latency', values: [4, 2] }] };
    expect(parseChartSpec(JSON.stringify({ ...base, data: rows }))).toEqual({ ok: true, spec: timeline });
    expect(parseChartSpec(JSON.stringify({ ...base, items: rows }))).toEqual({
      ok: true, spec: { ...timeline, tones: ['neutral', 'neutral'] },
    });
  });

  test('stat metadata must match the labels and contain valid tones and finite samples', () => {
    for (const fields of [{ deltas: ['+1'] }, { tones: [] }, { sparklines: [[], [], []] }, { tones: ['good', 'high'] }, { sparklines: [[Infinity], []] }]) {
      expect(chartSpec.safeParse(spec({ type: 'stat', ...fields })).ok).toBe(false);
    }
    expect(chartSpec.safeParse(spec({ tones: ['neutral', 'bad'] })).ok).toBe(false);
  });

  test('heatmaps accept signed intensity and require every row to span all columns', () => {
    const parse = (values: number[]) => chartSpec.safeParse(spec({ type: 'heatmap', series: [...valid.series, { name: 'Delta', values }] }));
    expect(parse([-2, 0]).ok).toBe(true);
    expect(parse([-2])).toMatchObject({ ok: false, issues: [{ path: '$.series[1].values' }] });
  });
});

describe('table', () => {
  const column = { key: 'state', label: 'State' };
  const columns = [column];

  test('rejects oversized dimensions before collecting errors for malformed columns', () => {
    const result = tableSpec.safeParse({ columns: Array(80_000).fill({}), rows: [] });
    expect(result).toMatchObject({ ok: false, issues: [{ message: 'table exceeds 5000 cells' }] });
  });

  test('accepts empty tables and each status tone', () => {
    expect(tableSpec.parse({ columns, rows: [] }).rows).toEqual([]);
    const rows = ['good', 'warn', 'bad', 'neutral'].map(tone => ({ state: { text: 'Ready', tone } }));
    expect(parseTableSpec(JSON.stringify({ columns, rows }))).toEqual({ ok: true, spec: { columns, rows } });
  });

  test.each([
    { columns: [] },
    { columns: [column, column] },
    { columns: [{ ...column, format: 'unknown' }] },
    { columns: [{ ...column, align: 'bottom' }] },
    { rows: [{ state: { text: 'Ready', tone: 'green' } }] },
    { rows: [{ state: true }] },
    { rows: [{ other: 2 }] },
    { rows: [{ state: 'ok', extra: 2 }] },
    { extra: true },
    { rows: Array.from({ length: 5000 }, () => ({ state: 1 })) },
  ])('rejects invalid table %#', patch => {
    expect(tableSpec.safeParse({ columns, rows: [], ...patch }).ok).toBe(false);
  });
});
