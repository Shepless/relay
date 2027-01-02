import { describe, expect, test } from 'vitest';
import { vmStatAvailableBytes } from '../src/host-memory';
import { cleanPlainText } from '../src/plain-text';
import { compareSemver, formatSemver, isNewerVersion, parseSemver } from '../src/semver';
import { type CompanionImage, companionImageSchema, companionImagesSchema, matchesWatchPath, MAX_COMPANION_IMAGES, validateCompanionImages } from '../src/companions';
import {
  architectureAuditReadInput,
  type ArchitectureAuditReadInput,
  architectureAuditReadOutput,
  type ArchitectureAuditReadOutput,
  architectureAuditReadOutputFor,
  architectureAuditWriteInput,
  type ArchitectureAuditWriteInput,
  architectureAuditWriteOutput,
  type ArchitectureAuditWriteOutput,
  AUDIT_PAGE_LIMITS,
  type AuditHead,
  type AuditLayer,
  type AuditProgress,
  effectiveProviderKey,
  isDnsLabel,
  type JobId,
  legacyRecipeToConfig,
  machineSetup,
  matchMachine,
  missingInstallableTools,
  parsePreviewHostLabel,
  parseServerFrame,
  parseWorkerFrame,
  previewHostUrl,
  previewSlotKey,
  type ServerFrame,
  SETUP_LIMITS,
  SETUP_ENV,
  setupConfig,
  WORKER_LIMITS,
  WORKER_PROVISIONABLE_TOOLS,
  workerAgentInput,
  type WorkerCapabilities,
  workerCheckInput,
  workerCheckReport,
  type WorkerFrame,
  type WorkerId,
  workspacePreviewHostUrl,
  CHART_TYPES,
  chartSpec,
  type ChartSpec,
  compareSpec,
  isImageRecordPath,
  isRecordPath,
  parseChartSpec,
  parseCompareSpec,
  parseTableSpec,
  recordKindOf,
  recordUrlOf,
  tableSpec,
  ADAPTER_CAPABILITIES,
} from '../src/index';
import { PREVIEW_ADAPTER_KINDS, PREVIEW_SURFACES } from '../src/preview-config';
import { previewConfig } from '../src/preview-config';

describe('architecture-audit', () => {
  const id = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const snapshot = 'c'.repeat(64);
  const commitSha = 'd'.repeat(40);
  const runId = 'review-2';
  const coverage = { state: 'partial', checked: 1, total: null, unresolved: 1, excluded: 0 } as const;
  const progress: AuditProgress = {
    runId, rev: 5, source: 'manual', state: 'paused', startedAt: 123, commitSha: other, checkedAreas: 2, totalAreas: null,
    checkedFiles: 3, totalFiles: 4, completedChunks: 1, remainingChunks: null, starts: 1, inputBytes: 40, outputBytes: 30,
    interval: { deadline: null, inputRemaining: 15, outputRemaining: 80 }, usage: { input: 4, output: 6, reasoning: null },
    route: { runner: 'codex', model: 'review' }, reason: 'interrupted', message: 'Review interrupted.', canResume: true, mayHaveSpent: true,
  };
  const head: AuditHead = {
    snapshot, rev: 7, asOf: 150, nextExpiry: null, enabled: true, afterMilestone: false, configRev: 3, upgradeNotice: null,
    budget: { seconds: 300, inputBytes: 1048576, outputBytes: 262144 }, branch: 'main', mapRunId: 'review-1', commitSha,
    scannedAt: 100, lastCompleteRunId: null, ownersConfigured: true, ownersRev: 1, ownerBase: commitSha,
    currentTarget: { branch: 'main', commitSha: other, checkedAt: 130 }, stale: true,
    counts: { issues: 1, boundaryBreaks: null, uncoveredFolders: null }, needsRecheck: 1, progress,
    coverage: { inventory: coverage, references: coverage, rules: coverage, folders: coverage, docs: coverage, history: coverage },
  };
  const layers: AuditLayer[] = (['interface', 'core', 'data', 'external', 'shared'] as const).map((key, order) => ({
    id: key, label: ['UI / Interface', 'Logic / Core', 'Storage / Data', 'Infrastructure / External', 'Contracts & Shared'][order]!,
    order, moduleCount: order < 2 ? 1 : 0,
  }));
  const summary = { layers, moduleCount: 2, edgeCount: 1, concernCount: 1 };
  type Reads = { [K in ArchitectureAuditReadInput['op']]: [
    Omit<Extract<ArchitectureAuditReadInput, { op: K }>, 'op'>, Extract<ArchitectureAuditReadOutput, { op: K }>['data'],
  ] };
  const reads: Reads = {
    summary: [{}, summary],
    diagram: [{}, {
      status: 'ready', scannedAt: 100, commitSha, scanMs: 250, language: 'ts', error: null, scopeId: null, focusId: null,
      stats: { files: 10, modules: 2, edges: 1, findings: 0, cycles: 0, hubs: 0, hotspots: 0, internalLeaks: 0, undrawnDeps: 0, boundaryViolations: 0, uncoveredFolders: 0 },
      viewBox: [640, 320], enclosures: [], boxes: [], routes: [], suggestedQuestions: [],
    }],
    findings: [{ status: 'open', category: 'all' }, { items: [], total: 0, nextCursor: null }],
  };
  test('every audit read and action takes only its own fields and answers strictly', () => {
    for (const [op, [args, data]] of Object.entries(reads)) {
      const request = { op, ...args };
      const reply = { op, head, data };
      const parsed = architectureAuditReadInput.parse(request);
      expect(parsed, op).toEqual(request);
      expect(architectureAuditReadOutputFor(parsed).parse(reply), op).toEqual(reply);
      expect(architectureAuditReadInput.safeParse({ ...request, path: '/' }).ok, op).toBe(false);
      expect(architectureAuditReadOutput.safeParse({ ...reply, result: {} }).ok, op).toBe(false);
    }
    {
      for (const [op, [args, value]] of Object.entries(writes)) {
        const request = { op, ...args };
        const reply = { op, head, result: value };
        expect(architectureAuditWriteInput.parse(request), op).toEqual(request);
        expect(architectureAuditWriteOutput.parse(reply), op).toEqual(reply);
        expect(architectureAuditWriteInput.safeParse({ ...request, approved: true }).ok, op).toBe(false);
        expect(architectureAuditWriteOutput.safeParse({ ...reply, result: { ...value, extra: true } }).ok, op).toBe(false);
      }
    }
  });

  const control = { runId, expectedRev: 5 };
  const result = { runId, joined: false, state: 'queued' } as const;
  type Writes = { [K in ArchitectureAuditWriteInput['op']]: [
    Omit<Extract<ArchitectureAuditWriteInput, { op: K }>, 'op'>, Extract<ArchitectureAuditWriteOutput, { op: K }>['result'],
  ] };
  const writes: Writes = {
    configure: [{ expectedRev: 2, enabled: true, afterMilestone: false }, { configRev: 3 }],
    run: [{ expectedRev: 3 }, { ...result, joined: true }],
    pause: [control, { ...result, state: 'pausing' }],
    resume: [control, result],
    cancel: [control, { ...result, state: 'paused' }],
    scan_static: [{}, { status: 'ready', scannedAt: 100, scanMs: 250, modules: 2, findings: 0 }],
    pause_enrich: [{}, { state: 'paused', runId: 'enrich-1', phase: 'modules', done: 2, total: 5, error: null }],
    resume_enrich: [{}, { state: 'running', runId: 'enrich-1', phase: 'modules', done: 2, total: 5, error: null }],
    ignore_finding: [{ findingId: 'COMP-123', reason: 'Planned refactor next sprint', expiresOn: '2028-02-29' }, { findingId: 'COMP-123', status: 'ignored', ignoreReason: 'Planned refactor next sprint', expiresAt: Date.UTC(2028, 1, 29) }],
    reopen_finding: [{ findingId: 'COMP-123' }, { findingId: 'COMP-123', status: 'open', ignoreReason: null, expiresAt: null }],
    explain: [{ question: 'How does data flow?' }, {
      question: 'How does data flow?',
      conclusion: 'Requests move from the UI to the engine.',
      bullets: [{ text: 'UI sends RPC calls.', citations: [{ file: 'ui/app.ts', line: 12 }] }],
      diagram: { kind: 'architecture', viewBox: [400, 200], enclosures: [], nodes: [], edges: [] },
      steps: [],
      comparison: null,
      caveats: [],
      followUps: [],
      leadFixDraft: 'Review architecture flow.',
    }],
  };

  test('retired operations, bad filters and dates, misordered layers and a self-contradicting header are refused', () => {
    expect(AUDIT_PAGE_LIMITS).toEqual({ default: 10, max: 50 });
    const swapped = layers.map((l) => ({ ...l, label: l.id === 'core' ? 'Storage / Data' : l.id === 'data' ? 'Logic / Core' : l.label }));
    const summaryOk = (data: object, header: object = head) => architectureAuditReadOutput.safeParse({ op: 'summary', head: header, data }).ok;
    expect(summaryOk(summary)).toBe(true);
    for (const invalid of [[], swapped, [...layers].reverse()]) expect(summaryOk({ ...summary, layers: invalid })).toBe(false);
    expect(summaryOk(summary, { ...head, enabled: false, afterMilestone: true })).toBe(false);
    expect(summaryOk(summary, { ...head, progress: { ...progress, totalAreas: 1 } })).toBe(false);
    for (const input of [
      { op: 'map' }, { op: 'findings', limit: 0 }, { op: 'findings', limit: 51 }, { op: 'findings', cursor: '😀'.repeat(129) }, { op: 'findings', status: 'closed' }, { op: 'summary', snapshot },
    ]) expect(architectureAuditReadInput.safeParse(input).ok, input.op).toBe(false);
    for (const input of [
      { op: 'resolve' }, { op: 'configure', enabled: false, afterMilestone: true, expectedRev: 1 }, { op: 'run', expectedRev: 2 ** 53 },
      ...['2027-02-29', '2028-13-01', '2028-01-01T00:00Z'].map((expiresOn) => ({ op: 'ignore_finding', findingId: 'F-1', reason: 'Later', expiresOn })),
      ...[' ', ' padded', 'x'.repeat(241)].map((reason) => ({ op: 'ignore_finding', findingId: 'F-1', reason })),
    ]) expect(architectureAuditWriteInput.safeParse(input).ok, JSON.stringify(input)).toBe(false);
  });

  test('the largest summary fits its reply with a full header', () => {
    // Six bytes per escaped control character. Leave one visible character for nonblank fields.
    const escaped = (length: number) => '\u0001'.repeat(length);
    const compact = escaped(170) + 'é';
    const key = escaped(64);
    const max = Number.MAX_SAFE_INTEGER;
    const time = 8_640_000_000_000_000;
    const scopeCoverage = { ...coverage, checked: max, total: max, unresolved: max, excluded: max };
    const header: AuditHead = {
      ...head, rev: max, asOf: time - 1, nextExpiry: time, configRev: max, upgradeNotice: compact,
      budget: { seconds: max, inputBytes: max, outputBytes: max }, branch: compact, mapRunId: key, lastCompleteRunId: key,
      commitSha: id, scannedAt: time, currentTarget: { branch: compact, commitSha: id, checkedAt: time },
      ownersRev: max, ownerBase: id, counts: { issues: max, boundaryBreaks: max, uncoveredFolders: max }, needsRecheck: max,
      coverage: { inventory: scopeCoverage, references: scopeCoverage, rules: scopeCoverage,
        folders: scopeCoverage, docs: scopeCoverage, history: scopeCoverage },
      progress: {
        ...progress, runId: key, rev: max, source: 'milestone', state: 'superseded', startedAt: time, checkedAreas: max, totalAreas: max,
        checkedFiles: max, totalFiles: max, completedChunks: max, remainingChunks: max, starts: max, inputBytes: max, outputBytes: max,
        interval: { deadline: time, inputRemaining: max, outputRemaining: max }, usage: { input: max, output: max, reasoning: max },
        route: { runner: key, model: compact }, message: compact, reason: 'isolation_unavailable',
      },
    };
    const allLayers = layers.map((l) => ({ ...l, moduleCount: max, order: max - 5 + l.order }));
    const reply = { op: 'summary', head: header, data: { layers: allLayers, moduleCount: max, edgeCount: max, concernCount: max } };
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(16 * 1024);
    expect(architectureAuditReadOutput.parse(reply)).toEqual(reply);
  });
});

describe('setup', () => {
  const machine = { command: 'sh tools.sh', path: ['bin'], os: ['linux'] };
  const ok = (value: unknown) => setupConfig.safeParse(value).ok;

  test('a setup refuses unsafe paths, bad commands and repeats, and matches machines by os, arch and labels', () => {
    // user scripts read these names
    expect(SETUP_ENV).toEqual({ projectRoot: 'PROJECT_ROOT', workspacePath: 'WORKSPACE_PATH', toolsDir: 'TOOLS_DIR' });
    expect(ok({ machine, workspaceCommand: 'npm ci', localFiles: ['.env', 'a/b.txt'] })).toBe(true);
    expect(ok({ machine: null, workspaceCommand: null, localFiles: [] })).toBe(true);
    for (const bad of ['/etc/x', '../x', 'a/../x', '.git/config', 'a\\b', 'a\0b', 'a//b', './a']) {
      expect(ok({ machine: null, workspaceCommand: null, localFiles: [bad] }), bad).toBe(false);
    }
    expect(ok({ machine: null, workspaceCommand: null, localFiles: ['a', 'a'] })).toBe(false);
    expect(ok({ machine: null, workspaceCommand: null, localFiles: Array.from({ length: 65 }, (_, i) => `f${i}`) })).toBe(false);
    expect(machineSetup.safeParse({ ...machine, path: ['bin', 'bin'] }).ok).toBe(false);
    expect(machineSetup.safeParse({ ...machine, path: Array.from({ length: 17 }, (_, i) => `b${i}`) }).ok).toBe(false);
    expect(machineSetup.safeParse({ ...machine, os: ['linux', 'linux'] }).ok).toBe(false);
    for (const command of ['', '   ', ' x', 'a\0b', 'x'.repeat(SETUP_LIMITS.command + 1)]) {
      expect(machineSetup.safeParse({ ...machine, command }).ok, command).toBe(false);
    }
    expect(machineSetup.safeParse({ ...machine, command: 'x'.repeat(SETUP_LIMITS.command) }).ok).toBe(true);
    {
      const need = { os: ['linux', 'darwin'], arch: ['arm64'], labels: ['xcode-16', 'gpu'] };
      expect(matchMachine({ os: ['linux'] }, { os: 'linux', arch: 'x64' })).toEqual({ ok: true });
      expect(matchMachine(need, { os: 'win32', arch: 'arm64' })).toEqual({ ok: false, reason: 'unsupported_os' });
      expect(matchMachine(need, { os: 'linux', arch: 'x64' })).toEqual({ ok: false, reason: 'unsupported_arch' });
      expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu'] })).toEqual({ ok: false, reason: 'missing_label', missing: ['xcode-16'] });
      expect(matchMachine(need, { os: 'darwin', arch: 'arm64' })).toMatchObject({ missing: ['xcode-16', 'gpu'] });
      expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu', 'xcode-16'] })).toEqual({ ok: true });
    }
  });
});

describe('preview-config', () => {
  test('every adapter kind has a surface and capabilities', () => {
    expect(Object.keys(ADAPTER_CAPABILITIES).sort()).toEqual([...PREVIEW_ADAPTER_KINDS].sort());
    expect(Object.values(ADAPTER_CAPABILITIES).every(({ surface }) => PREVIEW_SURFACES.includes(surface))).toBe(true);
  });

  test('a preview config is one of the known kinds, with uniquely named services, one entry and no shared port', () => {
    const service = (name: string, extra: object = {}) => ({ name, command: 'npm start', ...extra });
    const web = (...services: object[]) => previewConfig.safeParse({ kind: 'web-process', services }).ok;
    expect(web(service('web', { port: 3000, entry: true }), service('api', { port: 'auto' }))).toBe(true);
    for (const services of [
      [], Array.from({ length: 9 }, (_, i) => service(`s${i}`)), [service('web'), service('web')], [service('a', { entry: true }), service('b', { entry: true })],
      [service('a', { port: 80 }), service('b', { port: 80 })], [service('bad name')], [service('a', { port: 70_000 })],
    ]) expect(web(...services), JSON.stringify(services)).toBe(false);
    for (const config of [{ kind: 'external', integrationKey: 'figma', url: 'ftp://example.com' }, { kind: 'android' }]) expect(previewConfig.safeParse(config).ok).toBe(false);
  });

  test('a legacy run recipe becomes a Compose config for a Compose command or file, else one web-process service', () => {
    const web = (command: string) => ({ kind: 'web-process', services: [{ name: 'web', command, port: 'auto', entry: true }], devBridge: false });
    const compose = (composeFile: string) => ({ kind: 'web-compose', composeFile, devBridge: false });
    for (const [recipe, config] of [['  npm run dev ', web('npm run dev')], ['docker-compose -f deploy/stack.yml up -d', compose('deploy/stack.yml')]] as const) {
      expect(legacyRecipeToConfig(recipe)).toEqual(config);
      expect(previewConfig.safeParse(config).ok).toBe(true);
    }
  });
});

describe('preview-host', () => {
  const projects = [{ id: 'p', name: 'Relay' }];
  const session = '0efb884a-2222-4333-8444-555555555555';

  test('preview hosts stay one distinct DNS label per workspace and never take another project\'s host', () => {
    expect(previewSlotKey('p')).toBe('p');
    expect(previewSlotKey('p', session)).not.toBe(previewSlotKey('p', session.slice(0, -1) + '6'));
    expect(previewHostUrl(projects, 'p', 'Example.org')).toBe('https://preview-relay.example.org/');
    expect(parsePreviewHostLabel('preview-relay', projects)).toEqual({ projectId: 'p' });
    expect(workspacePreviewHostUrl(projects, 'p', session, 'Example.org')).toBe('https://preview-relay-0efb884a.example.org/');
    expect(parsePreviewHostLabel('preview-relay-0efb884a', projects)).toEqual({ projectId: 'p', shortSession: '0efb884a' });
    {
      const name = ' A.B! '.repeat(40);
      const list = [{ id: 'abcd1', name }, { id: 'efgh2', name: name + 'other' }, { id: 'fallback', name: '🚀' }];
      for (const { id } of list) {
        const url = workspacePreviewHostUrl(list, id, session, 'example.org');
        const label = url?.slice('https://'.length, -'.example.org/'.length) ?? '';
        expect(isDnsLabel(label)).toBe(true);
        expect(parsePreviewHostLabel(label, list)).toEqual({ projectId: id, shortSession: '0efb884a' });
      }
    }
    {
      const list = [...projects, { id: 'other', name: 'Relay 0efb884a' }];
      expect(workspacePreviewHostUrl(list, 'p', session, 'example.org')).toBeNull();
      expect(parsePreviewHostLabel('preview-relay-0efb884a', list)).toEqual({ projectId: 'other' });
      expect(workspacePreviewHostUrl(projects, 'p', 'bad.name', 'example.org')).toBeNull();
      for (const label of ['preview-relay.0efb884a', 'preview-relay-xyz', 'preview-unknown', 'relay']) {
        expect(parsePreviewHostLabel(label, projects)).toBeNull();
      }
    }
  });
});

describe('launch-package', () => {
  const launch = (command: string, args: string[] = []) => ({ command, args, env: {} });

  test('a generic acp launch of Copilot (its program or its npm package) is served as copilot; nothing else is renamed', () => {
    expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('/usr/local/bin/copilot', ['--acp']) })).toBe('copilot');
    expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('npx', ['-y', '@github/copilot@1.2.3', '--acp']) })).toBe('copilot');
    expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('opencode', ['acp']) })).toBe('acp');
    expect(effectiveProviderKey({ providerKey: 'codex', launch: launch('copilot') })).toBe('codex');
  });
});

describe('worker', () => {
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

  test('each frame is read in its own direction only, and unknown, malformed or oversized ones are refused', () => {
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
    {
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
    }
  });

  test('worker payloads are strict: setup but no build recipe, safe project names, named checks and capability profiles', () => {
    const setup = { machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] };
    const payload = { setup, staged: [{ path: '.env', kind: 'file', size: 3 }] };
    expect(workerCheckInput.safeParse({ ...payload, parallel: false, projectId: 'project-1' }).ok).toBe(true);
    expect(workerAgentInput.safeParse({ ...payload, inputs: [] }).ok).toBe(true);
    expect(workerCheckInput.safeParse({ parallel: false, recipe: { install: [], copy: [], link: [] }, staged: [] }).ok).toBe(false);
    expect(workerCheckInput.safeParse({ ...payload, parallel: false, projectId: '../escape' }).ok).toBe(false);
    {
      const tool = { name: 'git', ready: true };
      for (const bad of [
        { ...capabilities, cloud: 'some-vendor' }, { ...capabilities, tools: [tool, tool] }, { ...capabilities, tools: [{ ...tool, name: 'webgl' }] },
        { ...capabilities, browser: undefined },
      ]) expect(fromWorker({ ...auth, capabilities: bad }).ok, JSON.stringify(bad)).toBe(false);
    }
    {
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
    }
    {
      expect(missingInstallableTools(capabilities, ['git', 'browser', 'openscad', 'copilot'])).toEqual(['openscad', 'copilot']);
      // past bug: with every installable tool ready, an unready webgl alone left "Install all missing" offered as a no-op
      const allReady = { ...capabilities, tools: WORKER_PROVISIONABLE_TOOLS.filter((tool) => tool !== 'browser').map((name) => ({ name, ready: true })) };
      expect(missingInstallableTools(allReady, WORKER_PROVISIONABLE_TOOLS)).toEqual([]);
    }
  });
});

describe('companions', () => {
  const updater: CompanionImage = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' };
  const signer: CompanionImage = { id: 'signer', label: 'Signer', image: 'acme/native-signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' };
  const problemOf = (companions: readonly CompanionImage[], primary?: string): string | null => {
    const checked = validateCompanionImages(companions, primary);
    return checked.ok ? null : checked.reason;
  };

  test('companion images are normalized, capped and strict, and each broken field is refused', () => {
    const checked = validateCompanionImages([{ ...updater, label: ' Updater ', image: '/acme/updater/', platforms: ['linux/amd64'], verifyCommand: ' ./verify.sh {{image}} ' }, signer], 'acme/app');
    expect(checked).toEqual({
      ok: true,
      companions: [{ ...updater, platforms: ['linux/amd64'], verifyCommand: './verify.sh {{image}}' }, signer],
    });
    {
      const many = Array.from({ length: MAX_COMPANION_IMAGES + 1 }, (_, index) => ({ ...updater, id: `c${index}`, image: `acme/c${index}` }));
      expect(problemOf(many)).toContain(`at most ${MAX_COMPANION_IMAGES}`);
      expect(problemOf(many.slice(0, MAX_COMPANION_IMAGES))).toBeNull();
      expect(problemOf([updater, { ...updater, image: 'acme/other' }])).toContain('used twice');
    }
    {
      expect(companionImageSchema.safeParse({ ...updater, secret: 'x' }).ok).toBe(false);
      expect(companionImagesSchema.safeParse([updater, signer]).ok).toBe(true);
      expect(companionImagesSchema.safeParse([{ ...updater, id: 'primary' }]).ok).toBe(false);
    }
    {
      const cases: readonly [Partial<CompanionImage>, string][] = [
        [{ id: 'primary' }, 'primary image'],
        [{ id: 'Updater' }, 'id must be'],
        [{ label: 'a\nb' }, 'label'],
        [{ image: 'acme/updater:1' }, 'repository path'],
        [{ dockerfile: '../Dockerfile' }, 'inside the repository'],
        [{ context: '/etc' }, 'inside the repository'],
        [{ target: '--x' }, 'build stage'],
        [{ platforms: ['linux/amd64', 'linux/arm64'] }, 'exactly 1 entry'],
        [{ tagMode: 'fixed' }, 'needs a fixedTag'],
        [{ tagMode: 'fixed', fixedTag: '1', alsoLatest: true }, 'alsoLatest belongs'],
        [{ publishPolicy: 'on_change' }, 'needs watchPaths'],
        [{ watchPaths: ['a\\..\\b'] }, 'watch path'],
        [{ verifyCommand: 'a\nb' }, 'verifyCommand'],
      ];
      for (const [change, why] of cases) expect(problemOf([{ ...updater, ...change }]), why).toContain(why);
    }
  });

  test('refuses two images that would push the same tag, and allows those that do not collide', () => {
    expect(problemOf([{ ...updater, image: 'acme/app' }], 'acme/app')).toContain('primary image');
    expect(problemOf([updater, { ...updater, id: 'again' }])).toContain('both push acme/updater:<version>');
    expect(problemOf([{ ...signer, image: 'acme/app', fixedTag: 'latest' }], 'acme/app')).toContain('which a release image also pushes');
    expect(problemOf([{ ...updater, alsoLatest: true }, { ...signer, id: 'late', image: 'acme/updater', fixedTag: 'latest' }])).toContain('which a release image also pushes');
    expect(problemOf([signer, { ...signer, id: 'twin' }])).toContain('both push acme/native-signer:46.2.3');
    // A version-shaped fixed tag on a release image's repository is one a release could push.
    expect(problemOf([{ ...signer, image: 'acme/app' }], 'acme/app')).toContain('acme/app:46.2.3, a version tag the primary image');
    expect(problemOf([{ ...updater, alsoLatest: false }, { ...signer, image: 'acme/updater', fixedTag: 'v1.2.3' }])).toContain('a version tag updater');
    {
      expect(problemOf([{ ...signer, image: 'acme/app', fixedTag: 'stable' }], 'acme/app')).toBeNull();
      expect(problemOf([{ ...updater, alsoLatest: false }, { ...signer, id: 'late', image: 'acme/updater', fixedTag: 'latest' }])).toBeNull();
      expect(problemOf([updater], 'acme/app')).toBeNull();
    }
  });

  test('matchesWatchPath takes files, folders and globs, and stays linear on crafted patterns', () => {
    expect(matchesWatchPath('updater/src/main.ts', ['updater/**'])).toBe(true);
    expect(matchesWatchPath('updater/src/main.ts', ['updater/'])).toBe(true);
    expect(matchesWatchPath('updater/src/main.ts', ['updater'])).toBe(true);
    expect(matchesWatchPath('updater2/main.ts', ['updater'])).toBe(false);
    expect(matchesWatchPath('Dockerfile.updater', ['Dockerfile.updater'])).toBe(true);
    expect(matchesWatchPath('package.json', ['*.ts'])).toBe(false);
    expect(matchesWatchPath('index.ts', ['*.ts'])).toBe(true);
    expect(matchesWatchPath('src/index.ts', ['*.ts'])).toBe(false);
    expect(matchesWatchPath('src/deep/index.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesWatchPath('src/index.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesWatchPath('a1.md', ['a?.md'])).toBe(true);
    expect(matchesWatchPath('a/b.md', ['a?b.md'])).toBe(false);
    expect(matchesWatchPath('a+b.md', ['a+b.md'])).toBe(true);
    expect(matchesWatchPath('./updater/x', ['updater/'])).toBe(true);
    expect(matchesWatchPath('x', [])).toBe(false);
    expect(matchesWatchPath('a/b/c.md', ['**/c.md'])).toBe(true);
    expect(matchesWatchPath('c.md', ['**/c.md'])).toBe(true);
    expect(matchesWatchPath('a/b/d.md', ['**/c.md'])).toBe(false);
    expect(matchesWatchPath('a/x/y/b.ts', ['a/**/b.*'])).toBe(true);
    {
      for (const root of ['.', './']) {
        expect(matchesWatchPath('src/app.ts', [root])).toBe(true);
        expect(matchesWatchPath('README.md', [root])).toBe(true);
        expect(matchesWatchPath('', [root])).toBe(false);
      }
    }
    {
      const start = performance.now();
      expect(matchesWatchPath(`${'a'.repeat(200)}b`, [`${'*a'.repeat(120)}c`])).toBe(false);
      expect(matchesWatchPath(`${'a/'.repeat(120)}b`, [`${'**/a/'.repeat(40)}c`])).toBe(false);
      expect(matchesWatchPath('a'.repeat(5000), ['*?'.repeat(128)])).toBe(true);
      expect(performance.now() - start).toBeLessThan(500);
    }
  });
});

describe('records', () => {
  test('a record path names one visible file in its kind\'s folder, and its URL encodes each segment', () => {
    expect(['designs/m60-v2.html', 'reports/audit notes.md', 'qa/home-mobile.png', 'docs/house-rules.md', 'uploads/data'].map(recordKindOf))
      .toEqual(['design', 'report', 'screenshot', 'doc', 'upload']);
    expect([
      '../designs/x.html', 'designs/../x.html', '/designs/x.html', 'designs/sub/x.html', 'designs/.x.html', 'designs\\x.html', 'qa/x.svg', 'docs/x.html', 'uploads/.env',
      'uploads/chat.png.relay-media', 'notes/x.md', 'designs/x\n.html', `designs/${'a'.repeat(201)}.html`, '',
    ].filter(isRecordPath)).toEqual([]);
    {
      expect(recordUrlOf('p a', 'reports/audit notes.md')).toBe('/api/file/p%20a@records/reports/audit%20notes.md');
      expect(recordUrlOf('p a', 'uploads/Photo 1.png')).toBe('/api/file/p%20a@uploads/Photo%201.png');
      expect(['qa/a.png', 'uploads/a.JPEG', 'uploads/a.svg', 'reports/a.md', 'docs/a.png'].map(isImageRecordPath)).toEqual([true, true, false, false, false]);
    }
  });
});

describe('chart', () => {
  const valid: ChartSpec = { type: 'bar', title: 'Slices merged', x: ['Mon', 'Tue'], series: [{ name: 'Merged', values: [3, 5] }] };
  const spec = (overrides: Record<string, unknown> = {}) => ({ ...valid, ...overrides });
  const eightSeries = Array.from({ length: 8 }, (_, index) => ({ name: `s${index + 1}`, values: [1, 2] }));

  test('every type parses a well-formed spec, reading pie as donut and row shorthands as the canonical shape', () => {
    for (const type of CHART_TYPES) {
      const raw = JSON.stringify(spec({ type, unit: 'slices', series: type === 'donut' ? valid.series : eightSeries }));
      expect(parseChartSpec(raw), type).toEqual({ ok: true, spec: JSON.parse(raw) });
    }
    const parse = (input: unknown) => parseChartSpec(JSON.stringify(input));
    expect(parse({ type: 'pie', title: 'Share', data: [{ label: 'A', value: 1 }] })).toMatchObject({ ok: true, spec: { type: 'donut' } });
    expect(parse({ type: 'bar', title: 'T', data: [{ label: 'A', done: 3, held: 1 }] }))
      .toEqual({ ok: true, spec: { type: 'bar', title: 'T', x: ['A'], series: [{ name: 'done', values: [3] }, { name: 'held', values: [1] }] } });
    const rows = [{ label: 'A', value: 4 }, { label: 'B', value: 2, delta: '-58%', tone: 'good', sparkline: [5, 2] }];
    expect(parse({ type: 'stat', title: 'Latency', items: rows })).toMatchObject({ ok: true, spec: { deltas: ['', '-58%'], tones: ['neutral', 'good'], sparklines: [[], [5, 2]] } });
  });

  test('a spec that breaks the contract is refused with the field and the reason', () => {
    const cases: readonly [unknown, string][] = [
      [spec({ type: 'radar' }), '$.type: expected one of'],
      [spec({ series: [...eightSeries, { name: 's9', values: [1, 2] }] }), '$.series: expected 1 to 8 series'],
      [spec({ series: [{ name: 'Merged', values: [1] }] }), '$.series[0].values: expected 2 values (one per x label), got 1'],
      [spec({ type: 'donut', series: [{ name: 'Share', values: [1, -1] }] }), 'expected no negative values in a donut chart'],
      [spec({ type: 'donut', series: eightSeries.slice(0, 2) }), 'expected exactly 1 series in a donut chart'],
      [spec({ colour: 'red' }), '$.colour: unknown key'],
      [{ type: 'bar', title: 'T', data: [{ label: 'A', value: 1 }, { label: 'B' }] }, '$.series[0].values[1]: expected finite number'],
      [spec({ type: 'stat', tones: ['good', 'high'] }), '$.tones'],
    ];
    for (const [input, reason] of cases) {
      const result = parseChartSpec(JSON.stringify(input));
      expect(result.ok, reason).toBe(false);
      if (!result.ok) expect(result.reason).toContain(reason);
    }
    expect(parseChartSpec('{ type: bar')).toMatchObject({ ok: false, reason: expect.stringMatching(/^chart spec is not valid JSON/) });
    expect(chartSpec.safeParse(spec({ series: [{ name: 'Merged', values: [1, Number.POSITIVE_INFINITY] }] })).ok).toBe(false);
  });
});

describe('table and comparison', () => {
  test('a table or comparison keeps valid cells and refuses bad shapes, bounding size before listing errors', () => {
    const columns = [{ key: 'state', label: 'State' }];
    const rows = [{ state: { text: 'Ready', tone: 'warn' } }];
    expect(parseTableSpec(JSON.stringify({ columns, rows }))).toEqual({ ok: true, spec: { columns, rows } });
    for (const patch of [{ columns: [] }, { columns: [columns[0], columns[0]] }, { rows: [{ state: true }] }, { rows: [{ other: 2 }] }, { rows: Array.from({ length: 5000 }, () => ({ state: 1 })) }]) {
      expect(tableSpec.safeParse({ columns, rows: [], ...patch }).ok).toBe(false);
    }
    expect(tableSpec.safeParse({ columns: Array(80_000).fill({}), rows: [] })).toMatchObject({ ok: false, issues: [{ message: 'table exceeds 5000 cells' }] });

    const plans = { title: 'Plans', columns: ['A', 'B'].map((id) => ({ id, label: id })), rows: [{ label: 'Cost', values: ['Free', { text: '$5', tone: 'warn' }] }] };
    expect(parseCompareSpec(JSON.stringify(plans))).toEqual({ ok: true, spec: plans });
    for (const patch of [{ columns: plans.columns.slice(0, 1) }, { columns: [plans.columns[0], plans.columns[0]] }, { rows: [{ label: 'Cost', values: ['Free'] }] }, { rows: [] }]) {
      expect(compareSpec.safeParse({ ...plans, ...patch }).ok).toBe(false);
    }
    expect(compareSpec.safeParse({ ...plans, rows: Array(80_000).fill({}) })).toMatchObject({ ok: false, issues: [{ path: '$' }] });
  });
});

describe('versions and text', () => {
  test('only a strictly newer semantic version counts as newer, and the digest decides when either is unreadable', () => {
    expect(parseSemver('v3.20.1')).toEqual([3, 20, 1]);
    for (const bad of ['3.20.1-rc.1', '3.20', 'sha256:0123']) expect(parseSemver(bad)).toBeNull();
    expect(compareSemver([3, 9, 0], [3, 20, 0])).toBeLessThan(0);
    expect(formatSemver([3, 20, 0])).toBe('v3.20.0');
    expect(isNewerVersion('v3.21.0', '3.20.0', false)).toBe(true);
    expect(isNewerVersion('v3.19.0', '3.20.0', true)).toBe(false);
    expect(isNewerVersion('latest', '3.20.0', true)).toBe(true);
    expect(isNewerVersion('3.21.0', 'dev', false)).toBe(false);
  });

  test('plain text drops real Markdown marks but leaves code names, paths and globs as written', () => {
    for (const literal of ['Set RELAY_INSTALL_DIR in src/user_profile.ts', '__init__.py and __main__ in C# code', 'Match **/*.ts and **/*.js, **/dist and build/**', "The users' files aren't the devs' files", 'Call handlers[0](value), then 2**8 * 3']) {
      expect(cleanPlainText(literal)).toBe(literal);
    }
    expect(cleanPlainText('## **Fix** the _flaky_ [C# test](https://x.dev/a_b_).')).toBe('Fix the flaky C# test.');
    expect(cleanPlainText('> *Rename* **src/user_profile.ts** and ~~.env~~ `__init__.py`')).toBe('Rename src/user_profile.ts and .env __init__.py');
  });

  test('available memory on macOS counts free and inactive pages, and nothing from unreadable output', () => {
    // verbatim `vm_stat` lines from an Apple silicon Mac (macOS 27)
    const vmStat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   150850.
Pages active:                                 275005.
Pages inactive:                               261869.
Pages speculative:                             12924.
`;
    expect(vmStatAvailableBytes(vmStat)).toBe((150_850 + 261_869) * 16_384);
    expect(vmStatAvailableBytes('Pages free: 1.\n')).toBeNull();
  });
});
