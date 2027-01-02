import { describe, expect, test } from 'vitest';
import { type CompanionImage, companionImageSchema, companionImagesSchema, matchesWatchPath, MAX_COMPANION_IMAGES, validateCompanionImages } from '../src/companions';
import {
  ADAPTER_CAPABILITIES,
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
  BUILT_IN_ADAPTER_PACKAGES,
  BUILT_IN_RUNNER_LAUNCHES,
  effectiveProviderKey,
  isDnsLabel,
  isValidPackageName,
  type JobId,
  legacyRecipeToConfig,
  machineSetup,
  matchMachine,
  missingInstallableTools,
  parsePackageSpec,
  parsePreviewHostLabel,
  parseServerFrame,
  parseWorkerFrame,
  previewHostUrl,
  previewSlotKey,
  type ServerFrame,
  SETUP_ENV,
  SETUP_LIMITS,
  setupConfig,
  STACK_ICON_KEYS,
  WORKER_LIMITS,
  WORKER_PROVISIONABLE_TOOLS,
  workerAgentInput,
  type WorkerCapabilities,
  workerCheckInput,
  workerCheckReport,
  type WorkerFrame,
  type WorkerId,
  workspacePreviewHostUrl,
} from '../src/index';
import { PREVIEW_ADAPTER_KINDS, PREVIEW_SURFACES, previewConfig } from '../src/preview-config';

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
  test.each(Object.entries(reads))('strict %s read and response', (op, [args, data]) => {
    const request = { op, ...args };
    const reply = { op, head, data };
    const parsed = architectureAuditReadInput.parse(request);
    expect(parsed).toEqual(request);
    expect(architectureAuditReadOutputFor(parsed).parse(reply)).toEqual(reply);
    expect(architectureAuditReadInput.safeParse({ ...request, path: '/' }).ok).toBe(false);
    expect(architectureAuditReadOutput.safeParse({ ...reply, result: {} }).ok).toBe(false);
  });

  test('a summary lists all five layers in order, each with its own label', () => {
    const swapped = layers.map((l) => ({ ...l, label: l.id === 'core' ? 'Storage / Data' : l.id === 'data' ? 'Logic / Core' : l.label }));
    for (const invalid of [[], layers.slice(1, 2), swapped, [...layers].reverse(), layers.map((l) => ({ ...l, order: 0 }))]) {
      expect(architectureAuditReadOutput.safeParse({ op: 'summary', head, data: { ...summary, layers: invalid } }).ok).toBe(false);
    }
  });

  test('operations with nothing behind them are refused, not answered with an empty page', () => {
    for (const op of ['map', 'modules', 'edges', 'concerns', 'entity', 'links', 'issueIds', 'facts', 'issues', 'detail', 'affected', 'evidence', 'areas']) {
      expect(architectureAuditReadInput.safeParse({ op, snapshot }).ok, op).toBe(false);
    }
    for (const op of ['ignore', 'resolve', 'reopen']) {
      expect(architectureAuditWriteInput.safeParse({ op, id, expected: { rev: 1, snapshot, status: 'open' }, reason: 'Later' }).ok, op).toBe(false);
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
  test.each(Object.entries(writes))('strict %s action and result', (op, [args, value]) => {
    const request = { op, ...args };
    const reply = { op, head, result: value };
    expect(architectureAuditWriteInput.parse(request)).toEqual(request);
    expect(architectureAuditWriteOutput.parse(reply)).toEqual(reply);
    expect(architectureAuditWriteInput.safeParse({ ...request, approved: true }).ok).toBe(false);
    expect(architectureAuditWriteOutput.safeParse({ ...reply, result: { ...value, extra: true } }).ok).toBe(false);
  });

  test('rejects invalid filters, cursors and revisions', () => {
    expect(AUDIT_PAGE_LIMITS).toEqual({ default: 10, max: 50 });
    for (const input of [
      { op: 'findings', limit: 0 }, { op: 'findings', limit: 51 }, { op: 'findings', cursor: '😀'.repeat(129) },
      { op: 'findings', status: 'closed' }, { op: 'diagram', scopeId: '' }, { op: 'summary', snapshot },
    ]) expect(architectureAuditReadInput.safeParse(input).ok).toBe(false);
    for (const input of [
      { op: 'configure', enabled: false, afterMilestone: true, expectedRev: 1 }, { op: 'run', expectedRev: 2 ** 53 },
      ...['2027-02-29', '2028-04-31', '2028-1-01', '2028-13-01', '2028-01-01T00:00Z'].map((expiresOn) => ({ op: 'ignore_finding', findingId: 'F-1', reason: 'Later', expiresOn })),
      ...[' ', ' padded', 'x'.repeat(241)].map((reason) => ({ op: 'ignore_finding', findingId: 'F-1', reason })),
    ]) expect(architectureAuditWriteInput.safeParse(input).ok).toBe(false);
  });

  test('rejects a header that contradicts itself', () => {
    const valid = (header: unknown) => architectureAuditReadOutput.safeParse({ op: 'summary', data: summary, head: header }).ok;
    expect(valid(head)).toBe(true);
    expect(valid({ ...head, enabled: false, afterMilestone: true })).toBe(false);
    expect(valid({ ...head, progress: { ...progress, totalAreas: 1 } })).toBe(false);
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

  test('a valid setup parses, and unsafe paths, bad commands and repeats are refused', () => {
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
  });

  test('setup scripts receive the agreed environment variable names', () => {
    expect(SETUP_ENV).toEqual({ projectRoot: 'PROJECT_ROOT', workspacePath: 'WORKSPACE_PATH', toolsDir: 'TOOLS_DIR' });
  });
});

describe('environment', () => {
  test('matches machines by os, arch and labels', () => {
    const need = { os: ['linux', 'darwin'], arch: ['arm64'], labels: ['xcode-16', 'gpu'] };
    expect(matchMachine({ os: ['linux'] }, { os: 'linux', arch: 'x64' })).toEqual({ ok: true });
    expect(matchMachine(need, { os: 'win32', arch: 'arm64' })).toEqual({ ok: false, reason: 'unsupported_os' });
    expect(matchMachine(need, { os: 'linux', arch: 'x64' })).toEqual({ ok: false, reason: 'unsupported_arch' });
    expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu'] })).toEqual({ ok: false, reason: 'missing_label', missing: ['xcode-16'] });
    expect(matchMachine(need, { os: 'darwin', arch: 'arm64' })).toMatchObject({ missing: ['xcode-16', 'gpu'] });
    expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu', 'xcode-16'] })).toEqual({ ok: true });
  });
});

describe('preview-config', () => {
  test('every adapter kind has a surface and capabilities, and the stack icons are 39 distinct keys', () => {
    expect(Object.keys(ADAPTER_CAPABILITIES).sort()).toEqual([...PREVIEW_ADAPTER_KINDS].sort());
    expect(Object.values(ADAPTER_CAPABILITIES).every(({ surface }) => PREVIEW_SURFACES.includes(surface))).toBe(true);
    expect([STACK_ICON_KEYS.length, new Set(STACK_ICON_KEYS).size]).toEqual([39, 39]);
  });

  test('a legacy run recipe becomes a Compose config for a Compose command or file, else one web-process service', () => {
    const web = (command: string) => ({ kind: 'web-process', services: [{ name: 'web', command, port: 'auto', entry: true }], devBridge: false });
    const compose = (composeFile: string) => ({ kind: 'web-compose', composeFile, devBridge: false });
    expect([
      legacyRecipeToConfig('  npm run dev '), legacyRecipeToConfig('docker compose up'), legacyRecipeToConfig('docker-compose -f deploy/stack.yml up -d'),
      legacyRecipeToConfig('compose.yaml'), legacyRecipeToConfig('node server.js'),
    ]).toEqual([web('npm run dev'), compose('docker-compose.yml'), compose('deploy/stack.yml'), compose('compose.yaml'), web('node server.js')]);
    for (const recipe of ['npm run dev', 'docker compose up', 'compose.yaml']) expect(previewConfig.safeParse(legacyRecipeToConfig(recipe)).ok).toBe(true);
  });
});

describe('preview-host', () => {
  const projects = [{ id: 'p', name: 'Relay' }];
  const session = '0efb884a-2222-4333-8444-555555555555';

  test('workspace hosts use a short session while slot keys retain the full ID', () => {
    expect(previewSlotKey('p')).toBe('p');
    expect(previewSlotKey('p', session)).not.toBe(previewSlotKey('p', session.slice(0, -1) + '6'));
    expect(previewHostUrl(projects, 'p', 'Example.org')).toBe('https://preview-relay.example.org/');
    expect(parsePreviewHostLabel('preview-relay', projects)).toEqual({ projectId: 'p' });
    expect(workspacePreviewHostUrl(projects, 'p', session, 'Example.org')).toBe('https://preview-relay-0efb884a.example.org/');
    expect(parsePreviewHostLabel('preview-relay-0efb884a', projects)).toEqual({ projectId: 'p', shortSession: '0efb884a' });
  });

  test('long names remain distinct after shortening and fit in one DNS label', () => {
    const name = ' A.B! '.repeat(40);
    const list = [{ id: 'abcd1', name }, { id: 'efgh2', name: name + 'other' }, { id: 'fallback', name: '🚀' }];
    for (const { id } of list) {
      const url = workspacePreviewHostUrl(list, id, session, 'example.org');
      const label = url?.slice('https://'.length, -'.example.org/'.length) ?? '';
      expect(isDnsLabel(label)).toBe(true);
      expect(parsePreviewHostLabel(label, list)).toEqual({ projectId: id, shortSession: '0efb884a' });
    }
  });

  test('a workspace cannot take an existing main host or introduce extra labels', () => {
    const list = [...projects, { id: 'other', name: 'Relay 0efb884a' }];
    expect(workspacePreviewHostUrl(list, 'p', session, 'example.org')).toBeNull();
    expect(parsePreviewHostLabel('preview-relay-0efb884a', list)).toEqual({ projectId: 'other' });
    expect(workspacePreviewHostUrl(projects, 'p', 'bad.name', 'example.org')).toBeNull();
    for (const label of ['preview-relay.0efb884a', 'preview-relay-xyz', 'preview-unknown', 'relay']) {
      expect(parsePreviewHostLabel(label, projects)).toBeNull();
    }
  });
});

describe('launch-package', () => {
  const launch = (command: string, args: string[] = []) => ({ command, args, env: {} });

  test('each built-in adapter names a valid, unpinned npm package', () => {
    for (const [command, name] of Object.entries(BUILT_IN_ADAPTER_PACKAGES)) {
      expect(isValidPackageName('npm', name)).toBe(true);
      expect(name).toBe(`@agentclientprotocol/${command}`);
    }
  });

  test('built-in runners use their installed ACP commands and only fall back to bare adapter packages', () => {
    expect(BUILT_IN_RUNNER_LAUNCHES).toEqual({
      claude: { installed: ['claude-agent-acp'], npx: BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp'] },
      codex: { installed: ['codex-acp'], npx: BUILT_IN_ADAPTER_PACKAGES['codex-acp'] },
      agy: { installed: ['agy', 'acp'], npx: null },
    });
  });

  test('a generic acp launch of Copilot (its program or its npm package) is served as copilot; nothing else is renamed', () => {
    expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('/usr/local/bin/copilot', ['--acp']) })).toBe('copilot');
    expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('npx', ['-y', '@github/copilot@1.2.3', '--acp']) })).toBe('copilot');
    expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('opencode', ['acp']) })).toBe('acp');
    expect(effectiveProviderKey({ providerKey: 'codex', launch: launch('copilot') })).toBe('codex');
  });

  test('an npx or uvx launch names its package, a pinned version and where the argument sits', () => {
    expect(parsePackageSpec(launch('npx', ['-y', '@scope/pkg@1.0.0']))).toEqual({ kind: 'npm', packageName: '@scope/pkg', version: '1.0.0', index: 1 });
    expect(parsePackageSpec(launch('uvx', ['--from', 'tool==2.0', 'tool']))).toEqual({ kind: 'uvx', packageName: 'tool', version: '2.0', index: 1 });
    expect(parsePackageSpec(launch('node', ['x.js']))).toBeNull();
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
});

describe('companions', () => {
  const updater: CompanionImage = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' };
  const signer: CompanionImage = { id: 'signer', label: 'Signer', image: 'acme/native-signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' };
  const problemOf = (companions: readonly CompanionImage[], primary?: string): string | null => {
    const checked = validateCompanionImages(companions, primary);
    return checked.ok ? null : checked.reason;
  };

  test('a valid list is kept normalized: image and label trimmed, verify command trimmed', () => {
    const checked = validateCompanionImages([{ ...updater, label: ' Updater ', image: '/acme/updater/', platforms: ['linux/amd64'], verifyCommand: ' ./verify.sh {{image}} ' }, signer], 'acme/app');
    expect(checked).toEqual({
      ok: true,
      companions: [{ ...updater, platforms: ['linux/amd64'], verifyCommand: './verify.sh {{image}}' }, signer],
    });
  });

  test.each<[string, Partial<CompanionImage>, string]>([
    ['the reserved id', { id: 'primary' }, 'primary image'],
    ['an upper-case id', { id: 'Updater' }, 'id must be'],
    ['an empty label after trimming', { label: '  ' }, 'label'],
    ['a label with a control character', { label: 'a\nb' }, 'label'],
    ['an image with a tag', { image: 'acme/updater:1' }, 'repository path'],
    ['an over-long image', { image: 'a'.repeat(201) }, 'longer than 200'],
    ['a Dockerfile that climbs out', { dockerfile: '../Dockerfile' }, 'inside the repository'],
    ['an absolute context', { context: '/etc' }, 'inside the repository'],
    ['a Windows drive context', { context: 'C:\\x' }, 'inside the repository'],
    ['a context with a NUL', { context: 'a\0b' }, 'inside the repository'],
    ['a stage with a flag prefix', { target: '--x' }, 'build stage'],
    ['two platforms', { platforms: ['linux/amd64', 'linux/arm64'] }, 'exactly 1 entry'],
    ['an empty platform list', { platforms: [] }, 'exactly 1 entry'],
    ['a platform that is not os/arch', { platforms: ['amd64'] }, 'OS/architecture'],
    ['a release tag mode with a fixed tag', { fixedTag: '1' }, 'fixedTag belongs'],
    ['a fixed tag mode without a tag', { tagMode: 'fixed' }, 'needs a fixedTag'],
    ['a fixed tag with an illegal character', { tagMode: 'fixed', fixedTag: 'a b' }, 'needs a fixedTag'],
    ['a fixed tag mode with alsoLatest', { tagMode: 'fixed', fixedTag: '1', alsoLatest: true }, 'alsoLatest belongs'],
    ['on_change without watch paths', { publishPolicy: 'on_change' }, 'needs watchPaths'],
    ['on_change with an empty list', { publishPolicy: 'on_change', watchPaths: [] }, 'needs watchPaths'],
    ['an empty watch list on another policy', { watchPaths: [] }, 'watchPaths takes'],
    ['33 watch paths', { watchPaths: Array.from({ length: 33 }, (_, index) => `p${index}`) }, 'watchPaths takes'],
    ['a rooted watch path', { watchPaths: ['/src'] }, 'watch path'],
    ['a watch path that climbs out', { watchPaths: ['a/../b'] }, 'watch path'],
    ['a backslash watch path that climbs out', { watchPaths: ['a\\..\\b'] }, 'watch path'],
    ['a verify command over 1024 characters', { verifyCommand: 'x'.repeat(1025) }, 'verifyCommand'],
    ['a verify command with a newline', { verifyCommand: 'a\nb' }, 'verifyCommand'],
  ])('refuses %s', (_, change, why) => {
    expect(problemOf([{ ...updater, ...change }])).toContain(why);
  });

  test('refuses a list over the cap and a repeated id', () => {
    const many = Array.from({ length: MAX_COMPANION_IMAGES + 1 }, (_, index) => ({ ...updater, id: `c${index}`, image: `acme/c${index}` }));
    expect(problemOf(many)).toContain(`at most ${MAX_COMPANION_IMAGES}`);
    expect(problemOf(many.slice(0, MAX_COMPANION_IMAGES))).toBeNull();
    expect(problemOf([updater, { ...updater, image: 'acme/other' }])).toContain('used twice');
  });

  test('refuses two images that would push the same tag of one repository', () => {
    expect(problemOf([{ ...updater, image: 'acme/app' }], 'acme/app')).toContain('primary image');
    expect(problemOf([updater, { ...updater, id: 'again' }])).toContain('both push acme/updater:<version>');
    expect(problemOf([{ ...signer, image: 'acme/app', fixedTag: 'latest' }], 'acme/app')).toContain('which a release image also pushes');
    expect(problemOf([{ ...updater, alsoLatest: true }, { ...signer, id: 'late', image: 'acme/updater', fixedTag: 'latest' }])).toContain('which a release image also pushes');
    expect(problemOf([signer, { ...signer, id: 'twin' }])).toContain('both push acme/native-signer:46.2.3');
    // A version-shaped fixed tag on a release image's repository is one a release could push.
    expect(problemOf([{ ...signer, image: 'acme/app' }], 'acme/app')).toContain('acme/app:46.2.3, a version tag the primary image');
    expect(problemOf([{ ...updater, alsoLatest: false }, { ...signer, image: 'acme/updater', fixedTag: 'v1.2.3' }])).toContain('a version tag updater');
  });

  test('allows what does not collide: a fixed tag beside a release image, :latest beside a release image that skips it', () => {
    expect(problemOf([{ ...signer, image: 'acme/app', fixedTag: 'stable' }], 'acme/app')).toBeNull();
    expect(problemOf([{ ...updater, alsoLatest: false }, { ...signer, id: 'late', image: 'acme/updater', fixedTag: 'latest' }])).toBeNull();
    expect(problemOf([updater], 'acme/app')).toBeNull();
  });

  test('the wire schema holds a companion to the strict shape and the same rules', () => {
    expect(companionImageSchema.safeParse({ ...updater, secret: 'x' }).ok).toBe(false);
    expect(companionImagesSchema.safeParse([updater, signer]).ok).toBe(true);
    expect(companionImagesSchema.safeParse([{ ...updater, id: 'primary' }]).ok).toBe(false);
  });

  test('matchesWatchPath takes files, folders and globs over git\'s --no-renames paths', () => {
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
  });

  test('matchesWatchPath reads "." and "./" as the whole repository', () => {
    for (const root of ['.', './']) {
      expect(matchesWatchPath('src/app.ts', [root])).toBe(true);
      expect(matchesWatchPath('README.md', [root])).toBe(true);
      expect(matchesWatchPath('', [root])).toBe(false);
    }
  });

  test('matchesWatchPath stays linear on crafted patterns that backtrack catastrophically in a regular expression', () => {
    const start = performance.now();
    expect(matchesWatchPath(`${'a'.repeat(200)}b`, [`${'*a'.repeat(120)}c`])).toBe(false);
    expect(matchesWatchPath(`${'a/'.repeat(120)}b`, [`${'**/a/'.repeat(40)}c`])).toBe(false);
    expect(matchesWatchPath('a'.repeat(5000), ['*?'.repeat(128)])).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
