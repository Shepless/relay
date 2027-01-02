import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  DEFAULT_WORKFLOW_TEMPLATES,
  engineToServer,
  type EngineToServer,
  HTTP_ROUTES,
  type HttpRoute,
  INBOX_HEAD_CAP,
  INBOX_HEAD_HIGH_CAP,
  isAllowedAuthUrl,
  LEAD_PARITY_EXCEPTIONS,
  PROVIDER_AUTH_SPECS,
  providerAuthSpec,
  RPC_CATALOG,
  type RpcHandler,
  type RpcHandlerMap,
  type RpcInput,
  type RpcName,
  type RpcOutput,
  type RunId,
  SchemaError,
  serverToClient,
  type ServerToClient,
  serverToEngine,
  type ServerToEngine,
  type SliceId,
  streamDelta,
  type StreamDelta,
  streamSub,
  streamUnsub,
  SUBSCRIPTION_AUTH_PHASES,
  type SubscriptionAuthPhase,
  viewPatch,
  type ViewPatch,
  viewSub,
  type ViewSub,
  viewUnsub,
} from '../src/index';
import { INTEGRATION_AREAS, INTEGRATION_CATALOG, INTEGRATION_KEYS, integrationConnectionSchema, integrationDefinitionSchema, integrationsForArea } from '../src/integrations';
import { holdCode } from '../src/rpc/common';
import { HOLD_CODES } from '../src/slice-status';

const SLICE = '0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b' as SliceId;
const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a' as RunId;
const SESSION = '11111111-2222-4333-8444-555555555555';
const MILESTONE = '44444444-5555-4666-8777-888888888888';
const feature = DEFAULT_WORKFLOW_TEMPLATES.feature;

/** `value` without its `key`: a payload missing one required field. */
const omit = (value: object, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

interface Parser {
  parse(value: unknown): unknown;
  safeParse(value: unknown): unknown;
}

/** Each valid message survives JSON and parses back equal. */
function accepts(schema: Parser, ...valid: readonly unknown[]): void {
  for (const message of valid) expect(schema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
}

/** Each malformed message is refused, with an issue at the path given. */
function refuses(schema: Parser, ...malformed: readonly (readonly [unknown, string])[]): void {
  for (const [message, path] of malformed) {
    expect(schema.safeParse(message), JSON.stringify(message)).toMatchObject({ ok: false, issues: expect.arrayContaining([expect.objectContaining({ path })]) });
  }
}

/** True when `any` appears anywhere in a type: at its top, in an array's items or in any field. */
type HasAny<T> = 0 extends 1 & T
  ? true
  : T extends readonly (infer E)[]
    ? HasAny<E>
    : T extends object
      ? true extends { [K in keyof T]-?: HasAny<T[K]> }[keyof T] ? true : false
      : false;

describe('rpc', () => {
  test('no procedure or envelope takes or answers `any`, and a wrong shape does not compile', () => {
    expectTypeOf<{ [N in RpcName]: HasAny<RpcInput<N>> | HasAny<RpcOutput<N>> }[RpcName]>().toEqualTypeOf<false>();
    expectTypeOf<HasAny<ViewSub> | HasAny<ViewPatch> | HasAny<StreamDelta> | HasAny<ServerToEngine> | HasAny<EngineToServer> | HasAny<ServerToClient>>().toEqualTypeOf<false>();
    expectTypeOf<RpcHandlerMap['chat.transcript']>().parameter(0).toEqualTypeOf<RpcInput<'chat.transcript'>>();

    // @ts-expect-error an answer missing a field the output schema requires
    const broken: RpcHandler<'global.workflows.list'> = async () => ({ workflows: [{ scope: 'global' }] });
    // @ts-expect-error a relayed call's input must be its procedure's input
    const wrongInput: ServerToEngine = { type: 'rpc.call', callId: 1, call: { name: 'roadmap.tick', input: { sliceId: SLICE } } };
    // @ts-expect-error a relayed answer's output must be its procedure's output
    const wrongOutput: EngineToServer = { type: 'rpc.answer', callId: 1, answer: { name: 'pipeline.baseline', output: { ok: true } } };
    // @ts-expect-error a view's value must be the one its name declares
    const wrongValue: ViewPatch = { type: 'view.patch', subId: 'v', rev: 1, view: { name: 'baseline', value: { lines: [] } } };
    void [broken, wrongInput, wrongOutput, wrongValue]; // referenced so the @ts-expect-error lines above are the assertions
  });

  test('the catalog stays at exactly 120 procedures in the declared namespaces, none of them host-only', () => {
    const names = Object.keys(RPC_CATALOG);
    expect(names).toHaveLength(120);
    expect(new Set(names.map((rpc) => rpc.split('.')[0]))).toEqual(new Set([
      'global', 'roadmap', 'pipeline', 'chat', 'preview', 'release', 'efficiency', 'triggers', 'files', 'integrations', 'git', 'terminal', 'architecture', 'project', 'work', 'external',
    ]));
    expect(names.filter((rpc) => rpc.startsWith('host.') || rpc.includes('release.job'))).toEqual([]);
  });

  test('inputs and HTTP replies are refused with the failing path, and an answer keyed __proto__ stays plain data', () => {
    for (const [name, input, path] of [
      ['terminal.resize', { rows: 0, cols: 80 }, '$.rows'],
      ['terminal.resize', { rows: 24, cols: 65_536 }, '$.cols'],
      ['terminal.input', { data: 'x'.repeat(65_537) }, '$.data'],
      ['files.delete', { paths: ['../secret'] }, '$.paths[0]'],
      ['files.readDoc', { path: 'docs/nested/rules.md' }, '$.path'],
      ['roadmap.tick', { sliceId: 'S-1', task: 2, done: true }, '$.sliceId'],
      ['global.server.status', { verbose: true }, '$.verbose'],
    ] as const) {
      refuses(RPC_CATALOG[name].input, [input, path]);
      expect(() => RPC_CATALOG[name].input.parse(input), name).toThrow(SchemaError);
    }
    const answers = (route: HttpRoute, body: unknown): boolean => route.kind === 'json' && route.response.safeParse(body).ok;
    expect(answers(HTTP_ROUTES['/api/health'], { ok: true, version: '3.0.0', bootId: 'boot-1' })).toBe(true);
    expect(answers(HTTP_ROUTES['/api/push/key'], { publicKey: '' })).toBe(false);

    const parsed = RPC_CATALOG['chat.send'].input.parse(JSON.parse(`{"kind":"answer","sessionId":"${SESSION}","answers":{"__proto__":"yes"}}`));
    const given = parsed.kind === 'answer' ? parsed.answers : {};
    expect(Object.getPrototypeOf(given)).toBe(Object.prototype);
    expect(Object.entries(given)).toEqual([['__proto__', 'yes']]);
  });

  test('a slice read requires the unified hold and its detail, and refuses unknown or retired hold fields', () => {
    const roadmap = RPC_CATALOG['roadmap.get'].output;
    const unheld = { sliceId: SLICE, title: 'Plan view', state: 'active', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [] };
    const roadmapOf = (slice: object) => ({ milestones: [{ milestoneId: MILESTONE, code: null, title: 'M', purpose: '', status: 'active', slices: [slice] }] });
    for (const code of HOLD_CODES) accepts(roadmap, roadmapOf({ ...unheld, hold: { code, reason: 'held', since: 1 } }));
    refuses(roadmap,
      [roadmapOf(omit(unheld, 'hold')), '$.milestones[0].slices[0].hold'],
      [roadmapOf({ ...unheld, holdCode: null }), '$.milestones[0].slices[0].holdCode'],
      [roadmapOf({ ...unheld, hold: { code: 'tired', reason: 'x', since: 1 } }), '$.milestones[0].slices[0].hold.code'],
      [roadmapOf({ ...unheld, hold: { code: 'quota', reason: '', since: 1 } }), '$.milestones[0].slices[0].hold.reason']);
    for (const renamed of ['no_available_model', 'no_cross_family_reviewer', 'quota_exhausted']) expect(holdCode.safeParse(renamed), renamed).toMatchObject({ ok: false });

    const slice = RPC_CATALOG['pipeline.slice'].output;
    const base = { sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null, steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };
    accepts(slice, base, { ...base, holdDetail: { code: 'merge_failed', files: ['a.ts'], lastError: 'conflict' } });
    refuses(slice,
      [omit(base, 'holdDetail'), '$.holdDetail'],
      [{ ...base, holdReason: null }, '$.holdReason'],
      [{ ...base, holdDetail: { code: 'stopped' } }, '$.holdDetail.code'],
      [{ ...base, holdDetail: { code: 'merge_failed', lastError: 'x' } }, '$.holdDetail.files']);
  });

  test('rows stored before newer fields still read, and an unknown value in those fields is refused', () => {
    const transcript = RPC_CATALOG['chat.transcript'].output;
    const moved = { id: 1, ordinal: 1, turnId: 2, at: 3, streaming: false, kind: 'model_switch', fromRunner: 'claude', fromModel: 'a', toRunner: 'codex', toModel: 'b', reason: 'you_chose', status: 'switched' };
    const handoff = { beforeTokens: 900, carriedTokens: null, droppedTurns: 2, droppedToolCalls: 5, attachedDocs: [], strategy: 'fresh_handoff' };
    accepts(transcript, { items: [moved], more: false }, { items: [{ ...moved, handoff }], more: false });
    refuses(transcript, [{ items: [{ ...moved, handoff: { ...handoff, strategy: 'other' } }], more: false }, '$.items[0].handoff.strategy']);

    const run = { runId: RUN, sliceId: null, sessionId: null, step: 'build', status: 'running', startedAt: 1, endedAt: null };
    const step = { name: 'build', type: 'agent', status: 'running', dispatchId: '00000000-0000-4000-8000-0000000000d1' };
    const runs = RPC_CATALOG['pipeline.runs'].output;
    accepts(runs, { runs: [{ ...run, steps: [step] }], more: false });
    refuses(runs, [{ runs: [{ ...run, steps: [{ ...step, verdict: 'maybe' }] }], more: false }, '$.runs[0].steps[0].verdict']);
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

  test('owner actions on GitHub, workspaces, Architecture, triggers and settings refuse what they do not take', () => {
    const items = RPC_CATALOG['external.items'].input;
    accepts(items, { op: 'settings_set', workSource: 'local' }, { op: 'unlink', linkId: 'l1' });
    for (const refused of [
      { op: 'settings_set' }, { op: 'settings_set', workSource: 'relay-local' }, { op: 'list', limit: 101 }, { op: 'own' },
      { op: 'import', remoteId: 'I_1', destination: 'quick', includeOutsiderCommentIds: [] }, { op: 'links', sliceId: SLICE, sessionId: SESSION },
    ]) expect(items.safeParse(refused).ok, JSON.stringify(refused)).toBe(false);
    const react = { requestId: 'r1', prNumber: 7, alertKind: 'github_review', fingerprint: 'abc', action: 'worktree', includeOutsiderCommentIds: ['c1'] };
    accepts(RPC_CATALOG['external.react'].input, react);
    for (const refused of [{ ...react, alertKind: 'failed_run' }, { ...react, action: 'milestone' }, { ...react, prNumber: 0 }, { ...react, extra: true }]) {
      expect(RPC_CATALOG['external.react'].input.safeParse(refused).ok, JSON.stringify(refused)).toBe(false);
    }

    const workspace = RPC_CATALOG['git.workspace'].input;
    accepts(workspace, { op: 'start' }, { op: 'handToLead', sessionId: SESSION }, { op: 'unlock', sessionId: SESSION }, { op: 'handOff', sessionId: SESSION, mode: 'quick' });
    for (const refused of [{ op: 'start', prompt: '' }, { op: 'unlock' }, { op: 'handOff', sessionId: SESSION, mode: 'force' }]) expect(workspace.safeParse(refused).ok).toBe(false);
    const diff = RPC_CATALOG['git.diff'].input;
    accepts(diff, { target: 'working', path: 'src/a.ts', includeTree: true }, { target: 'milestone', milestoneId: MILESTONE, includeTree: true });
    for (const refused of [{ target: 'milestone' }, { target: 'slice', sliceId: SLICE, includeTree: true }]) expect(diff.safeParse(refused).ok).toBe(false);

    const architecture = RPC_CATALOG['architecture.act'].input;
    accepts(architecture, { op: 'configure', expectedRev: 0, enabled: true, afterMilestone: true });
    for (const refused of [{ op: 'scan' }, { op: 'configure', expectedRev: 0, enabled: false, afterMilestone: true }]) expect(architecture.safeParse(refused).ok).toBe(false);

    const update = RPC_CATALOG['chat.update'].input;
    const handover = { set: 'handoverStart', sessionId: SESSION, requestId: MILESTONE, previousRequestId: null, draftRevision: 0 };
    accepts(update, handover);
    for (const refused of [{ ...handover, requestId: 'not-a-uuid' }, { ...handover, draftRevision: -1 }, { ...handover, successorId: SESSION }, { set: 'handoverSuggestion', sessionId: SESSION, choice: 'dismiss' }]) {
      expect(update.safeParse(refused).ok, JSON.stringify(refused)).toBe(false);
    }

    const trigger = { workflowSlug: 'research', objective: 'Why?' };
    const save = RPC_CATALOG['triggers.save'].input;
    accepts(save, { on: 'cron', cron: '0 6 * * *', ...trigger }, { on: 'event', eventKind: 'release_shipped', ...trigger });
    refuses(save,
      [{ on: 'cron', cron: '0 6 * * *', eventKind: 'baseline_failed', ...trigger }, '$.eventKind'],
      [{ on: 'event', eventKind: 'baseline_failed', cron: '0 6 * * *', ...trigger }, '$.cron'],
      [{ on: 'event', eventKind: 'slice_done', ...trigger }, '$.eventKind'],
      [{ ...trigger, cron: '0 6 * * *' }, '$.on']);

    const settings = RPC_CATALOG['global.settings.set'].input;
    accepts(settings, { changes: { theme: 'pitch', spillWatermarkPercent: 100 } }, { changes: { architectureModel: null } });
    for (const [field, value] of [['modelTiers', {}], ['architectureDeepModel', null], ['spillWatermarkPercent', 0]] as const) {
      refuses(settings, [{ changes: { [field]: value } }, `$.changes.${field}`]);
    }
    for (const name of ['global.rules', 'roadmap.rules'] as const) {
      const save = { op: 'saveStandards', expectedRev: 0, rows: [{ do: 'Reuse', dont: 'Duplicate' }] };
      accepts(RPC_CATALOG[name].input, save);
      for (const old of [{ op: 'set', content: '' }, { ...save, tokens: 1 }]) expect(RPC_CATALOG[name].input.safeParse(old).ok).toBe(false);
    }
  });

  test('credentials never travel back, and sign-in links are limited to each provider\'s own https hosts', () => {
    const connection = {
      id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'acme' },
      hasSecret: true, secretHint: '••••a1b2', status: 'connected', lastTestedAt: 5, lastError: null, createdAt: 1, updatedAt: 5,
    } as const;
    accepts(integrationConnectionSchema, connection);
    expect(integrationConnectionSchema.safeParse({ ...connection, secretBlob: 'x' }).ok).toBe(false);
    const worker = { id: RUN, name: 'box', status: 'offline', paused: false, labels: [], capabilities: null, createdAt: 1, lastSeenAt: null, telemetry: null, running: 0, slots: 0, signIns: [] };
    const workers = RPC_CATALOG['global.workers'].output;
    accepts(workers, { serverVersion: '3.92.0', workers: [worker], requests: [], setups: [] });
    expect(workers.safeParse({ serverVersion: '3.92.0', workers: [{ ...worker, credential: 'secret' }], requests: [], setups: [] })).toMatchObject({ ok: false });
    for (const refused of [{ op: 'setLabels', labels: ['Has Space'] }, { op: 'installTool', workerId: RUN, tool: 'left-pad' }, { op: 'authorize', workerId: RUN }]) {
      expect(RPC_CATALOG['global.workers'].input.safeParse(refused).ok, refused.op).toBe(false);
    }

    for (const [provider, url] of [
      ['claude', 'https://claude.ai/oauth'], ['claude', 'https://AUTH.CLAUDE.COM/sso'], ['agy', 'https://accounts.google.com/o/oauth2'], ['codex', 'https://auth.openai.com/codex/device'], ['copilot', 'https://github.com/login/device'],
    ] as const) expect(isAllowedAuthUrl(provider, url), url).toBe(true);
    for (const [provider, url] of [
      ['claude', 'http://claude.ai/oauth'], ['claude', 'https://user:pass@claude.ai/oauth'], ['claude', 'https://claude.ai:8443/oauth'], ['claude', 'https://evil-claude.ai/oauth'],
      ['claude', 'https://claude.ai.evil.com/oauth'], ['agy', 'https://claude.ai/oauth'], ['acp', 'https://claude.ai/oauth'], ['claude', 'not-a-url'],
    ] as const) expect(isAllowedAuthUrl(provider, url), url).toBe(false);

    // an unknown provider takes the generic ACP sign-in, and a waiting sign-in carries its phase
    expect(providerAuthSpec('custom-acp')).toEqual(PROVIDER_AUTH_SPECS['acp']);
    const phase: SubscriptionAuthPhase = SUBSCRIPTION_AUTH_PHASES[1];
    const flow = { phase, methodId: 'claudeai', interaction: { kind: 'command', command: 'claude auth login', prompt: 'Run command' }, message: 'Waiting', startedAt: 1, expiresAt: 100 };
    accepts(RPC_CATALOG['global.subscriptions.signIn'].output, { status: 'waiting', flow, command: null, message: 'Waiting' });

    // running a terminal stays the owner's
    expect(LEAD_PARITY_EXCEPTIONS.map((entry) => entry.rpc)).toEqual(expect.arrayContaining(['terminal.open', 'terminal.input', 'chat.retry', 'chat.edit']));
  });

  test('each integration is self-describing and bindable only to the areas it serves', () => {
    expect(INTEGRATION_CATALOG.map((integration) => integration.key)).toEqual([...INTEGRATION_KEYS]);
    for (const integration of INTEGRATION_CATALOG) expect(integrationDefinitionSchema.parse(integration)).toEqual(integration);
    // only the events publisher is held apart: it takes no direct calls, subscriptions or unverified messages
    const relay = INTEGRATION_CATALOG.find((integration) => integration.key === 'relay')!;
    const [publisher, ...recipients] = relay.modules;
    for (const change of [{ home: 'host' }, { direct: ['work.read'] }, { subscribes: ['release.shipped'] }, { inbound: [{ verified: false, nudge: 'refresh' }] }]) {
      expect(integrationDefinitionSchema.safeParse({ ...relay, modules: [{ ...publisher, ...change }, ...recipients] }).ok, JSON.stringify(change)).toBe(false);
    }
    const bindings = RPC_CATALOG['integrations.bindings'].input;
    for (const area of [...INTEGRATION_AREAS, 'code-hosting']) {
      const served = INTEGRATION_AREAS.includes(area as never) ? integrationsForArea(area as never).map((integration) => integration.key) : [];
      for (const integrationKey of INTEGRATION_KEYS) {
        expect(bindings.safeParse({ op: 'save', binding: { area, integrationKey } }).ok, `${area} ${integrationKey}`).toBe(served.includes(integrationKey));
      }
    }
  });
});

describe('inbox', () => {
  const item = {
    kind: 'question', entityId: 'q', occurrence: '1', title: 'Which colour?', subtitle: 'Lead', occurredAt: 1, readAt: null, priority: 'high', badge: 'Question',
    canDismiss: false, canSnooze: true, alertKey: 'highQuestion', actions: [{ verb: 'answer', label: 'Answer', cardId: 4, choices: ['Teal'] }],
  };
  const head = (each: object) => ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'inbox', value: { items: [each], counts: { high: 1, normal: 0, low: 0 }, more: [], snoozed: [] } } });
  const listed = (value: object): boolean => viewPatch.safeParse(head(value)).ok;

  test('an item\'s kind and alert decide whether it can be dismissed or snoozed', () => {
    for (const [kind, alertKey, canDismiss, canSnooze] of [
      ['slice', 'highHeldBuild', false, true], ['playbook', 'highFailedRun', true, true], ['github_ci', 'highGithubCi', true, false],
    ] as const) {
      const valid = { ...item, kind, alertKey, canDismiss, canSnooze };
      expect(listed(valid), kind).toBe(true);
      expect(listed({ ...valid, canDismiss: !canDismiss }), kind).toBe(false);
      expect(listed({ ...valid, canSnooze: !canSnooze }), kind).toBe(false);
      expect(listed({ ...valid, kind: 'question' }), alertKey).toBe(false);
    }
    for (const refused of [
      omit(item, 'badge'), { ...item, actions: [] }, { ...item, actions: Array(3).fill(item.actions[0]) }, { ...item, priority: 'urgent' },
      { ...item, attachment: { kind: 'report', label: 'View report', path: '../secrets' } },
    ]) expect(listed(refused), JSON.stringify(refused)).toBe(false);
  });

  test('a head is capped per priority, and only GitHub alerts can be dismissed, never snoozed', () => {
    const parses = (high: number, other: number): boolean => engineToServer.safeParse({ type: 'sync.inbox', head: {
      items: [...Array<object>(high).fill(item), ...Array<object>(other).fill({ ...item, kind: 'playbook', priority: 'normal', alertKey: 'highFailedRun', canDismiss: true })]
        .map((each) => ({ ...each, snoozedUntil: null })),
      counts: { high },
    } }).ok;
    expect(parses(INBOX_HEAD_HIGH_CAP, INBOX_HEAD_CAP)).toBe(true);
    expect(parses(INBOX_HEAD_HIGH_CAP + 1, 0)).toBe(false);
    expect(parses(0, INBOX_HEAD_CAP + 1)).toBe(false);

    const triage = RPC_CATALOG['global.inbox.triage'].input;
    const signIn = { kind: 'sign_in', entityId: 'claude', occurrence: '3' };
    const github = { kind: 'github_ci', entityId: 'pr-7', occurrence: 'abc' };
    accepts(triage, { op: 'snooze', ...signIn, until: 9 }, { op: 'dismiss', ...github });
    for (const refused of [{ op: 'dismiss', ...signIn }, { op: 'snooze', ...github, until: 9 }]) expect(triage.safeParse(refused).ok).toBe(false);
    // triage is the owner's: an engine cannot call it
    expect(engineToServer.safeParse({ type: 'host.call', callId: 5, call: { name: 'global.inbox.triage', input: { op: 'unsnooze', ...signIn } } })).toMatchObject({ ok: false });
  });
});

describe('envelopes', () => {
  test('view and stream subscriptions and patches are typed by name and refuse malformed payloads', () => {
    accepts(viewSub, { type: 'view.sub', subId: 'v1', view: { name: 'slice', projectId: 'relay', sliceId: SLICE } }, { type: 'view.sub', subId: 'v2', view: { name: 'workflows' } });
    refuses(viewSub,
      [{ type: 'view.sub', subId: 'v1', view: { name: 'slice', projectId: 'relay', sliceId: 'S-1' } }, '$.view.sliceId'],
      [{ type: 'view.sub', subId: 'v1', view: { name: 'plan' } }, '$.view.projectId'],
      [{ type: 'view.sub', subId: 'v1', view: { name: 'everything' } }, '$.view.name']);
    accepts(viewPatch, { type: 'view.patch', subId: 'v1', rev: 0, view: { name: 'baseline', value: { standing: 'unknown', checkedAt: null } } });
    refuses(viewPatch,
      [{ type: 'view.patch', subId: 'v1', rev: -1, view: { name: 'workflows', value: { workflows: [] } } }, '$.rev'],
      [{ type: 'view.patch', subId: 'v1', rev: 1, view: { name: 'baseline', value: { standing: 'green', checkedAt: 5 } } }, '$.view.value.standing']);
    accepts(viewUnsub, { type: 'view.unsub', subId: 'v1' });
    accepts(streamSub, { type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'relay', sessionId: SESSION, after: 12 } });
    refuses(streamSub,
      [{ type: 'stream.sub', subId: 's1', stream: { name: 'checkLog', projectId: 'relay' } }, '$.stream.runId'],
      [{ type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'relay', sessionId: SESSION, tail: 0 } }, '$.stream.tail']);
    accepts(streamDelta, { type: 'stream.delta', subId: 's1', seq: 0, stream: { name: 'checkLog', chunk: { lines: ['ok'] } } });
    refuses(streamDelta, [{ type: 'stream.delta', subId: 's1', seq: 0, stream: { name: 'chat', chunk: { lines: ['ok'] } } }, '$.stream.chunk.more']);
    refuses(streamUnsub, [{ type: 'stream.unsub', subId: 's1', extra: 1 }, '$.extra']);

    const trusted = { type: 'view.patch', subId: 's', rev: 1, view: { name: 'roadmapScope', value: { milestones: 'not a list', slices: [] } } };
    expect(serverToClient.parseTrusted(trusted, false)).toBe(trusted);
    expect(() => serverToClient.parseTrusted(trusted, true)).toThrow(SchemaError);
    expect(() => serverToClient.parseTrusted({ type: 'nope' }, false)).toThrow('$.type');
  });

  test('server and engine lifecycle, lease and pull-request sync messages keep their ordering, bounds and paging', () => {
    const failure = { sequence: 4, occurredAt: 12, detail: 'web exited' };
    const previews = { type: 'handoff.previews', failures: [failure, { ...failure, sequence: 7 }] };
    const pull = { type: 'handoff.pull', repo: 'o/r', prNumber: 8, generation: 3 };
    const budget = { cpuCores: 2, nice: 10, hostLoad1m: 3.5, hostCpuPercent: 72.5, pressure: 'elevated' };
    const grant = { type: 'lease.grant', requestId: 'r1', leaseId: 'l1', resourceBudget: budget };
    accepts(serverToEngine, previews, pull, grant, { type: 'lifecycle.drain', reason: 'idle' }, { type: 'lease.deny', requestId: 'r2', reason: 'wait_timeout' },
      { type: 'snapshot.workflows', workflows: [{ ...feature, id: 'w1' }], catalog: [] });
    refuses(serverToEngine,
      [{ ...previews, failures: [] }, '$.failures'],
      [{ ...previews, failures: Array.from({ length: 33 }, (_, i) => ({ ...failure, sequence: i + 1 })) }, '$.failures'],
      [{ ...previews, failures: [failure, failure] }, '$.failures'],
      [{ ...previews, failures: [...previews.failures].reverse() }, '$.failures'],
      [{ ...pull, projectId: 'other' }, '$.projectId'],
      [{ type: 'lifecycle.drain', reason: 'bored' }, '$.reason'],
      [{ type: 'lease.deny', requestId: 'r2' }, '$.reason'],
      [{ ...grant, resourceBudget: { ...budget, cpuCores: 0 } }, '$.resourceBudget.cpuCores'],
      [{ ...grant, resourceBudget: { ...budget, nice: -5 } }, '$.resourceBudget.nice']);
    accepts(serverToEngine, { type: 'lifecycle.wake', projectId: 'p', usageWatermark: { lastTurnId: 7, alreadyCountedTurnIds: [9] } });

    const pullPage = { generation: 2, offset: 100, total: 101 };
    const page = {
      type: 'sync.summary', summary: { title: 'Relay', active: 1, queued: 2, releaseReady: 1, updatedAt: 9 }, pullPage,
      openPulls: [{ repo: 'o/r', prNumber: 101, prKind: 'slice', localId: SLICE, title: 'T', url: 'https://github.com/o/r/pull/101', branch: 'b', headSha: null }],
    };
    const empty = { ...page, openPulls: [], pullPage: { generation: 3, offset: 0, total: 0 } };
    accepts(engineToServer, page, empty, { type: 'handoff.previewsAck', through: 7 }, { ...pull, type: 'handoff.pullAck', outcome: 'pending' },
      { type: 'lease.request', requestId: 'r1', kind: 'test', runId: RUN }, { type: 'lease.release', leaseId: 'l1' });
    refuses(engineToServer,
      [{ ...page, pullPage: undefined }, '$'],
      [{ ...empty, openPulls: undefined }, '$'],
      [{ ...page, openPulls: [] }, '$'],
      [{ ...page, pullPage: { ...pullPage, offset: 101 } }, '$'],
      [{ ...page, openPulls: Array(101).fill(page.openPulls[0]) }, '$.openPulls'],
      [{ ...page, pullPage: { ...pullPage, generation: 0 } }, '$.pullPage.generation'],
      [{ type: 'handoff.previewsAck', through: 0 }, '$.through'],
      [{ type: 'lease.renew', requestId: 'r2', kind: 'agent' }, '$.leaseId'],
      [{ type: 'worker.job', leaseId: 'l1', frame: { type: 'auth.ok' } }, '$.frame']);

    const bucket = { dayUtc: '2026-12-14', subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1, inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheDenomTokens: 0, outputTokens: 5, costUsd: 0.1, partialTurns: 0 };
    accepts(engineToServer, { type: 'usage.turn', turnId: 1, minActiveTurnId: null, bucket });
    refuses(engineToServer,
      [{ type: 'usage.turn', turnId: 0, minActiveTurnId: null, bucket }, '$.turnId'],
      [{ type: 'usage.backfill', upToTurnId: 3, buckets: Array(501).fill(bucket), final: false }, '$.buckets']);
  });

  test('engine-only messages and host jobs never reach a tab, and a host job is bounded and typed', () => {
    const call = (name: string, input: unknown) => ({ type: 'host.call', callId: 9, call: { name, input } });
    const start = { op: 'start', idempotencyKey: 'rel-1:build', phase: 'build', registry: 'ghcr.io/acme', image: 'relay', version: '3.0.1', commitId: 'abc123' };
    const job = { jobId: 'j1', phase: 'push', status: 'succeeded', image: 'ghcr.io/acme/relay:3.0.1', digest: 'sha256:00ff', outputTail: 'pushed', error: null, durationMs: 4200 };
    const answer = { type: 'host.answer', callId: 9, answer: { name: 'host.release.job', output: job } };
    accepts(engineToServer, call('host.release.job', start), call('host.release.job', { op: 'cancel', jobId: 'j1' }), call('host.mcp.resolve', { serverIds: ['s1'] }));
    accepts(serverToEngine, answer);
    refuses(engineToServer,
      [call('host.release.job', { ...start, phase: 'git' }), '$.call.input.phase'],
      [call('host.release.job', { ...start, idempotencyKey: undefined }), '$.call.input.idempotencyKey'],
      [call('host.mcp.resolve', { serverIds: [] }), '$.call.input.serverIds'],
      [call('host.mcp.resolve', { serverIds: Array(33).fill('s') }), '$.call.input.serverIds'],
      [call('host.github.pulls', { op: 'alerts' }), '$.call.input.op'],
      [call('host.inbox', { projectId: 'p-b' }), '$.call.input.projectId'],
      [call('host.inbox', { limit: INBOX_HEAD_CAP + 1 }), '$.call.input.limit']);
    expect(serverToEngine.safeParse({ type: 'rpc.call', callId: 1, call: { name: 'host.release.job', input: { op: 'poll', jobId: 'j1' } } })).toMatchObject({ ok: false });
    expect(serverToClient.safeParse(answer)).toMatchObject({ ok: false });
    accepts(serverToClient, { type: 'sub.error', subId: 'v1', error: { code: 'notFound', message: 'gone' } });
    refuses(serverToClient, [{ type: 'lifecycle.ready', version: '3.0.0' }, '$.type']);
  });
});
