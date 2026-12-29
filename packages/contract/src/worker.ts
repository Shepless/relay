// The one language the main Relay server and a remote worker daemon speak: JSON text frames over a single WebSocket that
// the worker opens outward, the capability profile it reports, and a project's choice of where its work runs. Pure.
// The socket is the session (when it closes, both sides drop its jobs), so there are no sequence numbers or acks.

import { MAX_PROJECT_CHECKS, normalizeCheckCwd } from './checks';
import { isId, type JobId, type WorkerId } from './ids';
import { count, runId, runner } from './rpc/common';
import { sandboxCapability } from './sandbox';
import { array, boolean, branded, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Infer, type Schema } from './schema';

const WORKER_PROTOCOL_VERSION = 1;

export const WORKER_LIMITS = {
  /** Characters in one frame: room for a full chunk however JSON escapes it (six characters for one at worst). */
  frame: 512 * 1024,
  /** Characters of process input or output one frame carries; a longer stream is split. */
  chunk: 64 * 1024,
  /** Characters in a pairing code. */
  code: 64,
  tools: 128,
  /** Characters of a sign-in's id, and of one argument of its command. */
  signIn: 64,
  /** Daemon log lines a worker keeps and can send, and characters in one of them. */
  logLines: 500,
  logLine: 1024,
  /** Characters of all the lines of one answer, so it fits a frame however JSON escapes it. */
  logChars: 80_000,
} as const;

/** The AI tools a worker can be signed in to. */
export const WORKER_AI_TOOLS = ['claude', 'codex', 'agy', 'copilot'] as const;
export type WorkerAiTool = (typeof WORKER_AI_TOOLS)[number];

/** The AI tools a worker can run a turn with: the one list the scheduler and the launcher share. */
export const WORKER_RUNNABLE_AI_TOOLS = ['claude', 'codex', 'agy'] as const;
export type WorkerRunnableAiTool = (typeof WORKER_RUNNABLE_AI_TOOLS)[number];

/** The AI tools Relay can install on a worker, from a fixed list of packages the worker knows. */
export const WORKER_INSTALLABLE_AI_TOOLS = ['claude', 'codex', 'agy', 'copilot'] as const;
export type WorkerInstallableAiTool = (typeof WORKER_INSTALLABLE_AI_TOOLS)[number];

/** Everything a worker can be asked to provision: the standard tools, and `browser` for the capability of that name. */
export const WORKER_PROVISIONABLE_TOOLS = ['git', 'python3', 'cargo', 'openscad', 'browser', 'claude', 'codex', 'agy', 'copilot'] as const;
export type WorkerProvisionableTool = (typeof WORKER_PROVISIONABLE_TOOLS)[number];

/** What is installed unasked, or when no tool is named: what every project needs. A language's tools are installed only by name. */
export const WORKER_BASE_PROVISION_TOOLS = ['git', 'browser', 'claude', 'codex', 'agy'] as const satisfies readonly WorkerProvisionableTool[];

/** The only programs a worker runs for a sign-in, argument for argument: the server can ask for nothing else. */
export const WORKER_SIGN_IN_COMMANDS: Readonly<Record<WorkerAiTool, readonly (readonly string[])[]>> = {
  claude: [['auth', 'login', '--claudeai'], ['auth', 'login', '--console'], ['auth', 'login', '--sso'], ['auth', 'status'], ['auth', 'logout']],
  codex: [['login', '--device-auth'], ['logout']],
  agy: [['acp', '--login'], ['logout']],
  copilot: [['login', '--device-code'], ['login']],
};

/** A non-empty string of at most `max` characters. */
const text = (max: number): Schema<string> => refine(string(1), (value) => (value.length <= max ? null : `expected at most ${max} characters`));
const listOf = <T>(item: Schema<T>, max: number): Schema<readonly T[]> =>
  refine(array(item), (items) => (items.length <= max ? null : `expected at most ${max} items`));

export const workerId = branded('worker id', (value: string): value is WorkerId => isId('worker', value));
const jobId = branded('job id', (value: string): value is JobId => isId('job', value));
/** A full lowercase commit hash: never a short one, a branch or anything Git would have to resolve. */
const commitSha = branded('40-character commit hash', (value: string): value is string => /^[0-9a-f]{40}$/.test(value));

/** Where a worker reaches the server: it redeems a pairing code once over HTTP, then opens its WebSocket. */
export const WORKER_PATHS = { pair: '/api/worker/pair', join: '/api/worker/join', link: '/api/worker/link' } as const;

/**
 * Capability fields a server from before them rejects, closing the connection. A worker lists the ones it has in the link
 * URL's `accepts` query (an older server ignores the query), and sends one only once `auth.ok` names it back; an older
 * worker sends no query, so it is never sent an `auth.ok` field it would reject.
 */
export const WORKER_LINK_FEATURES = ['sandbox'] as const;
export const WORKER_LINK_ACCEPTS = 'accepts';

/** Where a worker keeps its pairing on its own machine: `folder` in the user's home unless `variable` names another place. */
export const WORKER_HOME = { variable: 'RELAY_WORKER_HOME', folder: '.relay-worker', pairing: 'credential.json' } as const;

/**
 * The account a Linux worker setup creates. Older setups left `policy` (permanent admin rights) in `file`; setup now writes only
 * `marker` there, and replaces `policy` with it when run again.
 */
export const RELAY_SUDOERS = { file: '/etc/sudoers.d/relay', policy: 'relay ALL=(ALL) NOPASSWD:ALL', marker: '# Relay worker account: setup admin rights removed' } as const;

/** The pairing exchange: the single-use code goes up in the request body, the worker's lasting identity comes back. */
export const workerPairRequest = object({ code: text(WORKER_LIMITS.code) });
export const workerIdentity = object({ workerId, credential: text(256) });
export type WorkerIdentity = Infer<typeof workerIdentity>;

/** A display name for a worker machine, as its owner lists it. */
export const workerName = refine(string(1), (value) => (value.length <= 64 ? null : 'expected at most 64 characters'));

/**
 * The knock-to-join exchange, for a machine nobody has a code for: it asks to join (`request`), shows the check code, then
 * asks again (`poll`, with the secret only it was given) until the owner approves or denies it in Relay.
 */
export const workerJoinRequest = discriminated(
  'op',
  object({ op: literal('request'), name: optional(workerName) }),
  object({ op: literal('poll'), requestId: text(64), secret: text(256) }),
);
export const workerJoinAnswer = discriminated(
  'status',
  object({ status: literal('waiting'), requestId: text(64), secret: text(256), checkCode: text(16), expiresAt: number({ integer: true, min: 0 }) }),
  object({ status: literal('pending') }),
  object({ status: literal('denied') }),
  object({ status: literal('expired') }),
  object({ status: literal('approved'), workerId, credential: text(256) }),
);
export type WorkerJoinRequest = Infer<typeof workerJoinRequest>;
export type WorkerJoinAnswer = Infer<typeof workerJoinAnswer>;

/** A probed tool's or need's name, such as `git` or `openscad`. */
export const toolName = branded('tool name', (value: string): value is string => /^[a-z0-9][a-z0-9._+-]{0,63}$/.test(value));
/** Needs answered by a capability of their own rather than a tool, so no tool may take their names. */
const FEATURES = ['browser', 'webgl'] as const;

/** Whether something passed its probe on the worker (being on PATH alone does not), and if not, why. */
const readiness = { ready: boolean(), problem: optional(text(500)) };
const feature = object(readiness);
/** `signedIn` is reported for the AI tools alone, by a worker that can sign in to them. */
const probedTool = object({ name: toolName, version: optional(text(100)), ...readiness, signedIn: optional(boolean()) });

const tools = refine(listOf(probedTool, WORKER_LIMITS.tools), (list) => {
  const names = list.map((tool) => tool.name);
  if (names.some((name) => (FEATURES as readonly string[]).includes(name))) return `${FEATURES.join(' and ')} are not tool names`;
  return new Set(names).size === names.length ? null : 'a tool is listed twice';
});

/** What a machine reports about itself beyond its tools: carried in its capabilities and shown in the fleet view. */
const workerMachineFacts = {
  /** The IP address or host name the machine connects from. */
  address: optional(text(255)),
  /** Cached project tools (environments) kept on the machine. */
  cachedEnvs: optional(array(object({ projectId: optional(text(64)), projectName: optional(text(128)), key: text(200), sizeBytes: count, updatedAt: number({ integer: true, min: 0 }) }))),
};

/** What a worker found on its own machine. Nothing names who hosts it: placement reads only what was probed. */
/** A Linux worker's administrator rights: none, Relay's old permanent rule, or some other setup. */
export const WORKER_ADMIN_STATES = ['none', 'relay_rule', 'other'] as const;

export const workerCapabilities = object({
  os: text(32),
  arch: text(32),
  cpuCores: number({ integer: true, min: 1 }),
  memoryMb: number({ integer: true, min: 1 }),
  tools,
  /** A headless browser that started and drew a page. */
  browser: feature,
  /** 3D drawing in that browser, in software or hardware. */
  webgl: feature,
  /** The daemon answers `reprobe` and `logs`: an older one would drop its connection on either. */
  diagnostics: optional(boolean()),
  /** The daemon answers `install_tool`: an older one would drop its connection on it. */
  toolInstall: optional(boolean()),
  /** The daemon answers `provision`, and can install `agy`: an older one would drop its connection on either. */
  provision: optional(boolean()),
  /** Whether the worker has no admin rights, Relay's old permanent rule, or some other setup. Reported only by a daemon that answers `drop_admin`. */
  admin: optional(oneOf(WORKER_ADMIN_STATES)),
  /** Whether this machine enforces the safety box for jobs. Present only from a daemon that can run boxed jobs, and sent only to a server whose `auth.ok` accepts it. */
  sandbox: optional(sandboxCapability),
  /** The Relay release the daemon runs; left out by a daemon built from source or from before it reported one, which cannot update itself. */
  version: optional(text(32)),
  ...workerMachineFacts,
});
export type WorkerCapabilities = Infer<typeof workerCapabilities>;

/** Whether `tool` passed its probe on the worker (`browser` is a capability, any other name a probed tool). */
export const isWorkerToolReady = (found: WorkerCapabilities, tool: WorkerProvisionableTool): boolean =>
  (tool === 'browser' ? found.browser.ready : found.tools.some((each) => each.name === tool && each.ready));

/** The tools of `allowed` that did not pass their probe: the one rule for what "Install all missing" would install. */
export const missingInstallableTools = (found: WorkerCapabilities, allowed: readonly WorkerProvisionableTool[]): readonly WorkerProvisionableTool[] =>
  allowed.filter((tool) => !isWorkerToolReady(found, tool));

/** AI tools the owner chose to leave signed out on one machine, each at most once. */
export const workerIgnoredTools = refine(listOf(oneOf(WORKER_RUNNABLE_AI_TOOLS), WORKER_RUNNABLE_AI_TOOLS.length), (tools) =>
  (new Set(tools).size === tools.length ? null : 'a tool is listed twice'));

/** Why a machine runs fewer jobs at once than its hardware allows. */
const WORKER_THROTTLE_REASONS = ['cpu', 'memory', 'pressure'] as const;

/** The fleet view's extra facts about one machine; every one is optional so older answers stay valid. */
export const workerFleetFields = {
  ...workerMachineFacts,
  /** How many jobs it runs at once before any throttling, and why it runs fewer now. */
  baseSlots: optional(count),
  throttleReason: optional(oneOf(WORKER_THROTTLE_REASONS)),
  /** The jobs it is running now. */
  liveJobs: optional(array(object({ projectId: text(64), projectName: text(128), title: text(200), step: text(64), startedAt: number({ integer: true, min: 0 }) }))),
  /** Check reliability: slices whose failing check the owner overruled, and when the machine was last seen. */
  reliability: optional(object({ overruledSlices: count, lastSeenAt: nullable(number({ integer: true, min: 0 })) })),
  /** AI tools the owner chose to leave signed out here. */
  ignoredTools: optional(workerIgnoredTools),
};

/** Live load a worker reports on each heartbeat; optional on the wire so older workers stay valid. */
export const workerTelemetry = object({
  cpuPercent: number({ min: 0, max: 100 }),
  memUsedMb: number({ integer: true, min: 0 }),
  memTotalMb: number({ integer: true, min: 1 }),
  load1m: number({ min: 0 }),
});
export type WorkerTelemetry = Infer<typeof workerTelemetry>;

const checkFolder = branded('normalized repository-relative folder', (value: string): value is string => {
  const folder = normalizeCheckCwd(value);
  return folder.ok && folder.cwd === value;
});

/** What a job runs. A check brings its commands; an agent turn names only the tool, launched with the worker's own settings. */
const work = discriminated(
  'kind',
  object({
    kind: literal('check'),
    checks: refine(listOf(object({ cwd: checkFolder, command: text(4000) }), MAX_PROJECT_CHECKS), (checks) => (checks.length > 0 ? null : 'expected a check')),
    timeoutMs: number({ integer: true, min: 1 }),
  }),
  object({ kind: literal('agent'), runner }),
);

/** A check job's files in its job folder: too large for a frame, the first three go to the worker and `result` comes back. */
export const WORKER_CHECK_FILES = { input: 'input.json', bundle: 'source.bundle', staged: 'staged.bin', result: 'result.json' } as const;
/** The folder of a project's data that holds one folder per remote job, named by its id: the engine fills it, the server serves it. */
export const WORKER_JOBS_FOLDER = 'worker-jobs';

/** How a job's working folder is set up. */
const jobSetup = {
  /** The project the job belongs to, so the worker can name the tools it saves. */
  projectId: optional(text(64)),
  /** Set only when the project's safety-box switch is on and this worker reported it can enforce one (an older worker rejects the key). */
  sandbox: optional(boolean()),
  recipe: object({ install: array(string()), link: array(string()), copy: array(string()) }),
  /** The recipe's `copy` and `link` files, in the order their contents follow each other in the `staged` file. */
  staged: array(object({ path: string(1), kind: oneOf(['file', 'executable', 'folder']), size: count })),
};

/** What a check job needs beyond its `job.start` frame. */
export const workerCheckInput = object({
  parallel: boolean(),
  idleTimeoutMs: optional(number({ integer: true, min: 1 })),
  changedFiles: optional(array(string())),
  ...jobSetup,
});
export type WorkerCheckInput = Infer<typeof workerCheckInput>;

/** An agent job's files in its job folder; `result` is the bundle of the commits it sends back. */
export const WORKER_AGENT_FILES = { input: 'input.json', bundle: 'source.bundle', staged: 'staged.bin', result: 'result.bundle' } as const;

/** A file name with no folder part, as the job file routes accept it. */
const jobFileName = branded('job file name', (value: string): value is string => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value));

/** What an agent job needs beyond its `job.start` frame. */
export const workerAgentInput = object({
  ...jobSetup,
  /** Files the prompt names, fetched from the job's folder into `../inputs` beside the working folder. */
  inputs: array(jobFileName),
  /** How to commit what the turn leaves, and as whom; left out for a turn whose work is not kept (a review). */
  commit: optional(object({
    message: string(1), name: string(1), email: string(1),
    /** Git's ignore rules that live outside the tracked files there, so the same paths stay out of the commit here. */
    exclude: string(),
  })),
});
export type WorkerAgentInput = Infer<typeof workerAgentInput>;

/** The most one capture report names: the runner's own capture limit, and enough issues to act on. */
export const WORKER_CAPTURE_LIMITS = { captures: 12, issues: 200, detail: 500 } as const;

/** A `visual_qa` run the main computer asks of the worker whose turn called it. The worker's runner judges the values. */
const workerCaptureRequest = object({
  target: text(2000),
  /** A saved design, which only the main computer has: the job file holding it. */
  design: optional(jobFileName),
  title: optional(text(500)),
  viewports: optional(listOf(string(), 8)),
  tints: optional(listOf(string(), 16)),
  tintAttr: optional(string()),
  fullPage: optional(boolean()),
  waitForSelector: optional(string()),
});
export type WorkerCaptureRequest = Infer<typeof workerCaptureRequest>;

/** The job file a worker sends capture `captureId`'s report or screenshot `name` back as. */
export const workerCaptureFile = (captureId: number, name: string): string => `capture-${captureId}-${name}`;

/** How a worker's capture ended, sent back as the job file `workerCaptureFile(id, 'report.json')`. */
export const workerCaptureReport = object({
  error: optional(object({ code: oneOf(['browser_unavailable', 'invalid_request', 'capture_failed']), detail: string() })),
  captures: listOf(object({ viewport: oneOf(['desktop', 'mobile']), tint: nullable(string()), file: jobFileName }), WORKER_CAPTURE_LIMITS.captures),
  issues: listOf(object({
    kind: string(), viewport: nullable(oneOf(['desktop', 'mobile'])), tint: nullable(string()), selector: string(), detail: string(),
  }), WORKER_CAPTURE_LIMITS.issues),
});
export type WorkerCaptureReport = Infer<typeof workerCaptureReport>;

const measured = nullable(number({ min: 0 }));
/** How a check job's commands ended, in order. A log stays on the worker, so none is named. */
export const workerCheckReport = object({
  ran: listOf(object({
    check: object({ cwd: checkFolder, command: string(1) }),
    result: object({
      passed: boolean(),
      classification: oneOf(['passed', 'tests_failed', 'did_not_run', 'timed_out']),
      exitCode: nullable(number({ integer: true })),
      signal: nullable(string(1)),
      output: string(),
      summary: string(),
      counts: nullable(object({ passed: count, failed: count })),
      durationMs: number({ min: 0 }),
      telemetry: optional(object({
        leaseWaitMs: measured, cpuBudget: measured, cpuMs: measured, peakRssMb: measured, peakProcs: measured, hostLoadBefore: measured, hostLoadPeak: measured,
      })),
    }),
  }), MAX_PROJECT_CHECKS),
  /** A folder failed only because another ran beside it. */
  collided: boolean(),
});
export type WorkerCheckReport = Infer<typeof workerCheckReport>;

/** Pairs a diagnostics answer with its question. */
const requestId = text(64);
/** Recent daemon log lines, oldest first; `truncated` says older ones exist that are not among them. */
export const workerLogFields = {
  lines: refine(array(refine(string(), (line) => (line.length <= WORKER_LIMITS.logLine ? null : 'line too long'))), (lines) =>
    (lines.length <= WORKER_LIMITS.logLines && lines.reduce((sum, line) => sum + line.length, 0) <= WORKER_LIMITS.logChars ? null : 'too many log lines')),
  truncated: boolean(),
};
/** How many log lines to ask for. */
export const workerLogCount = number({ integer: true, min: 1, max: WORKER_LIMITS.logLines });
const captureId = number({ integer: true, min: 1 });
const chunk = text(WORKER_LIMITS.chunk);
const signInId = text(WORKER_LIMITS.signIn);
const aiTool = oneOf(WORKER_AI_TOOLS);
const installableTool = oneOf(WORKER_INSTALLABLE_AI_TOOLS);
const provisionableTool = oneOf(WORKER_PROVISIONABLE_TOOLS);
/** The most tools one provisioning request names or answers. */
const MAX_PROVISIONED = 16;
export const workerProvisionTools = listOf(provisionableTool, MAX_PROVISIONED);
/** How provisioning ended for each tool. */
export const workerProvisionResults = listOf(
  object({ tool: provisionableTool, status: oneOf(['installed', 'already_ready', 'failed']), error: nullable(text(500)) }),
  MAX_PROVISIONED,
);

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** `text` in pieces one frame each can carry, never splitting a surrogate pair. */
export function* workerChunks(text: string): Generator<string> {
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + WORKER_LIMITS.chunk, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
    yield text.slice(at, end);
    at = end;
  }
}

/** The routes of the tool bridge (`relay-mcp`'s POSTs) a worker may forward. */
export const WORKER_TOOL_PATHS = ['/info', '/list', '/call'] as const;
export type WorkerToolPath = (typeof WORKER_TOOL_PATHS)[number];

/** One piece of a forwarded tool call or of its answer; `last` ends the body. */
const toolPiece = { jobId, callId: number({ integer: true, min: 1 }), chunk, last: boolean() };

/** Sent by the worker. `auth` is the first frame of a connection: the credential never rides the URL. */
const workerFrame = discriminated(
  'type',
  object({ type: literal('auth'), protocol: literal(WORKER_PROTOCOL_VERSION), workerId, credential: text(256), capabilities: workerCapabilities }),
  // Older workers omit telemetry and stay valid. The reverse does not hold: a server from before telemetry rejects this
  // strict frame and drops the worker, so update the server before its workers.
  object({ type: literal('heartbeat'), telemetry: optional(workerTelemetry) }),
  object({ type: literal('job.output'), jobId, stream: oneOf(['stdout', 'stderr']), chunk }),
  /** A tool call the job's AI tool made, with its session's token; the main computer answers it. */
  object({ type: literal('job.tool'), ...toolPiece, path: oneOf(WORKER_TOOL_PATHS), token: text(256) }),
  /** Capture `captureId` is over and whatever it made has been sent as job files. */
  object({ type: literal('job.captured'), jobId, captureId }),
  /** A job's end, bound to the commit it started from. `resultCommit` is what it produced, null when it wrote nothing. */
  object({
    type: literal('job.done'),
    jobId,
    status: oneOf(['succeeded', 'failed', 'cancelled']),
    inputCommit: commitSha,
    resultCommit: nullable(commitSha),
    exitCode: nullable(number({ integer: true })),
    error: optional(text(2000)),
  }),
  object({ type: literal('signin.output'), signInId, stream: oneOf(['stdout', 'stderr']), chunk }),
  object({ type: literal('signin.exit'), signInId, code: nullable(number({ integer: true })) }),
  /** Answers `signin.check` with everything the worker now knows about itself. */
  object({ type: literal('signin.checked'), signInId, capabilities: workerCapabilities }),
  /** Answers `reprobe` with what a fresh scan of the machine found; also sent unasked when an AI tool's sign-in fails in a job. */
  object({ type: literal('reprobed'), requestId, capabilities: workerCapabilities }),
  /** Answers `logs`; the worker has already scrubbed secrets from every line. */
  object({ type: literal('logs_result'), requestId, ...workerLogFields }),
  /** Answers `install_tool`, whether or not it worked, with what a fresh scan then found. */
  object({ type: literal('tool_installed'), requestId, tool: installableTool, ok: boolean(), error: nullable(text(500)), capabilities: workerCapabilities }),
  /** Answers `provision` once every tool has been tried, with what a fresh scan then found. */
  object({ type: literal('provision_result'), requestId, ok: boolean(), results: workerProvisionResults, capabilities: workerCapabilities }),
  /** Answers `drop_admin`, with what a fresh scan then found. */
  object({ type: literal('admin_dropped'), requestId, ok: boolean(), error: nullable(text(500)), capabilities: workerCapabilities }),
  /** Answers `update`. `retryable` says trying again later may work (the release is still being published, or jobs are running). A successful update is answered `ok` just before the daemon restarts into the new release. */
  object({ type: literal('update_result'), requestId, ok: boolean(), error: nullable(text(500)), retryable: optional(boolean()) }),
);
export type WorkerFrame = Infer<typeof workerFrame>;

/** Sent by the server, over the connection the worker opened. */
const serverFrame = discriminated(
  'type',
  /** `accepts` lists the `WORKER_LINK_FEATURES` the worker asked about that this server takes; left out when none. */
  object({ type: literal('auth.ok'), accepts: optional(listOf(oneOf(WORKER_LINK_FEATURES), WORKER_LINK_FEATURES.length)) }),
  /** `runId` lets a worker keep one working folder for a run's jobs. */
  object({ type: literal('job.start'), jobId, runId, inputCommit: commitSha, work }),
  object({ type: literal('job.input'), jobId, chunk }),
  object({ type: literal('job.cancel'), jobId }),
  /** Runs Visual QA in the agent job's working folder; `job.captured` follows. */
  object({ type: literal('job.capture'), jobId, captureId, request: workerCaptureRequest }),
  /** Ends an agent job's AI tool and has the worker send its work back; `job.done` follows. */
  object({ type: literal('job.finish'), jobId }),
  /** One of `WORKER_SIGN_IN_COMMANDS`, run for as long as this connection lasts. */
  object({ type: literal('signin.run'), signInId, tool: aiTool, args: listOf(text(WORKER_LIMITS.signIn), 8) }),
  object({ type: literal('signin.input'), signInId, chunk }),
  object({ type: literal('signin.cancel'), signInId }),
  /** Asks whether the tool is signed in now. */
  object({ type: literal('signin.check'), signInId, tool: aiTool }),
  /** Probes the machine again now, whatever the age of the last answer. */
  object({ type: literal('reprobe'), requestId }),
  /** Asks for the daemon's latest log lines. */
  object({ type: literal('logs'), requestId, lines: workerLogCount }),
  /** Installs one of `WORKER_INSTALLABLE_AI_TOOLS` into the worker's own tools folder; `tool_installed` follows. */
  object({ type: literal('install_tool'), requestId, tool: installableTool }),
  /** Installs whichever of `tools` are missing, every `WORKER_PROVISIONABLE_TOOLS` one when left out (the server always names them); `provision_result` follows. */
  object({ type: literal('provision'), requestId, tools: optional(workerProvisionTools) }),
  /** Replaces Relay's old permanent admin rule on this worker with its marker; `admin_dropped` follows. */
  object({ type: literal('drop_admin'), requestId }),
  /** Has an idle worker download, verify and switch to Relay release `version`, then restart. */
  object({ type: literal('update'), requestId, version: text(32) }),
  object({ type: literal('job.tool.result'), ...toolPiece, status: number({ integer: true }) }),
);
export type ServerFrame = Infer<typeof serverFrame>;

/** The frames about one job: what an engine and a worker say to each other, the server passing them on between IPC and the link. */
export type WorkerJobFrame = Extract<WorkerFrame, { type: `job.${string}` }>;
export type ServerJobFrame = Extract<ServerFrame, { type: `job.${string}` }>;
const jobOnly = (frame: { readonly type: string }): string | null => (frame.type.startsWith('job.') ? null : 'expected a job frame');
export const workerJobFrame = refine(workerFrame, jobOnly) as Schema<WorkerJobFrame>;
export const serverJobFrame = refine(serverFrame, jobOnly) as Schema<ServerJobFrame>;

type FrameResult<T> = { readonly ok: true; readonly frame: T } | { readonly ok: false; readonly reason: string };

/** Reads one received frame. The reason names what is wrong and where, never a received value such as a credential. */
function parseFrame<T>(schema: Schema<T>, data: string): FrameResult<T> {
  if (data.length > WORKER_LIMITS.frame) return { ok: false, reason: 'frame too large' };
  let input: unknown;
  try {
    input = JSON.parse(data);
  } catch {
    return { ok: false, reason: 'frame is not JSON' };
  }
  const result = schema.safeParse(input);
  if (result.ok) return { ok: true, frame: result.value };
  return { ok: false, reason: result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ').slice(0, 500) };
}

/** What the server reads from a worker. */
export const parseWorkerFrame = (data: string): FrameResult<WorkerFrame> => parseFrame(workerFrame, data);
/** What a worker reads from the server. */
export const parseServerFrame = (data: string): FrameResult<ServerFrame> => parseFrame(serverFrame, data);
