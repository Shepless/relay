// K7 Lead-to-UI parity, proved by calling: every Lead tool the registry maps to RPCs is run through the ToolServer as
// Lead runs it (an owner's card approved and run through `executeApproval`), and each mapped RPC must be seen reached on
// a real boundary: the host bridge (host calls and preview commands), the pipeline and chat procedures, or the
// project and settings handlers. A mapping no call reaches is either named below, with its reason, or fails;
// one named below that a call does reach fails too, so both lists only ever shrink. The same run then holds each RPC
// reached to its catalog input: every op/action branch and key field of it is sent by some Lead call, or is named in the
// field exceptions (the owner's by design) or field gaps (to close), under the same shrink-only rule.
import { DEFAULT_WORKFLOW_TEMPLATES, RPC_CATALOG, TOOL_REGISTRY, type EngineToServer, type Workflow } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, OwnersStore, RoadmapStore } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { commit, sh, tempRepo, testWorktrees } from './_helpers/git';
import { readGuide } from '../src/guardrails/guides';
import { JobCaller } from '../src/pipeline/remote';
import { settingsHandlers } from '../src/views/settings-handlers';
import { ReminderEngine } from '../src/pipeline/reminders';
import { ProjectIntegrationsStore } from '../src/integrations/registry';
import { projectSources } from '../src/integrations/sources';
import { scriptedAdapters, testProject, testRunner, workflow } from './_helpers/pipeline';
import { writeMove } from '../src/pipeline/fsm';
import { checksSignOffHold } from '../src/pipeline/acceptance-gate';
import type { Snapshots } from '../src/views/session';
import { composeTools } from '../src/tools/actions';
import { externalTools } from '../src/tools/external-tools';
import { assembleLeadTools } from '../src/tools/lead-tools';
import { HostBridge } from '../src/tools/preview';
import { ToolServer } from '../src/tools/server';
import { verdictTool } from '../src/tools/verdict';

/** Every RPC reached on a boundary, in order, with what it was asked: a tool's are those added while it runs. */
const reached = vi.hoisted(() => [] as { name: string; input?: unknown }[]);
/** `handlers` with each procedure recording its name and input as it is called. */
const recorded = vi.hoisted(() => <T extends object>(handlers: T): T =>
  new Proxy(handlers, {
    get: (target, name, receiver) => {
      const handler: unknown = Reflect.get(target, name, receiver);
      if (typeof handler !== 'function') return handler;
      return (...args: unknown[]) => (reached.push({ name: String(name), input: args[0] }), (handler as (...a: unknown[]) => unknown)(...args));
    },
  }));
vi.mock('../src/views/project-handlers', async (original) => {
  const real = await original<typeof import('../src/views/project-handlers')>();
  return {
    ...real,
    projectHandlers: (...args: Parameters<typeof real.projectHandlers>) => recorded(real.projectHandlers(...args)),
  };
});
vi.mock('../src/views/settings-handlers', async (original) => {
  const real = await original<typeof import('../src/views/settings-handlers')>();
  return { ...real, settingsHandlers: (...args: Parameters<typeof real.settingsHandlers>) => recorded(real.settingsHandlers(...args)) };
});

vi.mock('../src/views/onboarding-handlers', async (original) => {
  const real = await original<typeof import('../src/views/onboarding-handlers')>();
  return { onboardingHandlers: (...args: Parameters<typeof real.onboardingHandlers>) => recorded(real.onboardingHandlers(...args)) };
});

vi.mock('../src/views/setup-handlers', async (original) => {
  const real = await original<typeof import('../src/views/setup-handlers')>();
  return { setupHandlers: (...args: Parameters<typeof real.setupHandlers>) => recorded(real.setupHandlers(...args)) };
});

/**
 * Mapped RPCs a tool does on purpose without calling: it reads what the host pushed, or works the engine's own
 * SQLite, files or git directly. Each such tool still proves below what it really answers or changes.
 */
const DIRECT_BY_DESIGN: Readonly<Record<string, readonly string[]>> = {
  ai_tools: ['global.subscriptions.list', 'global.workflows.list'], // the host's pushed snapshots
  roadmap: ['roadmap.get', 'release.list'], // the plan and the releases read straight from project.db
  chat_history: ['chat.transcript', 'chat.search'], // ChatReads and searchChat over project.db
  git_status: ['release.pullRequests'], // git itself
  tests_run: ['pipeline.baseline', 'pipeline.tests'], // runs the check and records it
  worker_read: ['pipeline.runs'], // the worker's own session transcript
  reminder: ['triggers.cancelReminder', 'triggers.clearSentReminders'], // ReminderEngine over project.db
};

/** Why the owner alone sends a connection's access token, and tests an unsaved draft (which carries one). */
const SECRET_OWNER_ONLY = 'Raw credentials are owner-only in the Integrations UI, so tokens never enter Lead\'s chat transcript or runner logs.';
/** Why the owner alone submits one-time auth codes, callback URLs, and API keys/tokens for subscriptions. */
const SUBSCRIPTION_SECRET_OWNER_ONLY = 'One-time auth codes, callback URLs and API keys/tokens are owner-only in Subscriptions, so raw credentials never enter Lead\'s chat transcript or runner logs.';

/** Why the owner alone sees or replaces the host's access token. */
const ACCESS_TOKEN_OWNER_ONLY = 'The raw access token is owner-only, so it never enters Lead\'s chat transcript; the host refuses revealing or rotating it from an engine too.';

const CLI_INSTALL_OWNER_ONLY = 'Installing AI CLIs runs npm on the host, so it is the owner\'s alone in the browser; the host refuses it from an engine too.';
const MCP_CREDENTIAL_OWNER_ONLY = 'Raw credentials are owner-only: a header value, a client secret, an OAuth sign-in or a draft test of unsaved values never enters Lead\'s transcript (the host refuses them from an engine too).';

/** Why the owner alone reads, snoozes and finishes Inbox items. */
const INBOX_OWNER_ONLY = 'The owner\'s own Inbox triage, like their read mark: Lead reading, snoozing or finishing an item would hide it from them.';
const inboxTriage = Object.fromEntries(Object.entries({ markRead: ['.read', '.upToOrdinal'], snooze: ['.until'], unsnooze: [], archive: [], unarchive: [] }).flatMap(([op, own]) =>
  ['', '.kind', '.entityId', '.occurrence', ...own].map((field) => [`chat.inbox#op=${op}${field}`, INBOX_OWNER_ONLY])));

/**
 * Branches and fields of RPCs Lead's tools reach (`rpc#op=branch.field`, as `surface` names them) that no Lead call
 * sends, each with why: what only the owner's window can do, what a Lead tool does another way, and what the plan
 * below does not call. Like the lists above, it only ever shrinks: a key some call does send fails here.
 */
const ICON_UPLOAD = 'Lead gives an icon by its repository path (op set); uploading bytes is the owner\'s window picking a local file.';
const WORKSPACE_PREVIEW = 'The workspace window selects its own preview by session. Lead uses the project preview.';
const FIELD_EXCEPTIONS: Readonly<Record<string, string>> = {
  'pipeline.resolve#of=gate': 'An owner gate waits on the owner\'s own approval: Lead approving it would void the gate. Lead settles failures (slice_run settle).',
  'pipeline.resolve#of=gate.sliceId': 'The owner\'s gate approval, above.',
  'pipeline.resolve#of=gate.approve': 'The owner\'s gate approval, above.',
  'pipeline.resolve#of=gate.note': 'The owner\'s gate approval, above.',
  'pipeline.resolve#of=gate.revise': 'The owner\'s gate approval, above.',
  'preview.status#sessionId': WORKSPACE_PREVIEW,
  'preview.logs#sessionId': WORKSPACE_PREVIEW,
  ...Object.fromEntries([
    'start', 'stop', 'restart', 'rebuild', 'refresh', 'restartService', 'pin', 'stdin', 'clearLogs', 'openBrowser', 'closeBrowser',
  ].map((action) => [`preview.control#action=${action}.sessionId`, WORKSPACE_PREVIEW])),
  'preview.control#action=stop.onlyOn': 'Only a pairing workspace\'s hand-off or discard stops the preview of its own folder; Lead stops the preview outright (preview stop).',
  'pipeline.tests#op=run': 'tests_run runs the project checks on the repository or a slice copy directly.',
  'chat.send#kind=answer': 'Answers to a question card are the owner\'s: an agent never answers for them.',
  'chat.send#kind=answer.sessionId': 'The owner\'s answers, above.',
  'chat.send#kind=answer.answers': 'The owner\'s answers, above.',
  'chat.send#kind=answer.cardIds': 'The owner\'s answers, above.',
  'chat.send#kind=answer.leaveOthers': 'The owner\'s answers, above.',
  'chat.send#kind=message.attachments': 'Attachments are files uploaded from the owner\'s browser; agents name files by path.',
  'chat.send#kind=steer.attachments': 'Attachments are files uploaded from the owner\'s browser; agents name files by path.',
  'chat.send#kind=message.mentions': 'Mentions are the owner\'s `@` picks in the message box; agents name roadmap items by id in their text.',
  'chat.send#kind=steer.mentions': 'Mentions are the owner\'s `@` picks in the message box, above.',
  'global.subscriptions.change#op=add.launch': 'A launch command, args and env run a program on the owner\'s host: only the owner sets one.',
  'global.subscriptions.change#op=edit.launch': 'A launch command, args and env run a program on the owner\'s host: only the owner sets one.',
  ...Object.fromEntries(['', '.workerId', '.tool', '.code'].map((field) => [`global.workers#op=signInCode${field}`, SUBSCRIPTION_SECRET_OWNER_ONLY])),
  'global.subscriptions.signIn#op=submit': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'global.subscriptions.signIn#op=submit.id': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'global.subscriptions.signIn#op=submit.code': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'global.subscriptions.signIn#op=setSecret': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'global.subscriptions.signIn#op=setSecret.id': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'global.subscriptions.signIn#op=setSecret.envKey': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'global.subscriptions.signIn#op=setSecret.value': SUBSCRIPTION_SECRET_OWNER_ONLY,
  'integrations.connections#op=add.secret': SECRET_OWNER_ONLY,
  'integrations.connections#op=edit.secret': SECRET_OWNER_ONLY,
  'integrations.connections#op=test.integrationKey': SECRET_OWNER_ONLY,
  'integrations.connections#op=test.config': SECRET_OWNER_ONLY,
  'integrations.connections#op=test.secret': SECRET_OWNER_ONLY,
  'integrations.mcp#op=test.config': MCP_CREDENTIAL_OWNER_ONLY,
  'integrations.mcp#op=oauthStart': MCP_CREDENTIAL_OWNER_ONLY,
  'integrations.mcp#op=oauthStart.id': MCP_CREDENTIAL_OWNER_ONLY,
  'integrations.mcp#op=oauthStart.redirectOrigin': MCP_CREDENTIAL_OWNER_ONLY,
  'integrations.mcp#op=oauthFinish': MCP_CREDENTIAL_OWNER_ONLY,
  'integrations.mcp#op=oauthFinish.id': MCP_CREDENTIAL_OWNER_ONLY,
  'integrations.mcp#op=oauthFinish.callbackUrl': MCP_CREDENTIAL_OWNER_ONLY,
  'global.host.access#op=revealToken': ACCESS_TOKEN_OWNER_ONLY,
  'global.host.access#op=rotateToken': ACCESS_TOKEN_OWNER_ONLY,
  ...Object.fromEntries(['authMode', 'listenMode', 'cloudflare', 'publicUrl'].map((field) => [
    `global.host.access#op=set.${field}`, 'Only the owner can change sign-in, network exposure or webhook destination in the browser.',
  ])),
  'global.projects.setIcon#op=upload': ICON_UPLOAD,
  'global.projects.setIcon#op=upload.projectId': ICON_UPLOAD,
  'global.projects.setIcon#op=upload.data': ICON_UPLOAD,
  'global.projects.setIcon#op=upload.mime': ICON_UPLOAD,
  'global.host.environment#op=probe.autoAdd': 'First-run CLI auto-setup is a browser onboarding action; Lead manages subscriptions explicitly with subscription.',
  'global.host.environment#op=installCli': CLI_INSTALL_OWNER_ONLY,
  'global.host.environment#op=installCli.clis': CLI_INSTALL_OWNER_ONLY,
  'global.host.environment#op=dismissOnboarding': 'Dismissing the first-run wizard is the owner\'s alone, in the browser.',
  'global.workflows.change#op=reset.projectId': 'A project override is reset by removing it: workflow remove with projectScoped, which the owner approves.',
  'chat.list#folder': 'The chat rail\'s own folder filter: chat list answers every chat.',
  'chat.list#before': 'The chat rail\'s lazy paging: chat list answers every chat.',
  'chat.list#limit': 'The chat rail\'s lazy paging: chat list answers every chat.',
  'chat.transcript#before': 'The chat window\'s lazy scroll: chat read answers the latest page, chat_history searches the rest.',
  'chat.transcript#around': 'The chat window\'s jump to a search hit: chat_history searches transcripts itself.',
  'roadmap.item#target=milestone': 'roadmap milestone reads a milestone straight from project.db, with its slices and decisions besides its plan.',
  'roadmap.item#target=milestone.milestoneId': 'roadmap milestone reads a milestone straight from project.db, above.',
  'pipeline.slice#before': 'The slice panel\'s lazy scroll of its events: roadmap slice reads the newest window.',
  'pipeline.slice#limit': 'The slice panel\'s lazy scroll of its events: roadmap slice reads the newest window.',
  'pipeline.slice#checkRunIds': 'The slice panel\'s read of older failed checks: roadmap slice reads the newest evidence, and worker_read reads the newest check runs of any step with the end of their output.',
  'chat.update#set=done': 'The chat rail\'s own done mark; Lead archives a chat it is finished with.',
  'chat.update#set=done.sessionId': 'The chat rail\'s own done mark, above.',
  'chat.update#set=done.done': 'The chat rail\'s own done mark, above.',
  'chat.update#set=option': 'A chat\'s picker options are the owner\'s settings for their own chat.',
  'chat.update#set=option.sessionId': 'The owner\'s picker options, above.',
  'chat.update#set=option.key': 'The owner\'s picker options, above.',
  'chat.update#set=option.value': 'The owner\'s picker options, above.',
  'chat.update#set=move': 'Moving a chat to another AI tool or model is the owner\'s choice of what it runs on.',
  'chat.update#set=move.sessionId': 'Moving a chat, above.',
  'chat.update#set=move.runner': 'Moving a chat, above.',
  'chat.update#set=move.model': 'Moving a chat, above.',
  'chat.update#set=move.effort': 'Moving a chat, above.',
  'chat.update#set=move.reason': 'Moving a chat, above.',
  'chat.update#set=draft': 'The owner\'s own unsent draft in the message box, a window-only helper.',
  'chat.update#set=draft.sessionId': 'The owner\'s draft, above.',
  'chat.update#set=draft.text': 'The owner\'s draft, above.',
  'chat.update#set=draft.expectedRevision': 'The owner\'s draft, above.',
  'chat.update#set=read': 'The owner\'s own read mark, which drives their unread dots.',
  'chat.update#set=read.sessionId': 'The owner\'s read mark, above.',
  'chat.update#set=read.upToOrdinal': 'The owner\'s read mark, above.',
  ...inboxTriage,
};

/** Branches and fields the owner's window sends and no Lead tool can yet: real field-level parity gaps, each to be closed and removed. */
const FIELD_GAPS: Readonly<Record<string, string>> = {
  'pipeline.retry#target=land': 'Retrying a run\'s landing on main.',
  'pipeline.retry#target=land.runId': 'Retrying a run\'s landing on main.',
  'release.decide#note': 'milestone release\'s go card carries no note for the release.',
  'global.subscriptions.registry#refresh': 'ai_tools reads the cached presets and registry; the window can refetch them.',
  'chat.list#includeDone': 'chat list leaves out chats marked done.',
  'chat.end#how=close': 'Closing a chat.',
  'chat.end#how=close.sessionId': 'Closing a chat.',
  ...Object.fromEntries(['handToLead', 'handToLead.sessionId', 'handToLead.note', 'unlock', 'unlock.sessionId']
    .map((field) => [`git.workspace#op=${field}`, 'The owner hands a prototype to Lead and unlocks it from its own window.'])),
};

/** Mapped RPCs no Lead tool call reaches yet, nor does on purpose: real parity gaps, each to be closed and removed. */
const KNOWN_PARITY_GAPS: Readonly<Record<string, readonly string[]>> = {
  roadmap: ['pipeline.runs'],
  efficiency_report: ['efficiency.runMeasures', 'efficiency.stepRankings'], // efficiency.report reads the rankings itself
};

const M1 = '00000000-0000-4000-8000-0000000000a1';
const QUICK = '00000000-0000-4000-8000-0000000000f1';
const ARCHIVED_QUICK = '00000000-0000-4000-8000-0000000000f2';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const LEAD = '00000000-0000-4000-8000-00000000000f';
const COMPANION = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' } as const;
const WORKER = '00000000-0000-4000-8000-00000000000e';
const CHAT = '00000000-0000-4000-8000-00000000000c';
const DISPATCH = '00000000-0000-4000-8000-0000000000d1';
const PLAYBOOK_RUN = '00000000-0000-4000-8000-0000000000e1';
const WORKER_RUN = '00000000-0000-4000-8000-0000000000e2';
const WORKER_MACHINE = '00000000-0000-4000-8000-0000000000aa';
const TRIGGER = '00000000-0000-4000-8000-0000000000f1';
const SLOT = { runner: 'claude', model: 'opus' } as const;
/** The project's effective Research workflow as the host pushes it, its investigate step given the model a refresh runs on. */
const RESEARCH: Workflow = {
  id: 'research', ...DEFAULT_WORKFLOW_TEMPLATES.research,
  steps: DEFAULT_WORKFLOW_TEMPLATES.research.steps.map((step) => (step.step_name === 'investigate' ? { ...step, models: [SLOT] } : step)),
};
/** A whole workflow as Lead writes it: a step's adapter and idle limit left out when none, which `workflow` `save` sends as null; its review runs two reviewers at once. */
const CUSTOM = {
  slug: 'custom', title: 'Custom', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only',
  steps: DEFAULT_WORKFLOW_TEMPLATES.bugfix.steps.map(({ step_name, step_type, adapter, enabled, models, max_retries, timeout_ms }) =>
    ({ step_name, step_type, ...(adapter === null ? {} : { adapter }), enabled, models, max_retries, timeout_ms, ...(step_type === 'review' ? { parallelModels: 2 } : {}) })),
};
const STATUS = {
  state: 'running', url: 'http://localhost:5173', pinned: false, adapter: 'web-compose', target: null, services: [{ name: 'web', state: 'running' }],
  targets: [{ branch: 'main', path: '/project' }],
};

/** What the server answers a host call: just what the tools read of it. */
const HOST_OUTPUT: Readonly<Record<string, unknown>> = {
  'global.projects.setIcon': { iconUrl: null },
  'global.projects.rename': { name: 'New name', previewUrl: null },
  'global.workers': { workers: [], requests: [{ requestId: 'req-1', name: 'box', checkCode: 'ABC234', requestedAt: 1, expiresAt: 2 }], setups: [], pairing: { code: 'abc', expiresAt: 1, command: 'relay worker pair https://relay.example.com' }, adminResult: { workerId: WORKER_MACHINE, ok: true, error: null, admin: 'other' } },
  'global.workflows.list': { workflows: ['global', 'project'].map((scope) => ({ workflow: { slug: 'custom', title: 'Custom', builtIn: false }, scope, overridden: false })) },
  'global.subscriptions.registry': { presets: [], registry: [], fetchedAt: null },
  'global.subscriptions.signIn': { status: 'waiting', flow: null, command: null, message: 'ok' },
  'global.server.status': { version: '3.0.0', uptimeMs: 5, updateAvailable: null, diskFreeBytes: 1 },
  'global.settings.get': { settings: { theme: 'pitch', governorTestSlots: null, architectureModel: SLOT } },
  'global.usage.summary': { days: 7 },
  'global.rules': { rev: 3, rows: [], tokens: 0 },
  'global.host.access': { access: { listenMode: 'local', authMode: 'local' }, certTest: { ok: true, url: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs', keyCount: 2 } },
  'global.host.environment': { probedAt: 1, capabilities: {}, installMode: 'native-direct', service: {}, onboarding: { required: false } },
  'integrations.connections': { catalog: [], mcpServers: [], connections: [{ id: 'c1', label: 'Hub', config: { registry: 'docker.io', username: 'me' } }] },
  'integrations.mcp': { servers: [{ id: 'm1', name: 'Docs', transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'oauth', entries: [{ kind: 'header', key: 'X-Team', sealed: true }], usedByProjects: 1 }] },
  'integrations.mcpBindings': { bindings: [] },
};
const ITEM = { source: 'relay-local', namespace: '', remoteId: 'item-1' };
/** What the pipeline and chat procedures answer, as the engine session would. */
const PROCEDURE_OUTPUT: Readonly<Record<string, unknown>> = {
  'pipeline.dispatchHandoff': { dispatchId: DISPATCH, kind: 'plan', tokens: 1, text: 'Do it', fromStep: null }, 'pipeline.build': { queued: [] }, 'pipeline.revert': { sliceId: S1 }, 'roadmap.promote': { milestoneId: M1, sliceId: S1, revision: 2 }, 'pipeline.runWorkflow': { runId: PLAYBOOK_RUN }, 'chat.list': { chats: [] }, 
  'chat.item': { chat: { sessionId: LEAD, handover: { phase: 'idle', incoming: { from: CHAT, itemId: 7, capturedAt: 1, sourceMode: 'fork' } } }, draftRevision: 0 },
  'chat.transcript': { items: [{ id: 7, kind: 'lead_handover', text: 'The brief' }] },
  // the one procedure answers a list for each call: a card only reads the list, and every other answer is unread here
  'git.workspace': { op: 'list', workspaces: [{ sessionId: CHAT, title: 'Pairing', state: 'working', branch: `pair/${CHAT}`, milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: null, discardedAt: null }] }, 'chat.inbox': {},
  // one procedure answers each op: a fault is a valid answer to every call, so the tool's reply is what each call proves
  'work.get': { op: 'fault', fault: { code: 'offline', message: 'No network' } }, 'work.act': { op: 'fault', fault: { code: 'conflict', message: 'Changed' } },
  'external.items': { op: 'fault', fault: { code: 'unsupported', message: 'Not yet' } }, 'external.react': { op: 'fault', fault: { code: 'unsupported', message: 'Not yet' } },
  'files.list': { files: [], retentionDays: 30 }, 'files.delete': { deleted: ['qa/shot.png'], detached: 0, freedBytes: 3 },
  'files.cleanup': {
    buckets: {
      unlinkedScreenshots: { count: 2, bytes: 3 }, unlinkedUploads14d: { count: 0, bytes: 0 }, unlinkedReportsDesigns: { count: 0, bytes: 0 }, archivedMilestoneFiles: { count: 0, bytes: 0 },
    },
    retentionDays: 30, deleted: 2, freedBytes: 3,
  },
  'files.settings': { retentionDays: 30 },
  'files.readDoc': { path: 'docs/rules.md', title: 'Rules', summary: 'House rules', alwaysInclude: true, body: 'Be plain', bytes: 8, mtimeMs: 1 },
  'architecture.get': {
    op: 'summary',
    head: {
      snapshot: 'a'.repeat(64), rev: 0, asOf: 1, nextExpiry: null,
      enabled: false, afterMilestone: false, configRev: 0, upgradeNotice: null,
      budget: { seconds: 600, inputBytes: 1_000_000, outputBytes: 256_000 },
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
    data: { layers: [], moduleCount: 0, edgeCount: 0, concernCount: 0 },
  },
  'architecture.act': {
    op: 'configure',
    head: {
      snapshot: 'a'.repeat(64), rev: 1, asOf: 1, nextExpiry: null,
      enabled: true, afterMilestone: false, configRev: 1, upgradeNotice: null,
      budget: { seconds: 600, inputBytes: 1_000_000, outputBytes: 256_000 },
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
};
/** A read of an RPC that also writes: it never counts as parity for a tool that changes something. */
const READS = new Set(['get', 'list']);

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

/**
 * Every Lead tool assembled as `main.ts` assembles them, on a real project.db, and repository. The
 * server across the IPC hop answers each host call and preview command; the owner approves each card the moment it is
 * posted, as their click on its approve label would.
 */
function leadParity() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('${M1}', 'M1', 'Engine', 1, 1, 1), ('${M2}', 'M2', 'Empty', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, hold_code, hold_message, hold_since, created_at, updated_at) VALUES
      ('${S1}', '${M1}', 'One', 1, 'docs', 'docs', 'escalation_exhausted', 'The build step failed', 1, 1, 1),
      ('${S2}', '${M1}', 'Two', 2, 'docs', 'docs', NULL, NULL, NULL, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1),
      ('${CHAT}', 'Researcher', 'claude', 'opus', 0, 'idle', 1, 1);
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
      VALUES ('${PLAYBOOK_RUN}', 'Pick', '{"title":"Research","steps":[{"step_name":"human_gate","step_type":"gate","enabled":true}]}', 'awaiting_gate', 'research', 'research', 'thinking', 1, 1);
    INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'true');`);
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type === 'host.call') {
      reached.push({ name: message.call.name, input: message.call.input });
      const output = HOST_OUTPUT[message.call.name] ?? { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output } as never }));
    } else if (message.type === 'preview.command') {
      reached.push({ name: `preview.${message.command.tool}`, input: message.command.input }); // status, logs and control take their RPC's input
      const output = message.command.tool === 'status' ? STATUS : message.command.tool === 'logs' ? { lines: [] } : { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'preview.answer', callId: message.callId, answer: { tool: message.command.tool, output } as never }));
    }
  });
  let ordinal = 0;
  const approve = (sessionId: string, update: Readonly<Record<string, unknown>>): boolean => {
    if (update.sessionUpdate !== 'question') return true;
    const [approveLabel] = update.options as { label: string }[];
    const card = JSON.stringify({ ...update, state: 'answered', answer: approveLabel?.label });
    ordinal += 1; // a key apart; the item is numbered next in the chat, as the turn's records number it
    conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'question', ?3, 42, 42)`)
      .run(sessionId, `question:${ordinal}`, card);
    return true;
  };
  const snapshots: Snapshots = { workflows: { workflows: [RESEARCH], catalog: [] }, quota: { subscriptions: [{ id: 'work', label: 'Work', options: [] } as never] }, config: null };
  const blobs = new BlobStore(join(root, 'blobs'));
  const recordsDir = join(root, 'records');
  const rules = settingsHandlers(conn, repo)['roadmap.rules'];
  const assembled = assembleLeadTools({
    reminders: new ReminderEngine({ conn, blobs, now: () => 42 }),
    conn, blobs, repoDir: repo, recordsDir, post: approve, snapshots: () => snapshots,
    now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => name === 'roadmap.rules'
      ? Promise.resolve(rules(RPC_CATALOG['roadmap.rules'].input.parse(input))) as never
      : (reached.push({ name, input }), Promise.resolve((PROCEDURE_OUTPUT[name] ?? { ok: true }) as never)) },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  });
  // as main.ts serves them: every Lead tool, and the verdict
  const server = new ToolServer({ ...assembled.handlers, verdict: verdictTool(conn, () => 42) });
  const token = server.grant({ role: 'lead', sessionId: LEAD, dispatchId: null });
  const call = async (tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(`${tool} ${JSON.stringify(args)}: ${outcome.error}`);
    return outcome.value;
  };
  return { conn, blobs, repo, recordsDir, server, call, executeApproval: () => assembled.executeApproval(LEAD) };
}

type Parity = ReturnType<typeof leadParity>;
interface Plan {
  /** The tool the step calls. */
  readonly tool: string;
  /** The calls that reach each mapped RPC, run in turn, given the project as the steps before left it. */
  readonly calls: (parity: Parity) => readonly Readonly<Record<string, unknown>>[];
  /** For a tool working directly: what it really answered or changed, given each call's answer. */
  readonly proves?: (answers: readonly unknown[], parity: Parity) => void | Promise<void>;
}

const one = (args: Readonly<Record<string, unknown>> = {}) => () => [args];
const count = (parity: Parity, sql: string, ...params: string[]): number => (parity.conn.prepare(sql).get(...params) as { n: number }).n;

function latestApproval({ conn }: Parity, tool: string, action: string) {
  const row = conn.prepare(`SELECT payload_json FROM items WHERE session_id = ? AND kind = 'question'
    AND json_extract(payload_json, '$.approval.tool') = ? AND json_extract(payload_json, '$.approval.action') = ?
    ORDER BY ordinal DESC LIMIT 1`)
    .get(LEAD, tool, action) as { payload_json: string } | undefined;
  return row && JSON.parse(row.payload_json) as unknown;
}

function expectApprovalNote(parity: Parity, tool: string, action: string, title: string, text: string) {
  expect(latestApproval(parity, tool, action), `${tool}.${action}`).toMatchObject({ title, detail: [{ kind: 'note', text }] });
}

/** Each call of `args` as `action`'s. */
const acts = (action: string, ...args: readonly Readonly<Record<string, unknown>>[]) => args.map((given) => ({ action, ...given }));

/** Every mapped Lead tool, run in this order; a tool may take several steps. */
const PLAN: readonly Plan[] = [
  { tool: 'milestone', calls: one({ action: 'remove', milestoneId: M2 }), proves: (_, p) => expect(count(p, 'SELECT count(*) AS n FROM milestones WHERE id = ?', M2)).toBe(0) },
  { tool: 'chat_history', calls: () => [{}, { query: 'milestone' }], proves: ([transcript]) => expect(JSON.stringify(transcript)).toContain('Remove milestone') },
  { tool: 'milestone', calls: one({ action: 'archive', milestoneId: M1 }), proves: (_, p) => expect(count(p, 'SELECT count(*) AS n FROM milestones WHERE archived_at = 42')).toBe(1) },
  {
    tool: 'roadmap',
    calls: (p) => {
      const store = new RoadmapStore(p.conn);
      store.createQuickTask({ id: QUICK, title: 'Fix a typo', intent: 'Fix a typo' });
      store.createQuickTask({ id: ARCHIVED_QUICK, title: 'Old idea', intent: 'Old idea' });
      p.conn.prepare('UPDATE slices SET archived_at = 43 WHERE id = ?').run(ARCHIVED_QUICK);
      return [...acts('status', {}, { includeArchived: true }), { action: 'slice', sliceId: S1 }, { action: 'releases' }];
    },
    proves: ([live, all], p) => {
      expect([live, (all as { milestones: { code: string; archivedAt?: number }[] }).milestones.map(({ code, archivedAt }) => ({ code, archivedAt }))])
        .toEqual([{ milestones: [], quickTasks: [{ sliceId: QUICK, title: 'Fix a typo', state: 'planned', currentStep: null, hold: null }] }, [{ code: 'M1', archivedAt: 42 }]]);
      // An archived quick task is out of the live read and listed apart, to restore, only when archived ones are asked for.
      expect((all as { archivedQuickTasks?: unknown }).archivedQuickTasks).toEqual([{ sliceId: ARCHIVED_QUICK, title: 'Old idea', state: 'planned', archivedAt: 43 }]);
      p.conn.prepare('DELETE FROM slices WHERE id IN (?, ?)').run(QUICK, ARCHIVED_QUICK);
    },
  },
  {
    tool: 'milestone', calls: one({ action: 'unarchive', milestoneId: M1 }),
    proves: async (_, p) => {
      expect((await p.call('roadmap', { action: 'status' }) as { milestones: { code: string }[] }).milestones.map((m) => m.code)).toEqual(['M1']);
      // An archived slice of a live milestone is listed apart, never counted or shown in its milestone.
      p.conn.prepare('UPDATE slices SET archived_at = 44 WHERE id = ?').run(S2);
      const all = await p.call('roadmap', { action: 'status', includeArchived: true }) as { milestones: { counts: Record<string, number> }[]; archivedSlices?: unknown };
      expect([all.milestones.map((m) => m.counts.planned), all.archivedSlices]).toEqual([[1], [{ sliceId: S2, milestoneId: M1, title: 'Two', state: 'planned', archivedAt: 44 }]]);
      p.conn.prepare('UPDATE slices SET archived_at = NULL WHERE id = ?').run(S2);
    },
  },
  {
    // the pipeline procedures answer without changing anything here: only what Lead sends is at stake
    tool: 'slice', calls: () => [
      { action: 'promote', sliceId: S1, revision: 1, milestoneTitle: 'Bigger', stopIfActive: true },
      { action: 'archive', sliceId: S1, stopIfActive: true }, { action: 'unarchive', sliceId: S1 },
    ],
  },
  {
    tool: 'slice',
    calls: () => [
      { action: 'save', title: 'Follow-up', plan: '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)', milestoneId: M1 },
      { action: 'remove', sliceId: S2 },
    ],
    proves: (_, p) => expect(count(p, "SELECT count(*) AS n FROM slices WHERE title = 'Follow-up' AND milestone_id = ?", M1)).toBe(1),
  },
  ...(['milestone', 'slice'] as const).map((tool): Plan => ({
    tool,
    calls: (p) => {
      mkdirSync(join(p.recordsDir, 'designs'), { recursive: true });
      writeFileSync(join(p.recordsDir, 'designs', 'board.html'), '<main>board</main>');
      const owner = tool === 'slice' ? { sliceId: S1 } : { milestoneId: M1 };
      return [{ action: 'attach', ...owner, path: 'designs/board.html', note: 'Use its header' }, { action: 'detach', ...owner, path: 'designs/board.html' }];
    },
    proves: (_, p) => expect(count(p, 'SELECT count(*) AS n FROM record_attachments')).toBe(0),
  })),
  {
    tool: 'slice_run',
    calls: () => [
      ...acts('build', { sliceId: S1 }, { sliceId: S1, whenReady: true }, { milestoneId: M1 }, { whenReady: true }),
      ...acts('retry', { sliceId: S1 }, { milestoneId: M1 }), { action: 'put_back', sliceId: S1, reason: 'Wrong plan' },
      { action: 'quick', intent: 'Fix a typo', title: 'Fix the header typo', fileHints: ['src/a.ts'], requestKey: 'typo-1' },
    ],
  },
  // the pipeline procedures answer without changing anything here: S1 is queued as a build leaves it, so stopping it
  // takes it out of the queue, and is put back as that would
  {
    tool: 'slice_run',
    calls: (p) => (p.conn.prepare("UPDATE slices SET state = 'queued' WHERE id = ?").run(S1), [{ action: 'stop', sliceId: S1 }]),
    proves: (_, p) => void p.conn.prepare("UPDATE slices SET state = 'planned' WHERE id = ?").run(S1),
  },
  { tool: 'slice_run', calls: () => [{ action: 'revert', sliceId: S1 }, { action: 'settle', decision: 'switch', sliceId: S1 }, { action: 'settle', decision: 'switch', sliceId: S1, note: 'Go with option B' }] },
  {
    tool: 'milestone',
    calls: (p) => {
      p.conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-m1', '${M1}', 'm1:1', 'First', 'none', 'awaiting_gate', 1, 1)`);
      return [{ action: 'release', milestoneId: M1 }];
    },
    proves: (_, p) => void p.conn.prepare("DELETE FROM releases WHERE id = 'rel-m1'").run(),
  },
  {
    // a train has no milestone: its release is named by its own id, and only "go" waits for the owner's click
    tool: 'release',
    calls: (p) => {
      p.conn.db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-train', NULL, 'train:1', 'Train', 'none', 'awaiting_gate', 1, 1)");
      return [
        { action: 'cut', title: 'Train', version: '1.0.0' }, { action: 'edit_notes', releaseId: 'rel-train', notes: 'What shipped' },
        { action: 'set_version', releaseId: 'rel-train', version: '1.0.0' },
        { action: 'decide', releaseId: 'rel-train', decision: 'go' }, { action: 'land_milestone', milestoneId: M1, mode: 'direct' }, { action: 'sync_prs', limit: 100 },
        { action: 'decide', releaseId: 'rel-train', decision: 'set_images', imageOverrides: { updater: false } },
        { action: 'decide', releaseId: 'rel-train', decision: 'reprobe' },
        { action: 'decide', releaseId: 'rel-train', decision: 'go', imageOverrides: { signer: true } },
      ];
    },
    proves: async (_, p) => {
      expect(reached.filter(({ name }) => name === 'release.cut' || name === 'release.setVersion').map(({ input }) => input))
        .toEqual([{ title: 'Train', version: '1.0.0' }, { releaseId: 'rel-train', version: '1.0.0' }]);
      expect(reached).toContainEqual({ name: 'release.landMilestone', input: { milestoneId: M1, mode: 'direct', async: true, leadSessionId: LEAD } });
      const decided = reached.filter(({ name }) => name === 'release.decide').map(({ input }) => input);
      expect(decided).toContainEqual({ releaseId: 'rel-train', decision: 'go' });
      expect(decided).toContainEqual({ releaseId: 'rel-train', decision: 'set_images', imageOverrides: { updater: false } });
      expect(decided).toContainEqual({ releaseId: 'rel-train', decision: 'reprobe' });
      expect(decided).toContainEqual({ releaseId: 'rel-train', decision: 'go', imageOverrides: { signer: true } });
      await expect(p.call('release', { action: 'decide', releaseId: 'rel-train', decision: 'notYet', imageOverrides: { signer: true } })).rejects.toThrow('imageOverrides go with');
      await expect(p.call('release', { action: 'decide', releaseId: 'rel-missing', decision: 'go' })).rejects.toThrow('No open release rel-missing');
    },
  },
  {
    tool: 'work',
    calls: () => [
      ...acts('list', {}, { cursor: 'c', limit: 5 }), ...acts('read', ITEM), ...acts('create', { title: 'Idea', body: 'Text' }),
      ...acts('edit', { ...ITEM, title: 'Idea', body: 'More', rev: '1' }),
      ...acts('quick', { ...ITEM, requestId: 'r1', previewDigest: 'd', intent: 'Fix it', title: 'Fix', fileHints: ['a.ts'] }),
      ...acts('plan', { ...ITEM, requestId: 'r2', previewDigest: 'd', milestoneTitle: 'Plan', goal: 'Ship', slices: [{ title: 'A', plan: 'p' }] }),
      ...acts('pair', { ...ITEM, requestId: 'r3', previewDigest: 'd', sessionId: CHAT }),
    ],
    proves: () => expect(reached.filter(({ name }) => name === 'work.act').map(({ input }) => (input as { op: string }).op)).toEqual(['create', 'edit', 'quick', 'plan', 'pair']),
  },
  {
    tool: 'external_read',
    calls: () => [
      ...acts('settings', {}), ...acts('list', { search: 'crash', filter: 'mine', cursor: 'c', limit: 5 }), ...acts('pulls', { cursor: 'c', limit: 5 }), ...acts('pull_status', { prNumber: 15247 }), ...acts('webhook', { refresh: true }), ...acts('inspect', { remoteId: 'I_1' }),
      ...acts('links', { sliceId: S1 }, { milestoneId: M1 }, { sessionId: CHAT }),
    ],
    proves: () => {
      const reads = reached.filter(({ name }) => name === 'external.items').slice(-9);
      expect(reads.map(({ input }) => (input as { op: string }).op))
        .toEqual(['settings_get', 'list', 'pulls', 'pull_status', 'webhook_get', 'inspect', 'links', 'links', 'links']);
      expect(reads[3]?.input, 'pr-status-lead-parity').toEqual({ op: 'pull_status', prNumber: 15247 });
    },
  },
  {
    tool: 'external',
    calls: () => [
      ...acts('set_settings', { workSource: 'github', githubPrAlerts: false, githubIssueFilter: { state: 'open', mine: true, label: 'bug', milestone: 'v1', text: 'crash' } }),
      ...acts('import', { requestId: 'r1', remoteId: 'I_1', destination: 'milestone', includeOutsiderCommentIds: ['c1'] }), ...acts('own', { prNumber: 7 }), ...acts('webhook_register', {}), ...acts('webhook_remove', {}), ...acts('unlink', { linkId: 'l1' }),
      ...acts('react', { requestId: 'r2', prNumber: 7, alertKind: 'github_ci', fingerprint: 'f1', reaction: 'lead', includeOutsiderCommentIds: ['c2'] }),
    ],
    proves: () => expect(reached.slice(-7)).toEqual([
      { name: 'external.items', input: { op: 'settings_set', workSource: 'github', githubPrAlerts: false, githubIssueFilter: { state: 'open', mine: true, label: 'bug', milestone: 'v1', text: 'crash' } } },
      { name: 'external.items', input: { op: 'import', requestId: 'r1', remoteId: 'I_1', destination: 'milestone', includeOutsiderCommentIds: ['c1'] } },
      { name: 'external.items', input: { op: 'own', prNumber: 7 } },
      { name: 'external.items', input: { op: 'webhook_register' } },
      { name: 'external.items', input: { op: 'webhook_remove' } },
      { name: 'external.items', input: { op: 'unlink', linkId: 'l1' } },
      { name: 'external.react', input: { requestId: 'r2', prNumber: 7, alertKind: 'github_ci', fingerprint: 'f1', action: 'lead', includeOutsiderCommentIds: ['c2'] } },
    ]),
  },
  {
    tool: 'workspace',
    calls: () => [
      ...acts('list', {}), ...acts('start', { sessionId: CHAT, milestoneId: M1, sliceId: S1 }, { title: 'Map', prompt: 'Try a map view' }),
      ...acts('diff', { sessionId: CHAT }, { sessionId: CHAT, path: 'a.ts', fullFile: true, startLine: 1 }),
      ...acts('hand_off', { sessionId: CHAT, title: 'Pair work', intent: 'Finish the pairing', mode: 'review' }), ...acts('discard', { sessionId: CHAT }),
    ],
    proves: (_, parity) => {
      expectApprovalNote(parity, 'workspace', 'hand_off', 'Hand off "Pairing" for review and merge?',
        'Relay will commit the changes and queue them as a slice. The conversation will become read-only.');
      expectApprovalNote(parity, 'workspace', 'discard', 'Discard the workspace "Pairing"?',
        'You will lose any changes you haven’t handed off.');
      expect(reached.filter(({ name }) => name === 'git.workspace').map(({ input }) => (input as { op: string }).op).filter((op) => op === 'handOff' || op === 'discard')).toEqual(['handOff', 'discard']);
    },
  },
  { tool: 'tests_run', calls: one(), proves: ([run]) => expect((run as { results: { passed: boolean }[] }).results.map((r) => r.passed)).toEqual([true]) },
  {
    tool: 'project',
    calls: () => acts('setup', { setup: 'list' }, { setup: 'hide', setupItemId: 'release' }),
    proves: (answers) => {
      const items = (answers.at(-1) as { items: { id: string; done: boolean; state: string | null }[] }).items;
      expect(['check', 'release'].map((id) => items.find((item) => item.id === id))).toMatchObject([{ done: true }, { state: 'hidden' }]);
    },
  },
  {
    tool: 'project',
    calls: () => acts('icon', { iconAction: 'set', path: 'logo.png' }, { iconAction: 'detect' }, { iconAction: 'clear' }),
    proves: () => expect(reached.filter(({ name }) => name === 'global.projects.setIcon').map(({ input }) => (input as { op: string }).op)).toEqual(['set', 'detect', 'clear']),
  },
  {
    tool: 'project',
    calls: () => acts('rename', { name: 'New name' }),
    proves: () => expect(reached).toContainEqual({ name: 'global.projects.rename', input: expect.objectContaining({ name: 'New name' }) }),
  },
  {
    tool: 'project',
    calls: () => [
      { action: 'save_project_standards', expectedRev: 0, rows: [{ do: 'Keep it small', dont: 'Repeat' }] },
      { action: 'project_standards' },
      { action: 'host_standards' },
      { action: 'save_host_standards', expectedRev: 3, rows: [{ do: 'Reuse', dont: 'Duplicate' }] },
    ],
    proves: (answers) => {
      expect(answers[0]).toMatchObject({ rev: 1, rows: [{ do: 'Keep it small', dont: 'Repeat' }] });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(HOST_OUTPUT['global.rules']);
      expect(reached).toContainEqual({ name: 'global.rules', input: { op: 'saveStandards', expectedRev: 3, rows: [{ do: 'Reuse', dont: 'Duplicate' }] } });
    },
  },
  {
    tool: 'project',
    calls: ({ repo }) => {
      commit(repo, { 'src/store.ts': 'new Store(value)\nnew Store(other)\n' });
      return [{ action: 'owners' }, { action: 'draft_owners' }, { action: 'owners' }];
    },
    proves: async ([before, draft, after], p) => {
      const { input, output } = RPC_CATALOG['roadmap.rules'];
      const base = sh(p.repo, 'rev-parse', 'HEAD');
      expect(output.parse(before)).toEqual({ configured: false, rev: 0, base, rows: [] });
      expect(after).toEqual(before);
      const proposal = output.parse(draft);
      expect(proposal).toMatchObject({ hasCode: true, rows: [{ paths: ['src/'], protectedPatterns: ['new Store('] }] });
      if (!('hasCode' in proposal)) throw new Error('Missing owner proposal');
      const moved = { ...proposal.rows[0]!, paths: ['new/'] };
      const preview = { action: 'preview_owners', expectedRev: 0, base, rows: [moved], limit: 1 };
      const first = output.parse(await p.call('project', preview));
      expect(first).toMatchObject({ missing: [{ job: moved.job, path: 'new/' }], impacted: { total: 2, sites: [{ line: 1 }] } });
      if (!('impacted' in first) || !first.impacted.nextCursor) throw new Error('Missing impact cursor');
      expect(output.parse(await p.call('project', { ...preview, cursor: first.impacted.nextCursor })))
        .toMatchObject({ impacted: { sites: [{ line: 2 }], nextCursor: null } });
      const pending = await p.call('project', { action: 'save_owners', expectedRev: 0, base, rows: proposal.rows });
      expect(pending).toMatchObject({ awaitingOwner: true, card: 'Approve Modules (1 module)?' });
      expect(await p.call('project', { action: 'owners' })).toEqual(before);
      expect((await p.executeApproval()).note).toContain('Saved Modules');
      const saved = output.parse(await p.call('project', { action: 'owners' }));
      expect(saved).toEqual({ configured: true, rev: 1, base, rows: [
        { ...proposal.rows[0], counts: [{ pattern: 'new Store(', current: 0, ceiling: 0 }] },
      ] });
      await p.call('project', { action: 'save_owners', expectedRev: 1, base, rows: [] });
      sh(p.repo, 'checkout', '-qb', 'next');
      commit(p.repo, { 'src/store.ts': 'new Cache(value)\n' });
      sh(p.repo, 'checkout', '-q', 'main');
      p.conn.prepare("UPDATE project_settings SET target_branch = 'next'").run();
      const failure = 'failed: Module target changed. Reload before saving.';
      expect((await p.executeApproval()).note).toContain(failure);
      expect(latestApproval(p, 'project', 'save_owners')).toMatchObject({ answer: `Approve Modules — ${failure}` });
      expect(output.parse(await p.call('project', { action: 'draft_owners' }))).toMatchObject({
        hasCode: true, rows: [{ paths: ['src/'], protectedPatterns: ['new Cache('] }],
      });
      const next = sh(p.repo, 'rev-parse', 'next');
      const refreshed = output.parse(await p.call('project', { action: 'owners' }));
      expect(refreshed).toEqual({ ...saved, base: next });
      await expect(p.call('project', { action: 'save_owners', expectedRev: 1, base, rows: [] })).rejects.toThrow(/target changed/);
      const replacement = { ...proposal.rows[0]!, job: 'Own storage writes' };
      const fresh = await p.call('project', { action: 'save_owners', expectedRev: 1, base: next, rows: [replacement] });
      expect(fresh).toMatchObject({ awaitingOwner: true, card: 'Update Modules?' });
      expect((await p.executeApproval()).note).toContain('Saved Modules at revision 2');
      const updated = output.parse(await p.call('project', { action: 'owners' }));
      expect(updated).toEqual({ configured: true, rev: 2, base: next, rows: [
        { ...replacement, counts: [{ pattern: 'new Store(', current: 0, ceiling: 0 }] },
      ] });
      p.conn.prepare("UPDATE project_settings SET target_branch = 'missing'").run();
      expect(output.parse(await p.call('project', { action: 'draft_owners' }))).toEqual({ hasCode: null, rows: [], error: expect.any(String) });
      expect(output.parse(await p.call('project', { action: 'owners' }))).toEqual(updated);
      expect(input.safeParse({ op: 'draftOwners', rows: proposal.rows }).ok).toBe(false);
      await expect(p.call('project', { action: 'draft_owners', rows: [] })).rejects.toThrow();
    },
  },
  {
    tool: 'files_read',
    calls: ({ conn, repo }) => {
      writeFileSync(join(repo, 'client.ts'), 'new Store(a)\n  new Store(b)');
      return [{ action: 'owner_sites', ownerId: new OwnersStore(conn).read().rows[0]!.id, limit: 1 }];
    },
    proves: async ([answer], { conn, repo, call, server }) => {
      const { input, output } = RPC_CATALOG['roadmap.rules'];
      const first = output.parse(answer);
      if (!('sites' in first) || !first.nextCursor) throw new Error('Missing first owner page');
      const site = { path: 'client.ts', pattern: 'new Store(' };
      expect(first).toMatchObject({ paths: ['src/'], total: 2, sites: [{ ...site, line: 1, column: 1 }] });
      const id = new OwnersStore(conn).read().rows[0]!.id;
      const args = { action: 'owner_sites', ownerId: id, cursor: first.nextCursor };
      const next = await call('files_read', args);
      expect(output.parse(next)).toEqual({ ...first, sites: [{ ...site, line: 2, column: 3 }], nextCursor: null });
      expect(input.safeParse({ op: 'lookupOwner', id, root: repo }).ok).toBe(false);
      const job = new JobCaller(WORKER, DISPATCH as never, { preTurnHead: sh(repo, 'rev-parse', 'HEAD'), path: repo }, false);
      const token = server.grant(job);
      expect(await server.call(token, 'files_read', args)).toEqual({ ok: true, value: next });
      expect(await server.call(token, 'files_read', { ...args, root: repo })).toMatchObject({ ok: false });
      const chat = server.grant({ role: 'chat', sessionId: CHAT, dispatchId: null });
      const read = { action: 'owner_sites', ownerId: id };
      expect(await server.call(chat, 'files_read', read)).toMatchObject({ ok: false, error: 'No authorized workspace for owner lookup' });
      const pair = tempRepo();
      cleanups.push(pair.cleanup);
      writeFileSync(join(pair.repo, 'paired.ts'), 'new Store(c)');
      conn.prepare('INSERT INTO worktree_sessions (session_id, created_at) VALUES (?, 1)').run(CHAT);
      conn.prepare("INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at) VALUES (?, 'build', ?, 'pair/test', ?, 'active', 1)")
        .run('pair-' + CHAT, pair.repo, sh(pair.repo, 'rev-parse', 'HEAD'));
      expect(await server.call(chat, 'files_read', read)).toMatchObject({ ok: true, value: { total: 1, sites: [{ path: 'paired.ts' }] } });
      writeFileSync(join(repo, 'client.ts'), 'new Store(c)');
      await expect(call('files_read', args)).rejects.toThrow(/Stale owner cursor/);
    },
  },
  {
    tool: 'project',
    calls: () => [
      { action: 'host_access' }, { action: 'host_access', testCloudflareDomain: 'team.cloudflareaccess.com' }, { action: 'host_access', testPreviewDomain: 'example.com' },
      { action: 'host_access', connectedWebhooks: true, webhookQuery: 'cli', webhookOffset: 50, webhookLimit: 25 }, { action: 'host_access', recheckWebhooks: true },
      { action: 'set_host_access', port: 4200, previewDomain: null },
    ],
    proves: async (_, p) => {
      expect(reached.filter(({ name }) => name === 'global.host.access').map(({ input }) => (input as { op: string }).op)).toEqual(['get', 'testCloudflareCerts', 'testPreviewRoute', 'connectedWebhooks', 'recheckWebhooks', 'set']);
      expect(reached).toContainEqual({ name: 'global.host.access', input: { op: 'connectedWebhooks', query: 'cli', offset: 50, limit: 25 } });
      await expect(p.call('project', { action: 'host_access', testCloudflareDomain: 'a.example.com', testPreviewDomain: 'example.com' })).rejects.toThrow('not both');
      await expect(p.call('project', { action: 'set_host_access', publicUrl: 'https://relay.example.com' })).rejects.toThrow('System Settings → Server & Updates');
      await expect(p.call('project', { action: 'set_host_access' })).rejects.toThrow('say what changes');
    },
  },
  {
    tool: 'project',
    calls: () => acts('onboarding', { onboarding: 'status' }, { onboarding: 'setLegacyMode', legacyMode: 'keep' }, { onboarding: 'complete' }, { onboarding: 'dismiss' }),
    proves: async ([status, kept, , dismissed], p) => {
      expect(status).toMatchObject({ mode: 'paused', dismissedAt: null });
      expect(kept).toMatchObject({ mode: 'keep' });
      expect(dismissed).toMatchObject({ pending: false, dismissedAt: expect.any(Number) });
      await expect(p.call('project', { action: 'onboarding', onboarding: 'setLegacyMode' })).rejects.toThrow('needs legacyMode');
    },
  },
  {
    tool: 'project',
    calls: () => acts('setup_commands', {}, { machineSetup: { command: 'make tools', path: [], os: ['linux'] }, localFiles: ['.env'] }, { workspaceSetup: 'npm ci' }, { machineSetup: null }),
    proves: ([read, saved, , cleared]) => {
      expect(read).toMatchObject({ machine: null, workspaceCommand: null, localFiles: [] });
      expect(saved).toMatchObject({ machine: { command: 'make tools', path: [], os: ['linux'] }, localFiles: ['.env'] });
      expect(cleared).toMatchObject({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] });
    },
  },
  { tool: 'recipe', calls: () => [{ action: 'run', start: 'npm start' }] },
  {
    tool: 'project',
    // read the checks, replace them with one in a folder, then the legacy single-command setting puts back one at the root
    calls: ({ repo }) => (mkdirSync(join(repo, 'game')), [{ action: 'checks' }, { action: 'checks', checks: [{ cwd: 'game', command: 'true' }] }, { action: 'set_setting', setting: 'check_command', value: 'true' }]),
    proves: async ([read, replaced, legacy], p) => {
      expect(read).toMatchObject({ checks: [{ cwd: '.', command: 'true' }], command: 'true' });
      expect(replaced).toMatchObject({ checks: [{ cwd: 'game', command: 'true' }], command: null });
      expect(legacy).toEqual({ set: 'check_command', value: expect.objectContaining({ checks: [{ cwd: '.', command: 'true' }] }) });
      await expect(p.call('project', { action: 'checks', checks: [{ cwd: 'nowhere', command: 'true' }] })).rejects.toThrow('Check folder "nowhere" does not exist');
      expect(await p.call('project', { action: 'set_setting', setting: 'parallel_checks', value: 'off' })).toMatchObject({ set: 'parallel_checks', value: { parallel: { enabled: false, collisions: 0 } } });
      expect(await p.call('project', { action: 'checks' })).toMatchObject({ parallel: { enabled: false, collisions: 0 } });
    },
  },
  {
    tool: 'project',
    calls: () => Object.entries({
      notify: 'on', release_by_itself: 'on', merge_pull_requests: 'off', theme: 'pitch', accent: 'amber', 'notifyEvents.failures': 'off',
      leadDefault: JSON.stringify(SLOT), architectureModel: JSON.stringify(SLOT), spillWatermarkPercent: '90', governorReservedCores: '1', governorTestSlots: 'auto', governorCoresPerTest: '2', governorMaxParallelSlices: '6',
      updateConnectionId: 'c1', file_retention_days: '14',
      target_branch: 'main', delivery_mode: 'milestone_branch', pr_merge_mode: 'auto', milestone_merge_mode: 'direct', release_policy: 'auto_on_milestone', auto_push: 'off',
    }).map(([setting, value]) => ({ action: 'set_setting', setting, value })),
  },
  {
    tool: 'preview',
    calls: () => [
      ...acts('start', { target: 'main', args: ['--fast'] }), ...acts('restart', { target: 'main', args: ['--fast'] }), ...acts('rebuild', { target: 'main' }),
      ...acts('refresh', {}), ...acts('stop', {}), ...acts('pin', {}), { action: 'restart_service', service: 'web' },
      { action: 'stdin', data: 'y\n' }, { action: 'clear_logs' }, ...acts('open_browser', {}), ...acts('close_browser', {}),
      { action: 'configure', config: { kind: 'console', name: 'job', command: 'node', args: ['job.js'] }, startNew: true },
    ],
  },
  { tool: 'preview_read', calls: () => [{ action: 'status' }, { action: 'logs', lines: 5 }, { action: 'logs', service: 'web' }, { action: 'detect' }] },
  {
    tool: 'ai_tools',
    calls: () => [{}, { include: ['presets', 'registry', 'settings'] }, { includeBriefs: true }, { include: ['usage'], usageDays: 7 }],
    proves: ([tools, , full]) => {
      // Briefs are left out by default, and only in the clone: the pushed snapshot keeps them.
      const stripped = { ...RESEARCH, steps: RESEARCH.steps.map((step) => Object.fromEntries(Object.entries(step).filter(([key]) => key !== 'brief'))) };
      expect([(tools as { workflows: unknown }).workflows, (full as { workflows: unknown }).workflows]).toEqual([[stripped], [RESEARCH]]);
    },
  },
  {
    tool: 'workflow',
    calls: () => [
      ...acts('save', { workflow: CUSTOM }, { workflow: CUSTOM, projectScoped: true }), { action: 'reset', slug: 'feature' },
      ...acts('remove', { slug: 'custom' }, { slug: 'custom', projectScoped: true }),
      { action: 'run', slug: 'research', objective: 'Why is the build slow?' }, { action: 'run', slug: 'research', objective: 'Again', model: SLOT }, { action: 'stop', runId: PLAYBOOK_RUN },
      ...acts('settle_gate', { runId: PLAYBOOK_RUN, approve: true, note: 'Use option B' }, { runId: PLAYBOOK_RUN, approve: false }, { runId: PLAYBOOK_RUN, approve: false, revise: true, note: 'Cover the rollback path' }),
      { action: 'abtest_candidates', slug: 'feature', stepName: 'build' },
      ...acts('abtest_start', { slug: 'feature', stepName: 'review', challenger: SLOT, sliceIds: [S1] }, { slug: 'feature', stepName: 'build', challenger: { ...SLOT, effort: 'high', speed: 'fast' }, count: 2 }),
      { action: 'abtest_status', runId: PLAYBOOK_RUN }, { action: 'abtest_apply', runId: PLAYBOOK_RUN, target: 'project' },
      { action: 'list_triggers' },
      ...acts('save_trigger',
        { slug: 'research', objective: 'Why did it fail?', name: 'Triage', eventKind: 'baseline_failed', triggerId: TRIGGER, enabled: true, cooldownMs: 60_000 },
        { slug: 'research', objective: 'Weekly review', name: 'Weekly', cron: '0 6 * * 1', triggerId: TRIGGER, enabled: false, cooldownMs: 0 }),
      ...acts('toggle_trigger', { triggerId: TRIGGER, enabled: true }), ...acts('test_trigger', { triggerId: TRIGGER }),
      ...acts('trigger_runs', { triggerId: TRIGGER, limit: 5, cursor: '1:run' }), ...acts('mark_trigger_read', { triggerId: TRIGGER }), ...acts('remove_trigger', { triggerId: TRIGGER }),
    ],
  },
  {
    tool: 'subscription',
    calls: () => [
      { action: 'add', subscriptionId: 'work', label: 'Work', providerKey: 'claude', toolBridge: 'cli' }, { action: 'edit', subscriptionId: 'work', label: 'Job', providerKey: 'claude', toolBridge: 'mcp' },
      { action: 'refresh_usage', subscriptionId: 'work', force: true }, { action: 'check_updates', subscriptionId: 'work' },
      { action: 'update', subscriptionId: 'work', targetVersion: '2.0.0' }, { action: 'carry_on', subscriptionId: 'work' }, { action: 'remove', subscriptionId: 'work' },
      { action: 'sign_in', subscriptionId: 'claude', methodId: 'oauth' }, { action: 'cancel_sign_in', subscriptionId: 'claude' },
      { action: 'sign_out', subscriptionId: 'claude' }, { action: 'clear_secret', subscriptionId: 'claude', envKey: 'CLAUDE_CODE_OAUTH_TOKEN' },
      { action: 'probe', subscriptionId: 'claude', force: true },
    ],
  },
  {
    tool: 'integration',
    calls: (parity) => {
      writeFileSync(join(parity.repo, 'Dockerfile'), 'FROM node');
      return [
        { action: 'list' }, { action: 'add', label: 'Hub', registry: 'docker.io', username: 'me', scheme: 'auto' },
        { action: 'edit', connectionId: 'c1', label: 'Docker Hub', username: 'acme' }, { action: 'test', connectionId: 'c1', image: 'acme/app' }, { action: 'test', connectionId: 'c1', images: ['acme/app', 'acme/web'] },
        { action: 'remove', connectionId: 'c1' },
        { action: 'bindings' },
        { action: 'bind', area: 'deployment', integrationKey: 'relay', mode: 'command', command: 'make release' },
        { action: 'bind', area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', dockerfile: 'Dockerfile', context: '.', githubRelease: true },
        { action: 'bind', area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', companions: [COMPANION] },
        { action: 'bind', area: 'preview', integrationKey: 'local-docker' },
        { action: 'unbind', area: 'deployment' },
        { action: 'mcp_list' }, { action: 'mcp_add', name: 'Docs', url: 'https://mcp.example.com/mcp', authMode: 'oauth', scope: 'all_agents' },
        { action: 'mcp_edit', serverId: 'm1', url: 'https://mcp.example.com/v2' }, { action: 'mcp_edit', serverId: 'm1', name: 'Docs 2', scope: 'lead_and_playbooks' },
        { action: 'mcp_test', serverId: 'm1' }, { action: 'mcp_sign_out', serverId: 'm1' }, { action: 'mcp_bindings' },
        { action: 'mcp_enable', serverId: 'm1', enabled: true, scope: 'all_agents' }, { action: 'mcp_remove', serverId: 'm1' },
      ];
    },
    proves: () => {
      const sent = (rpc: string) => reached.filter((call) => call.name === rpc).map((call) => call.input);
      // an edit of one registry setting keeps the saved others; no call ever carries a token
      expect(sent('integrations.connections').filter((input) => (input as { op: string }).op === 'edit'))
        .toEqual([{ op: 'edit', id: 'c1', label: 'Docker Hub', config: { registry: 'docker.io', username: 'acme' } }]);
      expect(sent('integrations.connections').filter((input) => (input as { op: string }).op === 'test'))
        .toEqual([{ op: 'test', id: 'c1', image: 'acme/app' }, { op: 'test', id: 'c1', images: ['acme/app', 'acme/web'] }]);
      // an edit re-sends the stored header names without values; nothing Lead sends carries a value, a command or a sign-in
      const mcp = sent('integrations.mcp') as { op: string }[];
      expect(mcp.filter((input) => input.op === 'edit')).toEqual([
        { op: 'edit', id: 'm1', config: { transport: 'http', url: 'https://mcp.example.com/v2', authMode: 'oauth', headers: [{ key: 'X-Team' }] } },
        { op: 'edit', id: 'm1', name: 'Docs 2', defaultScope: 'lead_and_playbooks' },
      ]);
      expect(mcp.filter((input) => input.op === 'add')).toEqual([
        { op: 'add', name: 'Docs', config: { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'oauth' }, defaultScope: 'all_agents' },
      ]);
      expect(sent('integrations.mcpBindings')).toEqual([{ op: 'get' }, { op: 'set', serverId: 'm1', enabled: true, scope: 'all_agents' }]);
      // `project` `setup` reads the bindings too, so this tool's own calls are the last seven
      expect(sent('integrations.bindings').slice(-7)).toEqual([
        { op: 'get' },
        { op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'command', command: 'make release' } },
        { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', dockerfile: 'Dockerfile', context: '.', githubRelease: true } },
        // a bind with companions first reads the verifyCommands the owner saved, which it keeps and never lets Lead set
        { op: 'get' },
        { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', companions: [COMPANION] } },
        { op: 'save', binding: { area: 'preview', integrationKey: 'local-docker' } },
        { op: 'reset', area: 'deployment' },
      ]);
    },
  },
  {
    tool: 'files_read', calls: () => [{ action: 'list' }, { action: 'list', kind: 'report' }, { action: 'read_doc', path: 'docs/rules.md' }, { action: 'cleanup_preview' }],
    // the preview carries the auto-clean window `files.settings` answered
    proves: (answers) => expect(answers.at(-1)).toMatchObject({ buckets: { unlinkedScreenshots: { count: 2, bytes: 3 } }, retentionDays: 30 }),
  },
  {
    tool: 'files',
    calls: (p) => {
      mkdirSync(join(p.recordsDir, 'qa'), { recursive: true });
      writeFileSync(join(p.recordsDir, 'qa', 'shot.png'), 'png');
      return [
        { action: 'save_doc', path: 'docs/rules.md', title: 'Rules', summary: 'House rules', alwaysInclude: true, body: 'Be plain' },
        { action: 'save_doc', path: 'docs/rules.md', title: 'Rules', body: 'Changed' }, { action: 'delete', paths: ['qa/shot.png'] },
        { action: 'cleanup', buckets: ['unlinkedScreenshots'] },
      ];
    },
    // a doc saved with its summary and always-include left out keeps the doc's own (what `files.readDoc` answered)
    proves: () => expect(reached.filter((call) => call.name === 'files.saveDoc').map((call) => call.input)).toEqual([
      { path: 'docs/rules.md', title: 'Rules', summary: 'House rules', alwaysInclude: true, body: 'Be plain' },
      { path: 'docs/rules.md', title: 'Rules', summary: 'House rules', alwaysInclude: true, body: 'Changed' },
    ]),
  },
  { tool: 'project', calls: one({ action: 'remove', work: 'later', data: 'keep' }) },
  { tool: 'git_status', calls: () => [{}, { target: 'working', includeTree: true, fullFile: true, path: 'a.ts', startLine: 1 }, { target: 'milestone', milestoneId: M1, includeTree: true, fullFile: true, path: 'a.ts', startLine: 1 }, { sliceId: S1, includeDiff: true, fullFile: true, path: 'a.ts', startLine: 1 }, { releaseId: 'rel-1', fullFile: true, path: 'a.ts', startLine: 1 }], proves: ([git]) => expect(git).toMatchObject({ branch: 'main', hasCommit: true, stashes: [expect.stringMatching(/^stash@\{0\}/)] }) },
  {
    tool: 'relay_health',
    calls: () => [{}, { refreshProbe: true }],
    proves: () => expect(reached.filter(({ name }) => name === 'global.host.environment').map(({ input }) => input)).toEqual([{ op: 'probe', refresh: false }, { op: 'probe', refresh: true }]),
  },
  {
    tool: 'efficiency_report',
    calls: (parity) => {
      parity.conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-1', '${M1}', 'k1', 'First', 'git-tag', 'pending', 1, 1)`);
      return [
        {}, { workflowSlug: 'feature', workflowKind: 'delivery', stepName: 'build', sliceKind: 'docs', since: 0, until: 42, includeSuggestions: false, releaseLimit: 5 },
        { releaseId: 'rel-1', limit: 10 }, { sliceId: S1, runId: LEAD, limit: 10 },
      ];
    },
    proves: ([report]) => expect(report).toMatchObject({ checkHealth: { waits: [], slowdowns: [], flakes: [] } }),
  },
  {
    tool: 'worker_read',
    calls: () => [{ dispatchId: DISPATCH }, { dispatchId: DISPATCH, includeHandoff: true }],
    proves: ([worker, withHandoff]) => {
      expect(worker).toMatchObject({ dispatchId: DISPATCH, state: 'running' });
      expect(worker).not.toHaveProperty('handoff');
      expect(withHandoff).toMatchObject({ handoff: { dispatchId: DISPATCH, kind: 'plan', text: 'Do it' } });
    },
  },
  {
    tool: 'chat',
    calls: () => [...acts('list', {}, { includeArchived: true }), ...acts('read', { chatIds: [LEAD] }), ...acts('send', { chatIds: [LEAD], text: 'Go on' }), ...acts('steer', { chatIds: [LEAD], text: 'Hi' }), ...acts('stop', { chatIds: [LEAD] })],
  },
  { tool: 'chat', calls: one({ action: 'inbox' }), proves: ([inbox]) => expect(inbox).toMatchObject({ items: expect.any(Array), counts: { high: expect.any(Number), normal: expect.any(Number), low: expect.any(Number) } }) },
  {
    tool: 'chat',
    calls: (p) => (p.conn.db.exec(`UPDATE sessions SET state = 'needs_user' WHERE id = '${LEAD}'`), [{ action: 'dismiss_need', chatIds: [LEAD] }]), proves: ([dismissed]) => expect(dismissed).toEqual({ dismissed: 1 }),
  },
  {
    tool: 'chat',
    calls: () => [{ action: 'snooze_checks' }, { action: 'fix_checks' }],
    proves: () => expect(reached.filter(({ name }) => name === 'chat.inbox').map(({ input }) => input)).toEqual(
      expect.arrayContaining([{ op: 'snoozeChecks' }, { op: 'fixChecks', sessionId: LEAD }])),
  },
  {
    tool: 'chat',
    calls: (p) => {
      p.conn.db.exec(`INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${LEAD}', 90, 'owner', 'running', 1)`);
      const requestId = '00000000-0000-4000-8000-0000000000b1';
      return [
        { action: 'handover_status', chatId: LEAD }, { action: 'handover_start', chatId: CHAT, requestId, previousRequestId: null, draftRevision: 0 },
        { action: 'handover_cancel', chatId: CHAT, requestId }, { action: 'handover_suggestion', chatId: LEAD, choice: 'not_now' }, { action: 'handover_read', chatId: LEAD },
      ];
    },
    proves: (answers) => expect(answers.at(-1)).toMatchObject({ from: CHAT, text: 'The brief' }),
  },
  { tool: 'chat', calls: () => [{ action: 'rename', chatId: CHAT, title: 'Notes' }, ...['archive', 'unarchive', 'delete'].flatMap((action) => acts(action, { chatIds: [CHAT] }))] },
  {
    tool: 'reminder', calls: () => [{ action: 'cancel', reminderId: 'rem-1' }, { action: 'clear_sent' }],
    proves: (_, parity) => expect(count(parity, 'SELECT count(*) AS n FROM chat_reminders')).toBe(0),
  },
  {
    tool: 'remote_workers',
    calls: () => [
      { action: 'list' }, { action: 'revoke', workerId: WORKER_MACHINE },
      { action: 'set_paused', workerId: WORKER_MACHINE, paused: true }, { action: 'set_paused', workerId: WORKER_MACHINE, paused: false },
      { action: 'deny_join', requestId: 'req-1' }, { action: 'approve_join', requestId: 'req-1' },
      { action: 'setup_over_ssh', host: 'dev@box', name: 'box', serverUrl: 'https://relay.example.com' },
      { action: 'sign_in', workerId: WORKER_MACHINE, aiTool: 'claude', methodId: 'claudeai' }, { action: 'cancel_sign_in', workerId: WORKER_MACHINE, aiTool: 'claude' },
      { action: 'sign_out', workerId: WORKER_MACHINE, aiTool: 'claude' },
      { action: 'reprobe', workerId: WORKER_MACHINE }, { action: 'logs', workerId: WORKER_MACHINE, lines: 50 },
      { action: 'install_tool', workerId: WORKER_MACHINE, aiTool: 'codex' }, { action: 'update', workerId: WORKER_MACHINE },
      { action: 'provision', workerId: WORKER_MACHINE, tools: ['git', 'browser'] },
      { action: 'install_tool', workerId: WORKER_MACHINE, aiTool: 'copilot' },
      { action: 'drop_admin', workerId: WORKER_MACHINE },
      { action: 'provision_local', tools: ['copilot'] }, { action: 'reprobe_local' },
      { action: 'set_labels', workerId: WORKER_MACHINE, labels: ['gpu'] }, { action: 'set_labels', labels: [] },
      { action: 'set_ignored_tools', workerId: WORKER_MACHINE, ignoredTools: ['claude'] }, { action: 'set_ignored_tools', ignoredTools: [] },
      { action: 'pair', name: 'box', serverUrl: 'https://relay.example.com' },
    ],
    proves: (results, parity) => {
      expectApprovalNote(parity, 'remote_workers', 'approve_join', 'Let "box" join Relay as a worker?',
        'Approve only if the machine shows the check code ABC234.');
      expectApprovalNote(parity, 'remote_workers', 'setup_over_ssh', 'Set up dev@box as a Relay worker over SSH?',
        'Relay will install the worker, pair it with https://relay.example.com and start it.');
      expectApprovalNote(parity, 'remote_workers', 'pair', 'Issue a one-use pairing code for "box"?',
        'The new machine can join Relay as a worker. It receives project work only after you or Lead allow it.');
      const sent = reached.filter(({ name }) => name === 'global.workers').map(({ input }) => input);
      // a separate admin grant that outlives Relay's removed rule reaches Lead as the screen shows it
      expect(results[16]).toEqual({ workerId: WORKER_MACHINE, ok: true, error: null, admin: 'other' });
      // pairing waits for the card
      expect(sent).toContainEqual({ op: 'revoke', workerId: WORKER_MACHINE });
      expect(sent).toContainEqual({ op: 'setPaused', workerId: WORKER_MACHINE, paused: true });
      expect(sent).toContainEqual({ op: 'setPaused', workerId: WORKER_MACHINE, paused: false });
      expect(sent).toContainEqual({ op: 'approveJoin', requestId: 'req-1' });
      expect(sent).toContainEqual({ op: 'sshSetup', host: 'dev@box', name: 'box', serverUrl: 'https://relay.example.com' });
      expect(sent).toContainEqual({ op: 'signIn', workerId: WORKER_MACHINE, tool: 'claude', methodId: 'claudeai' });
      expect(sent).toContainEqual({ op: 'signInCancel', workerId: WORKER_MACHINE, tool: 'claude' });
      expect(sent).toContainEqual({ op: 'signOut', workerId: WORKER_MACHINE, tool: 'claude' });
      expect(sent).toContainEqual({ op: 'reprobe', workerId: WORKER_MACHINE });
      expect(sent).toContainEqual({ op: 'logs', workerId: WORKER_MACHINE, lines: 50 });
      expect(sent).toContainEqual({ op: 'installTool', workerId: WORKER_MACHINE, tool: 'codex' });
      expect(sent).toContainEqual({ op: 'provision', workerId: WORKER_MACHINE, tools: ['git', 'browser'] });
      expect(sent).toContainEqual({ op: 'update', workerId: WORKER_MACHINE });
      expect(sent).toContainEqual({ op: 'dropAdmin', workerId: WORKER_MACHINE });
      expect(sent).toContainEqual({ op: 'installTool', workerId: WORKER_MACHINE, tool: 'copilot' });
      expect(sent).toContainEqual({ op: 'provisionLocal', tools: ['copilot'] });
      expect(sent).toContainEqual({ op: 'reprobeLocal' });
      expect(sent).toContainEqual({ op: 'setLabels', workerId: WORKER_MACHINE, labels: ['gpu'] });
      expect(sent).toContainEqual({ op: 'setLabels', labels: [] });
      expect(sent).toContainEqual({ op: 'setIgnoredTools', workerId: WORKER_MACHINE, tools: ['claude'] });
      expect(sent).toContainEqual({ op: 'setIgnoredTools', tools: [] });
      expect(sent.at(-1)).toEqual({ op: 'pair', name: 'box', serverUrl: 'https://relay.example.com' });
    },
  },
  {
    tool: 'architecture_read',
    calls: () => [
      {},
      { op: 'summary' },
      { op: 'diagram', scopeId: null, focusId: null, drift: false },
      { op: 'findings', cursor: '0', limit: 10, scopeId: null, status: 'open', category: 'all', targetKind: 'box', targetId: 'packages/engine' },
    ],
  },
  {
    tool: 'architecture',
    calls: () => [
      { action: 'configure', expectedRev: 0, enabled: true, afterMilestone: false },
      { action: 'run', expectedRev: 0 },
      { action: 'pause', runId: 'run-1', expectedRev: 1 },
      { action: 'resume', runId: 'run-1', expectedRev: 2 },
      { action: 'cancel', runId: 'run-1', expectedRev: 3 },
      { action: 'scan_static' },
      { action: 'pause_enrich' },
      { action: 'resume_enrich' },
      { action: 'ignore_finding', findingId: 'COMP-1', reason: 'Planned refactor', expiresOn: '2028-02-01' },
      { action: 'reopen_finding', findingId: 'COMP-1' },
      {
        action: 'explain',
        question: 'How do layers connect?',
        target: { kind: 'box', id: 'packages/engine' },
        history: [{ question: 'Overview?', conclusion: 'Five packages.', files: ['packages/engine/src/index.ts'] }],
      },
    ],
  },
  {
    tool: 'slice_run',
    calls: ({ conn }) => {
      conn.transaction(() => writeMove(conn, { sliceId: S1, event: 'queue', to: 'queued', at: 41 }));
      testRunner(conn, scriptedAdapters().adapters).start(S1, workflow('docs'));
      conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES (?, 'manual', 1, 'Docs', 'manual')").run(S1);
      conn.transaction(() => writeMove(conn, { sliceId: S1, event: 'hold', at: 42, hold: checksSignOffHold('Docs') }));
      return [{ action: 'settle', decision: 'switch', sliceId: S1 }];
    },
  },
];

/** The `release` decisions that change nothing outside Relay, so they run at once instead of putting a card up. */
const RELEASE_AT_ONCE = new Set(['set_images', 'reprobe']);

/** Whether a call of `tool` with `args` only puts a card to the owner, whose click runs it. */
const isCard = (tool: string, args: Readonly<Record<string, unknown>>): boolean =>
  !(tool === 'release' && RELEASE_AT_ONCE.has(String(args.decision)))
  && (TOOL_REGISTRY[tool]?.approval === 'owner' || TOOL_REGISTRY[tool]?.actions?.[String(args.action)]?.approval === 'owner');

/** A step dispatch still running in a run of its own, its worker's session open, and a stash in the repository. */
function made(parity: Parity): void {
  parity.conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${WORKER_RUN}', 'Parity', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at, last_heartbeat_at)
      VALUES ('${DISPATCH}', '${WORKER_RUN}', 'task', 'agent', 'coder', 1, 'claude', 'opus', NULL, 'running', 1, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at)
      VALUES ('${WORKER}', 'Coder', 'claude', 'opus', '${DISPATCH}', '${LEAD}', 'open', 1, 1);
    INSERT INTO chat_reminders (id, session_id, note, due_at, created_at, updated_at) VALUES ('rem-1', '${LEAD}', 'Report back', 100, 1, 1);
    INSERT INTO chat_reminders (id, session_id, note, enabled, created_at, updated_at) VALUES ('rem-2', '${LEAD}', 'Sent', 0, 1, 1);
    INSERT INTO standing_consents (key, label, value, created_at) VALUES ('health:checks', 'Check health alert', '{}', 1);`);
  // a stash for git_status to list
  writeFileSync(join(parity.repo, 'shared.txt'), 'changed\n');
  execFileSync('git', ['stash', '--quiet'], { cwd: parity.repo });
}

const pairs = (map: Readonly<Record<string, readonly string[]>>): string[] => Object.entries(map).flatMap(([tool, rpcs]) => rpcs.map((rpc) => `${tool} → ${rpc}`));

/** An RPC input's runtime shape: an object's fields (a field `optional` or not, an object field with its own), or a discriminated union's options. */
interface Field { readonly optional: boolean; readonly shape?: Shape }
type Shape = Readonly<Record<string, Field>>;
interface Input { readonly shape?: Shape; readonly key?: string; readonly options?: readonly { readonly shape: Shape }[] }
type Rpc = keyof typeof RPC_CATALOG;

const tagOf = (field: Field | undefined): string => String((field as { literal?: unknown } | undefined)?.literal);

/**
 * The parity keys of `shape`'s fields under `at`, or of those `value` gives when one is passed: a required object field
 * (`changes` of `global.settings.set`) counts by each of its own fields, every other field by its name.
 */
function fieldKeys(shape: Shape, at: string, skip: string | undefined, value?: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(shape).filter(([name]) => name !== skip && (value === undefined || value[name] !== undefined)).flatMap(([name, field]) => {
    const nested = value?.[name];
    if (field.optional || field.shape === undefined) return [`${at}${name}`];
    return fieldKeys(field.shape, `${at}${name}.`, undefined, value === undefined ? undefined : (nested as Readonly<Record<string, unknown>>));
  });
}

/**
 * What one call of `rpc` can do, as parity keys: `rpc#op=save` for each branch of a discriminated input (by its `op`,
 * `action`, `kind`, `how` or `target`), `rpc#op=save.name` for each field of a branch, `rpc#name` for a plain input's.
 * Given `value` (an input it was called with), the keys that call reached.
 */
function surface(rpc: Rpc, value?: Readonly<Record<string, unknown>>): string[] {
  const input = RPC_CATALOG[rpc].input as Input;
  if (input.key === undefined || input.options === undefined) return fieldKeys(input.shape ?? {}, `${rpc}#`, undefined, value);
  const { key, options } = input;
  return options.filter((option) => value === undefined || tagOf(option.shape[key]) === value[key]).flatMap((option) => {
    const branch = `${rpc}#${key}=${tagOf(option.shape[key])}`;
    return [branch, ...fieldKeys(option.shape, `${branch}.`, key, value)];
  });
}

/** How the note of what ran names an approved card of `tool` called with `args`. */
const ranAs = (tool: string, args: Readonly<Record<string, unknown>>): string => (args.action === undefined ? tool : `${tool} ${String(args.action)}`);

/** The RPCs `calls` reached that count for `tool`: every RPC is asked what its catalog takes, and a read of one that also writes does not count for a tool that changes. */
function countedFor(tool: string, calls: readonly { name: string; input?: unknown }[]): string[] {
  for (const call of calls) if ('input' in call && Object.hasOwn(RPC_CATALOG, call.name)) RPC_CATALOG[call.name as keyof typeof RPC_CATALOG].input.parse(call.input);
  const changes = TOOL_REGISTRY[tool]?.annotations.readOnlyHint === false;
  return calls.filter(({ input }) => !changes || !READS.has(String((input as { op?: unknown } | undefined)?.op))).map(({ name }) => name);
}

/** Runs every planned call (approving each card) and its proof; answers the RPCs each tool was seen reaching. */
async function runPlan(parity: Parity): Promise<Map<string, Set<string>>> {
  const seen = new Map<string, Set<string>>();
  for (const { tool, calls, proves } of PLAN) {
    const answers: unknown[] = [];
    const from = reached.length;
    for (const args of calls(parity)) {
      answers.push(await parity.call(tool, args));
      // an owner's card only asks: the owner's approval runs it, once
      if (!isCard(tool, args)) continue;
      const ran = (await parity.executeApproval()).note;
      expect([ran.includes(`- ${ranAs(tool, args)}: `), ran.includes('failed')]).toEqual([true, false]);
    }
    seen.set(tool, new Set([...(seen.get(tool) ?? []), ...countedFor(tool, reached.slice(from))]));
    await proves?.(answers, parity);
  }
  return seen;
}

test('every mapped Lead tool, run as Lead runs it, reaches each RPC it maps on a real boundary, and every op branch and key field of it, or names why not', async () => {
  const mapped = Object.entries(TOOL_REGISTRY).filter(([, tool]) => tool.audiences.includes('lead') && tool.rpc.length > 0).map(([name]) => name);
  expect([...new Set(PLAN.map((step) => step.tool))].sort()).toEqual([...mapped].sort());
  const parity = leadParity();
  const from = reached.length;
  made(parity);
  const seen = await runPlan(parity);

  const listed = new Set([...pairs(DIRECT_BY_DESIGN), ...pairs(KNOWN_PARITY_GAPS)]);
  const mappedPairs = mapped.flatMap((tool) => (TOOL_REGISTRY[tool]?.rpc ?? []).map((rpc) => ({ pair: `${tool} → ${rpc}`, hit: seen.get(tool)?.has(rpc) === true })));
  expect({
    unreached: mappedPairs.filter(({ pair, hit }) => !hit && !listed.has(pair)).map(({ pair }) => pair),
    reachedButListed: mappedPairs.filter(({ pair, hit }) => hit && listed.has(pair)).map(({ pair }) => pair),
    namedButNotMapped: [...listed].filter((pair) => !mappedPairs.some((each) => each.pair === pair)),
    directWithoutProof: Object.keys(DIRECT_BY_DESIGN).filter((tool) => !PLAN.some((step) => step.tool === tool && step.proves !== undefined)),
  }).toEqual({ unreached: [], reachedButListed: [], namedButNotMapped: [], directWithoutProof: [] });

  // Field and op parity: of each RPC a Lead tool reaches on a boundary, every branch and key field the window can send,
  // taken together over every Lead tool that reaches it, is sent by some call, or is named an exception with its reason.
  const boundary = new Set(mappedPairs.filter(({ hit }) => hit).map(({ pair }) => pair.split(' → ')[1] as Rpc));
  const sent = new Set(reached.slice(from).filter((call) => boundary.has(call.name as Rpc) && 'input' in call)
    .flatMap((call) => surface(call.name as Rpc, call.input as Readonly<Record<string, unknown>>)));
  const offered = [...boundary].flatMap((rpc) => surface(rpc));
  const excepted = [...Object.keys(FIELD_EXCEPTIONS), ...Object.keys(FIELD_GAPS)];
  expect({
    unsent: offered.filter((key) => !sent.has(key) && !excepted.includes(key)),
    sentButExcepted: excepted.filter((key) => sent.has(key)),
    exceptedButNotOffered: excepted.filter((key) => !offered.includes(key)),
  }).toEqual({ unsent: [], sentButExcepted: [], exceptedButNotOffered: [] });
});

test('a chat reads the practice guides and runs, stops and settles playbooks, and is refused every workflow admin action', async () => {
  const { server, conn } = leadParity();
  const chat = server.grant({ role: 'chat', sessionId: CHAT, dispatchId: null });
  // a chat stops only a run it owns
  conn.prepare('UPDATE runs SET lead_session_id = ? WHERE id = ?').run(CHAT, PLAYBOOK_RUN);
  expect(await server.call(chat, 'files_read', { action: 'guide', name: 'testing' })).toEqual({ ok: true, value: readGuide('testing') });
  expect(await server.call(chat, 'workflow', { action: 'run', slug: 'research', objective: 'Why is the build slow?' })).toMatchObject({ ok: true });
  expect(await server.call(chat, 'workflow', { action: 'stop', runId: PLAYBOOK_RUN })).toMatchObject({ ok: true });
  // the seeded run has no open wait: refused for that, not for the role
  const settled = await server.call(chat, 'workflow', { action: 'settle_gate', runId: PLAYBOOK_RUN, approve: true });
  expect(settled.ok ? '' : settled.error).not.toContain('action: expected one of');
  const actions = TOOL_REGISTRY.workflow!.inputSchema.properties.action!.enum as readonly string[];
  for (const action of actions.filter((each) => !['run', 'stop', 'settle_gate'].includes(each))) {
    const refused = await server.call(chat, 'workflow', { action });
    expect(refused.ok ? '' : refused.error, action).toContain('action: expected one of run, stop, settle_gate');
  }
});

const WORKER_TOOLS = Object.entries(TOOL_REGISTRY).filter(([, tool]) => tool.audiences.includes('worker')).map(([name]) => name).sort();
const [BUILD, REVIEW] = ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'];
const SLICE_RUN = '00000000-0000-4000-8000-0000000000c1';

/** Slice S1 being built in a run of its own: a build and a review step running, two plan tasks, a check the tests prove and one they do not. */
function sliceRun(parity: Parity): (dispatchId: string) => (tool: string, args: Readonly<Record<string, unknown>>) => ReturnType<ToolServer['call']> {
  parity.conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${SLICE_RUN}', '${S1}', 'One', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at)
      VALUES ('${BUILD}', '${SLICE_RUN}', 'build', 'agent', 'coder', 1, 'running', 1, 1), ('${REVIEW}', '${SLICE_RUN}', 'review', 'review', 'reviewer', 1, 'running', 1, 1);
    INSERT INTO slice_checklist (slice_id, position, text) VALUES ('${S1}', 1, 'Write it'), ('${S1}', 2, 'Test it');
    INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES ('${S1}', 'proved', 1, 'Proved', 'tests'), ('${S1}', 'seen', 2, 'Seen', 'in the product');`);
  return (dispatchId) => {
    const token = parity.server.grant({ role: 'worker', sessionId: WORKER, dispatchId: dispatchId as never });
    return (tool, args) => parity.server.call(token, tool, args);
  };
}
const row = (parity: Parity, sql: string, ...params: string[]): unknown => parity.conn.prepare(sql).get(...params);

test('Lead reads, sets and resets the Architecture review model, and a malformed value is refused before the host hears of it', async () => {
  const parity = leadParity();
  const set = (value: string) => parity.call('project', { action: 'set_setting', setting: 'architectureModel', value });
  expect(await parity.call('ai_tools', { include: ['settings'] })).toMatchObject({ settings: { architectureModel: SLOT } });
  const from = reached.length;
  await set(JSON.stringify(SLOT));
  await set('null');
  expect(reached.slice(from)).toEqual([SLOT, null].map((architectureModel) => ({ name: 'global.settings.set', input: { changes: { architectureModel } } })));
  await expect(set('opus')).rejects.toThrow('is not valid JSON');
  await expect(set('{"runner":"claude","model":""}')).rejects.toThrow('architectureModel.model');
  expect(reached).toHaveLength(from + 2);
});

test('lead-parity-named-checks: Lead saves a check\'s name and a step\'s picked checks, and reads the name back', async () => {
  const parity = leadParity();
  const checks = [{ cwd: '.', command: 'true', name: 'lint' }];
  expect(await parity.call('project', { action: 'checks', checks })).toMatchObject({ checks });
  expect(await parity.call('project', { action: 'checks' })).toMatchObject({ checks });
  const steps = CUSTOM.steps.map((step) => (step.step_type === 'merge' ? { ...step, checkNames: ['lint'] } : step));
  const from = reached.length;
  await parity.call('workflow', { action: 'save', workflow: { ...CUSTOM, steps } });
  expect(reached.slice(from)).toMatchObject([{ name: 'global.workflows.change', input: { workflow: { steps: steps.map(({ step_name }) => (step_name === 'merge' ? { checkNames: ['lint'] } : { step_name })) } } }]);
});

test('every worker tool is live in the assembled ToolServer, the verdict only on a review step', async () => {
  const parity = leadParity();
  made(parity);
  const build = sliceRun(parity)(BUILD);
  for (const name of ['testing', 'boundaries', 'performance', 'hygiene']) {
    const args = { action: 'guide', name };
    const body = readGuide(name);
    expect(await parity.call('files_read', args)).toBe(body);
    expect(await build('files_read', args)).toEqual({ ok: true, value: body });
  }
  const listing = (dispatchId: string) =>
    parity.server.list(parity.server.grant({ role: 'worker', sessionId: WORKER, dispatchId: dispatchId as never })) ?? [];
  const listed = (dispatchId: string): string[] => listing(dispatchId).map((tool) => tool.name).sort();
  expect([listed(REVIEW), listed(BUILD)]).toEqual([WORKER_TOOLS, WORKER_TOOLS.filter((name) => name !== 'verdict')]);
});

test('a verdict keeps its summary and findings and rules any check of the slice, a test-proved one included, with its reason, step and time, all or nothing', async () => {
  const parity = leadParity();
  made(parity);
  const review = sliceRun(parity)(REVIEW);
  const checks = 'SELECT check_key AS key, met, ruled_reason AS reason, ruled_by AS by, ruled_at AS at FROM acceptance_checks WHERE slice_id = ? ORDER BY position';
  const all = (): unknown => parity.conn.prepare(checks).all(S1);
  const kept = `SELECT verdict, summary, findings_json AS findings FROM step_dispatches WHERE id = ?`;
  // a ruling on a check the slice does not have is refused, and nothing of the verdict is kept
  expect(await review('verdict', { verdict: 'approve', checks: [{ checkId: 'proved', met: true }, { checkId: 'missing', met: true }] })).toMatchObject({ ok: false });
  expect([row(parity, kept, REVIEW), all()]).toEqual([{ verdict: null, summary: null, findings: null }, [
    { key: 'proved', met: 0, reason: null, by: null, at: null }, { key: 'seen', met: 0, reason: null, by: null, at: null },
  ]]);
  expect(await review('verdict', {
    verdict: 'changes_needed', summary: 'Nearly', findings: [{ text: 'Name it', file: 'a.ts', line: 3, severity: 'small' }],
    checks: [{ checkId: 'proved', met: true, reason: 'Covered by its test' }, { checkId: 'seen', met: false, reason: 'No button' }],
  })).toEqual({ ok: true, value: { verdict: 'changes_needed' } });
  expect(row(parity, kept, REVIEW)).toEqual({ verdict: 'changes_needed', summary: 'Nearly', findings: JSON.stringify(['[small] a.ts:3 Name it', 'Acceptance check seen is not met: No button']) });
  expect(all()).toEqual([
    { key: 'proved', met: 1, reason: 'Covered by its test', by: 'review', at: 42 }, { key: 'seen', met: 0, reason: 'No button', by: 'review', at: 42 },
  ]);
});

test('a slice\'s builder ticks its plan\'s tasks; a task the plan lacks is refused, and the retired coordinator tools are unknown', async () => {
  const parity = leadParity();
  made(parity);
  const build = sliceRun(parity)(BUILD);
  expect(await build('task_done', { task: 2 })).toEqual({ ok: true, value: { ticked: 2 } });
  expect(await build('task_done', { task: 3 })).toMatchObject({ ok: false });
  for (const retired of ['report_done', 'ask', 'mail', 'inbox']) expect(await build(retired, {}), retired).toMatchObject({ ok: false, unknownTool: true });
  expect(await parity.server.call(parity.server.grant({ role: 'lead', sessionId: LEAD, dispatchId: null }), 'workers', { action: 'create_run', objective: 'x' }))
    .toMatchObject({ ok: false, unknownTool: true });
  expect(parity.conn.prepare('SELECT position, done FROM slice_checklist WHERE slice_id = ? ORDER BY position').all(S1)).toEqual([{ position: 1, done: 0 }, { position: 2, done: 1 }]);
});

test('unified-work-source-ui: Lead and the UI share backlog changes and failures, and webhooks stay independent', async () => {
  const status = { repo: 'cli/cli', state: 'verified', instant: true, problem: null, detail: null, webhookUrl: 'https://r.example.com/api/webhooks/github', bypassPath: '/api/webhooks/github', hookId: 1, lastDeliveryAt: 1, lastSyncAt: 1, lastResponseCode: 200, sharedProjects: 1 } as const;
  const host: unknown[] = [];
  const conn = testProject();
  cleanups.push(() => conn.db.close());
  const store = new ProjectIntegrationsStore(conn);
  const unexpected = (): never => { throw new Error('Settings must not start work or contact GitHub'); };
  const team = { id: 'm', g: 0, at: '2026-01-01T00:00:00Z', author: { login: 'dev', role: 'team' }, body: 'Fix this' } as const;
  const cached = {
    op: 'pull_status', prNumber: 7, status: {
      repo: 'cli/cli', headSha: 'abc', stale: false, checks: 'SUCCESS', review: 'APPROVED',
      detail: {
        title: 'Untrusted title', groups: [{ kind: 'thread' }], failedChecks: [],
        items: [team, { ...team, id: 'outside', author: { login: 'guest', role: 'outsider' }, body: 'Untrusted reply' }],
      },
    },
  } as const;
  const bridge = new HostBridge((message) => {
    if (message.type === 'host.call' && message.call.name === 'host.github.pulls') {
      host.push(message.call.input);
      bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: cached } });
      return;
    }
    if (message.type !== 'host.call' || message.call.name !== 'host.github.webhook') return unexpected();
    host.push(message.call.input);
    bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: status } });
  });
  const { external: handlers, work } = projectSources(conn, store, {
    bridge, worktrees: testWorktrees(conn, '', ''), repoDir: '', recordsDir: '', projectId: 'p', mainBranch: () => 'main',
    now: () => 1, starter: { start: unexpected, startPair: unexpected }, chats: { open: unexpected }, kick: unexpected,
    run: command => command === 'git' ? Promise.resolve({ ok: true, stdout: 'git@github.com:cli/cli.git' }) : unexpected(),
  });
  const tools = composeTools(externalTools(handlers));
  const caller = { role: 'lead', sessionId: LEAD, dispatchId: null } as never;
  const ui = handlers['external.items'];
  const read = () => tools.external_read!({ action: 'settings' }, caller);
  const github = await ui({ op: 'settings_set', workSource: 'github', githubIssueFilter: { label: 'bug' } });
  expect(await read()).toEqual(github);
  expect(work.capabilities()).toEqual({ ok: true, value: { edit: false } });
  conn.db.exec("UPDATE project_integrations SET integration_key = 'jira' WHERE area = 'work'");
  const { problem } = store.areaBinding('work');
  expect(problem).toMatch(/jira.*not available/);
  await expect(read()).rejects.toThrow(problem);
  await expect(ui({ op: 'settings_get' })).rejects.toThrow(problem);
  expect(work.capabilities()).toMatchObject({ ok: false, fault: { message: problem } });

  const selected = { op: 'pull_status', prNumber: 7 } as const;
  expect(await ui(selected)).toEqual(cached);
  expect(await tools.external_read!({ action: selected.op, prNumber: 7 }, caller)).toEqual({
    ...cached, status: { ...cached.status, detail: {
      groups: cached.status.detail.groups, failedChecks: [], items: [team, { id: 'outside', g: 0, withheld: true }],
    } },
  });
  expect(host).toEqual(Array(2).fill({ ...selected, repo: 'cli/cli' }));

  const answer = { op: 'webhook', webhook: status };
  const cases = [
    { ui: { op: 'webhook_get' }, tool: ['external_read', { action: 'webhook' }], host: { op: 'get' } },
    { ui: { op: 'webhook_get', refresh: true }, tool: ['external_read', { action: 'webhook', refresh: true }], host: { op: 'get', refresh: true } },
    { ui: { op: 'webhook_register' }, tool: ['external', { action: 'webhook_register' }], host: { op: 'register' } },
    { ui: { op: 'webhook_remove' }, tool: ['external', { action: 'webhook_remove' }], host: { op: 'remove' } },
  ] as const;
  for (const { ui, tool: [name, args], host: sent } of cases) {
    host.length = 0;
    const fromUi = await handlers['external.items'](RPC_CATALOG['external.items'].input.parse(ui));
    const fromLead = await tools[name]!(args, caller);
    expect(host, ui.op).toEqual([sent, sent]);
    expect(RPC_CATALOG['external.items'].output.parse(fromUi)).toEqual(answer);
    expect(fromLead).toEqual(fromUi);
  }

  const recovered = await tools.external!({ action: 'set_settings', workSource: 'local', githubPrAlerts: false }, caller);
  expect(recovered).toEqual({ op: 'settings', settings: { workSource: 'local', githubPrAlerts: false, githubIssueFilter: { label: 'bug' } } });
  expect(await ui({ op: 'settings_get' })).toEqual(recovered);
  expect(work.capabilities()).toEqual({ ok: true, value: { edit: true } });
});
