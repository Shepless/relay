import { describe, expect, expectTypeOf, test } from 'vitest';
import contractPackage from '../package.json';
import { GITHUB_ALERT_KINDS } from '../src/inbox-policy';
import {
  ADAPTER_CAPABILITIES,
  clientPing,
  clientWatching,
  engineToServer,
  HTTP_ROUTES,
  type HttpRoute,
  INBOX_HEAD_CAP,
  INBOX_HEAD_HIGH_CAP,
  isAllowedAuthUrl,
  LEAD_PARITY_EXCEPTIONS,
  PROVIDER_AUTH_SPECS,
  providerAuthSpec,
  type QuestionDetailBlock,
  readPlan,
  RPC_CATALOG,
  type RpcHandler,
  type RpcHandlerMap,
  type RpcInput,
  type RpcName,
  type RpcOutput,
  SchemaError,
  serverToClient,
  serverToEngine,
  SUBSCRIPTION_AUTH_PHASES,
  type SubscriptionAuthFlow,
  type SubscriptionAuthInteraction,
  type SubscriptionAuthPhase,
  TOOL_BRIDGES,
  TOOL_REGISTRY,
  TRIGGER_EVENT_KINDS,
  type TriggerEventKind,
  validateToolArgs,
  viewPatch,
  viewSub,
} from '../src/index';
import {
  INTEGRATION_AREAS,
  INTEGRATION_CATALOG,
  INTEGRATION_KEYS,
  integrationByKey,
  integrationConnectionSchema,
  integrationDefinitionSchema,
  integrationsForArea,
} from '../src/integrations';
import { holdCode } from '../src/rpc/common';
import { HOLD_CODES } from '../src/slice-status';
import { TOOL_SCHEMAS } from '../src/tool-schemas';

describe('rpc', () => {
  const NAMESPACES = ['global', 'roadmap', 'pipeline', 'chat', 'preview', 'release', 'efficiency', 'triggers', 'files', 'integrations', 'git', 'terminal', 'architecture', 'project', 'work', 'external'];

  const SLICE = '0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b';
  const TRIGGER = '7a1c0b52-3d4e-4f60-8a9b-0c1d2e3f4a5b';
  /** A trigger that fires on an event, as `triggers.list` answers it. */
  const TRIGGER_ROW = {
    triggerId: TRIGGER, name: 'Triage', workflowSlug: 'research', objective: 'Why?', eventKind: 'baseline_failed' satisfies TriggerEventKind, cron: null, enabled: true, cooldownMs: 60_000,
    lastFiredAt: 5, lastRunId: '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d', lastRunStatus: 'completed', nextFireAt: null, lastReadAt: 6, unread: true, createdAt: 1, updatedAt: 2,
  };
  /** `value` without its `key`: a payload missing one required field. */
  const omit = (value: object, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
  const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a';
  const SESSION = '11111111-2222-4333-8444-555555555555';
  /** A finished run of that trigger, as `triggers.runs` answers it. */
  const TRIGGER_RUN = {
    runId: RUN, state: 'completed', createdAt: 5, endedAt: 9, durationMs: 4, costUsd: 0.25, costSource: 'reported', unread: true, error: null,
    steps: [{ name: 'research', type: 'agent', status: 'succeeded', sessionId: SESSION, artifacts: [{ type: 'report', title: 'Findings', path: 'reports/findings.md' }], summary: 'Done', startedAt: 5, endedAt: 9 }],
    reportPath: 'reports/findings.md', reportMarkdown: '# Findings', reportTruncated: false,
  };

  /** True when `any` appears anywhere in a type: at its top, in an array's items or in any field. */
  type HasAny<T> = 0 extends 1 & T
    ? true
    : T extends readonly (infer E)[]
      ? HasAny<E>
      : T extends object
        ? true extends { [K in keyof T]-?: HasAny<T[K]> }[keyof T] ? true : false
        : false;

  test('no procedure takes or answers `any`, and a handler of the wrong shape does not compile', () => {
    expectTypeOf<{ [N in RpcName]: HasAny<RpcInput<N>> | HasAny<RpcOutput<N>> }[RpcName]>().toEqualTypeOf<false>();
    expectTypeOf<RpcHandlerMap['chat.transcript']>().parameter(0).toEqualTypeOf<RpcInput<'chat.transcript'>>();

    const listWorkflows: RpcHandler<'global.workflows.list'> = async () => ({ workflows: [] });
    // @ts-expect-error an answer missing a field the output schema requires
    const broken: RpcHandler<'global.workflows.list'> = async () => ({ workflows: [{ scope: 'global' }] });
    // @ts-expect-error an input field the procedure does not take
    const wrongInput: RpcHandler<'roadmap.tick'> = async (input) => ({ ok: input.index });
    void [listWorkflows, broken, wrongInput]; // referenced so the @ts-expect-error lines above are the assertions
  });

  test('the rpc catalog stays at exactly 120 procedures and covers exactly the declared namespaces', () => {
    const names = Object.keys(RPC_CATALOG);
    expect(names.length).toBe(120);
    expect(new Set(names.map((rpc) => rpc.split('.')[0]))).toEqual(new Set(NAMESPACES));
  });

  /** One chat item of each kind `project.db` holds, as a transcript page carries them. */
  const item = (ordinal: number) => ({ id: ordinal, ordinal, turnId: 1, at: 2, streaming: false });
  const CHAT_ITEMS = [
    { kind: 'user_message', ...item(1), text: 'hi', source: 'owner', attachments: ['uploads/a.png'] },
    { kind: 'reasoning', ...item(2), text: 'thinking' },
    { kind: 'tool_call', ...item(3), callId: 'c1', title: 'Read a.ts', toolKind: 'read', state: 'completed', output: 'head…', outputBlobHash: 'ab12', outputTruncated: true },
    { kind: 'edits', ...item(4), files: [{ path: 'a.ts', added: 3, removed: null }] },
    { kind: 'question', ...item(5), title: 'Go?', questionKind: 'choice', state: 'open', options: [{ id: 'y', label: 'Yes' }], answer: null },
    { kind: 'notice', ...item(6), noticeKind: 'settled', text: 'Settled.', state: null },
    { kind: 'assistant_message', ...item(7), text: 'Done.', streaming: true },
    { kind: 'model_switch', ...item(8), fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: null, reason: 'rate_limit', status: 'switched' },
  ];

  /** One turn's model, effort and telemetry, as a transcript page carries it once per turn. */
  const TURN_META = {
    turnId: 1, runner: 'claude', model: 'opus', effort: 'high', state: 'done', startedAt: 1, endedAt: 2, activeMs: 900, waitMs: 100,
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 3, contextUsed: 15, contextSize: 200_000,
    telemetryQuality: 'full', replacedKind: 'retried', supersedesTurnId: 0,
  };

  /** An owner message waiting in a chat's queue. */
  const QUEUED = { turnId: 9, text: 'then the needs view', attachments: ['uploads/b.png'], at: 3, steer: false };

  /** For each namespace: one procedure, a valid input and output, and a malformed input with the path it fails at. */
  /** One check command's stats, measured, and one never measured: its measures unknown, not zero. */
  const CHECK_STAT = {
    command: 'npm test', phase: 'initial', runs: 4, passed: 3, failed: 1, timedOut: 1, didNotRun: 0, totalDurationMs: 4000, avgDurationMs: 1000, maxDurationMs: 1300,
    measuredRuns: 4, avgLeaseWaitMs: 20, maxLeaseWaitMs: 50, avgCpuBudget: 2, cpuMs: 12_400, cpuParallelism: 3.1, peakRssMb: 900, peakProcs: 12,
    avgHostLoadBefore: 1.5, maxHostLoadPeak: 7.25,
  };
  const UNMEASURED_CHECK = {
    ...CHECK_STAT, command: 'make lint', phase: 'merge_retest', measuredRuns: 0, avgLeaseWaitMs: null, maxLeaseWaitMs: null, avgCpuBudget: null, cpuMs: null,
    cpuParallelism: null, peakRssMb: null, peakProcs: null, avgHostLoadBefore: null, maxHostLoadPeak: null,
  };
  /** The report's overview rollups: a migrated v2 release with nothing measured (null, never 0) and a retired failure kind. */
  const OVERVIEW = {
    checkHealth: {
      waits: [{ cwd: '.', command: 'npm test', runs: 3, avgDurationMs: 70_000, cpuParallelism: 1.2, avgCpuBudget: 4 }],
      slowdowns: [{ cwd: '.', command: 'npm test', runs: 10, recentMs: 90_000, baselineMs: 60_000 }],
      flakes: [{ file: 'src/a.test.ts', slices: 3, lastSeenAt: 3 }],
      machines: [{ workerId: 'worker-1', slices: 2, lastSeenAt: 4 }],
    },
    releases: [{
      releaseId: 'rel-v2', version: '1.0.0', title: 'v2 release', milestoneCode: null, milestoneTitle: 'First', state: 'released', createdAt: 1, releasedAt: 2,
      sliceCount: 3, costedSliceCount: 0, measuredSliceCount: 0, totalCostUsd: null, costPerSliceUsd: null, reportedCostUsd: 0, estimatedCostUsd: 0,
      costSource: 'unknown', avgDeliveryMs: null, medianDeliveryMs: null, firstPassRate: null, reworkRate: null, repairDispatches: 0,
    }],
    spend: {
      totalCostUsd: 1.5, reportedCostUsd: 1, estimatedCostUsd: 0.5, costSource: 'mixed', uncostedTurns: 0,
      categories: [{
        category: 'lead_chat', dispatches: 0, turns: 4, costUsd: 1.5, reportedCostUsd: 1, estimatedCostUsd: 0.5, costSource: 'mixed', activeMs: 9,
        inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null,
      }],
      phases: [{ phase: 'lead_chat', dispatches: 0, costUsd: 1.5, reportedCostUsd: 1, estimatedCostUsd: 0.5, costSource: 'mixed', activeMs: 9 }],
    },
    timeSplit: { llmActiveMs: 1, llmWaitMs: 0, initialCheckMs: 2, mergeRetestMs: 3, baselineCheckMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 4, holdWaitMs: 5 },
    failures: [{ failureKind: 'tool_blocked_blank', count: 1, timeLostMs: 10, costLostUsd: 0 }],
    verdicts: [{ verdict: 'approve', count: 2, totalActiveMs: 20, totalCostUsd: 0.2 }],
    cacheByModel: [{
      runner: 'claude', model: 'opus', dispatches: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 30, cacheWriteTokens: 0, thoughtTokens: 0,
      totalCostUsd: 0.2, reportedCostUsd: 0.2, estimatedCostUsd: 0, costSource: 'reported', cacheHitRate: 0.75,
    }],
  };
  /** A stored registry connection as every reader sees it: its masked hint, never its secret. */
  const CONNECTION = {
    id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'acme' }, hasSecret: true, secretHint: '••••a1b2',
    status: 'connected', lastTestedAt: 2, lastError: null, createdAt: 1, updatedAt: 2,
  };
  /** The server's governor on a 20-core host under load, with one project holding test leases. */
  const GOVERNOR = {
    pressure: 'saturated', usableCores: 20, reservedCores: 2, testSlots: 4,
    leases: [{ kind: 'test', active: 4, waiting: 2, cap: 4 }, { kind: 'agent', active: 3, waiting: 0, cap: 8 }, { kind: 'chat', active: 1, waiting: 0, cap: 6 }],
    projects: [{ projectId: 'relay', activeLeases: 4, waitingLeases: 2, heldMs1h: 600_000, waitMs1h: 30_000, waitTimeouts1h: 1 }],
  };

  const ROUND_TRIPS: readonly { name: RpcName; input: unknown; output: unknown; bad: unknown; badPath: string }[] = [
    { name: 'terminal.resize', input: { rows: 24, cols: 80 }, output: { ok: true }, bad: { rows: 0, cols: 80 }, badPath: '$.rows' },
    { name: 'global.projects.add', input: { op: 'clone', url: 'https://github.com/o/r.git', folder: 'r', branch: 'dev' }, output: { projectId: 'p1', said: null }, bad: { op: 'clone', url: 'https://github.com/o/r.git', branch: 1 }, badPath: '$.branch' },
    { name: 'global.projects.add', input: { op: 'init', path: '/w/new', name: 'New' }, output: { projectId: 'p1', said: null }, bad: { op: 'init', name: 'New' }, badPath: '$.path' },
    { name: 'roadmap.archiveSlice', input: { sliceId: SLICE, archived: true, stopIfActive: false }, output: { ok: true }, bad: { sliceId: SLICE, archived: 'yes' }, badPath: '$.archived' },
    { name: 'roadmap.tick', input: { sliceId: SLICE, task: 2, done: true }, output: { ok: true }, bad: { sliceId: 'S-1', task: 2, done: true }, badPath: '$.sliceId' },
    {
      name: 'roadmap.attach', input: { target: 'slice', sliceId: SLICE, path: 'designs/board.html', note: 'Use its header' }, output: { ok: true },
      bad: { target: 'slice', sliceId: SLICE, path: 'designs/board.html', note: 'x'.repeat(281) }, badPath: '$.note',
    },
    ...[{}, { model: { runner: 'codex', model: 'gpt-5', effort: 'high' } }].map((model) => ({
      name: 'pipeline.runWorkflow' as const, input: { slug: 'research', objective: 'Why?', sessionId: SESSION, initiatedBy: 'lead', ...model }, output: { runId: RUN },
      bad: { slug: 'research', objective: 'Why?', sessionId: SESSION, initiatedBy: 'lead', model: { runner: 'codex', model: 'gpt-5', effort: 'huge' } }, badPath: '$.model.effort',
    })),
    {
      name: 'pipeline.runs',
      input: { scope: 'one', runId: RUN },
      output: { runs: [{ runId: RUN, sliceId: SLICE, sessionId: null, step: 'build', status: 'running', startedAt: 1, endedAt: null, steps: [{ name: 'build', type: 'agent', status: 'running', sessionId: SESSION, agent: 'builder', startedAt: 1, endedAt: null }] }], more: false },
      bad: { scope: 'all' },
      badPath: '$.scope',
    },
    {
      name: 'chat.transcript',
      input: { sessionId: SESSION, around: 4, limit: 50 },
      output: {
        items: CHAT_ITEMS, more: false, hasMoreBefore: true, hasMoreAfter: false, oldestOrdinal: 1, newestOrdinal: 8, queued: [QUEUED], turnMeta: [TURN_META],
      },
      bad: { sessionId: SESSION, after: 1.5 },
      badPath: '$.after',
    },
    { name: 'chat.queue', input: { op: 'steerNow', sessionId: SESSION, turnId: 9 }, output: { queued: [QUEUED] }, bad: { op: 'steerNow', sessionId: SESSION }, badPath: '$.turnId' },
    {
      name: 'chat.files',
      input: { op: 'exists', paths: ['src/a.ts', 'docs/b.md'] },
      output: { files: [{ path: 'src/a.ts', content: null }] },
      bad: { op: 'exists', paths: ['src/a.ts', ''] },
      badPath: '$.paths[1]',
    },
    {
      name: 'preview.control',
      input: { action: 'start', target: { branch: 'feat', path: '/w/p-feat' }, args: ['--fast'] },
      output: { ok: true },
      bad: { action: 'pin' },
      badPath: '$.pinned',
    },
    {
      name: 'release.decide',
      input: { releaseId: 'rel-1', decision: 'set_images', imageOverrides: { updater: false, signer: true } },
      output: { ok: true },
      bad: { releaseId: 'rel-1', decision: 'go', imageOverrides: { updater: 'no' } },
      badPath: '$.imageOverrides.updater',
    },
    { name: 'release.settings', input: { op: 'set', changes: { pullRequests: true } }, output: { settings: { byItself: false, pullRequests: true } }, bad: { op: 'set', changes: { theme: 'dark' } }, badPath: '$.changes.theme' },
    {
      name: 'efficiency.stepRankings',
      input: { workflowKind: 'release', stepName: 'release_notes', since: 0 },
      output: { rows: [{
        workflowSlug: 'release', workflowKind: 'release', stepType: 'agent', stepName: 'release_notes', runner: 'claude', model: 'sonnet', effort: null, speed: 'fast',
        firstAttemptCount: 4, firstAttemptCostUsd: 2, firstAttemptActiveMs: 400, firstAttemptTokens: 12, reworkTokens: 4,
        dispatches: 4, firstPassCount: 3, firstPassRate: 0.75, finalPassRate: 1, repairCount: 1, repairRate: 0.25, totalCostUsd: 2, avgCostUsd: 0.5,
        reportedCostUsd: 1.5, estimatedCostUsd: 0.5, costSource: 'mixed', effectiveCostUsd: 0.75, reworkCostUsd: 1, reworkActiveMs: 120,
        totalActiveMs: 400, avgActiveMs: 100, inputTokens: 9, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null,
      }] },
      bad: { workflowKind: 'chore' },
      badPath: '$.workflowKind',
    },
    {
      name: 'efficiency.report',
      input: { since: 0, until: 10, includeSuggestions: false, releaseLimit: 50 },
      output: { since: 0, until: 10, rows: [], checkStats: [CHECK_STAT, UNMEASURED_CHECK], ...OVERVIEW, suggestions: [
        { kind: 'merge_retest_overhead', workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test', detail: 'Merge retest: 4 retests failed 2' },
        { kind: 'check_oversubscribed', workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test', detail: 'Runs on 3.1 cores of a 2-core budget' },
        { kind: 'cache_bleed', workflowSlug: 'feature', stepName: 'build', route: 'claude/opus@high', instead: null, detail: 'Only 10% of prompt tokens came from cache' },
      ] },
      bad: { includeSuggestions: 'yes' },
      badPath: '$.includeSuggestions',
    },
    {
      name: 'efficiency.releaseSlices',
      input: { releaseId: 'rel-v2', limit: 100 },
      output: {
        releaseId: 'rel-v2', version: null, title: 'v2 release', totalSlices: 2, truncated: true,
        slices: [{
          sliceId: 'a', title: 'Slice A', sliceKind: 'feature', state: 'active', hold: { code: 'waiting_owner', reason: 'Owner must decide', since: 5 },
          workflowSlug: null, deliveryMs: null, activeMs: 0, costUsd: null, costSource: 'unknown', dispatches: 0, repairs: 0, firstPass: null, finalVerdict: null,
        }],
      },
      bad: { releaseId: 'rel-v2', limit: 101 },
      badPath: '$.limit',
    },
    {
      name: 'efficiency.sliceWaterfall',
      input: { sliceId: SLICE, runId: RUN, limit: 1 },
      output: {
        sliceId: SLICE, title: 'Chats', sliceKind: 'feature', state: 'completed', hold: null, releaseId: null, runId: RUN, truncated: false,
        runs: [{ runId: RUN, state: 'done', createdAt: 1, endedAt: null, workflowSlug: 'feature' }],
        summary: {
          deliveryMs: null, queueWaitMs: null, holdWaitMs: null, llmActiveMs: 5, checkDurationMs: 3, checkLeaseWaitMs: 1, costUsd: null, reportedCostUsd: 0, estimatedCostUsd: 0,
          costSource: 'unknown', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, cacheHitRate: null,
        },
        steps: [{
          dispatchId: 'd1', stepName: 'test', stepType: 'command', role: null, attempt: 1, round: 1, lane: 2, laneCount: 2, runner: null, model: null, effort: null, state: 'done', outcome: 'succeeded', verdict: null,
          failureKind: null, summary: null, costUsd: null, costSource: 'unknown', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
          activeMs: 0, waitMs: 0, createdAt: 1, endedAt: 2,
          checkRuns: [{ checkRunId: 1, command: 'npm test', outcome: 'passed', classification: null, phase: 'merge_retest', durationMs: 3, leaseWaitMs: null, cpuMs: null, peakRssMb: null, peakProcs: null }],
        }],
        events: [{ eventId: 1, kind: 'start', fromState: null, toState: 'active', actor: '', runId: RUN, dispatchId: null, at: 1 }],
      },
      bad: { sliceId: SLICE, limit: 0 },
      badPath: '$.limit',
    },
    {
      name: 'global.server.status',
      input: {},
      output: { version: '3.0.0', uptimeMs: 1, updateAvailable: null, diskFreeBytes: 1, projectsDir: '/home/relay/projects', governor: GOVERNOR },
      bad: { verbose: true },
      badPath: '$.verbose',
    },
    {
      name: 'triggers.list',
      input: {},
      output: {
        triggers: [TRIGGER_ROW, { ...TRIGGER_ROW, name: '', eventKind: null, cron: '0 6 * * *', enabled: false, lastFiredAt: null, lastRunId: null, lastRunStatus: null, lastReadAt: null, unread: false }],
        unreadCount: 1,
        architectureSchedule: { afterMilestone: true, active: true, lastCompleteRunId: 'run-1', upgradeNotice: null },
        reminders: [{ reminderId: 'rem-1', sessionId: RUN, sessionTitle: 'Lead', note: 'Report back', cron: null, dueAt: 2, enabled: true, fireCount: 0, lastFiredAt: null }],
      },
      bad: { verbose: true },
      badPath: '$.verbose',
    },
    {
      name: 'triggers.save',
      input: { on: 'event', eventKind: 'release_shipped', triggerId: TRIGGER, name: 'Ship notes', workflowSlug: 'research', objective: 'Why?', enabled: true, cooldownMs: 0 },
      output: { triggerId: TRIGGER },
      bad: { on: 'event', eventKind: 'slice_done', workflowSlug: 'research', objective: 'Why?' },
      badPath: '$.eventKind',
    },
    { name: 'triggers.remove', input: { triggerId: TRIGGER }, output: { ok: true }, bad: { triggerId: 't-1' }, badPath: '$.triggerId' },
    { name: 'triggers.toggle', input: { triggerId: TRIGGER, enabled: false }, output: { ok: true }, bad: { triggerId: TRIGGER }, badPath: '$.enabled' },
    { name: 'triggers.test', input: { triggerId: TRIGGER }, output: { runId: RUN }, bad: { triggerId: TRIGGER, cooldown: 0 }, badPath: '$.cooldown' },
    { name: 'triggers.runs', input: { triggerId: TRIGGER, limit: 20 }, output: { runs: [TRIGGER_RUN], total: 1, next: null }, bad: { triggerId: TRIGGER, limit: 21 }, badPath: '$.limit' },
    {
      name: 'integrations.connections',
      input: { op: 'add', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'acme', scheme: 'https' }, secret: 'token' },
      output: {
        catalog: [{
          key: 'docker-registry', name: 'Docker', logo: 'docker', description: 'Push images.', builtIn: false, authMode: 'credentials',
          areas: { deployment: { label: 'Docker / OCI Registry', strategy: 'oci_registry', authenticated: true } },
        }],
        connections: [CONNECTION],
        mcpServers: [],
        connection: CONNECTION,
        testResult: { ok: false, status: null, message: 'Unreachable', testedAt: 3 },
      },
      bad: { op: 'add', integrationKey: 'relay', label: 'Hub', config: { registry: 'docker.io', username: 'acme' } },
      badPath: '$.integrationKey',
    },
    {
      name: 'integrations.bindings',
      input: { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', dockerfile: 'Dockerfile' } },
      output: {
        deployment: { target: { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app' }, source: 'saved', problem: null },
        preview: { integrationKey: 'local-docker', connectionId: null, source: 'saved' },
        events: { integrationKey: 'relay', connectionId: null, source: 'default' },
        work: { integrationKey: 'relay-local', connectionId: null, source: 'default' },
      },
      bad: { op: 'reset', area: 'billing' },
      badPath: '$.area',
    },
    {
      name: 'integrations.mcp',
      input: { op: 'add', name: 'Docs', config: { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'headers', headers: [{ key: 'X-Api-Key', value: 'k' }] } },
      output: { servers: [] },
      bad: { op: 'add', name: 'Docs', config: { transport: 'ssh', command: 'x' } },
      badPath: '$.config.transport',
    },
    { name: 'triggers.markRead', input: { triggerId: TRIGGER }, output: { ok: true }, bad: { triggerId: 't-1' }, badPath: '$.triggerId' },
    { name: 'triggers.cancelReminder', input: { reminderId: 'rem-1' }, output: { ok: true }, bad: { reminderId: '' }, badPath: '$.reminderId' },
    { name: 'triggers.clearSentReminders', input: {}, output: { ok: true }, bad: { verbose: true }, badPath: '$.verbose' },
    {
      name: 'files.list',
      input: { kind: 'report' },
      output: {
        files: [{
          path: 'reports/findings.md', kind: 'report', name: 'findings.md', title: 'Findings', summary: null, alwaysInclude: false, bytes: 120, mtimeMs: 5,
          attachments: [{
            target: 'slice', id: SLICE, code: 'M72/04', title: 'Files', milestoneId: '5d1c0b52-3d4e-4f60-8a9b-0c1d2e3f4a5b', milestoneCode: 'M72', milestoneTitle: 'Documents',
            milestoneStatus: 'active', milestoneArchived: false, milestonePosition: 3, note: 'Read first',
          }],
          origin: { kind: 'trigger', triggerId: TRIGGER, triggerName: 'Triage', schedule: '0 6 * * 1', runId: RUN },
        }],
        retentionDays: 30,
      },
      bad: { kind: 'knowledge' },
      badPath: '$.kind',
    },
    {
      name: 'files.readDoc',
      input: { path: 'docs/house-rules.md' },
      output: { path: 'docs/house-rules.md', title: 'House rules', summary: 'How we work', alwaysInclude: true, body: '# House rules', bytes: 13, mtimeMs: 5 },
      bad: { path: 'docs/nested/rules.md' },
      badPath: '$.path',
    },
    {
      name: 'files.saveDoc',
      input: { title: 'House rules', summary: '', alwaysInclude: false, body: 'Be plain' },
      output: { path: 'docs/house-rules.md', title: 'House rules', summary: '', alwaysInclude: false, bytes: 8, mtimeMs: 5 },
      bad: { path: 'docs/house-rules.md', title: '', summary: '', alwaysInclude: false, body: '' },
      badPath: '$.title',
    },
    {
      name: 'files.delete',
      input: { paths: ['qa/home.png', 'uploads/photo.jpg'] },
      output: { deleted: ['qa/home.png'], detached: 2, freedBytes: 2048 },
      bad: { paths: ['../secret'] },
      badPath: '$.paths[0]',
    },
    {
      name: 'files.cleanup',
      input: { op: 'run', buckets: ['unlinkedScreenshots', 'archivedMilestoneFiles'] },
      output: {
        buckets: {
          unlinkedScreenshots: { count: 0, bytes: 0 }, unlinkedUploads14d: { count: 2, bytes: 4096 },
          unlinkedReportsDesigns: { count: 0, bytes: 0 }, archivedMilestoneFiles: { count: 0, bytes: 0 },
        },
        retentionDays: null, deleted: 5, freedBytes: 2048,
      },
      bad: { op: 'run', buckets: ['docs'] },
      badPath: '$.buckets[0]',
    },
    {
      name: 'git.diff',
      input: { target: 'slice', sliceId: SLICE, path: 'src/a.ts' },
      output: {
        source: 'worktree', baseCommit: 'abc', headCommit: null, worktree: { path: '/w/build/1', branch: 'relay/one' }, totalFiles: 1,
        totalAdditions: 1, totalDeletions: 0, slices: [],
        files: [{
          path: 'src/a.ts', oldPath: null, status: 'added', binary: false, additions: 1, deletions: 0, truncated: false, truncatedReason: null, slices: [{ sliceId: SLICE, code: '01', title: 'One' }],
          hunks: [{ header: '@@ -0,0 +1 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', oldLine: null, newLine: 1, text: 'x' }] }],
        }],
      },
      bad: { target: 'release', releaseId: '' },
      badPath: '$.releaseId',
    },
    {
      name: 'files.settings',
      input: { op: 'set', retentionDays: null },
      output: { retentionDays: 30 },
      bad: { op: 'set', retentionDays: '30' },
      badPath: '$.retentionDays',
    },
    {
      name: 'architecture.get',
      input: { op: 'summary' },
      output: {
        op: 'summary',
        head: {
          snapshot: 'a'.repeat(64), rev: 0, asOf: 1000, nextExpiry: null,
          enabled: false, afterMilestone: false, configRev: 0, upgradeNotice: null,
          budget: { seconds: 600, inputBytes: 1_000_000, outputBytes: 200_000 },
          branch: 'main', commitSha: null, currentTarget: null, stale: null,
          mapRunId: null, scannedAt: null, lastCompleteRunId: null,
          ownersConfigured: false, ownersRev: 0, ownerBase: null,
          counts: { issues: null, boundaryBreaks: null, uncoveredFolders: null },
          needsRecheck: 0,
          coverage: {
            inventory: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            references: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            rules: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            folders: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            docs: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            history: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
          },
          progress: null,
        },
        data: {
          layers: [
            { id: 'interface', label: 'UI / Interface', order: 0, moduleCount: 0 },
            { id: 'core', label: 'Logic / Core', order: 1, moduleCount: 0 },
            { id: 'data', label: 'Storage / Data', order: 2, moduleCount: 0 },
            { id: 'external', label: 'Infrastructure / External', order: 3, moduleCount: 0 },
            { id: 'shared', label: 'Contracts & Shared', order: 4, moduleCount: 0 },
          ],
          moduleCount: 0, edgeCount: 0, concernCount: 0,
        },
      },
      bad: { op: 'findings', limit: 0 },
      badPath: '$.limit',
    },
    {
      name: 'project.onboarding',
      input: { op: 'setLegacyMode', mode: 'keep' },
      output: {
        branch: 'main', ownersConfigured: false, hasCode: true, checksCount: 1, worktreeEnv: true, livingDocsCount: 0, legacyRelay: { releaseFile: true, knowledgeCount: 0, files: ['release.json'] },
        migrationPending: false, pending: true, mode: 'keep', dismissedAt: null,
      },
      bad: { op: 'setLegacyMode', mode: 'auto' },
      badPath: '$.mode',
    },
    {
      name: 'project.setup',
      input: { op: 'set', machine: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceCommand: null },
      output: { machine: null, workspaceCommand: null, localFiles: ['.env'], machines: [{ name: 'This computer', where: 'this' }] },
      bad: { op: 'set', machine: { command: 'make tools', path: ['bin'], os: ['plan9'] } },
      badPath: '$.machine.os[0]',
    },
    {
      name: 'architecture.act',
      input: { op: 'configure', expectedRev: 0, enabled: true, afterMilestone: false },
      output: {
        op: 'configure',
        head: {
          snapshot: 'a'.repeat(64), rev: 1, asOf: 1000, nextExpiry: null,
          enabled: true, afterMilestone: false, configRev: 1, upgradeNotice: null,
          budget: { seconds: 600, inputBytes: 1_000_000, outputBytes: 200_000 },
          branch: 'main', commitSha: null, currentTarget: null, stale: null,
          mapRunId: null, scannedAt: null, lastCompleteRunId: null,
          ownersConfigured: false, ownersRev: 0, ownerBase: null,
          counts: { issues: null, boundaryBreaks: null, uncoveredFolders: null },
          needsRecheck: 0,
          coverage: {
            inventory: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            references: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            rules: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            folders: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            docs: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
            history: { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 },
          },
          progress: null,
        },
        result: { configRev: 1 },
      },
      bad: { op: 'configure', expectedRev: 0, enabled: false, afterMilestone: true },
      badPath: '$',
    },
    {
      name: 'work.act', input: { op: 'plan', key: { source: 'relay-local', namespace: '', remoteId: 'i1' }, requestId: 'r1', milestoneTitle: 'Plan', slices: [{ title: 'A', plan: 'p', deps: ['B'] }] },
      output: { op: 'started', started: { linkId: 'l1', kind: 'plan', sliceId: null, sessionId: null, milestoneId: SLICE, repeated: false } },
      bad: { op: 'quick', key: { source: 'relay-local', namespace: '', remoteId: 'i1' }, intent: 'Do it' }, badPath: '$.requestId',
    },
    {
      name: 'external.items', input: { op: 'import', requestId: 'r1', remoteId: 'I_1', destination: 'worktree', includeOutsiderCommentIds: ['c1'] },
      output: { op: 'started', started: { linkId: 'l1', kind: 'worktree', sliceId: null, sessionId: SESSION, milestoneId: null, repeated: false } },
      bad: { op: 'import', requestId: 'r1', remoteId: 'I_1', destination: 'elsewhere', includeOutsiderCommentIds: [] }, badPath: '$.destination',
    },
    {
      name: 'external.react', input: { requestId: 'r1', prNumber: 7, alertKind: 'github_ci', fingerprint: 'abc', action: 'lead', includeOutsiderCommentIds: [] },
      output: { op: 'fault', fault: { code: 'offline', message: 'GitHub is not reachable.' } },
      bad: { requestId: 'r1', prNumber: 0, alertKind: 'github_ci', fingerprint: 'abc', action: 'lead', includeOutsiderCommentIds: [] }, badPath: '$.prNumber',
    },
  ];

  test('external.items takes and answers every op, and refuses what no op allows', () => {
    const { input, output } = RPC_CATALOG['external.items'];
    const filter = { state: 'open', mine: true, label: 'bug', milestone: 'v1', text: 'crash' };
    for (const given of [
      { op: 'settings_get' }, { op: 'settings_set', workSource: 'local', githubPrAlerts: false, githubIssueFilter: filter },
      { op: 'list', search: 'crash', filter: 'mine', cursor: null, limit: 100 }, { op: 'pulls', cursor: 'c1', limit: 100 }, { op: 'own', prNumber: 7 }, { op: 'webhook_get' }, { op: 'webhook_get', refresh: true }, { op: 'webhook_register' }, { op: 'webhook_remove' }, { op: 'inspect', remoteId: 'I_1' },
      { op: 'import', requestId: 'r1', remoteId: 'I_1', destination: 'milestone', includeOutsiderCommentIds: [] },
      { op: 'links' }, { op: 'links', milestoneId: SLICE }, { op: 'unlink', linkId: 'l1' },
    ]) expect(input.parse(given), given.op).toEqual(given);
    const row = { remoteId: 'I_1', number: 7, title: 'Crash', state: 'open', url: 'https://github.com/o/r/issues/7', labels: ['bug'], author: 'ann', updatedAt: 1, commentCount: 1, linkId: null };
    const link = { linkId: 'l1', remoteId: 'I_1', number: 7, title: 'Crash', url: row.url, sliceId: SLICE, sessionId: null, milestoneId: null };
    const pull = {
      number: 7, title: 'Fix', url: row.url, branch: 'fix', baseBranch: 'main', draft: false, author: { login: 'ann', kind: 'team', mine: true }, updatedAt: 1,
      checks: 'passing', review: 'none', conflict: null, ownership: 'authored', ownedBy: null, local: false, blocked: 'other_base', blockedReason: 'Why',
    };
    for (const answer of [
      { op: 'settings', settings: { workSource: 'github', githubPrAlerts: true, githubIssueFilter: {} } },
      { op: 'list', rows: [row], next: 'c2', total: null },
      { op: 'inspect', row, body: 'It crashes', comments: [{ id: 'c1', author: 'bob', team: false, outsider: true, label: null, body: 'Me too', createdAt: 2 }], link },
      { op: 'links', links: [link] }, { op: 'unlinked', ok: true },
      { op: 'pulls', rows: [pull], next: null, total: 1, alertsOn: false }, { op: 'owned', prNumber: 7, ownership: 'adopted' },
      { op: 'webhook', webhook: { repo: 'o/r', state: 'verified', instant: true, problem: null, detail: null, webhookUrl: 'https://r.example/api/webhooks/github', bypassPath: '/api/webhooks/github', hookId: 1, lastDeliveryAt: 1, lastSyncAt: 1, lastResponseCode: 202, sharedProjects: 1 } },
    ]) expect(output.parse(answer), answer.op).toEqual(answer);
    for (const [why, refused] of Object.entries({
      'a settings change that changes nothing': { op: 'settings_set' },
      // the stored values are `local` and `github` (project migration 058)
      'a work source the project cannot store': { op: 'settings_set', workSource: 'relay-local' },
      'a page over 100 issues': { op: 'list', limit: 101 },
      'a page of pull requests over 100': { op: 'pulls', limit: 101 },
      'an unknown list filter': { op: 'list', filter: 'closed' },
      'an inspect without an issue': { op: 'inspect' },
      'an own without its pull request': { op: 'own' },
      'a way to stop owning': { op: 'unown', prNumber: 7 },
      'an import without its request id': { op: 'import', remoteId: 'I_1', destination: 'quick', includeOutsiderCommentIds: [] },
      'a link lookup for two things at once': { op: 'links', sliceId: SLICE, sessionId: SESSION },
      'an unlink without its link': { op: 'unlink' },
      'an unknown op': { op: 'delete', remoteId: 'I_1' },
    })) expect(input.safeParse(refused).ok, why).toBe(false);
  });

  test('external.react refuses an alert kind, reaction or field it does not take', () => {
    const { input } = RPC_CATALOG['external.react'];
    const react = { requestId: 'r1', prNumber: 7, alertKind: 'github_review', fingerprint: 'abc', action: 'worktree', includeOutsiderCommentIds: ['c1'] };
    expect(input.parse(react)).toEqual(react);
    for (const refused of [{ ...react, alertKind: 'failed_run' }, { ...react, action: 'milestone' }, { ...react, prNumber: 1.5 }, { ...react, extra: true }]) {
      expect(input.safeParse(refused).ok, JSON.stringify(refused)).toBe(false);
    }
  });

  test('architecture.act rejects retired legacy ops and enforces configure invariants', () => {
    const { input } = RPC_CATALOG['architecture.act'];
    expect(input.safeParse({ op: 'scan' }).ok).toBe(false);
    expect(input.safeParse({ op: 'planDeep' }).ok).toBe(false);
    expect(input.safeParse({ op: 'analyze', depth: 'deep' }).ok).toBe(false);
    expect(input.safeParse({ op: 'keepAsIs', findingKey: 'x', keptAsIs: true }).ok).toBe(false);
    expect(input.safeParse({ op: 'setSchedule', schedule: { mode: 'daily', hour: 3, minute: 0 } }).ok).toBe(false);
    expect(input.safeParse({ op: 'configure', expectedRev: 0, enabled: false, afterMilestone: true }).ok).toBe(false);
    expect(input.safeParse({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: true }).ok).toBe(true);
  });

  test('git.workspace handOff takes an optional review or quick mode, and refuses any other', () => {
    const handOff = (mode?: string) => RPC_CATALOG['git.workspace'].input.safeParse({ op: 'handOff', sessionId: SESSION, ...(mode === undefined ? {} : { mode }) }).ok;
    expect([handOff(), handOff('review'), handOff('quick'), handOff('force')]).toEqual([true, true, true, false]);
  });

  test('git.workspace starts with or without a conversation, and hands a prototype to Lead and back', () => {
    const { input, output } = RPC_CATALOG['git.workspace'];
    for (const request of [
      { op: 'start' }, { op: 'start', sessionId: SESSION }, { op: 'start', title: 'Map', prompt: 'Try a map view' },
      { op: 'handToLead', sessionId: SESSION }, { op: 'handToLead', sessionId: SESSION, note: 'Ready' }, { op: 'unlock', sessionId: SESSION },
    ]) expect(input.parse(request)).toEqual(request);
    for (const request of [{ op: 'start', prompt: '' }, { op: 'handToLead' }, { op: 'unlock' }]) expect(input.safeParse(request).ok).toBe(false);
    for (const answer of [
      { op: 'start', sessionId: SESSION, path: '/w/p', branch: null }, { op: 'handToLead', lockedAt: 1 }, { op: 'unlock' },
      { op: 'list', workspaces: [{ sessionId: SESSION, title: 'Map', state: 'handed_to_lead', branch: 'pair/x', milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: 2, discardedAt: null }] },
    ]) expect(output.parse(answer)).toEqual(answer);
  });

  test('git.diff accepts a milestone target and lists milestone worktrees, and the source view names one', () => {
    const { input, output } = RPC_CATALOG['git.diff'];
    const milestoneId = '00000000-0000-4000-8000-000000000001';
    const request = { target: 'milestone', milestoneId, path: 'src/a.ts', includeTree: true, fullFile: true };
    expect(input.parse(request)).toEqual(request);
    expect(() => input.parse({ target: 'milestone' })).toThrow(SchemaError);
    const answer = {
      source: 'worktree', baseCommit: 'abc', headCommit: 'def', worktree: null, totalFiles: 0, totalAdditions: 0, totalDeletions: 0, slices: [], files: [],
      milestoneWorktrees: [{ milestoneId, code: 'M3', title: 'Engine', branch: 'relay/milestone-M3' }],
    };
    expect(output.parse(answer)).toEqual(answer);
    const sub = { type: 'view.sub', subId: 'v', view: { name: 'source', projectId: 'p', milestoneId } };
    expect(viewSub.parse(sub)).toEqual(sub);
  });

  test('git.diff accepts tree requests only for the working and milestone targets', () => {
    const { input } = RPC_CATALOG['git.diff'];
    const request = { target: 'working', path: 'src/a.ts', includeTree: true };
    expect(input.parse(request)).toEqual(request);
    expect(() => input.parse({ ...request, target: 'slice', sliceId: SLICE })).toThrow(SchemaError);
  });

  test('release.list answers a release\'s publish plan and published images, and its verify phase', () => {
    const item = { id: 'primary', label: 'Primary image', image: 'acme/app', tags: ['1.2.0', 'latest'], included: true, defaultIncluded: true, reason: 'primary', defaultReason: 'primary', locked: true, hasVerify: false, probeStatus: 'skipped', probeError: null };
    const release = {
      releaseId: 'rel-1', milestoneId: null, milestoneCode: null, milestoneTitle: 'Train', version: '1.2.0', state: 'awaiting_gate', notes: '', notYet: false, notYetNote: null, steps: [],
      publishPhase: 'verify', commitId: null, releasedAt: null, updatedAt: 1,
      publishPlan: { computedAt: 1, baseCommitId: null, headCommitId: 'abc', items: [item, { ...item, id: 'signer', locked: false, reason: 'owner_override', defaultReason: 'unchanged', verifyCommand: './verify.sh {{image}}', hasVerify: true }] },
      publishedImages: [{ id: 'primary', label: 'Primary image', image: 'acme/app', tags: ['1.2.0'], status: 'pushed', reason: 'primary', digest: 'sha256:abc', verified: true }],
    };
    const { output } = RPC_CATALOG['release.list'];
    expect(output.parse(JSON.parse(JSON.stringify({ releases: [release] })))).toEqual({ releases: [release] });
    expect(output.safeParse({ releases: [{ ...release, publishPlan: { ...release.publishPlan, items: [{ ...item, defaultReason: 'owner_override' }] } }] })).toMatchObject({ ok: false });
  });

  test('schemas round-trip valid payloads and reject malformed ones in all twelve namespaces, with no runtime dependency', () => {
    expect(new Set(ROUND_TRIPS.map((trip) => trip.name.split('.')[0]))).toEqual(new Set(NAMESPACES));
    for (const { name, input, output, bad, badPath } of ROUND_TRIPS) {
      const { input: inSchema, output: outSchema } = RPC_CATALOG[name] as { input: { parse(value: unknown): unknown; safeParse(value: unknown): unknown }; output: { parse(value: unknown): unknown } };
      expect(inSchema.parse(JSON.parse(JSON.stringify(input))), name).toEqual(input);
      expect(outSchema.parse(JSON.parse(JSON.stringify(output))), name).toEqual(output);
      expect(inSchema.safeParse(bad), name).toMatchObject({ ok: false, issues: [{ path: badPath }] });
      expect(() => inSchema.parse(bad), name).toThrow(SchemaError);
    }
    const answers = (route: HttpRoute, body: unknown): boolean => route.kind === 'json' && route.response.safeParse(body).ok;
    expect(answers(HTTP_ROUTES['/api/health'], { ok: true, version: '3.0.0', bootId: 'boot-1' })).toBe(true);
    expect(answers(HTTP_ROUTES['/api/push/key'], { publicKey: '' })).toBe(false);
    expect(answers(HTTP_ROUTES['/api/push/key'], { publicKey: 'k', subjectWarning: true })).toBe(true);

    const parsed = RPC_CATALOG['chat.send'].input.parse(JSON.parse(`{"kind":"answer","sessionId":"${SESSION}","answers":{"__proto__":"yes"}}`));
    const answersGiven = parsed.kind === 'answer' ? parsed.answers : {};
    expect(Object.getPrototypeOf(answersGiven)).toBe(Object.prototype);
    expect(Object.entries(answersGiven)).toEqual([['__proto__', 'yes']]);
    expect(contractPackage).not.toHaveProperty('dependencies');
  });

  test('the roadmap carries milestone code, purpose and status, and each slice its step, workflow, dependencies and summary', () => {
    const DEP = '33333333-4444-4555-8666-777777777777';
    const summary = { outcome: 'Rows show a summary.', checks: { met: 1, total: 3 }, tasks: { done: 0, total: 2 }, updatedAt: 5 };
    const withoutSummary = { sliceId: SLICE, title: 'Plan view', state: 'active', hold: null, nextRetryAt: null, currentStep: 'review', workflowSlug: 'feature', releaseId: 'rel-1', deps: [DEP] };
    const slice = { ...withoutSummary, ...summary };
    const milestone = { milestoneId: '44444444-5555-4666-8777-888888888888', code: 'M6', title: 'Screens', purpose: 'Build the screens', status: 'active', slices: [slice] };
    const output = RPC_CATALOG['roadmap.get'].output;
    const roadmap = { milestones: [milestone] };
    expect(output.parse(JSON.parse(JSON.stringify(roadmap)))).toEqual(roadmap);
    expect(output.parse({ milestones: [{ ...milestone, slices: [withoutSummary] }] }).milestones[0]?.slices[0]).toEqual(withoutSummary);
    expect(output.safeParse({ milestones: [{ ...milestone, slices: [{ ...slice, checks: { met: 1 } }] }] })).toMatchObject({
      ok: false, issues: [{ path: '$.milestones[0].slices[0].checks.total' }],
    });
    expect(output.safeParse({ milestones: [{ ...milestone, status: 'paused' }] })).toMatchObject({ ok: false, issues: [{ path: '$.milestones[0].status' }] });
  });

  test('a 300-slice roadmap parses well inside 5 ms', () => {
    const output = RPC_CATALOG['roadmap.get'].output;
    const hex = (n: number) => n.toString(16).padStart(12, '0');
    const sliceAt = (n: number) => ({
      sliceId: `0b0f9d5e-2c1a-4f6e-9a7b-${hex(n)}`, title: `Slice ${n}`, state: 'active', hold: null, nextRetryAt: null, currentStep: 'build', workflowSlug: 'feature', releaseId: null,
      deps: [SLICE], outcome: 'Rows show a summary.', checks: { met: 1, total: 3 }, tasks: { done: 0, total: 2 }, updatedAt: 5, queuedSeq: null,
    });
    const milestones = Array.from({ length: 10 }, (_, m) => ({
      milestoneId: `44444444-5555-4666-8777-${hex(m)}`, code: `M${m}`, title: 'M', purpose: '', status: 'active', slices: Array.from({ length: 30 }, (_, s) => sliceAt(m * 30 + s)),
    }));
    const plan = JSON.parse(JSON.stringify({ milestones })) as unknown;
    expect(output.parse(plan)).toEqual(plan);
    // the fastest of a few warm runs, each timed by the CPU this test's own thread spent on it: never the time a busy
    // machine's other processes (a parallel check's other worktrees) kept it waiting
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const started = process.threadCpuUsage();
      output.parse(plan);
      const { user, system } = process.threadCpuUsage(started);
      best = Math.min(best, (user + system) / 1000);
    }
    expect(best).toBeLessThan(5);
  });

  test('a trusted frame is checked in full when asked, otherwise by its type alone', () => {
    const deepBad = { type: 'view.patch', subId: 's', rev: 1, view: { name: 'roadmapScope', value: { milestones: 'not a list', slices: [] } } };
    expect(serverToClient.parseTrusted(deepBad, false)).toBe(deepBad);
    expect(() => serverToClient.parseTrusted(deepBad, true)).toThrow(SchemaError);
    expect(() => serverToClient.parseTrusted({ type: 'nope' }, false)).toThrow('$.type');
    expect(() => serverToClient.parseTrusted([], false)).toThrow(SchemaError);
    expect(serverToClient.safeParse(deepBad)).toMatchObject({ ok: false, issues: [{ path: '$.view.value.milestones' }] });
  });

  test('M94: a usage summary takes 7, 30 or 90 days, and the usage frames and wake watermark are held to their bounds', () => {
    const input = RPC_CATALOG['global.usage.summary'].input;
    for (const days of [7, 30, 90, undefined]) expect(input.safeParse(days === undefined ? {} : { days }).ok, String(days)).toBe(true);
    expect(input.safeParse({ days: 14 })).toMatchObject({ ok: false, issues: [{ path: '$.days' }] });

    const bucket = { dayUtc: '2026-12-14', subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1, inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheDenomTokens: 0, outputTokens: 5, costUsd: 0.1, partialTurns: 0 };
    expect(engineToServer.safeParse({ type: 'usage.turn', turnId: 1, minActiveTurnId: null, bucket }).ok).toBe(true);
    expect(engineToServer.safeParse({ type: 'usage.turn', turnId: 0, minActiveTurnId: null, bucket }).ok).toBe(false);
    expect(engineToServer.safeParse({ type: 'usage.backfill', upToTurnId: 3, buckets: [bucket], final: true }).ok).toBe(true);
    expect(engineToServer.safeParse({ type: 'usage.backfill', upToTurnId: 3, buckets: Array.from({ length: 501 }, () => bucket), final: false }).ok).toBe(false);

    expect(serverToEngine.safeParse({ type: 'lifecycle.wake', projectId: 'p-a', usageWatermark: { lastTurnId: 7, alreadyCountedTurnIds: [9] } }).ok).toBe(true);
    expect(serverToEngine.safeParse({ type: 'lifecycle.wake', projectId: 'p-a' }).ok).toBe(true);
    expect(serverToEngine.safeParse({ type: 'lifecycle.wake', projectId: 'p-a', usageWatermark: { lastTurnId: -1, alreadyCountedTurnIds: [] } }).ok).toBe(false);
  });

  test('every slice read requires the unified hold, its structured detail and next retry, and refuses the legacy hold fields', () => {
    const MILESTONE = '44444444-5555-4666-8777-888888888888';
    const roadmap = RPC_CATALOG['roadmap.get'].output;
    const unheld = { sliceId: SLICE, title: 'Plan view', state: 'active', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [] };
    const roadmapOf = (slice: object) => ({ milestones: [{ milestoneId: MILESTONE, code: null, title: 'M', purpose: '', status: 'active', slices: [slice] }] });
    for (const code of HOLD_CODES) {
      const value = roadmapOf({ ...unheld, hold: { code, reason: `held: ${code}`, since: 1 } });
      expect(roadmap.parse(value), code).toEqual(value);
    }
    expect(roadmap.parse(roadmapOf(unheld))).toEqual(roadmapOf(unheld));
    expect(roadmap.safeParse(roadmapOf(omit(unheld, 'hold')))).toMatchObject({ ok: false, issues: [{ path: '$.milestones[0].slices[0].hold' }] });
    expect(roadmap.safeParse(roadmapOf({ ...unheld, holdCode: null }))).toMatchObject({ ok: false, issues: [{ path: '$.milestones[0].slices[0].holdCode' }] });
    for (const renamed of ['no_available_model', 'no_cross_family_reviewer', 'quota_exhausted']) expect(holdCode.safeParse(renamed), renamed).toMatchObject({ ok: false });
    expect(roadmap.safeParse(roadmapOf({ ...unheld, hold: { code: 'tired', reason: 'x', since: 1 } }))).toMatchObject({ ok: false, issues: [{ path: '$.milestones[0].slices[0].hold.code' }] });
    expect(roadmap.safeParse(roadmapOf({ ...unheld, hold: { code: 'quota', reason: '', since: 1 } }))).toMatchObject({ ok: false, issues: [{ path: '$.milestones[0].slices[0].hold.reason' }] });

    const slice = RPC_CATALOG['pipeline.slice'].output;
    const base = { sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null, steps: [], checks: [], evidence: [], revisions: [{ n: 1, commit: null, at: 1, met: 0, total: 2, current: true, outcome: 'needs_decision', outcomeText: null }], tasksDone: [], events: [], more: false };
    const details = [
      { code: 'no_model', workflowSlug: 'feature', stepName: 'build', stepType: 'agent', missingSlots: [{ runner: 'codex', model: 'gpt-5', reason: 'over_quota' }] },
      { code: 'no_reviewer', workflowSlug: 'feature', stepName: 'review', builderFamily: 'claude', configuredCount: 1 },
      { code: 'needs_decision', dispatchId: '22222222-3333-4444-8555-666666666666', summary: 'Two designs fit', findings: ['A is simpler'] },
      { code: 'escalation_exhausted', stepName: 'build', attempts: 3, lastError: 'tests failed' },
      { code: 'escalation_exhausted', stepName: 'review', attempts: 3, lastError: 'Changes needed', findings: ['[must] Missing rollback'] },
      { code: 'quota', runners: ['codex'], earliestResetAt: 10 },
      { code: 'baseline_failing', commitId: 'abc123', summary: 'main fails' },
      { code: 'check_did_not_run', stepName: 'tests', lastError: 'command not found' },
      { code: 'merge_failed', files: ['a.ts'], lastError: 'conflict' },
    ];
    for (const holdDetail of details) {
      const value = { ...base, hold: { code: holdDetail.code, reason: 'held', since: 1 }, holdDetail, nextRetryAt: 5 };
      expect(slice.parse(value), holdDetail.code).toEqual(value);
    }
    expect(slice.parse(base)).toEqual(base);
    expect(slice.safeParse(omit(base, 'holdDetail'))).toMatchObject({ ok: false, issues: [{ path: '$.holdDetail' }] });
    expect(slice.safeParse({ ...base, holdReason: null })).toMatchObject({ ok: false, issues: [{ path: '$.holdReason' }] });
    expect(slice.safeParse({ ...base, holdDetail: { code: 'needs_decision', summary: '', findings: [] } })).toMatchObject({ ok: false, issues: [{ path: '$.holdDetail.dispatchId' }] });
    expect(slice.safeParse({ ...base, holdDetail: { code: 'stopped' } })).toMatchObject({ ok: false, issues: [{ path: '$.holdDetail.code' }] });
    expect(slice.safeParse({ ...base, holdDetail: { code: 'merge_failed', lastError: 'x' } })).toMatchObject({ ok: false, issues: [{ path: '$.holdDetail.files' }] });

    const counts = { total: 3, planned: 0, queued: 0, active: 1, waitingOwner: 1, stopped: 1, held: 0, completed: 0, released: 0 };
    const patchOf = (stateCounts: object) => ({
      type: 'view.patch', subId: 's', rev: 1,
      view: { name: 'roadmapScope', value: { milestones: [{ milestoneId: MILESTONE, code: null, title: 'M', position: 0, status: 'active', stateCounts }], slices: [] } },
    });
    expect(viewPatch.parse(patchOf(counts))).toEqual(patchOf(counts));
    expect(viewPatch.safeParse(patchOf(omit(counts, 'held')))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.milestones[0].stateCounts.held' }] });
    const scopeSlice = { sliceId: SLICE, milestoneId: MILESTONE, position: 1, title: 'S', state: 'active', hold: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null,
      outcome: '', steps: [], checks: { met: 0, total: 0 }, timing: { createdAt: 1, startedAt: null, endedAt: null, mergeMs: null, currentStepStartedAt: null } };
    const patchWith = (slice: object) => ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'roadmapScope', value: { milestones: [], slices: [slice] } } });
    expect(viewPatch.parse(patchWith(scopeSlice))).toEqual(patchWith(scopeSlice));
    expect(viewPatch.safeParse(patchWith(omit(scopeSlice, 'nextRetryAt')))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.slices[0].nextRetryAt' }] });
    expect(viewPatch.safeParse(patchOf({ ...counts, heldOwner: 0 }))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.milestones[0].stateCounts.heldOwner' }] });
    expect(viewPatch.safeParse(patchOf({ ...counts, held: -1 }))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.milestones[0].stateCounts.held' }] });
  });

  test('the workRail view is a project view of two bounded slice lists, each slice naming its milestone', () => {
    const MILESTONE = '44444444-5555-4666-8777-888888888888';
    expect(viewSub.parse({ type: 'view.sub', subId: 's', view: { name: 'workRail', projectId: 'p' } }).view.name).toBe('workRail');
    const railSlice = { sliceId: SLICE, milestoneId: MILESTONE, milestoneCode: 'M47', milestoneTitle: 'Rail', title: 'S', state: 'queued', hold: null,
      nextRetryAt: null, currentStep: null, workflowSlug: 'feature', queuedSeq: 3, updatedAt: 1 };
    const patchOf = (slice: object) => ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'workRail', value: { active: [], queued: [slice], playbooks: [], gates: [] } } });
    expect(viewPatch.parse(patchOf(railSlice))).toEqual(patchOf(railSlice));
    expect(viewPatch.safeParse(patchOf(omit(railSlice, 'milestoneTitle')))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.queued[0].milestoneTitle' }] });
    expect(viewPatch.safeParse({ ...patchOf(railSlice), view: { name: 'workRail', value: { active: [], queued: [] } } }))
      .toMatchObject({ ok: false, issues: [{ path: '$.view.value.playbooks' }, { path: '$.view.value.gates' }] });
  });

  test('M93: a live rail slice, a playbook step and a pipeline step carry their runner, model and progress, each optional', () => {
    const MILESTONE = '44444444-5555-4666-8777-888888888888';
    const live = { sliceId: SLICE, milestoneId: MILESTONE, milestoneCode: null, milestoneTitle: 'Rail', title: 'S', state: 'active', hold: null,
      nextRetryAt: null, currentStep: 'build', workflowSlug: 'feature', queuedSeq: null, updatedAt: 1,
      activeRunner: 'claude', activeModel: 'opus', stepStartedAt: 2, stepIndex: 1, stepTotal: 4 };
    const step = { name: 'investigate', type: 'agent', output: 'report', status: 'succeeded', sessionId: null, artifacts: [], startedAt: 2, endedAt: 3,
      runner: 'codex', model: 'gpt', summary: 'Found it' };
    const playbook = { runId: RUN, workflowSlug: 'research', title: 'Research', objective: 'Q'.repeat(400), state: 'running', error: null, createdAt: 1, updatedAt: 2, steps: [step] };
    const patchOf = (slice: object, steps: object[] = [step]) =>
      ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'workRail', value: { active: [slice], queued: [], playbooks: [{ ...playbook, steps }], gates: [] } } });
    expect(viewPatch.parse(patchOf(live))).toEqual(patchOf(live));
    expect(viewPatch.safeParse(patchOf({ ...live, activeRunner: '' }))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.active[0].activeRunner' }] });
    expect(viewPatch.safeParse(patchOf({ ...live, stepIndex: -1 }))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.active[0].stepIndex' }] });
    expect(viewPatch.safeParse(patchOf(live, [{ ...step, model: 7 }]))).toMatchObject({ ok: false, issues: [{ path: '$.view.value.playbooks[0].steps[0].model' }] });

    const slice = RPC_CATALOG['pipeline.slice'].output;
    const base = { sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'review', checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };
    const ran = { name: 'build', type: 'agent', status: 'succeeded', durationMs: 5, runner: 'claude', model: 'opus', summary: 'Built', attempt: 2 };
    expect(slice.parse({ ...base, steps: [ran] })).toEqual({ ...base, steps: [ran] });
    expect(slice.safeParse({ ...base, steps: [{ ...ran, attempt: -1 }] })).toMatchObject({ ok: false, issues: [{ path: '$.steps[0].attempt' }] });
  });

  test('M43: a slice step names its dispatch, the server status carries the governor when it has one, and efficiency_report reaches efficiency.report', () => {
    const slice = RPC_CATALOG['pipeline.slice'].output;
    const base = { sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'review', checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };
    const step = { name: 'review', type: 'review', status: 'running', durationMs: null };
    const withDispatch = { ...base, steps: [{ ...step, dispatchId: '22222222-3333-4444-8555-666666666666' }] };
    expect(slice.parse(withDispatch)).toEqual(withDispatch);
    expect(slice.parse({ ...base, steps: [step] })).toEqual({ ...base, steps: [step] }); // older engines leave it out
    expect(slice.safeParse({ ...base, steps: [{ ...step, dispatchId: 'd1' }] })).toMatchObject({ ok: false, issues: [{ path: '$.steps[0].dispatchId' }] });

    const status = RPC_CATALOG['global.server.status'].output;
    const plain = { version: '3.0.0', uptimeMs: 1, updateAvailable: null, diskFreeBytes: 1 };
    expect(status.parse(plain)).toEqual(plain); // a server with no governor degrades to no governor
    expect(status.safeParse({ ...plain, governor: { ...GOVERNOR, pressure: 'calm' } })).toMatchObject({ ok: false, issues: [{ path: '$.governor.pressure' }] });
    expect(status.safeParse({ ...plain, governor: { ...GOVERNOR, leases: [{ kind: 'build', active: 0, waiting: 0, cap: 1 }] } }))
      .toMatchObject({ ok: false, issues: [{ path: '$.governor.leases[0].kind' }] });
    expect(status.safeParse({ ...plain, governor: omit(GOVERNOR, 'projects') })).toMatchObject({ ok: false, issues: [{ path: '$.governor.projects' }] });
    expect(status.safeParse({ ...plain, sandbox: { mode: 'fallback', landlockAbi: null, unrestrictedExecute: false, reasons: [] } }))
      .toMatchObject({ ok: false, issues: [{ path: '$.sandbox' }] });

    const report = RPC_CATALOG['efficiency.report'];
    const answer = { since: 0, until: 1, rows: [], checkStats: [CHECK_STAT], ...OVERVIEW };
    expect(report.output.parse(answer)).toEqual(answer); // suggestions left out when not asked for
    expect(report.output.safeParse(omit(answer, 'checkStats'))).toMatchObject({ ok: false, issues: [{ path: '$.checkStats' }] });
    expect(report.output.safeParse({ ...answer, checkStats: [{ ...CHECK_STAT, phase: 'retest' }] })).toMatchObject({ ok: false, issues: [{ path: '$.checkStats[0].phase' }] });
    expect(report.output.safeParse({ ...answer, verdicts: [{ ...OVERVIEW.verdicts[0], verdict: 'meh' }] })).toMatchObject({ ok: false, issues: [{ path: '$.verdicts[0].verdict' }] });
    expect(report.input.safeParse({ releaseLimit: 51 })).toMatchObject({ ok: false, issues: [{ path: '$.releaseLimit' }] });
    expect(validateToolArgs('efficiency_report', { releaseLimit: 51 })).not.toBeNull();
    expect(report.output.safeParse({ ...answer, checkStats: [{ ...CHECK_STAT, cpuMs: -1 }] })).toMatchObject({ ok: false, issues: [{ path: '$.checkStats[0].cpuMs' }] });
    expect(report.output.safeParse({ ...answer, suggestions: [{ kind: 'vibes', workflowSlug: null, stepName: null, route: null, instead: null, detail: '' }] }))
      .toMatchObject({ ok: false, issues: [{ path: '$.suggestions[0].kind' }] });
    expect(report.input.parse({ workflowSlug: 'feature', stepName: 'build', includeSuggestions: true })).toEqual({ workflowSlug: 'feature', stepName: 'build', includeSuggestions: true });

    // The Lead tool reaches the report, and takes exactly the report's input fields.
    expect(TOOL_REGISTRY.efficiency_report?.rpc).toContain('efficiency.report');
    expect(validateToolArgs('efficiency_report', { since: 0, until: 1, includeSuggestions: false })).toBeNull();
    const fields = ['workflowSlug', 'workflowKind', 'stepName', 'sliceKind', 'since', 'until', 'includeSuggestions', 'releaseLimit'];
    const drill = ['releaseId', 'sliceId', 'runId', 'limit'];
    expect(Object.keys(TOOL_SCHEMAS.efficiency_report.inputSchema.properties ?? {}).sort()).toEqual([...fields, ...drill].sort());
    expect(report.input.parse(Object.fromEntries(fields.map((field) => [field, ({ workflowKind: 'delivery', sliceKind: 'feature', since: 0, until: 1, includeSuggestions: true, releaseLimit: 1 } as Record<string, unknown>)[field] ?? 'x'])))).toBeTruthy();

    // The drill-downs are the same tool's: each bounds `limit` to 1-100 and refuses the report's and the other drill-down's fields.
    expect(TOOL_REGISTRY.efficiency_report?.rpc).toEqual(expect.arrayContaining(['efficiency.releaseSlices', 'efficiency.sliceWaterfall']));
    for (const limit of [0, 101]) {
      expect(RPC_CATALOG['efficiency.releaseSlices'].input.safeParse({ releaseId: 'rel-1', limit })).toMatchObject({ ok: false, issues: [{ path: '$.limit' }] });
      expect(RPC_CATALOG['efficiency.sliceWaterfall'].input.safeParse({ sliceId: SLICE, limit })).toMatchObject({ ok: false, issues: [{ path: '$.limit' }] });
      expect(validateToolArgs('efficiency_report', { releaseId: 'rel-1', limit })).not.toBeNull();
    }
    expect(RPC_CATALOG['efficiency.releaseSlices'].input.safeParse({ releaseId: 'rel-1', since: 0 })).toMatchObject({ ok: false, issues: [{ path: '$.since' }] });
    expect(RPC_CATALOG['efficiency.sliceWaterfall'].input.safeParse({ sliceId: SLICE, runId: 'r1' })).toMatchObject({ ok: false, issues: [{ path: '$.runId' }] });
  });

  test('settings carry no model tier, effort or background knowledge upkeep', () => {
    const settings = RPC_CATALOG['global.settings.set'].input;
    expect(settings.parse({ changes: { theme: 'pitch' } })).toEqual({ changes: { theme: 'pitch' } });
    expect(settings.safeParse({ changes: { theme: 'dark' } })).toMatchObject({ ok: false, issues: [{ path: '$.changes.theme' }] });
    expect(settings.parse({ changes: { leadDefault: null, spillWatermarkPercent: 100 } })).toEqual({ changes: { leadDefault: null, spillWatermarkPercent: 100 } });
    for (const [field, value] of [['modelTiers', {}], ['checkSources', true], ['deepPerDay', 1], ['highlight', 'teal'], ['spillWatermarkPercent', 0]] as const) {
      expect(settings.safeParse({ changes: { [field]: value } }), field).toMatchObject({ ok: false, issues: [{ path: `$.changes.${field}` }] });
    }
  });

  test('the Architecture review model is saved, cleared or left alone, and retired Deep/Reader picks are refused', () => {
    const { input } = RPC_CATALOG['global.settings.set'];
    const slot = { runner: 'claude', model: 'haiku', effort: 'low' as const };
    for (const changes of [{ architectureModel: slot }, { architectureModel: null }, {}]) expect(input.parse({ changes })).toStrictEqual({ changes });
    expect(input.safeParse({ changes: { architectureModel: { runner: 'claude', model: '' } } })).toMatchObject({ ok: false, issues: [{ path: '$.changes.architectureModel.model' }] });
    expect(input.safeParse({ changes: { architectureDeepModel: slot } }).ok).toBe(false);
    expect(input.safeParse({ changes: { architectureReaderModel: slot } }).ok).toBe(false);
  });

  test('a preview reports its surface, capabilities, saved config and services, and starts, restarts, rebuilds, writes and pins as asked', () => {
    const feat = { branch: 'feat', path: '/w/p-feat' };
    const look = { branch: null, path: '/w/p-look' };
    const config = { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false } as const;
    const status = {
      state: 'running', surface: 'web', capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config, url: '/preview/p/', pinned: false,
      services: [{ name: 'web', state: 'running', port: 4173, pid: 9, exitCode: null, entry: true }],
      adapter: 'web-process', target: feat, targets: [{ branch: 'main', path: '/w/p' }, feat, look],
      startedAt: 5, lastExitCode: null, lastError: null, steps: [{ label: 'install', state: 'done', durationMs: 12 }], externalAvailable: false,
      browser: { state: 'unavailable', reason: 'No Chrome on this host' },
    };
    const output = RPC_CATALOG['preview.status'].output;
    expect(output.parse(status)).toEqual(status);
    expect(output.parse({ ...status, adapter: 'console', surface: 'console', config: null, target: null })).toMatchObject({ config: null, target: null });
    expect(output.safeParse({ ...status, browser: { state: 'minimised', reason: null } })).toMatchObject({ ok: false, issues: [{ path: '$.browser.state' }] });
    expect(output.safeParse({ ...status, adapter: 'android' })).toMatchObject({ ok: false, issues: [{ path: '$.adapter' }] });
    expect(output.safeParse({ ...status, recipe: 'npm run dev' })).toMatchObject({ ok: false, issues: [{ path: '$.recipe' }] });
    for (const { input } of [RPC_CATALOG['preview.status'], RPC_CATALOG['preview.logs']]) {
      expect(input.parse({})).toEqual({});
      expect(input.parse({ sessionId: SESSION })).toEqual({ sessionId: SESSION });
      expect(input.safeParse({ sessionId: 'bad' }).ok).toBe(false);
    }
    const control = RPC_CATALOG['preview.control'].input;
    for (const input of [
      { action: 'start' }, { action: 'stop' }, { action: 'refresh' }, { action: 'restartService', service: 'web' },
      { action: 'restart', target: null, args: ['-v'] }, { action: 'restart', target: look }, { action: 'rebuild', target: feat }, { action: 'pin', pinned: true },
      { action: 'stdin', data: 'yes\n' }, { action: 'clearLogs' },
      { action: 'openBrowser' }, { action: 'closeBrowser' },
    ] as const) {
      expect(control.parse(input)).toEqual(input);
      const workspace = { ...input, sessionId: SESSION };
      expect(control.parse(workspace)).toEqual(workspace);
    }
    expect(control.safeParse({ action: 'restart', target: { path: '/w/p' } })).toMatchObject({ ok: false, issues: [{ path: '$.target.branch' }] });
    expect(control.safeParse({ action: 'start', adapter: 'web-process' })).toMatchObject({ ok: false, issues: [{ path: '$.adapter' }] });
    expect(control.safeParse({ action: 'stdin', data: 'x'.repeat(4_097) })).toMatchObject({ ok: false, issues: [{ path: '$.data' }] });
  });

  test('preview.annotate takes web and console feedback for Lead or a workspace', () => {
    const annotate = RPC_CATALOG['preview.annotate'];
    const web = { kind: 'web', route: '/', viewport: { width: 1280, height: 800 }, pins: [{ n: 1, mode: 'box', category: 'bug', note: 'x', rect: { x: 1, y: 2, width: 3, height: 4 } }] } as const;
    const console = { kind: 'console', fromLine: 1, toLine: 2, lines: ['a', 'b'], tag: 'bug', note: '' } as const;
    for (const input of [web, console]) {
      expect(annotate.input.parse(input)).toEqual(input);
      const workspace = { ...input, sessionId: SESSION };
      expect(annotate.input.parse(workspace)).toEqual(workspace);
    }
    expect(annotate.input.safeParse({ ...web, viewport: { width: 16_385, height: 800 } })).toMatchObject({ ok: false, issues: [{ path: '$.viewport.width' }] });
    expect(annotate.input.parse({ ...web, viewport: { width: 1, height: 16_384 } })).toMatchObject({ viewport: { width: 1, height: 16_384 } });
    expect(annotate.input.safeParse({ ...console, tag: 'idea' })).toMatchObject({ ok: false, issues: [{ path: '$.tag' }] });
  });

  test('preview.configure takes one of the four kinds of config, each held to its own rules', () => {
    const configure = RPC_CATALOG['preview.configure'].input;
    const service = (name: string, extra: object = {}) => ({ name, command: 'npm start', ...extra });
    for (const config of [
      { kind: 'web-process', services: [service('web', { port: 3000, cwd: 'app', env: { A: '1' }, entry: true }), service('api', { port: 'auto' })], devBridge: true },
      { kind: 'web-compose', composeFile: 'compose.yaml', primaryService: 'web' },
      { kind: 'console', name: 'worker', command: 'node', args: ['job.js'], cwd: '.', env: {} },
      { kind: 'external', integrationKey: 'figma', connectionId: null, url: 'https://example.com/x', embedMode: 'handoff' },
    ] as const) expect(configure.parse({ config, startNew: true })).toEqual({ config, startNew: true });
    const bad = (config: object, path: string) => expect(configure.safeParse({ config, startNew: false }), path).toMatchObject({ ok: false, issues: [{ path }] });
    bad({ kind: 'web-process', services: [] }, '$.config.services');
    bad({ kind: 'web-process', services: Array.from({ length: 9 }, (_, index) => service(`s${index}`)) }, '$.config.services');
    bad({ kind: 'web-process', services: [service('web'), service('web')] }, '$.config.services');
    bad({ kind: 'web-process', services: [service('a', { entry: true }), service('b', { entry: true })] }, '$.config.services');
    bad({ kind: 'web-process', services: [service('a', { port: 80 }), service('b', { port: 80 })] }, '$.config.services');
    bad({ kind: 'web-process', services: [service('bad name')] }, '$.config.services[0].name');
    bad({ kind: 'web-process', services: [service('a', { port: 70_000 })] }, '$.config.services[0].port');
    bad({ kind: 'external', integrationKey: 'figma', url: 'ftp://example.com' }, '$.config.url');
    bad({ kind: 'android' }, '$.config.kind');
    expect(configure.safeParse({ startNew: false })).toMatchObject({ ok: false, issues: [{ path: '$.config' }] });
  });

  test('a chat keeps drafts, unread state, scoped history and moves with effort, and compacts, searches, retries and edits turns', () => {
    const summary = { sessionId: SESSION, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 1, unread: true };
    const chatItem = { chat: summary, options: {}, draftText: 'half typed', context: { used: 15, size: 200_000, quality: 'partial' } };
    expect(RPC_CATALOG['chat.item'].output.parse(chatItem)).toEqual(chatItem);
    expect(RPC_CATALOG['chat.item'].output.safeParse({ ...chatItem, context: { used: 1, size: 2, quality: 'guess' } })).toMatchObject({ ok: false, issues: [{ path: '$.context.quality' }] });
    expect(RPC_CATALOG['chat.sentHistory'].input.parse({ sessionId: SESSION, limit: 20 })).toEqual({ sessionId: SESSION, limit: 20 });

    const update = RPC_CATALOG['chat.update'].input;
    for (const input of [
      { set: 'move', sessionId: SESSION, runner: 'codex', model: 'gpt-5', effort: 'high', reason: 'rate_limit' },
      { set: 'draft', sessionId: SESSION, text: '' },
      { set: 'read', sessionId: SESSION, upToOrdinal: 8 },
    ] as const) expect(update.parse(input)).toEqual(input);
    expect(update.safeParse({ set: 'move', sessionId: SESSION, runner: 'codex', reason: 'compacted' })).toMatchObject({ ok: false, issues: [{ path: '$.reason' }] });

    expect(RPC_CATALOG['chat.compact'].output.parse({ mode: 'handoff', turnId: 4 })).toEqual({ mode: 'handoff', turnId: 4 });
    expect(RPC_CATALOG['chat.compact'].output.parse({ turnId: 4 })).toEqual({ turnId: 4 });
    const found = { matches: [{ itemId: 7, ordinal: 7, turnId: 1, kind: 'assistant_message', at: 2, snippet: '…Done…' }], total: 1 };
    expect(RPC_CATALOG['chat.search'].output.parse(found)).toEqual(found);
    expect(RPC_CATALOG['chat.search'].input.safeParse({ sessionId: SESSION, query: 'x', limit: 0 })).toMatchObject({ ok: false, issues: [{ path: '$.limit' }] });
    expect(RPC_CATALOG['chat.retry'].input.safeParse({ sessionId: SESSION })).toMatchObject({ ok: false, issues: [{ path: '$.turnId' }] });
    expect(RPC_CATALOG['chat.edit'].input.parse({ sessionId: SESSION, turnId: 3, text: 'fixed', attachments: [] })).toMatchObject({ text: 'fixed' });
  });

  test('a transcript pages before, after or around an ordinal, and a long tool output is read lazily by its item', () => {
    const transcript = RPC_CATALOG['chat.transcript'];
    for (const cursor of [{ before: 9 }, { after: 3 }, { around: 5 }]) expect(transcript.input.parse({ sessionId: SESSION, ...cursor })).toEqual({ sessionId: SESSION, ...cursor });
    expect(transcript.input.safeParse({ sessionId: SESSION, around: -1 })).toMatchObject({ ok: false, issues: [{ path: '$.around' }] });
    expect(transcript.output.safeParse({ items: [{ ...CHAT_ITEMS[2], outputBlobHash: '' }], more: false })).toMatchObject({ ok: false, issues: [{ path: '$.items[0].outputBlobHash' }] });

    const question = CHAT_ITEMS[4];
    const bound = { ...question, binding: { kind: 'release', id: 'ms-1' } };
    expect(transcript.output.parse({ items: [question, bound], more: false })).toMatchObject({ items: [question, bound] });
    expect(transcript.output.safeParse({ items: [{ ...bound, binding: { kind: 'project', id: 'ms-1' } }], more: false })).toMatchObject({ ok: false, issues: [{ path: '$.items[0].binding.kind' }] });

    const blob = RPC_CATALOG['chat.itemBlob'];
    expect(blob.input.parse({ sessionId: SESSION, itemId: 3 })).toEqual({ sessionId: SESSION, itemId: 3 });
    expect(blob.input.safeParse({ sessionId: SESSION })).toMatchObject({ ok: false, issues: [{ path: '$.itemId' }] });
    expect(blob.output.parse({ text: 'full output' })).toEqual({ text: 'full output' });
  });

  test('a transcript preserves older questions and structured approval details', () => {
    const detail: QuestionDetailBlock[] = [
      { kind: 'note', text: 'These commands run before checks.' },
      { kind: 'code', text: 'npm ci', location: 'Project root' },
      { kind: 'code', text: 'npm test' },
      { kind: 'list', items: [
        { label: 'Workspace setup', tag: 'updated', lines: ['Install dependencies', 'Run tests'] },
        { label: 'Machine setup' },
      ] },
    ];
    const question = CHAT_ITEMS[4];
    const approval = { ...question, ...item(6), questionKind: 'approval', detail };
    const page = { items: [question, approval], more: false };
    expect(RPC_CATALOG['chat.transcript'].output.parse(page)).toStrictEqual(page);
  });

  test('transcripts preserve plain user messages and ordered answers with optional files', () => {
    const { output } = RPC_CATALOG['chat.transcript'];
    const answers = [{ question: 'Go?', answer: 'Yes' }, { question: 'Which image?', answer: 'This one', files: ['uploads/a.png'] }];
    const page = { items: [CHAT_ITEMS[0], { ...CHAT_ITEMS[0], ...item(2), answers }], more: false };
    expect(output.parse(page)).toStrictEqual(page);
    const incomplete = { ...CHAT_ITEMS[0], answers: [{ question: 'Go?' }] };
    expect(output.safeParse({ items: [incomplete], more: false })).toMatchObject({ ok: false, issues: [{ path: '$.items[0].answers[0].answer' }] });
  });

  test('invalid question details identify the malformed field', () => {
    const { output } = RPC_CATALOG['chat.transcript'];
    for (const [block, field] of [
      [{ kind: 'note' }, 'text'],
      [{ kind: 'code', text: 'npm test', location: 42 }, 'location'],
      [{ kind: 'list', items: [{ label: 'Checks', lines: 'test' }] }, 'items[0].lines'],
      [{ kind: 'list', items: [{ label: 'Checks', tag: 'pending' }] }, 'items[0].tag'],
      [{ kind: 'unknown' }, 'kind'],
    ] as const) {
      const page = { items: [{ ...CHAT_ITEMS[4], detail: [block] }], more: false };
      expect(output.safeParse(page)).toMatchObject({ ok: false, issues: [{ path: `$.items[0].detail[0].${field}` }] });
    }
  });

  test('a toast names an Inbox alert, a browser says which chat it watches, and compact, retry and edit stay the owner\'s', () => {
    expect(RPC_CATALOG['global.settings.set'].input.parse({ changes: { notifyEvents: { highLoad: false } } })).toEqual({ changes: { notifyEvents: { highLoad: false } } });
    const grouped = { changes: { notifyEvents: { highQuestion: false, highReminder: true } } };
    expect(RPC_CATALOG['global.settings.set'].input.parse(grouped)).toEqual(grouped);
    const toast = { type: 'server.toast', id: 'highSignIn:1', event: 'highSignIn', tone: 'warning', title: 'High host load', body: 'CPU 95%', url: '/#/?settings=server.resources', at: 100 };
    expect(serverToClient.parse(toast)).toEqual(toast);
    expect(serverToClient.safeParse({ ...toast, tone: 'urgent' })).toMatchObject({ ok: false, issues: [{ path: '$.tone' }] });
    expect(clientWatching.parse({ type: 'client.watching', projectId: null, sessionId: null })).toEqual({ type: 'client.watching', projectId: null, sessionId: null });
    expect(clientWatching.safeParse({ type: 'client.watching', projectId: 'p1', sessionId: 'S-1' })).toMatchObject({ ok: false, issues: [{ path: '$.sessionId' }] });
    expect(clientPing.parse({ type: 'client.ping' })).toEqual({ type: 'client.ping' });
    expect(serverToClient.parse({ type: 'server.pong' })).toEqual({ type: 'server.pong' });
    expect(TOOL_REGISTRY.chat_history?.rpc).toContain('chat.search');
    expect(LEAD_PARITY_EXCEPTIONS.map((exception) => exception.rpc)).toEqual(expect.arrayContaining(['chat.compact', 'chat.retry', 'chat.edit']));
  });

  test('releases are listed and viewed live, deployment targets bind through integrations, engineering standards and project snapshots round-trip, and Lead reaches them', () => {
    const MILESTONE = '44444444-5555-4666-8777-888888888888';
    const release = {
      releaseId: 'rel-1', milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Screens', version: null, state: 'awaiting_gate', notes: '',
      notYet: false, notYetNote: null, steps: [{ name: 'publish', type: 'registry', status: 'waiting' }], commitId: null, releasedAt: null, updatedAt: 1,
    };
    const list = RPC_CATALOG['release.list'].output;
    expect(list.parse({ releases: [release] })).toEqual({ releases: [release] });
    expect(list.safeParse({ releases: [{ ...release, state: 'ready' }] })).toMatchObject({ ok: false, issues: [{ path: '$.releases[0].state' }] });
    const patch = { type: 'view.patch', subId: 's1', rev: 1, view: { name: 'releases', value: { releases: [release] } } };
    expect(viewPatch.parse(patch)).toEqual(patch);
    expect(viewSub.parse({ type: 'view.sub', subId: 's1', view: { name: 'releases', projectId: 'p1' } })).toMatchObject({ view: { name: 'releases' } });
    const projects = { projects: [{ projectId: 'p1', path: '/w/p1', engine: 'cold', summary: { title: 'P', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }] };
    expect(viewPatch.parse({ ...patch, view: { name: 'projects', value: projects } }).view.value).toEqual(projects);

    const bindings = RPC_CATALOG['integrations.bindings'].input;
    const relay = [{ mode: 'none' }, { mode: 'tag' }, { mode: 'command', command: 'npm publish' }].map((target) => ({ area: 'deployment', integrationKey: 'relay', ...target }));
    const withContext = { area: 'deployment', integrationKey: 'local-docker', registry: 'ghcr.io', image: 'relay', dockerfile: 'docker/Dockerfile', context: 'docker' };
    for (const binding of [...relay, withContext]) expect(bindings.parse({ op: 'save', binding })).toEqual({ op: 'save', binding });
    expect(bindings.safeParse({ op: 'save', binding: { ...withContext, context: '' } })).toMatchObject({ ok: false, issues: [{ path: '$.binding.context' }] });
    expect(validateToolArgs('integration', { action: 'bind', area: 'deployment', integrationKey: 'local-docker', registry: 'ghcr.io', image: 'relay', context: 'docker' })).toBeNull();
    expect(validateToolArgs('integration', { action: 'bind', area: 'deployment', integrationKey: 'local-docker', context: 7 })).not.toBeNull();
    expect(validateToolArgs('recipe', { action: 'release', how: 'tag' })).not.toBeNull();

    const decide = RPC_CATALOG['release.decide'].input;
    for (const decision of ['go', 'notYet', 'dismiss']) expect(decide.parse({ milestoneId: MILESTONE, decision }), decision).toEqual({ milestoneId: MILESTONE, decision });
    expect(decide.safeParse({ milestoneId: MILESTONE, decision: 'drop' })).toMatchObject({ ok: false, issues: [{ path: '$.decision' }] });
    // a release is named by its own id (a train has no milestone), and can be aborted or retried
    for (const decision of ['abort', 'retry']) expect(decide.parse({ releaseId: 'rel-1', decision }), decision).toEqual({ releaseId: 'rel-1', decision });
    const train = { releaseId: 'rel-2', milestoneId: null, milestoneTitle: 'Release', sliceCount: 2, notesSource: 'owner', notesModel: null, milestones: [{ milestoneId: MILESTONE, code: 'M6', title: 'Screens', sliceCount: 2, released: false }] };
    expect(list.parse({ releases: [{ ...release, ...train }] }).releases[0]).toMatchObject({ milestoneId: null, notesSource: 'owner' });
    expect(list.safeParse({ releases: [{ ...release, notesSource: 'llm' }] })).toMatchObject({ ok: false, issues: [{ path: '$.releases[0].notesSource' }] });
    expect(RPC_CATALOG['release.cut'].input.parse({ title: 'Train' })).toEqual({ title: 'Train' });
    expect(RPC_CATALOG['release.editNotes'].input.safeParse({ releaseId: 'rel-1' })).toMatchObject({ ok: false, issues: [{ path: '$.notes' }] });
    expect(RPC_CATALOG['release.landMilestone'].input.safeParse({ milestoneId: MILESTONE, mode: 'squash' })).toMatchObject({ ok: false, issues: [{ path: '$.mode' }] });
    const land = RPC_CATALOG['release.landMilestone'];
    expect(land.input.parse({ milestoneId: MILESTONE, async: true })).toEqual({ milestoneId: MILESTONE, async: true });
    const landed = { mode: 'direct', prUrl: null, prNumber: null };
    for (const output of [landed, { ...landed, started: true }, { ...landed, alreadyMerged: true }]) expect(land.output.parse(output)).toEqual(output);
    expect(validateToolArgs('release', { action: 'edit_notes', releaseId: 'rel-1', notes: 'Fixes' })).toBeNull();
    expect(validateToolArgs('release', { action: 'edit_notes', releaseId: 'rel-1' })).not.toBeNull();
    for (const publishPhase of ['build', 'git', 'push', null]) {
      expect(list.parse({ releases: [{ ...release, publishPhase }] }), String(publishPhase)).toEqual({ releases: [{ ...release, publishPhase }] });
    }
    expect(list.safeParse({ releases: [{ ...release, publishPhase: 'tag' }] })).toMatchObject({ ok: false, issues: [{ path: '$.releases[0].publishPhase' }] });

    const save = { op: 'saveStandards', expectedRev: 0, rows: [{ do: 'Reuse', dont: 'Duplicate' }] };
    for (const name of ['global.rules', 'roadmap.rules'] as const) {
      const { input, output } = RPC_CATALOG[name];
      expect(input.parse(save)).toEqual(save);
      for (const old of [{ op: 'get' }, { op: 'set', content: '' }, { ...save, content: 'Old' }, { ...save, tokens: 1 }]) {
        expect(input.safeParse(old).ok).toBe(false);
      }
      expect(output.safeParse({ content: 'Old' }).ok).toBe(false);
    }
    expect(validateToolArgs('project', { action: 'house_rules', scope: 'project' })).not.toBeNull();
    expect(validateToolArgs('project', { action: 'setup', setup: 'fix', setupItemId: 'rules', value: 'Old' })).not.toBeNull();
    expect(RPC_CATALOG['global.projects.backups'].input.parse({ op: 'create', projectId: 'p1' })).toEqual({ op: 'create', projectId: 'p1' });

    expect(TOOL_REGISTRY.roadmap?.rpc).toContain('release.list');
    expect(TOOL_REGISTRY.project?.rpc).toContain('roadmap.rules');
  });

  test('readPlan splits a plan into its outcome line, checks by id, tasks and every other section', () => {
    const plan = [
      '## Outcome', 'Share one parser. Then more detail', 'on a second line.', '',
      '## Acceptance', '- [x] It parses (proof: tests | id: parses)', '- [ ] It is shared (proof: review | id: shared)', '- not a check',
      '## Tasks', '- [ ] Write it', '- [X] Export it',
      '## Risks', 'None known.',
    ].join('\r\n');
    const read = readPlan(plan);
    expect(read.outcome).toBe('Share one parser. Then more detail\non a second line.');
    expect(read.outcomeLine).toBe('Share one parser.');
    expect([...read.checks]).toEqual([['parses', 'It parses'], ['shared', 'It is shared']]);
    expect(read.tasks).toEqual(['Write it', 'Export it']);
    expect(read.extraSections).toEqual([{ heading: 'Risks', body: 'None known.' }]);
    expect(readPlan('Just prose before any heading.\n## Tasks\n- [ ] One').outcome).toBe('Just prose before any heading.');
    const titled = readPlan('# T2/01 · Throwaway slice\n\nDocs-only placeholder.');
    expect([titled.outcome, titled.outcomeLine]).toEqual(['Docs-only placeholder.', 'Docs-only placeholder.']);
    expect(readPlan(`## Outcome\n${'x'.repeat(200)}`).outcomeLine).toBe(`${'x'.repeat(139)}…`);
  });

  test('a trigger save names exactly one way to fire, and the triggers view is a project view of the list', () => {
    const save = RPC_CATALOG['triggers.save'].input;
    const base = { triggerId: TRIGGER, workflowSlug: 'research', objective: 'Why?' };
    expect(save.parse({ on: 'cron', cron: '0 6 * * *', ...base })).toEqual({ on: 'cron', cron: '0 6 * * *', ...base });
    expect(save.safeParse({ on: 'cron', cron: '0 6 * * *', eventKind: 'baseline_failed', ...base })).toMatchObject({ ok: false, issues: [{ path: '$.eventKind' }] });
    expect(save.safeParse({ on: 'event', eventKind: 'baseline_failed', cron: '0 6 * * *', ...base })).toMatchObject({ ok: false, issues: [{ path: '$.cron' }] });
    expect(save.safeParse({ ...base, cron: '0 6 * * *' })).toMatchObject({ ok: false, issues: [{ path: '$.on' }] });
    expect(TRIGGER_EVENT_KINDS).toEqual(['baseline_failed', 'preview_unhealthy', 'release_shipped']);

    const patch = { type: 'view.patch', subId: 's1', rev: 1, view: { name: 'triggers', value: { triggers: [TRIGGER_ROW], unreadCount: 1, architectureSchedule: null, reminders: [] } } };
    expect(viewPatch.parse(patch)).toEqual(patch);
    expect(viewSub.parse({ type: 'view.sub', subId: 's1', view: { name: 'triggers', projectId: 'p1' } })).toMatchObject({ view: { name: 'triggers' } });
    expect(viewSub.safeParse({ type: 'view.sub', subId: 's1', view: { name: 'triggers' } })).toMatchObject({ ok: false, issues: [{ path: '$.view.projectId' }] });
  });

  test('global.host.access takes each op and answers the access with a token only beside reveal and rotate', () => {
    const { input, output } = RPC_CATALOG['global.host.access'];
    for (const value of [{ op: 'get' }, { op: 'set', port: 4170, previewDomain: null, publicUrl: 'https://relay.example.com' }, { op: 'revealToken' }, { op: 'rotateToken' }, { op: 'testCloudflareCerts', teamDomain: 'team.cloudflareaccess.com' }, { op: 'testPreviewRoute', domain: 'example.com' }, { op: 'connectedWebhooks' }, { op: 'connectedWebhooks', query: 'cli', offset: 100, limit: 50 }, { op: 'recheckWebhooks' }]) {
      expect(input.safeParse(value), value.op).toMatchObject({ ok: true });
    }
    expect(input.safeParse({ op: 'connectedWebhooks', limit: 51 })).toMatchObject({ ok: false });
    expect(input.safeParse({ op: 'set', port: 70_000 })).toMatchObject({ ok: false });
    expect(input.safeParse({ op: 'set', publicUrl: 'https://relay.example.com/app' })).toMatchObject({ ok: false });
    const access = { listenMode: 'local', bindHost: '127.0.0.1', port: 4170, authMode: 'local', tokenHint: null, activeSessionCount: 0, cloudflare: null, previewDomain: null, publicUrl: null, webhooks: { url: null, bypassPath: '/api/webhooks/github', state: 'no_public_url', totalCount: 0, verifiedCount: 0, attentionCount: 0, attention: [] }, envManaged: { any: false, port: false, host: false, cloudflare: false, previewDomain: false, vars: [] } };
    expect(output.safeParse({ access, token: 'rly_x' })).toMatchObject({ ok: true });
    expect(output.safeParse({ access, previewRouteTest: { ok: false, url: 'https://preview-relay-check.example.com/__relay_preview_ping', status: 302, error: 'redirected' } })).toMatchObject({ ok: true });
    expect(input.safeParse({ op: 'testPreviewRoute' })).toMatchObject({ ok: false });
  });

  test('global.workers takes each op and answers no credential', () => {
    const { input, output } = RPC_CATALOG['global.workers'];
    const workerId = RUN;
    for (const value of [{ op: 'list' }, { op: 'pair' }, { op: 'pair', name: 'box', serverUrl: 'https://relay.example.com' }, { op: 'revoke', workerId }, { op: 'setPaused', workerId, paused: true }, { op: 'setLabels', workerId, labels: ['gpu', 'xcode-16'] }, { op: 'setLabels', labels: [] }, { op: 'setIgnoredTools', workerId, tools: ['claude', 'agy'] }, { op: 'setIgnoredTools', tools: [] }, { op: 'installTool', workerId, tool: 'agy' }, { op: 'provision', workerId }, { op: 'provision', workerId, tools: ['git', 'browser'] }, { op: 'update', workerId }]) {
      expect(input.safeParse(value), value.op).toMatchObject({ ok: true });
    }
    for (const value of [{ op: 'revoke', workerId: 'box' }, { op: 'setProjectRouting', projectId: 'p1', mode: 'remote_only', needs: [] }, { op: 'authorize', workerId, projectId: 'p1', allowed: false }, { op: 'pair', name: 'x'.repeat(65) }, { op: 'setPaused', workerId }, { op: 'setLabels', labels: ['Has Space'] }, { op: 'setLabels', labels: ['gpu', 'gpu'] }, { op: 'setIgnoredTools', tools: ['copilot'] }, { op: 'setIgnoredTools', tools: ['claude', 'claude'] }, { op: 'installTool', workerId, tool: 'left-pad' }, { op: 'provision', workerId, tools: ['node'] }, { op: 'update' }]) {
      expect(input.safeParse(value), JSON.stringify(value)).toMatchObject({ ok: false });
    }
    const worker = { id: workerId, name: 'box', status: 'offline', paused: false, labels: [], capabilities: null, createdAt: 1, lastSeenAt: null, telemetry: null, running: 0, slots: 0, signIns: [] };
    expect(output.safeParse({ serverVersion: '3.92.0', workers: [worker], requests: [], setups: [], pairing: { code: 'abc', expiresAt: 2, command: 'relay worker pair <server-url>' } })).toMatchObject({ ok: true });
    expect(output.safeParse({ serverVersion: '3.92.0', workers: [worker], requests: [], setups: [], installResult: { workerId, tool: 'claude', ok: false, error: 'npm failed' }, provisionResult: { workerId, ok: true, results: [{ tool: 'git', status: 'already_ready', error: null }] }, updateResult: { workerId, ok: true, error: null } })).toMatchObject({ ok: true });
    const fleet = {
      address: '10.0.0.5', baseSlots: 4, throttleReason: 'cpu', ignoredTools: ['codex'], reliability: { overruledSlices: 2, lastSeenAt: null },
      liveJobs: [{ projectId: 'p1', projectName: 'App', title: 'Fix login', step: 'build', startedAt: 5 }],
      cachedEnvs: [{ projectName: 'App', key: 'node-22', sizeBytes: 10, updatedAt: 6 }],
    };
    expect(output.safeParse({ serverVersion: '3.92.0', workers: [{ ...worker, ...fleet }], requests: [], setups: [] })).toMatchObject({ ok: true });
    expect(output.safeParse({ serverVersion: '3.92.0', workers: [{ ...worker, throttleReason: 'heat' }], requests: [], setups: [] })).toMatchObject({ ok: false });
    const telemetry = { cpuPercent: 3, memUsedMb: 100, memTotalMb: 200, load1m: 0.1 };
    for (const extra of [{ telemetry }, { telemetry: null }]) expect(output.safeParse({ serverVersion: '3.92.0', workers: [{ ...worker, ...extra }], requests: [], setups: [] })).toMatchObject({ ok: true });
    const localHost = { name: 'This computer', version: '3.92.0', running: 0, slots: 1, telemetry: null, capabilities: null, provisioning: false, labels: ['gpu'], ...fleet };
    const host = { uptimeMs: 5, activeEngines: 1, totalEngines: 3, disk: { freeBytes: 1, totalBytes: 2 } };
    expect(output.safeParse({ serverVersion: '3.92.0', sshPublicKey: 'ssh-ed25519 AAAA', workers: [], requests: [], setups: [], localHost: { ...localHost, ...host } })).toMatchObject({ ok: true });
    expect(output.safeParse({ serverVersion: '3.92.0', sshPublicKey: null, workers: [], requests: [], setups: [], localHost })).toMatchObject({ ok: true });
    expect(output.safeParse({ workers: [{ ...worker, credential: 'secret' }], requests: [], setups: [] })).toMatchObject({ ok: false });
  });

  test('global.host.environment takes a probe or the wizard dismissal and answers every tool, the service and onboarding', () => {
    const { input, output } = RPC_CATALOG['global.host.environment'];
    for (const value of [{ op: 'probe' }, { op: 'probe', refresh: true, autoAdd: true }, { op: 'dismissOnboarding' }, { op: 'installCli', clis: ['claude', 'codex', 'copilot', 'agy'] }]) expect(input.safeParse(value), value.op).toMatchObject({ ok: true });
    expect(input.safeParse({ op: 'forget' })).toMatchObject({ ok: false });
    for (const clis of [[], ['gemini']]) expect(input.safeParse({ op: 'installCli', clis }), JSON.stringify(clis)).toMatchObject({ ok: false });
    const tool = { installed: true, state: 'ready', version: '1.0', detail: null };
    const capabilities = { claude: tool, codex: tool, agy: { ...tool, autoAdded: true }, git: tool, gh: tool, docker: { ...tool, daemonRunning: true, composeAvailable: true, viaSidecar: false } };
    const answer = { probedAt: 1, capabilities, installMode: 'native-systemd', service: { mode: 'native-systemd', installed: true, enabled: true, running: true, unitName: 'relay.service' }, onboarding: { required: false, dismissedAt: 2, initialPath: null } };
    expect(output.safeParse(answer)).toMatchObject({ ok: true });
    expect(output.safeParse({ ...answer, installMode: 'snap' })).toMatchObject({ ok: false });
    expect(output.safeParse({ ...answer, installResults: [{ cli: 'codex', ok: false, error: 'EACCES' }] })).toMatchObject({ ok: true });
  });

  test('global.subscriptions.change takes a mcp or cli tool bridge on add and edit', () => {
    const { input } = RPC_CATALOG['global.subscriptions.change'];
    for (const toolBridge of TOOL_BRIDGES) {
      expect(input.parse({ op: 'add', label: 'Claude', providerKey: 'claude', toolBridge })).toMatchObject({ toolBridge });
      expect(input.parse({ op: 'edit', id: 'claude', toolBridge })).toMatchObject({ toolBridge });
    }
    expect(input.parse({ op: 'add', label: 'Claude', providerKey: 'claude' })).not.toHaveProperty('toolBridge');
    expect(input.safeParse({ op: 'edit', id: 'claude', toolBridge: 'http' })).toMatchObject({ ok: false, issues: [{ path: '$.toolBridge' }] });
  });

  test('global.subscriptions.signIn validates all 6 ops while keeping RPC_CATALOG at 120, plus PROVIDER_AUTH_SPECS and isAllowedAuthUrl', () => {
    expect(Object.keys(RPC_CATALOG)).toHaveLength(120);
    const { input, output } = RPC_CATALOG['global.subscriptions.signIn'];
    const ops = [
      { op: 'start', id: 'claude', methodId: 'claudeai' },
      { op: 'submit', id: 'claude', code: 'one-time-code' },
      { op: 'cancel', id: 'claude' },
      { op: 'setSecret', id: 'claude', envKey: 'ANTHROPIC_API_KEY', value: 'sk-ant-1234567890' },
      { op: 'clearSecret', id: 'claude', envKey: 'ANTHROPIC_API_KEY' },
      { op: 'logout', id: 'claude' },
    ] as const;
    for (const op of ops) expect(input.parse(op), op.op).toEqual(op);
    expect(input.safeParse({ id: 'claude' })).toMatchObject({ ok: false, issues: [{ path: '$.op' }] });
    expect(input.safeParse({ op: 'submit', id: 'claude', code: '' })).toMatchObject({ ok: false, issues: [{ path: '$.code' }] });

    const interactions: readonly SubscriptionAuthInteraction[] = [
      { kind: 'browser_code', url: 'https://claude.ai/oauth', prompt: 'Open link', inputLabel: 'Code', secretInput: true },
      { kind: 'device_code', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', prompt: 'Enter code', expiresAt: 500 },
      { kind: 'command', command: 'claude auth login', prompt: 'Run command' },
    ];
    for (const interaction of interactions) {
      const flow: SubscriptionAuthFlow = { phase: SUBSCRIPTION_AUTH_PHASES[1] satisfies SubscriptionAuthPhase, methodId: 'claudeai', interaction, message: 'Waiting', startedAt: 1, expiresAt: 100 };
      expect(output.parse({ status: 'waiting', flow, command: null, message: 'Waiting' })).toEqual({ status: 'waiting', flow, command: null, message: 'Waiting' });
    }
    expect(output.parse({ status: 'signed_out', flow: null, command: null, message: 'Signed out' })).toEqual({ status: 'signed_out', flow: null, command: null, message: 'Signed out' });

    expect(Object.keys(PROVIDER_AUTH_SPECS).sort()).toEqual(['acp', 'agy', 'claude', 'codex', 'copilot']);
    expect(providerAuthSpec('copilot').secretKeys.map((k) => k.envKey)).toEqual(['COPILOT_GITHUB_TOKEN', 'GH_TOKEN']);
    expect(providerAuthSpec('claude').methods.map((m) => m.id)).toEqual(['claudeai', 'console', 'sso']);
    expect(providerAuthSpec('claude').secretKeys.map((k) => k.envKey)).toEqual(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']);
    expect(providerAuthSpec('custom-acp')).toEqual(PROVIDER_AUTH_SPECS['acp']);
    expect(providerAuthSpec('custom-acp').allowCustomSecretKeys).toBe(true);

    for (const [provider, url] of [
      ['claude', 'https://claude.ai/oauth/authorize'],
      ['claude', 'https://console.anthropic.com/login'],
      ['claude', 'https://AUTH.CLAUDE.COM/sso'],
      ['agy', 'https://accounts.google.com/o/oauth2/v2/auth'],
      ['codex', 'https://auth.openai.com/codex/device'],
      ['copilot', 'https://github.com/login/device'],
    ] as const) expect(isAllowedAuthUrl(provider, url), `${provider} ${url}`).toBe(true);

    for (const [provider, url] of [
      ['claude', 'http://claude.ai/oauth'],
      ['claude', 'https://user:pass@claude.ai/oauth'],
      ['claude', 'https://claude.ai:8443/oauth'],
      ['claude', 'https://evil-claude.ai/oauth'],
      ['claude', 'https://claude.ai.evil.com/oauth'],
      ['agy', 'https://claude.ai/oauth'],
      ['codex', 'https://accounts.google.com/o/oauth2/v2/auth'],
      ['copilot', 'https://github.com.evil.com/login/device'],
      ['acp', 'https://claude.ai/oauth'],
      ['claude', 'not-a-url'],
    ] as const) expect(isAllowedAuthUrl(provider, url), `${provider} ${url}`).toBe(false);
  });

  test('browse rejects the retired trial op and inspections omit detected checks and instruction files', () => {
    const { input, output } = RPC_CATALOG['global.projects.browse'];
    expect(input.safeParse({ op: 'trial', path: '/r', checks: [{ cwd: '.', command: 'npm test' }] }).ok).toBe(false);
    expect(input.safeParse({ op: 'inspect', path: '/r' }).ok).toBe(true);
    const inspection = { path: '/r', name: 'r', branch: 'main', branches: ['main'], envFiles: ['.env'], legacyRelay: null } satisfies NonNullable<RpcOutput<'global.projects.browse'>['inspection']>;
    const listing = { path: '/r', entries: [], inspection };
    expect(output.safeParse(listing).ok).toBe(true);
    expect(output.safeParse({ ...listing, inspection: { ...inspection, aiDocFiles: ['AGENTS.md'] } }).ok).toBe(false);
  });

  test('M106: pipeline.tests sets an ordered list of checks or the legacy command, and answers both views with the detected checks', () => {
    const { input, output } = RPC_CATALOG['pipeline.tests'];
    expect(input.safeParse({ op: 'set', checks: [{ cwd: 'game', command: 'npm run lint' }, { command: 'npm test' }, { cwd: null, command: 'make' }] }).ok).toBe(true);
    expect(input.safeParse({ op: 'set', checks: [] }).ok).toBe(true);
    expect(input.safeParse({ op: 'set', command: 'npm test' }).ok).toBe(true);
    expect(input.safeParse({ op: 'set', command: null }).ok).toBe(true);
    expect(input.safeParse({ op: 'set', checks: [{ cwd: 'game', command: '' }] }).ok).toBe(false);
    expect(input.safeParse({ op: 'get' }).ok && input.safeParse({ op: 'run' }).ok).toBe(true);
    const answer = { checks: [{ cwd: 'game', command: 'npm run lint' }], command: null, standing: 'unknown', parallel: { enabled: true, collisions: 0 } };
    expect(output.safeParse(answer).ok).toBe(true);
    expect(output.safeParse({ ...answer, checks: [], command: 'npm test' }).ok).toBe(true);
  });

  test('pipeline.tests takes and answers an optional name per check', () => {
    const { input, output } = RPC_CATALOG['pipeline.tests'];
    const checks = [{ command: 'a', name: 'unit' }, { command: 'b', name: null }, { command: 'c' }];
    expect(input.parse({ op: 'set', checks })).toEqual({ op: 'set', checks });
    const kept = [{ cwd: '.', command: 'a', name: 'unit' }, { cwd: '.', command: 'c' }];
    expect(output.parse({ checks: kept, parallel: { enabled: false, collisions: 0 }, command: null, standing: 'unknown' }).checks).toStrictEqual(kept);
  });
});

describe('inbox', () => {
  const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a';

  const listed = { kind: 'question', entityId: 'q', occurrence: '1', title: 'Which colour?', subtitle: 'Lead', occurredAt: 1, readAt: null };
  const item = {
    ...listed, priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion',
    actions: [{ verb: 'answer', label: 'Answer', cardId: 4, choices: ['Teal', 'Purple'] }, { verb: 'open', label: 'Close' }],
  };
  const head = (items: readonly object[]) => ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'inbox', value: { items, counts: { high: 1, normal: 0, low: 0 }, more: [], snoozed: [] } } });
  const accepts = (value: object): boolean => viewPatch.safeParse(head([value])).ok;

  test('held builds can ask Lead or open the relevant settings section', () => {
    const held = { ...item, kind: 'slice', alertKey: 'highHeldBuild' };
    for (const action of [
      { verb: 'ask_lead', label: 'Ask Lead' },
      { verb: 'open_settings', label: 'Open Subscriptions', section: 'subscriptions' },
      { verb: 'open_settings', label: 'Edit workflow', section: 'workflows' },
    ]) {
      const patch = head([{ ...held, actions: [action] }]);
      expect(viewPatch.parse(patch)).toEqual(patch);
    }
    expect(accepts({ ...held, actions: [{ verb: 'open_settings', label: 'Open', section: 'unknown' }] })).toBe(false);
  });

  test('an item declares its priority, badge, what it allows and one or two buttons, all together, with at most one thing to view', () => {
    expect(viewPatch.parse(head([item]))).toEqual(head([item]));
    for (const [kind, alertKey, canDismiss, canSnooze] of [
      ['slice', 'highHeldBuild', false, true],
      ['playbook', 'highApproval', false, true],
      ['playbook', 'highFailedRun', true, true],
      ['chat', 'highReminder', true, true],
      ['baseline', 'highBaselineFailed', false, true],
      ['worker_join', 'highApproval', false, true],
      ['github_ci', 'highGithubCi', true, false],
      ['github_review', 'highGithubReview', true, false],
      ['github_conflict', 'highGithubConflict', true, false],
    ] as const) {
      const valid = { ...item, kind, alertKey, canDismiss, canSnooze };
      expect(accepts(valid), kind).toBe(true);
      expect(accepts({ ...valid, canDismiss: !canDismiss }), kind).toBe(false);
      expect(accepts({ ...valid, canSnooze: !canSnooze }), kind).toBe(false);
      expect(accepts({ ...valid, kind: 'question' }), alertKey).toBe(false);
    }
    for (const attachment of [
      { kind: 'code', label: 'View code', sliceId: '0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b' },
      { kind: 'design', label: 'View design', path: 'designs/inbox.html' },
    ]) expect(accepts({ ...item, attachment }), attachment.kind).toBe(true);
    const unbadged = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'badge'));
    for (const [why, refused] of Object.entries({
      'no badge': unbadged,
      'no capabilities': listed,
      'no button': { ...item, actions: [] },
      'three buttons': { ...item, actions: [...item.actions, item.actions[1]] },
      'an unknown priority': { ...item, priority: 'urgent' },
      'an unknown kind': { ...item, kind: 'constructor' },
      'a slice asking for approval': { ...item, kind: 'slice', alertKey: 'highApproval' },
      'a playbook using a chat reminder': { ...item, kind: 'playbook', alertKey: 'highReminder', canDismiss: true },
      'a path outside the records': { ...item, attachment: { kind: 'report', label: 'View report', path: '../secrets' } },
    })) expect(accepts(refused), why).toBe(false);
  });

  test('a head carries every High item up to its cap and fifty others beside them', () => {
    const headOf = (high: number, other: number) => ({
      items: [...Array<object>(high).fill(item), ...Array<object>(other).fill({ ...item, kind: 'playbook', priority: 'normal', alertKey: 'highFailedRun', canDismiss: true })]
        .map((each) => ({ ...each, snoozedUntil: null })),
      counts: { high },
    });
    const parses = (value: object): boolean => engineToServer.safeParse({ type: 'sync.inbox', head: value }).ok;
    expect(parses(headOf(INBOX_HEAD_HIGH_CAP, INBOX_HEAD_CAP))).toBe(true);
    expect(parses(headOf(INBOX_HEAD_HIGH_CAP + 1, 0))).toBe(false);
    expect(parses(headOf(0, INBOX_HEAD_CAP + 1))).toBe(false);
  });

  test('Home lists host and preview items and triages them by the version it listed; a run is followed by id', () => {
    const hostItem = { projectId: 'p1', item: { ...item, kind: 'preview_down', badge: 'Preview down', alertKey: 'highPreviewDown', actions: [{ verb: 'restart_preview', label: 'Restart preview' }] } };
    const host = { items: [hostItem], snoozed: [{ ...hostItem, until: 9 }] };
    const patch = { type: 'view.patch', subId: 's', rev: 1, view: { name: 'globalInbox', value: { host, projects: [] } } };
    expect(viewPatch.parse(patch)).toEqual(patch);

    const triage = RPC_CATALOG['global.inbox.triage'].input;
    const ref = { kind: 'sign_in', entityId: 'claude', occurrence: '3' };
    const github = { kind: 'github_ci', entityId: 'pr-7', occurrence: 'abc' };
    for (const input of [{ op: 'snooze', ...ref, until: 9 }, { op: 'unsnooze', ...ref }, { op: 'dismiss', ...github }, { op: 'undismiss', ...github }]) {
      expect(triage.parse(input)).toEqual(input);
    }
    // only a GitHub alert may be put away, and it is never snoozed
    expect(triage.safeParse({ op: 'dismiss', ...ref }).ok).toBe(false);
    for (const kind of [...GITHUB_ALERT_KINDS, 'unknown']) {
      expect([triage.safeParse({ op: 'snooze', ...github, kind, until: 9 }).ok, triage.safeParse({ op: 'unsnooze', ...github, kind }).ok]).toEqual([false, false]);
    }
    // every other host item stops work, so none can be put away
    expect(triage.safeParse({ op: 'archive', ...ref }).ok).toBe(false);
    expect(RPC_CATALOG['chat.inbox'].input.safeParse({ op: 'markRead', ...ref, upToOrdinal: 12 }).ok).toBe(true);

    const followed = { type: 'view.sub', subId: 's', view: { name: 'workRail', projectId: 'p1', runId: RUN } };
    expect(viewSub.parse(followed)).toEqual(followed);
  });
});

describe('chat-handoff', () => {
  const ITEM = { id: 1, ordinal: 1, turnId: 2, at: 3, streaming: false, kind: 'model_switch', fromRunner: 'claude', fromModel: 'a', toRunner: 'codex', toModel: 'b', reason: 'you_chose', status: 'switched' };
  const HANDOFF = { beforeTokens: 900, carriedTokens: null, droppedTurns: 2, droppedToolCalls: 5, attachedDocs: ['Global rules', 'docs/a.md'], strategy: 'fresh_handoff' };
  const transcript = (item: object) => RPC_CATALOG['chat.transcript'].output.parse({ items: [item], more: false });

  test('a model switch parses with or without a handoff, so a row from before handoffs still reads', () => {
    expect(transcript(ITEM).items?.[0]).not.toHaveProperty('handoff');
    expect(transcript({ ...ITEM, handoff: { ...HANDOFF, handoffBlobHash: 'a'.repeat(64), carriedSummary: 'preview' } }).items?.[0]).toMatchObject({ handoff: { strategy: 'fresh_handoff', droppedTurns: 2 } });
    expect(() => transcript({ ...ITEM, handoff: { ...HANDOFF, strategy: 'other' } })).toThrow();
  });

  test('chat.item threadUsage is optional and holds per-model totals', () => {
    const base = { chat: { sessionId: '11111111-2222-4333-8444-555555555555', title: '', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 1 }, options: {} };
    const model = { runner: 'claude', model: null, turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5, partialTurns: 0 };
    const usage = { asOfTurnId: 4, totalTurns: 1, totalInputTokens: 1, totalOutputTokens: 1, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCostUsd: 0.5, hasPartialTelemetry: false, byModel: [model] };
    expect(RPC_CATALOG['chat.item'].output.parse(base)).not.toHaveProperty('threadUsage');
    expect(RPC_CATALOG['chat.item'].output.parse({ ...base, threadUsage: usage }).threadUsage?.byModel).toHaveLength(1);
  });
});

describe('chat-handover', () => {
  const SESSION = '11111111-2222-4333-8444-555555555555';
  const NEXT = '22222222-3333-4444-8555-666666666666';
  const REQUEST = '33333333-4444-4555-8666-777777777777';

  const update = (input: object) => RPC_CATALOG['chat.update'].input.parse(input);
  const START = { set: 'handoverStart', sessionId: SESSION, requestId: REQUEST, previousRequestId: null, draftRevision: 0 };

  test('chat.update takes the handover actions and a draft revision, with bounded inputs', () => {
    for (const input of [
      START,
      { ...START, previousRequestId: REQUEST },
      { set: 'handoverCancel', sessionId: SESSION, requestId: REQUEST },
      { set: 'handoverSuggestion', sessionId: SESSION, choice: 'not_now' },
      { set: 'draft', sessionId: SESSION, text: 'hi' },
      { set: 'draft', sessionId: SESSION, text: 'hi', expectedRevision: 4 },
    ]) expect(update(input)).toEqual(input);

    for (const input of [
      { ...START, requestId: 'not-a-uuid' },
      { ...START, previousRequestId: undefined },
      { ...START, draftRevision: -1 },
      { ...START, draftRevision: 1.5 },
      { ...START, draftRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...START, successorId: NEXT },
      { set: 'handoverSuggestion', sessionId: SESSION, choice: 'dismiss' },
      { set: 'draft', sessionId: SESSION, text: 'hi', expectedRevision: -1 },
    ]) expect(() => update(input)).toThrow();

    const output = RPC_CATALOG['chat.update'].output;
    expect(output.parse({ ok: true })).toEqual({ ok: true });
    expect(output.parse({ ok: true, draftRevision: 5 })).toEqual({ ok: true, draftRevision: 5 });
  });

  const CHAT = { sessionId: SESSION, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 1 };
  const HEALTH = {
    compactions: 14, manualCompactions: 4, autoCompactions: 10, turns: 210, createdAt: 1, freshAfter: 0,
    eligible: true, quietProject: false, suggest: false, blockedBy: 'needs_owner',
  };
  const HANDOVER = {
    phase: 'committed', requestId: REQUEST, reason: null, successorId: NEXT, sourceMode: 'transcript',
    incoming: { from: NEXT, itemId: 7, capturedAt: 2, sourceMode: 'fork' }, health: HEALTH,
  };

  test('chat summaries carry handover metadata through the list, the view and one chat, and older chats still parse', () => {
    const list = { chats: [CHAT, { ...CHAT, handover: HANDOVER }], folders: [], more: false };
    expect(RPC_CATALOG['chat.list'].output.parse(list)).toEqual(list);
    const patch = { type: 'view.patch', subId: 's1', rev: 1, view: { name: 'chats', value: list } };
    expect(viewPatch.parse(patch)).toEqual(patch);
    const one = { chat: { ...CHAT, handover: HANDOVER }, options: {}, draftRevision: 3 };
    expect(RPC_CATALOG['chat.item'].output.parse(one)).toEqual(one);

    for (const handover of [
      { ...HANDOVER, phase: 'done' },
      { ...HANDOVER, reason: 'provider exploded' },
      { ...HANDOVER, health: { ...HEALTH, blockedBy: 'other' } },
      { ...HANDOVER, incoming: { ...HANDOVER.incoming, sourceMode: null } },
    ]) expect(() => RPC_CATALOG['chat.item'].output.parse({ ...one, chat: { ...CHAT, handover } })).toThrow();
  });

  const ITEM = { id: 1, ordinal: 1, turnId: null, at: 2, streaming: false, kind: 'lead_handover', from: SESSION, capturedAt: 2, sourceMode: 'fork' };
  const transcript = (item: object) => RPC_CATALOG['chat.transcript'].output.parse({ items: [item], more: false });

  test('a handover item holds its brief inline or names its blob, and says how it was made', () => {
    for (const item of [{ ...ITEM, text: '{}' }, { ...ITEM, sourceMode: 'transcript', textBlobHash: 'a'.repeat(64) }]) {
      expect(transcript(item).items?.[0]).toEqual(item);
    }
    for (const item of [{ ...ITEM, sourceMode: 'guess' }, { ...ITEM, sourceMode: undefined }, { ...ITEM, from: 'x' }, { ...ITEM, summary: 'x' }, { ...ITEM, kind: 'handover' }]) {
      expect(() => transcript(item)).toThrow();
    }
  });
});

describe('pipeline-handoff', () => {
  const DISPATCH = '00000000-0000-4000-8000-0000000000d1';
  const RUN = { runId: '00000000-0000-4000-8000-0000000000a1', sliceId: null, sessionId: null, step: 'build', status: 'running', startedAt: 1, endedAt: null };
  const STEP = { name: 'build', type: 'agent', status: 'running', dispatchId: DISPATCH };
  const runs = (step: object) => RPC_CATALOG['pipeline.runs'].output.parse({ runs: [{ ...RUN, steps: [step] }], more: false }).runs[0]?.steps?.[0];

  test('a run step parses with or without telemetry and handoff, so a step from before them still reads', () => {
    expect(runs(STEP)).not.toHaveProperty('handoff');
    const handoff = { kind: 'build_to_review', tokens: 40, preview: 'Review it', fromStep: 'build' };
    expect(runs({ ...STEP, inputTokens: 5, costUsd: 0.1, partialTelemetry: true, handoff })).toMatchObject({ costUsd: 0.1, handoff });
    expect(() => runs({ ...STEP, handoff: { ...handoff, kind: 'other' } })).toThrow();
  });

  test('pipeline.dispatchHandoff answers a step\'s text, with no kind for one from before handoffs', () => {
    const { input, output } = RPC_CATALOG['pipeline.dispatchHandoff'];
    expect(input.parse({ dispatchId: DISPATCH })).toEqual({ dispatchId: DISPATCH });
    expect(output.parse({ dispatchId: DISPATCH, kind: null, tokens: 0, text: '', fromStep: null }).kind).toBeNull();
    expect(() => output.parse({ dispatchId: DISPATCH, kind: 'plan', tokens: 1, text: 'x' })).toThrow();
  });

  test('a run step carries its round, lane and review verdict, each optional', () => {
    const placed = { round: 2, lane: 1, laneCount: 2, verdict: 'changes_needed' };
    expect(runs({ ...STEP, ...placed })).toMatchObject(placed);
    expect(runs({ ...STEP, verdict: null })).toMatchObject({ verdict: null });
    expect(() => runs({ ...STEP, verdict: 'maybe' })).toThrow();
  });
});

describe('terminal', () => {
  test('terminal controls stay owner-only and reject invalid sizes and oversized writes', () => {
    expect(LEAD_PARITY_EXCEPTIONS.map(entry => entry.rpc)).toEqual(expect.arrayContaining(
      ['terminal.open', 'terminal.input', 'terminal.resize', 'terminal.restart', 'terminal.close'],
    ));
    const resize = RPC_CATALOG['terminal.resize'].input;
    expect(resize.safeParse({ rows: 24, cols: 65536 }).ok).toBe(false);
    expect(RPC_CATALOG['terminal.input'].input.safeParse({ data: 'x'.repeat(65537) }).ok).toBe(false);
  });
});

describe('integrations', () => {
  test('the catalog holds each integration key once, every entry self-describing and valid against its schema', () => {
    expect(INTEGRATION_CATALOG.map((integration) => integration.key)).toEqual([...INTEGRATION_KEYS]);
    for (const integration of INTEGRATION_CATALOG) expect(integrationDefinitionSchema.parse(integration)).toEqual(integration);
    expect(integrationByKey('docker-registry')).toMatchObject({ name: 'Docker', logo: 'docker', builtIn: false, authMode: 'credentials' });
    for (const { modules } of INTEGRATION_CATALOG) {
      const operations = modules.flatMap(({ home, direct }) => direct.map((op) => [home, op].join('/')));
      expect(new Set(operations).size).toBe(operations.length);
    }
    expect(integrationByKey('github')!.modules).toEqual([
      { area: 'work', home: 'engine', direct: ['work.list', 'work.read', 'work.start'], inbound: [], subscribes: [] },
      { area: 'code-hosting', home: 'engine', direct: ['pulls.list', 'pulls.own', 'pulls.react'], inbound: [], subscribes: [] },
      { area: 'code-hosting', home: 'host', direct: ['host.github.pulls', 'host.github.webhook'],
        inbound: [{ verified: true, nudge: 'refresh' }], subscribes: [] },
    ]);
    const relay = integrationByKey('relay')!;
    expect(relay.modules.filter((module) => module.recipient)).toEqual([
      { area: 'events', recipient: 'triggers', home: 'engine', direct: [], inbound: [], subscribes: ['release.shipped', 'baseline.failed', 'preview.unhealthy'] },
      { area: 'events', recipient: 'architecture', home: 'engine', direct: [], inbound: [], subscribes: ['milestone.target_reached'] },
    ]);
    expect(integrationByKey('local-docker')!.modules).toContainEqual({
      area: 'preview', home: 'host', direct: ['preview.start', 'preview.stop'], inbound: [], subscribes: [],
    });
    const [publisher, ...recipients] = relay.modules;
    for (const change of [
      { home: 'host' }, { direct: ['work.read'] }, { subscribes: ['release.shipped'] }, { inbound: [{ verified: false, nudge: 'refresh' }] },
    ]) {
      expect(integrationDefinitionSchema.safeParse({ ...relay, modules: [{ ...publisher, ...change }, ...recipients] }).ok).toBe(false);
    }
  });

  test('each area lists the integrations that serve it, built-in and external alike', () => {
    const bindings = RPC_CATALOG['integrations.bindings'].input;
    const served = Object.fromEntries(INTEGRATION_AREAS.map((area) => [area, integrationsForArea(area).map((integration) => integration.key)]));
    expect(served).toEqual({ deployment: ['relay', 'local-docker', 'docker-registry'], preview: ['local-docker'], events: ['relay'], work: ['relay-local', 'github'] });
    for (const area of [...INTEGRATION_AREAS, 'code-hosting', 'triggers', 'architecture']) {
      for (const integrationKey of INTEGRATION_KEYS) {
        expect(bindings.safeParse({ op: 'save', binding: { area, integrationKey } }).ok).toBe(served[area]?.includes(integrationKey) ?? false);
      }
    }
  });

  test('a connection crosses the wire with whether it holds a secret, and refuses the secret itself', () => {
    const connection = {
      id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'shepless' },
      hasSecret: true, secretHint: '••••a1b2', status: 'connected', lastTestedAt: 5, lastError: null, createdAt: 1, updatedAt: 5,
    } as const;
    expect(integrationConnectionSchema.parse(connection)).toEqual(connection);
    expect(integrationConnectionSchema.safeParse({ ...connection, secretBlob: 'x' }).ok).toBe(false);
  });
});
