import { RPC_CATALOG, type RpcInput, type RpcName, type RpcOutput } from './rpc/catalog';
import { GITHUB_ALERT_KINDS, INBOX_ALERT_KEYS, INBOX_PRIORITIES } from './inbox-policy';
import { PROBLEM_REASONS } from './owner-problems';
import { INBOX_HEAD_CAP, inboxHead, projectInbox, type InboxItem } from './rpc/inbox';
import { count, modelAvailability, name, none, pressureLevel, runner, runId, sessionId, timestamp, workflowSchema } from './rpc/common';
import { USAGE_ROLES } from './rpc/global';
import { webhookStatus } from './github-webhooks';
import { MCP_ROLE_SCOPES, resolvedMcpServer } from './mcp';
import { previewSurface } from './preview-config';
import { anyOf, array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, record, refine, string, type Infer, type LiteralSchema, type ObjectSchema, type Schema } from './schema';
import { streamDelta, streamSub, streamUnsub } from './streams';
import { projectSummary, viewPatch, viewSub, viewUnsub } from './views';
import { serverJobFrame, WORKER_RUNNABLE_AI_TOOLS, workerJobFrame } from './worker';

/**
 * The server–engine IPC: the only way the server reaches a project's engine. Each side sends one discriminated union,
 * checked on receipt, so a message is either one of these or refused.
 */

type RpcCall = { [N in RpcName]: { readonly name: N; readonly input: RpcInput<N> } }[RpcName];
type RpcAnswer = { [N in RpcName]: { readonly name: N; readonly output: RpcOutput<N> } }[RpcName];

type NamedOption = ObjectSchema<{ readonly name: LiteralSchema<string>; readonly [field: string]: Schema<unknown> }>;

/**
 * One option per procedure of `rpcs` (and each of `more`), told apart by `name`; the union is built from the procedures
 * that `T` maps, so its type is `T`.
 */
function byProcedure<T>(rpcs: readonly RpcName[], option: (rpc: RpcName) => NamedOption, ...more: NamedOption[]): Schema<T> {
  const [first, ...rest] = [...rpcs.map(option), ...more];
  if (first === undefined) throw new Error('no procedure to tell apart');
  return discriminated('name', first, ...rest) as Schema<unknown> as Schema<T>;
}

const EVERY_RPC = Object.keys(RPC_CATALOG) as RpcName[];

/** A procedure with its checked input, and the answer with its checked output. */
const rpcCall = byProcedure<RpcCall>(EVERY_RPC, (rpc) => object({ name: literal(rpc), input: RPC_CATALOG[rpc].input }));
const rpcAnswer = byProcedure<RpcAnswer>(EVERY_RPC, (rpc) => object({ name: literal(rpc), output: RPC_CATALOG[rpc].output }));

/** Pairs an RPC answer with its call. */
const callId = count;

/** `code` and `message` stay for older pages; a newer engine adds the reason, named values and raw detail the page words itself. */
const rpcError = object({
  code: oneOf(['invalid', 'notFound', 'conflict', 'failed']),
  message: string(),
  reason: optional(oneOf(PROBLEM_REASONS)),
  params: optional(record(anyOf(string(), number()))),
  detail: optional(string()),
});

/** An RPC's answer or refusal, as the engine sends it to the server and the server relays it to the tab that called. */
const rpcAnswered = object({ type: literal('rpc.answer'), callId, answer: rpcAnswer });
const rpcRefused = object({ type: literal('rpc.error'), callId, error: rpcError });

/** Which cross-project cap a lease counts against. */
const leaseKind = oneOf(['agent', 'chat', 'test']);

/** What a job needs of the machine it runs on (see `matchMachine`); a request without it may run anywhere. */
const machineNeed = object({ os: array(string(1)), arch: optional(array(string(1))), labels: optional(array(string(1))) });

/** Why no machine fits a lease's `need`: the closest any came, and the labels it lacked. */
const noMatchDetail = object({
  cause: oneOf(['none_connected', 'offline', 'missing_label', 'worker_outdated', 'unsupported_os']),
  missing: optional(array(string(1))),
});

/**
 * What a granted lease may use, as the server's governor sized it: whole cores (and which, for `taskset -c`), an
 * optional memory cap, the `nice` (0–19, unprivileged) and `ionice` class to run at, and the host's load when granted.
 */
const resourceBudget = object({
  cpuCores: number({ integer: true, min: 1 }),
  /** A CPU list as `taskset -c` takes it (`0-3,6`). */
  cpuSet: optional(string(1)),
  memoryMb: optional(number({ integer: true, min: 1 })),
  nice: number({ integer: true, min: 0, max: 19 }),
  ioniceClass: optional(oneOf(['best-effort', 'idle'])),
  hostLoad1m: number({ min: 0 }),
  hostCpuPercent: number({ min: 0, max: 100 }),
  pressure: pressureLevel,
});

/**
 * An agent's `preview_*` tool call, which the engine forwards to the server's preview manager. Each tool takes its
 * `input` and is answered with its `output`, correlated by `callId` like a relayed RPC.
 */
const previewTool = <const T extends string, I, O>(tool: T, input: Schema<I>, output: Schema<O>) => ({
  command: object({ tool: literal(tool), input }),
  answer: object({ tool: literal(tool), output }),
});

const previewStatus = previewTool('status', RPC_CATALOG['preview.status'].input, RPC_CATALOG['preview.status'].output);
const previewLogs = previewTool('logs', RPC_CATALOG['preview.logs'].input, RPC_CATALOG['preview.logs'].output);
const previewSnapshot = previewTool('snapshot', object({ path: optional(name) }), object({ url: name, snapshot: string() }));
/** Where the running web preview answers on this host (loopback), for the engine's own headless browser; null when none runs. */
const previewUpstream = previewTool(
  'upstream', none,
  object({ upstream: nullable(name), url: nullable(name), surface: previewSurface, target: nullable(object({ branch: nullable(name), path: name })) }),
);
const previewExec = previewTool(
  'exec',
  object({ service: name, command: name }),
  object({ exitCode: number({ integer: true }), output: string() }),
);
const previewControl = previewTool('control', RPC_CATALOG['preview.control'].input, RPC_CATALOG['preview.control'].output);

const previewCommand = discriminated(
  'tool',
  previewStatus.command, previewLogs.command, previewSnapshot.command, previewUpstream.command, previewExec.command, previewControl.command,
);
const previewAnswer = discriminated(
  'tool',
  previewStatus.answer, previewLogs.answer, previewSnapshot.answer, previewUpstream.answer, previewExec.answer, previewControl.answer,
);

/**
 * The host procedures an engine may call for its agents' tools; any other is refused on receipt (default-deny). The
 * server answers each for the calling engine's own project only. Running the host (`global.server.act`), adding,
 * browsing or restarting projects, and replacing a model across every project stay the owner's alone.
 */
const HOST_RPCS = [
  'global.settings.get',
  'global.settings.set',
  'global.subscriptions.registry',
  'global.subscriptions.change',
  'global.subscriptions.probe',
  'global.subscriptions.signIn',
  'global.workflows.list',
  'global.workflows.change',
  'global.projects.remove',
  'global.projects.setIcon',
  'global.projects.rename',
  'global.server.status',
  'global.rules',
  'global.host.access',
  'global.host.environment',
  'global.usage.summary',
  'global.workers',
  'integrations.connections',
  'integrations.mcp',
  'integrations.mcpBindings',
  'preview.configure',
  'preview.detect',
] as const satisfies readonly RpcName[];
type HostRpc = (typeof HOST_RPCS)[number];

/**
 * A registry release's sidecar job (engine-only, never in the browser `RPC_CATALOG`): the server hands `start` to the
 * updater, which alone holds the Docker socket, to build or push `image`; `poll` and `cancel` reach it by `jobId`.
 * `idempotencyKey` makes a repeated `start` answer the job already begun rather than begin another.
 */
const releaseJobPhase = oneOf(['build', 'verify', 'push']);

/** `item`s, at least one and at most `max`: the bounds of a release job's tags and platforms and a probe's targets. */
const listOf = <T>(item: Schema<T>, max: number): Schema<readonly T[]> =>
  refine(array(item), (items) => (items.length >= 1 && items.length <= max ? null : `expected 1 to ${max} items`));
const releaseJobInput = discriminated(
  'op',
  object({
    op: literal('start'),
    idempotencyKey: name,
    phase: releaseJobPhase,
    registry: name,
    image: name,
    version: name,
    commitId: name,
    dockerfile: optional(name),
    context: optional(name),
    /** A clean detached worktree of the project at `commitId` to build from; omitted, the sidecar builds from a `git archive` of the commit. */
    worktreePath: optional(name),
    /** The stored registry connection whose credentials the server resolves for this job; only its id crosses IPC, never a secret. A `verify` job never gets credentials: the server ignores the connection for it. */
    connectionId: optional(name),
    /** Which of the release's images this job is for; `primary` when omitted. Companion jobs of one release differ by it. */
    imageId: optional(name),
    /** The tags the image carries, 1 to 4; `[version, 'latest']` when omitted. The first names the image to verify and read the digest of. */
    tags: optional(listOf(name, 4)),
    /** Whether the build passes `RELAY_VERSION` (`true` when omitted); `false` for an image with fixed tags. */
    includeVersionArg: optional(boolean()),
    /** The Dockerfile stage to build (`--target`). */
    target: optional(name),
    /** The platforms to build for, 1 to 4 (`--platform`). */
    platforms: optional(listOf(name, 4)),
    /** The owner's command a `verify` job runs against the built image, in the build's source, with `{{image}}` the image reference; refused on any other phase. */
    verifyCommand: optional(name),
    /** Whether a push removes older semver tags but the newest three (`true` unless `includeVersionArg` is `false`). */
    pruneOldTags: optional(boolean()),
  }),
  object({ op: literal('poll'), jobId: name }),
  object({ op: literal('cancel'), jobId: name }),
);
/** Where a sidecar job stands, with the pushed or built image's digest once known and the tail of its output. */
const releaseJobOutput = object({
  jobId: name,
  phase: releaseJobPhase,
  status: oneOf(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  image: name,
  digest: nullable(name),
  outputTail: string(),
  error: nullable(string()),
  durationMs: nullable(count),
});
type ReleaseJobInput = Infer<typeof releaseJobInput>;

/**
 * Whether tags exist in a registry (engine-only, never in the browser `RPC_CATALOG`): the server probes `registry` as
 * the named connection's owner would, or anonymously with none. Each target answers `exists`, `missing` or `error`, so a
 * registry that could not say is never taken for an unpublished tag.
 */
const releaseProbeInput = object({
  registry: name,
  connectionId: optional(name),
  targets: listOf(object({ id: name, image: name, tag: name }), 17),
});
const releaseProbeOutput = object({
  results: array(object({
    id: name,
    image: name,
    tag: name,
    status: oneOf(['exists', 'missing', 'error']),
    digest: nullable(name),
    error: nullable(string()),
  })),
});
type ReleaseProbeInput = Infer<typeof releaseProbeInput>;
type ReleaseProbeOutput = Infer<typeof releaseProbeOutput>;
export type ReleaseJobOutput = Infer<typeof releaseJobOutput>;

/** The most server ids one `host.mcp.resolve` call carries; a caller with more resolves them in batches. */
export const MCP_RESOLVE_BATCH = 32;

/**
 * The external MCP servers an engine is about to open a session with, unsealed (engine-only, never in `RPC_CATALOG`).
 * Plaintext crosses IPC only in this answer; the server answers for the calling engine's own project alone.
 */
const mcpResolveInput = object({
  serverIds: refine(array(name), (ids) => (ids.length >= 1 && ids.length <= MCP_RESOLVE_BATCH ? null : `expected 1 to ${MCP_RESOLVE_BATCH} server ids`)),
});
const mcpResolveOutput = object({ servers: array(resolvedMcpServer) });
type McpResolveInput = Infer<typeof mcpResolveInput>;
type McpResolveOutput = Infer<typeof mcpResolveOutput>;

/** Most pull requests one `host.github.pulls` observe call carries (the host's `ownersOf` lookup limit). */
const GITHUB_PULLS_OBSERVE_MAX = 100;

const githubPullRef = { prNumber: number({ integer: true, min: 1 }), title: string(), url: string(), branch: string() };
/**
 * Who watches a page of open pull requests, and the owner's one-click Own (engine-only, never in `RPC_CATALOG`).
 * The server answers for the calling project alone; there is deliberately no way to stop owning.
 */
const githubPullsInput = discriminated(
  'op',
  object({
    op: literal('observe'),
    repo: name,
    pulls: refine(array(object({ ...githubPullRef, mine: boolean() })), (p) => (p.length <= GITHUB_PULLS_OBSERVE_MAX ? null : `expected at most ${GITHUB_PULLS_OBSERVE_MAX} pull requests`)),
  }),
  object({ op: literal('alerts') }),
  object({ op: literal('own'), repo: name, pull: object(githubPullRef) }),
);
const githubPullsOutput = discriminated(
  'op',
  object({
    op: literal('observed'),
    watching: boolean(),
    owners: array(object({ projectId: name, prNumber: number({ integer: true, min: 1 }), linked: boolean(), adopted: boolean() })),
  }),
  object({
    op: literal('alerts'),
    alerts: array(object({
      kind: oneOf(GITHUB_ALERT_KINDS), prNumber: githubPullRef.prNumber, fingerprint: name,
      title: string(), subtitle: string(), url: githubPullRef.url, occurredAt: timestamp,
    })),
  }),
  object({ op: literal('owned') }),
  object({ op: literal('refused'), block: oneOf(['alerts_off', 'owned_elsewhere'] as const) }),
);
type GithubPullsInput = Infer<typeof githubPullsInput>;
type GithubPullsOutput = Infer<typeof githubPullsOutput>;

/**
 * The calling project's repository webhook: its state, the owner's re-register and remove (engine-only, never in `RPC_CATALOG`).
 * There is deliberately no `repo` field: the server resolves the repository from the calling project alone.
 */
const githubWebhookInput = discriminated(
  'op',
  object({ op: literal('get'), refresh: optional(boolean()) }),
  object({ op: literal('register') }),
  object({ op: literal('remove') }),
);
type GithubWebhookInput = Infer<typeof githubWebhookInput>;
type GithubWebhookOutput = Infer<typeof webhookStatus>;

// The authenticated channel supplies the project. Open and snoozed pages advance independently.
const positionFields = { priority: oneOf(INBOX_PRIORITIES), occurredAt: timestamp, kind: name, entityId: name, occurrence: name };
const openPosition = object(positionFields);
const snoozedPosition = object({ ...positionFields, until: timestamp });
const hostInboxInput = object({
  limit: optional(number({ integer: true, min: 1, max: INBOX_HEAD_CAP })),
  after: optional(openPosition), snoozedAfter: optional(snoozedPosition),
});

// The public Inbox exposes its item validator through the items array. Keep its action and capability checks.
const inboxItems = projectInbox.shape.items;
const hostItem: Schema<InboxItem> = {
  optional: false,
  check(input, path) {
    const result = inboxItems.check([input], path);
    return result.ok ? { ok: true, value: result.value[0]! } : result;
  },
  safeParse(input) { return this.check(input, '$'); },
  parse(input) { return inboxItems.parse([input])[0]!; },
};
const hostEntry = { projectId: optional(name), item: hostItem };
const hostInboxOutput = object({
  counts: object({ open: count, snoozed: count }),
  items: array(object({ ...hostEntry, url: optional(githubPullRef.url), prNumber: optional(githubPullRef.prNumber), fingerprint: optional(name) })),
  snoozed: array(object({ ...hostEntry, until: timestamp })),
  next: nullable(openPosition), snoozedNext: nullable(snoozedPosition),
});

type HostCall =
  | { [N in HostRpc]: { readonly name: N; readonly input: RpcInput<N> } }[HostRpc]
  | { readonly name: 'host.release.job'; readonly input: ReleaseJobInput }
  | { readonly name: 'host.release.probe'; readonly input: ReleaseProbeInput }
  | { readonly name: 'host.mcp.resolve'; readonly input: McpResolveInput }
  | { readonly name: 'host.inbox'; readonly input: Infer<typeof hostInboxInput> }
  | { readonly name: 'host.github.pulls'; readonly input: GithubPullsInput }
  | { readonly name: 'host.github.webhook'; readonly input: GithubWebhookInput };
type HostAnswer =
  | { [N in HostRpc]: { readonly name: N; readonly output: RpcOutput<N> } }[HostRpc]
  | { readonly name: 'host.release.job'; readonly output: ReleaseJobOutput }
  | { readonly name: 'host.release.probe'; readonly output: ReleaseProbeOutput }
  | { readonly name: 'host.mcp.resolve'; readonly output: McpResolveOutput }
  | { readonly name: 'host.inbox'; readonly output: Infer<typeof hostInboxOutput> }
  | { readonly name: 'host.github.pulls'; readonly output: GithubPullsOutput }
  | { readonly name: 'host.github.webhook'; readonly output: GithubWebhookOutput };

const hostCall = byProcedure<HostCall>(
  HOST_RPCS,
  (rpc) => object({ name: literal(rpc), input: RPC_CATALOG[rpc].input }),
  object({ name: literal('host.release.job'), input: releaseJobInput }),
  object({ name: literal('host.release.probe'), input: releaseProbeInput }),
  object({ name: literal('host.mcp.resolve'), input: mcpResolveInput }),
  object({ name: literal('host.inbox'), input: hostInboxInput }),
  object({ name: literal('host.github.pulls'), input: githubPullsInput }),
  object({ name: literal('host.github.webhook'), input: githubWebhookInput }),
);
const hostAnswer = byProcedure<HostAnswer>(
  HOST_RPCS,
  (rpc) => object({ name: literal(rpc), output: RPC_CATALOG[rpc].output }),
  object({ name: literal('host.release.job'), output: releaseJobOutput }),
  object({ name: literal('host.release.probe'), output: releaseProbeOutput }),
  object({ name: literal('host.mcp.resolve'), output: mcpResolveOutput }),
  object({ name: literal('host.inbox'), output: hostInboxOutput }),
  object({ name: literal('host.github.pulls'), output: githubPullsOutput }),
  object({ name: literal('host.github.webhook'), output: webhookStatus }),
);

// The authenticated child channel supplies the project. Preview sequences are host-wide, so gaps are valid.
const positiveId = number({ integer: true, min: 1, max: Number.MAX_SAFE_INTEGER });
const previewFailure = object({
  sequence: positiveId,
  occurredAt: timestamp,
  detail: refine(string(), (detail) => {
    // Match the host store's UTF-8 byte limit without depending on Node or browser APIs.
    let bytes = 0;
    for (const character of detail) {
      const code = character.codePointAt(0)!;
      bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
      if (bytes > 2048) return 'preview detail exceeds 2048 bytes';
    }
    return null;
  }),
});
const previewPage = refine(listOf(previewFailure, 32), (page) =>
  page.every((item, i) => i === 0 || item.sequence > page[i - 1]!.sequence) ? null : 'expected increasing preview sequences');
const pullSync = { repo: name, prNumber: positiveId, generation: positiveId };
const wakeSchedule = { nextScheduleAt: nullable(timestamp), hasPreviewTrigger: boolean() };

/** Sent by the server: lifecycle, the host's snapshots, lease answers, preview tool and host call answers, and the client calls and subscriptions it forwards. */
export const serverToEngine = discriminated(
  'type',
  /** `usageWatermark`: which turns the host's token ledger already counts for this project, so the engine backfills only the rest. */
  object({
    type: literal('lifecycle.wake'),
    projectId: name,
    usageWatermark: optional(object({ lastTurnId: count, alreadyCountedTurnIds: array(count) })),
  }),
  object({ type: literal('lifecycle.drain'), reason: oneOf(['idle', 'restart', 'update']) }),
  object({ type: literal('lifecycle.shutdown') }),
  /** `maxParallelSlices`: the slices one project may build at once, as the host's governor sized it (read-only). */
  object({ type: literal('snapshot.config'), config: RPC_CATALOG['global.settings.get'].output, maxParallelSlices: optional(number({ integer: true, min: 1 })) }),
  /**
   * Decrypted per-subscription environment secrets pushed over private server→engine IPC.
   * Held ONLY in engine memory; never persisted to `project.db`, never exposed via views or Lead tools.
   */
  object({ type: literal('snapshot.secrets'), secrets: record(record(string())) }),
  object({ type: literal('snapshot.quota'), quota: RPC_CATALOG['global.subscriptions.list'].output }),
  /** Wakes work held on usage for `subscriptionId` (or for every subscription) at once: the owner chose to carry on. */
  object({ type: literal('quota.carryOn'), subscriptionId: optional(name) }),
  object({ type: literal('handoff.previews'), failures: previewPage }),
  object({ type: literal('handoff.pull'), ...pullSync }),
  /** A linked pull request was merged or closed on GitHub: settle the project's open pull requests now. */
  object({ type: literal('github.syncPullRequests') }),
  /** The project's effective workflows (its overrides over the host's), with the host's model catalog for preflight. */
  object({ type: literal('snapshot.workflows'), workflows: array(workflowSchema), catalog: array(modelAvailability) }),
  /** The external MCP servers switched on for this project that can attach now. Never a URL, header, env value or token. */
  object({ type: literal('snapshot.mcp'), servers: array(object({ id: name, slug: name, scope: oneOf(MCP_ROLE_SCOPES) })) }),
  /**
   * `resourceBudget`: what the job may use of the main computer, when the server's governor sized it. `workerId`: the
   * slot is on that remote worker instead (only for a request that said `remote`).
   */
  object({ type: literal('lease.grant'), requestId: name, leaseId: name, resourceBudget: optional(resourceBudget), workerId: optional(name) }),
  /** The worker a lease was placed on can no longer serve it: the slot is gone and its work must stop. */
  object({ type: literal('lease.cancel'), leaseId: name }),
  /** What the worker says about a job this engine started; `null` once its connection is gone, so nothing more will come. */
  object({ type: literal('worker.job'), jobId: name, frame: nullable(workerJobFrame) }),
  /**
   * `expired`: a renewal came after the lease had lapsed, so the slot it held is gone. `wait_timeout`: the request
   * waited in the queue longer than the governor allows. `cap`: the project already has as many requests of that kind
   * waiting as the server queues for one project, or one with the same `requestId` waits already. `no_match`: no machine
   * (this computer or a worker) fits the request's `need`, and `detail` says why.
   */
  object({ type: literal('lease.deny'), requestId: name, reason: oneOf(['cap', 'memory', 'disk', 'expired', 'wait_timeout', 'no_match']), detail: optional(noMatchDetail) }),
  object({ type: literal('preview.answer'), callId, answer: previewAnswer }),
  object({ type: literal('preview.error'), callId, error: rpcError }),
  object({ type: literal('host.answer'), callId, answer: hostAnswer }),
  object({ type: literal('host.error'), callId, error: rpcError }),
  object({ type: literal('rpc.call'), callId, call: rpcCall }),
  viewSub,
  viewUnsub,
  streamSub,
  streamUnsub,
);

/** One day's token counters for a (subscription, runner, model, role); the server files it under the sending engine's project. */
const usageBucket = object({
  dayUtc: refine(string(10), (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? null : 'expected YYYY-MM-DD')),
  subscriptionId: name,
  runner,
  model: string(),
  role: oneOf(USAGE_ROLES),
  turns: number({ integer: true, min: 1 }),
  inputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  cacheDenomTokens: count,
  outputTokens: count,
  costUsd: number({ min: 0 }),
  partialTurns: count,
});

/** Limit the size of one frame, never the number of links a project can watch. */
const OPEN_PULLS_PAGE_SIZE = 100;

/** An open Relay-managed pull request as its project reports it, so the host can watch it while the engine sleeps. */
const openPull = object({
  prNumber: number({ integer: true, min: 1 }), prKind: oneOf(['slice', 'milestone'] as const), localId: name,
  repo: name, title: string(), url: name, branch: name, headSha: nullable(name),
});

const pullCount = number({ integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });
const summaryFrame = object({
  type: literal('sync.summary'), summary: projectSummary,
  /** Watched GitHub repository: a name = alerts on with a GitHub remote, `null` = alerts off or no GitHub remote, absent = remote unreadable or older engine (host keeps what it has). */
  githubRepo: optional(nullable(name)),
  pullPage: optional(object({ generation: positiveId, offset: pullCount, total: pullCount })),
  openPulls: optional(refine(array(openPull), (pulls) => (pulls.length > OPEN_PULLS_PAGE_SIZE ? `expected at most ${OPEN_PULLS_PAGE_SIZE} pull requests` : null))),
});

/** Omitting both fields leaves links alone. Even an empty replacement must be ordered. */
const checkedSummary = refine(summaryFrame, ({ openPulls, pullPage }) => {
  if (!openPulls || !pullPage) return openPulls || pullPage ? 'expected open pulls and page together' : null;
  const { offset, total } = pullPage;
  if (!openPulls.length) return offset === 0 && total === 0 ? null : 'expected an empty snapshot';
  return openPulls.length <= total - offset ? null : 'page exceeds the reported total';
});

/** Sent by the engine: lifecycle, what the server caches for `/all`, lease requests, forwarded preview tool and host calls, and RPC, view and stream answers. */
export const engineToServer = discriminated(
  'type',
  object({ type: literal('lifecycle.ready'), version: name }),
  /** A host-requested drain carries its final schedule in the same frame, including an empty schedule. */
  object({ type: literal('lifecycle.drained'), schedule: optional(object(wakeSchedule)) }),
  object({ type: literal('handoff.previewsAck'), through: positiveId }),
  object({ type: literal('handoff.pullAck'), ...pullSync, outcome: oneOf(['reconciled', 'unlinked', 'pending']) }),
  { ...checkedSummary, shape: summaryFrame.shape },
  /** The project's Inbox as the host keeps it while this engine sleeps: each replaces the one before. */
  object({ type: literal('sync.inbox'), head: inboxHead }),
  object({ type: literal('sync.models'), models: array(modelAvailability) }),
  /**
   * What the server needs to wake this engine once it hibernates: when its next scheduled trigger comes due, and
   * whether a preview turning unhealthy fires any trigger, so the server never opens `project.db` to learn either.
   */
  object({ type: literal('sync.triggers'), ...wakeSchedule }),
  /** The slot may be on a remote worker when an `agent` turn names the AI tool it needs there, or a `test` run says `remote`. */
  object({
    type: literal('lease.request'), requestId: name, kind: leaseKind, runId,
    remoteTool: optional(oneOf(WORKER_RUNNABLE_AI_TOOLS)), remote: optional(boolean()), need: optional(machineNeed),
  }),
  /** Keeps a long-running lease alive; answered by `lease.grant`, or `lease.deny` with `expired` once it has lapsed. */
  object({ type: literal('lease.renew'), requestId: name, leaseId: name, kind: leaseKind }),
  object({ type: literal('lease.release'), leaseId: name }),
  /** Something to tell the worker the lease is on: only while the lease is held, and the job ends with it. */
  object({ type: literal('worker.job'), leaseId: name, frame: serverJobFrame }),
  object({ type: literal('preview.command'), callId, command: previewCommand }),
  object({ type: literal('host.call'), callId, call: hostCall }),
  /** A finished turn for the host's token ledger; `minActiveTurnId` is the oldest turn still running (null when none). */
  object({
    type: literal('usage.turn'),
    turnId: number({ integer: true, min: 1 }),
    minActiveTurnId: nullable(number({ integer: true, min: 1 })),
    bucket: usageBucket,
  }),
  /** Turns the ledger missed (a crash), in chunks of turn-id ranges; each chunk moves the watermark to its `upToTurnId`, and `final` ends the backfill. */
  object({
    type: literal('usage.backfill'),
    upToTurnId: count,
    buckets: refine(array(usageBucket), (rows) => (rows.length <= 500 ? null : 'at most 500 buckets per chunk')),
    final: boolean(),
  }),
  /**
   * Engine signal that a runner session failed due to expired or rejected authentication,
   * so the server flips the subscription to `auth_required` immediately.
   */
  object({ type: literal('subscription.authFailed'), subscriptionId: name, reason: string() }),
  rpcAnswered,
  rpcRefused,
  viewPatch,
  streamDelta,
);

/**
 * The server's word, pushed to every open tab, that it is about to stop for an update or a restart. `fromBootId` is the
 * `/api/health` boot id of the process that is going away, so a tab knows the new one is up once health answers another.
 */
const serverLifecycle = object({
  type: literal('server.lifecycle'),
  mode: oneOf(['updating', 'restarting']),
  fromVersion: string(),
  toVersion: string(),
  startedAt: timestamp,
  fromBootId: string(),
});

/**
 * A gated notification toast pushed to every open desktop tab when an Inbox item passes `NotificationService`.
 * `id` deduplicates identical items within a tab; `url` is an in-app hash route (`/#/…`) to open when clicked.
 */
const serverToast = object({
  type: literal('server.toast'),
  id: name,
  event: oneOf(INBOX_ALERT_KEYS),
  tone: oneOf(['info', 'success', 'warning', 'error']),
  title: string(),
  body: string(),
  url: optional(string()),
  at: timestamp,
});

/**
 * Sent by the server to a browser on `/ws`: relayed RPC answers, view patches and stream deltas, `sub.error`, the
 * server's own word that a view or stream subscription has ended (it could not start, or its engine stopped),
 * `server.lifecycle`, that the server itself is about to update or restart, and `server.toast`, a gated notification.
 */
export const serverToClient = discriminated(
  'type',
  rpcAnswered,
  rpcRefused,
  viewPatch,
  streamDelta,
  object({ type: literal('sub.error'), subId: name, error: rpcError }),
  serverLifecycle,
  serverToast,
  /** The answer to a `client.ping`: the connection is alive. */
  object({ type: literal('server.pong') }),
);

/**
 * Sent by a browser on `/ws`: the chat its visible tab is viewing now, or `null` on another screen or when hidden. The
 * server keeps it to hold back notifications for a chat being watched; it is never forwarded to an engine.
 */
export const clientWatching = object({
  type: literal('client.watching'),
  projectId: nullable(name),
  sessionId: nullable(sessionId),
});

/** Sent by a browser on `/ws` to check a connection that looks open is really alive; the server answers `server.pong`. */
export const clientPing = object({ type: literal('client.ping') });

export type ServerToEngine = Infer<typeof serverToEngine>;
export type EngineToServer = Infer<typeof engineToServer>;
export type ServerToClient = Infer<typeof serverToClient>;
export type ServerLifecycle = Extract<ServerToClient, { type: 'server.lifecycle' }>;
export type ServerToast = Extract<ServerToClient, { type: 'server.toast' }>;
