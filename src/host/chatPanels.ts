import type { Plan } from '../shared/contracts/plan';
import { randomBytes } from 'node:crypto';
import { settings } from './settings';
import { attach as attachFiles } from './attachments';
import { PAGE_GUARD, clean, findPage, inlineAssets, sealedPage } from './previewPage';
import { describe, kindOf } from './viewer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Runtime } from '../runtime/Runtime';
import type { AppBoot } from '../shared/contracts/appBoot';
import type { EditScope } from '../shared/contracts/team';
import { relativeInside } from '../shared/contracts/changes';
import { relayDir } from '../utils/RelayHome';
import { RUNTIME_REQUEST_NAMES, type ChangeEvent, type RuntimeRequestName } from '../shared/contracts/runtimeApi';
import { hostRequests, webviewToHostSchema, type HostRequestName, type HostToWebview, type UpdateTopic } from '../shared/contracts/webviewProtocol';
import { chatTitle } from '../shared/title';
import { validate } from '../shared/validate';
import { log } from '../utils/Logger';
import { knowledgeHost } from '../plan/knowledge';
import { useViewer } from './openFile';
import { planHost } from './plan';
import { planRequests } from '../plan/planRequests';
import { SLOW_MS, healthHost } from '../plan/health';
import { agentTools } from '../plan/agentTools';
import { PageServer } from './pageServer';
import { subscriptionsHost } from '../plan/subscriptions';
import { vscodeHostEnv } from './hostEnv';
import { screenRequests } from '../plan/screenRequests';
import { teamHost } from '../plan/team';

const VIEW_TYPE = 'relay.chat';
const BASE_SCHEME = 'relay-base';

type HostHandlers = { [K in HostRequestName]: (params: any) => Promise<unknown> };

/**
 * Chats as editor tabs (brief, section 11.1). Each panel hosts the one webview application, booted
 * with its session id. The panel keeps no state: everything it shows comes from the runtime, so a
 * hidden, reloaded or restored panel rebuilds from a query.
 */
export function registerChatPanels(context: vscode.ExtensionContext, runtime: Runtime, ready: Promise<void> = Promise.resolve()): { needsYou(count: number): void; /** The roadmap as the screens are given it: the status bar counts what needs the owner from the same plan. */ plan(): Plan } {
  const panels = new Map<vscode.WebviewPanel, { sessionId: string | undefined; retitle(): void }>();

  // Committed changes go to every open panel, gathered so a burst of chunks is one message
  let gathered: ChangeEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  context.subscriptions.push({
    dispose: runtime.onChange((event) => {
      // A chat that was named, or got its first message, shows that on its tab
      if (event.table === 'sessions') {
        for (const state of panels.values()) {
          if (state.sessionId === event.id) {
            state.retitle();
          }
        }
      }
      gathered.push(event);
      timer ??= setTimeout(() => {
        const events = gathered;
        gathered = [];
        timer = undefined;
        const message: HostToWebview = { type: 'changes', events };
        for (const view of views) {
          void view.postMessage(message);
        }
      }, 30);
    }),
  });

  // The left side of a diff: a file as it was in the session's base snapshot
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, {
      async provideTextDocumentContent(uri) {
        const [, sessionId, ...rest] = uri.path.split('/');
        const answer = await runtime.request('session.fileAtBase', { sessionId, path: rest.join('/') });
        return answer.ok ? (answer.value.text ?? '') : '';
      },
    }),
  );

  /** Tells every screen that something it may show changed, by topic: each reads again only what it shows. */
  const tell = (topic: UpdateTopic) => {
    for (const view of views) {
      void view.postMessage({ type: 'topic', topic } satisfies HostToWebview);
    }
  };
  // (what the screens' parts need from VS Code: its folders, state, dialogs, terminal and settings)
  const env = vscodeHostEnv(context, (sessionId) => void showChat(sessionId));
  const subs = subscriptionsHost(env, runtime, () => tell('subs'));
  const team = teamHost(env, runtime, subs.catalogs, () => tell('team'));
  const knowledge = knowledgeHost(env, runtime, () => tell('knowledge'));
  const plan = planHost(context, runtime, () => tell('plan'), (sessionId) => void showChat(sessionId));
  // Relay watching itself: looks every few minutes; kept on this machine
  const health = healthHost(env, runtime, () => tell('health'));
  // The screens' requests that are the same wherever Relay runs (src/plan/screenRequests.ts)
  const screens = screenRequests({ env, runtime, plan, knowledge, team, subs, health, tell });
  /** A file an agent asked to show the owner while Relay's window was not up: shown when it is. */
  let showFileNext: { path: string; sessionId: string } | undefined;
  // What the screens can do is what agents can ask for: the same actions, as tools
  runtime.relayActions = agentTools(runtime, plan, () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, knowledge, health, async (target, sessionId) => {
    const cleaned = clean(target);
    const { file, looked } = await resolveFile(cleaned, { sessionId });
    if (!file) {
      return `there is no file ${cleaned}. Looked in: ${looked.join(', ') || 'nowhere, as no folder is open'}. Give its full path.`;
    }
    // Shown in the middle of Relay's own window, never in a tab: the window is brought forward first
    showFileNext = { path: file, sessionId };
    await vscode.commands.executeCommand('relay.cockpit.focus');
    if (cockpit && (await cockpit.webview.postMessage({ type: 'showFile', path: file, sessionId } satisfies HostToWebview))) {
      showFileNext = undefined;
    }
    return null;
  });
  // The setup card: asked for by the command (shown even when nothing is left), and the key it was put away under
  // What each AI tool offers is read the moment Relay is up, then every 15 minutes
  void ready.then(() => subs.readModels());
  const reading = setInterval(() => void subs.readModels(), 15 * 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(reading) });
  const pageServer = new PageServer();
  context.subscriptions.push(pageServer);
  const host: HostHandlers = {
    // (knowledge, team, AI tools, health, git, setup, sent messages: answered by the same code the app uses)
    ...screens.handlers,
    // (the plan and the product run: answered by the same code the app uses, src/plan/planRequests.ts)
    ...(planRequests(plan, {
      runtime,
      root: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      changed: () => tell('plan'),
      writeSetting: async (key, value) => void (await vscode.workspace.getConfiguration('relay').update(key, value, vscode.ConfigurationTarget.Global)),
      topicTitles: () => new Map(knowledge.get().topics.map((topic) => [topic.name, topic.title])),
    })),
    'host.openFile': async ({ path: target, cwd, line, sessionId }: { path: string; cwd?: string; line?: number; sessionId?: string }) => {
      await view(target, { cwd, line, sessionId });
      return {};
    },
    'host.attach': async ({ pick, paths, data }: { pick?: boolean; paths?: string[]; data?: { name: string; data: string }[] }) => {
      let chosen = paths ?? [];
      if (pick) {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFiles: true, canSelectFolders: false, openLabel: 'Attach', defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri });
        chosen = [...chosen, ...(picked ?? []).map((uri) => uri.fsPath)];
      }
      // (what was dropped from outside VS Code is kept in Relay's own storage, not in the project)
      const attached = attachFiles({ paths: chosen, data }, path.join(context.globalStorageUri.fsPath, 'attachments'));
      return attached;
    },
    'host.preview': async ({ sessionId, path: target }: { sessionId: string; path: string }) => {
      await view(target, { sessionId });
      return {};
    },
    'host.viewer.read': async ({ file, sessionId }: { file: string; sessionId?: string }) => {
      const looked = viewerLooked.get(file);
      if (looked) {
        return describe(file, { looked });
      }
      return describe(file, { where: whereOf(file), changed: sessionId ? await changedIn(sessionId, file) : false });
    },
    'host.viewer.act': async ({ file, action, sessionId, line }: { file: string; action: 'edit' | 'open' | 'reveal' | 'browser' | 'changes'; sessionId?: string; line?: number }) => {
      const uri = vscode.Uri.file(file);
      if (action === 'open') {
        // (a kind Relay does not show: VS Code opens it with whatever it has for it)
        await vscode.commands.executeCommand('vscode.open', uri);
      } else if (action === 'edit') {
        const position = line ? new vscode.Position(Math.max(0, line - 1), 0) : undefined;
        await vscode.window.showTextDocument(uri, { preview: false, selection: position && new vscode.Range(position, position) });
      } else if (action === 'reveal') {
        // (in the file list when it is in the window's folders; else in the system's own file browser)
        await vscode.commands.executeCommand(vscode.workspace.getWorkspaceFolder(uri) ? 'revealInExplorer' : 'revealFileInOS', uri);
      } else if (action === 'browser') {
        await vscode.env.openExternal(uri);
      } else if (action === 'changes' && sessionId) {
        await host['host.openDiff']({ sessionId, path: file });
      }
      return {};
    },
    'host.openDiff': async ({ sessionId, path: target }: { sessionId: string; path: string }) => {
      const session = runtime.journal.getSession(sessionId);
      const inside = session?.cwd ? relativeInside(session.cwd, target) : undefined;
      if (!session?.cwd || !inside) {
        return undefined;
      }
      const base = vscode.Uri.from({ scheme: BASE_SCHEME, path: `/${sessionId}/${inside}` });
      await vscode.commands.executeCommand('vscode.diff', base, vscode.Uri.file(path.join(session.cwd, inside)), `${path.basename(inside)} (${session.agentName}'s changes)`);
      return {};
    },
    'host.openChat': async ({ sessionId }: { sessionId: string }) => {
      open(sessionId);
      return {};
    },
    'host.openRun': async ({ runId }: { runId: string }) => {
      openPage('run', { runId }, 'Job');
      return {};
    },
    'host.deleteChat': async ({ sessionId }: { sessionId: string }) => {
      const session = runtime.journal.getSession(sessionId);
      if (!session) {
        return { deleted: false, problem: 'That chat is no longer here.' };
      }
      const helpers = runtime.journal.listSessions().filter((other) => other.parentSessionId === sessionId).length;
      const name = chatTitle(session) ?? `${session.agentName}'s chat`;
      const answer = await vscode.window.showWarningMessage(`Delete the chat "${name}"?`, { modal: true, detail: `This deletes its messages${helpers ? `, the ${helpers === 1 ? 'chat of the agent' : `chats of the ${helpers} agents`} that helped in it,` : ''} and the records of its jobs. It cannot be undone. Your files are not touched.` }, 'Delete');
      if (answer !== 'Delete') {
        return { deleted: false, problem: null };
      }
      const removed = await runtime.request('session.delete', { sessionId });
      if (!removed.ok) {
        return { deleted: false, problem: removed.error.issues[0] || 'The chat could not be deleted.' };
      }
      // Its tabs have nothing to show any more
      for (const [panel, state] of [...panels]) {
        if (state.sessionId && removed.value.sessions.includes(state.sessionId)) {
          panel.dispose();
        }
      }
      return { deleted: true, problem: null };
    },
    'host.deleteChats': async ({ sessionIds }: { sessionIds: string[] }) => {
      const chats = sessionIds.map((id) => runtime.journal.getSession(id)).filter((session): session is NonNullable<typeof session> => !!session);
      if (!chats.length) {
        return { deleted: 0, kept: [], problem: 'Those chats are no longer here.' };
      }
      const answer = await vscode.window.showWarningMessage(
        chats.length === 1 ? `Delete the chat "${chatTitle(chats[0]) ?? `${chats[0].agentName}'s chat`}"?` : `Delete ${chats.length} chats?`,
        { modal: true, detail: 'This deletes their messages, the chats of the agents that helped in them, and the records of their jobs. It cannot be undone. Your files are not touched.' },
        'Delete',
      );
      if (answer !== 'Delete') {
        return { deleted: 0, kept: [], problem: null };
      }
      let deleted = 0;
      const kept: string[] = [];
      const gone = new Set<string>();
      for (const chat of chats) {
        const removed = await runtime.request('session.delete', { sessionId: chat.id });
        if (removed.ok) {
          deleted += 1;
          (removed.value?.sessions ?? []).forEach((id) => gone.add(id));
        } else {
          kept.push(`${chatTitle(chat) ?? `${chat.agentName}'s chat`}: ${removed.error.issues[0] || 'it could not be deleted'}`);
        }
      }
      // Their tabs have nothing to show any more
      for (const [panel, state] of [...panels]) {
        if (state.sessionId && gone.has(state.sessionId)) {
          panel.dispose();
        }
      }
      return { deleted, kept, problem: null };
    },
    'host.openSettings': async () => {
      openPage('settings', {}, 'Relay settings');
      return {};
    },
    'host.newChat': async () => {
      open(undefined);
      return {};
    },
    'host.popOut': async () => {
      openPage('cockpit', { popped: true }, 'Relay Cockpit');
      return {};
    },
    'host.viewer.inRelay': async ({ path: target, cwd, sessionId }: { path: string; cwd?: string; sessionId?: string }) => {
      const cleaned = clean(target);
      const { file, looked } = await resolveFile(cleaned, { cwd, sessionId });
      const shown = file ?? cleaned;
      if (file) {
        viewerLooked.delete(file);
      } else {
        viewerLooked.set(cleaned, looked);
      }
      // A web page is shown live, its own scripts running, in a sealed frame inside Relay: fetched from Relay's own
      // page server, as its window may run no script but its own (see pageServer.ts)
      if (file && kindOf(file) === 'html') {
        return { file: shown, src: '', pdfWorker: '', external: false, page: await pageServer.urlFor(file) };
      }
      if (!cockpit) {
        return undefined;
      }
      // (the panel loads the file itself from where it is: a picture, a PDF. A folder it was not already let into is let in for that)
      if (file && !cockpitRoots.some((root) => relativeInside(root.fsPath, file) !== undefined)) {
        cockpitRoots.push(vscode.Uri.file(path.dirname(file)));
        cockpit.webview.options = { enableScripts: true, localResourceRoots: [media, icons, ...cockpitRoots] };
      }
      return { file: shown, src: cockpit.webview.asWebviewUri(vscode.Uri.file(shown)).toString(), pdfWorker: cockpit.webview.asWebviewUri(vscode.Uri.joinPath(media, 'pdf.worker.min.mjs')).toString(), external: false };
    },
    'host.window.get': async () => {
      const show = showNext ?? null;
      showNext = undefined;
      const showFile = showFileNext ?? null;
      showFileNext = undefined;
      return { show, showFile, planReview: settings.planReview(), outcomeReview: settings.outcomeReview() };
    },
    'host.window.full': async ({ full }: { full: boolean }) => ({ problem: await setFull(full, true) }),
    'host.team.map': async ({ name }: { name?: string }) => (openPage('teammap', name ? { agentName: name } : {}, 'Team (map)'), {}),
    'host.openTopic': async ({ name }: { name: string }) => {
      openPage('topic', { topicName: name }, `${name} (knowledge)`);
      return {};
    },
    'host.openAgent': async ({ name, scope }: { name?: string; scope?: EditScope }) => {
      openPage('agent', { agentName: name, scope }, name ? `${name} (agent)` : 'New agent');
      return {};
    },
    'host.openExternal': async ({ url }: { url: string }) => {
      if (/^(https?|mailto):/i.test(url)) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }
      return {};
    },
    'host.searchFiles': async ({ query }: { query: string }) => {
      const pattern = `**/*${query.replace(/[^\w.\-/]/g, '').split('').join('*')}*`;
      const found = await vscode.workspace.findFiles(pattern, undefined, 30);
      return { paths: found.map((uri) => vscode.workspace.asRelativePath(uri, false)).sort((a, b) => a.length - b.length) };
    },
  };

  /** A screen's request, answered; one that is slow, or that fails in Relay's own code, is noted for the health check. */
  async function answer(name: string, params: unknown): Promise<unknown> {
    const began = Date.now();
    try {
      return await answerNow(name, params);
    } finally {
      const took = Date.now() - began;
      // (a request that waits on the user, such as a file dialog or a question, or on an agent being started, is not slow)
      if (took > SLOW_MS && !/^host\.(attach|setup\.fix|run\.|plan\.(setCheck|build|buildReady|land|fixLanding|review|retry|retryMilestone|commitFirst|deleteSlice|deleteMilestone)|knowledge\.(create|addFile|remove|refresh)|subs\.|team\.|git\.removeCopy|health\.copy|openFile|preview)/.test(name)) {
        health.note({ kind: 'slow_screen', severity: 'warning', what: `A screen waited ${(took / 1000).toFixed(1)} s for ${name}.`, count: 1, ids: [name] });
      }
    }
  }

  async function answerNow(name: string, params: unknown): Promise<unknown> {
    if (Object.hasOwn(hostRequests, name)) {
      const contract = hostRequests[name as HostRequestName];
      const checked = validate(contract.params, params);
      if (!checked.ok) {
        return { ok: false, error: { code: 'invalid_params', issues: checked.issues } };
      }
      try {
        const value = await host[name as HostRequestName](checked.value);
        return value === undefined ? { ok: false, error: { code: 'not_found', issues: [] } } : { ok: true, value };
      } catch (error) {
        // (said in the log and noted, not only swallowed: a request that throws is a bug in Relay)
        log(`[host] request_failed ${JSON.stringify({ name, kind: error instanceof Error ? error.name : typeof error })}`);
        health.note({ kind: 'failed_request', severity: 'problem', what: `Relay's own code failed answering ${name}.`, count: 1, ids: [name] });
        return { ok: false, error: { code: 'failed', issues: [] } };
      }
    }
    if ((RUNTIME_REQUEST_NAMES as string[]).includes(name)) {
      return runtime.request(name as RuntimeRequestName, params);
    }
    return { ok: false, error: { code: 'unknown_request', issues: [] } };
  }

  const media = vscode.Uri.joinPath(context.extensionUri, 'dist', 'app');
  const icons = vscode.Uri.joinPath(context.extensionUri, 'resources', 'codicons');
  /** Every webview that shows the app, so change events reach all of them. */
  const views = new Set<vscode.Webview>();

  /** Boots the app in a webview and answers its requests. */
  function wire(webview: vscode.Webview, boot: AppBoot, onSession?: (sessionId: string) => void, roots: vscode.Uri[] = []): vscode.Disposable {
    views.add(webview);
    webview.options = { enableScripts: true, localResourceRoots: [media, icons, ...roots] };
    webview.html = html(webview, media, icons, boot);
    const listening = webview.onDidReceiveMessage(async (raw: unknown) => {
      const message = validate(webviewToHostSchema, raw);
      if (!message.ok) {
        return;
      }
      if (message.value.type === 'request') {
        const response = await answer(message.value.name, message.value.params);
        void webview.postMessage({ type: 'response', id: message.value.id, response });
      } else if (message.value.type === 'session') {
        onSession?.(message.value.sessionId);
      } else if (message.value.type === 'failed') {
        const failed = message.value;
        log(`[webview] ${failed.fatal ? 'screen_broke' : 'error'} ${JSON.stringify({ route: failed.route, kind: failed.kind, where: failed.where, fingerprint: failed.fingerprint })}`);
        health.note({ kind: 'screen_broke', severity: failed.fatal ? 'problem' : 'warning', what: failed.fatal ? `The ${failed.route} screen broke (${failed.kind} at ${failed.where}).` : `An error on the ${failed.route} screen (${failed.kind} at ${failed.where}).`, count: 1, ids: [failed.fingerprint] });
      }
    });
    return { dispose: () => (views.delete(webview), listening.dispose()) };
  }

  function attach(panel: vscode.WebviewPanel, sessionId: string | undefined): void {
    const state = { sessionId, retitle: () => undefined as void };
    panels.set(panel, state);
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.svg');
    const retitle = () => {
      const session = state.sessionId ? runtime.journal.getSession(state.sessionId) : undefined;
      const title = session ? (chatTitle(session) ?? session.agentName) : 'New chat';
      panel.title = title.length > 32 ? `${title.slice(0, 31)}…` : title;
    };
    retitle();
    state.retitle = retitle;
    const wired = wire(panel.webview, { route: 'chat', ...(sessionId ? { sessionId } : {}) }, (id) => {
      state.sessionId = id;
      retitle();
    });
    panel.onDidDispose(() => (panels.delete(panel), wired.dispose()));
  }

  function open(sessionId: string | undefined): void {
    for (const [panel, state] of panels) {
      if (sessionId && state.sessionId === sessionId) {
        panel.reveal();
        return;
      }
    }
    attach(vscode.window.createWebviewPanel(VIEW_TYPE, 'New chat', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: false }), sessionId);
  }

  /**
   * An agent's HTML file shown as a page, one tab per file, redrawn when the file changes. The page
   * is only looked at: scripts are off, and it can load nothing but what sits beside it.
   */
  const previews = new Map<string, vscode.WebviewPanel>();
  /**
   * Where a file a chat (or any Relay screen) names is now. In turn: the path as given; in a job's copy
   * that was removed, the same file in the project; from the chat's folder, its jobs' copies and the
   * window's folders; then by the end of its path. Undefined, with where it looked, when it is nowhere.
   */
  async function resolveFile(target: string, from: { cwd?: string; sessionId?: string }): Promise<{ file: string | undefined; looked: string[] }> {
    const session = from.sessionId ? runtime.journal.getSession(from.sessionId) : undefined;
    const top = session?.parentSessionId ?? from.sessionId;
    const runs = from.sessionId ? runtime.orchestration.listRuns().filter((run) => run.coordinatorSessionId === from.sessionId || run.coordinatorSessionId === top) : [];
    const live = runs.map((run) => (run.worktreeId ? runtime.worktrees?.get(run.worktreeId) : undefined)).filter((copy) => copy?.state === 'ready');
    const folders = [from.cwd, session?.cwd, ...live.map((copy) => copy?.path).reverse(), ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath)].filter((folder): folder is string => !!folder);
    // (every copy Relay has made, removed ones too: a file written in one is in the project once its work was added)
    const copies = runtime.worktrees?.list().map((copy) => ({ path: copy.path, repoRoot: copy.repoRoot })) ?? [];
    const file = await findPage(target, folders, copies, {
      exists: (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
      modified: (candidate) => fs.statSync(candidate).mtimeMs,
      search: async (folder, tail) => (await vscode.workspace.findFiles(new vscode.RelativePattern(folder, `**/${tail}`), '**/{node_modules,.git,dist,out,build,.venv,venv,__pycache__}/**', 50)).map((uri) => uri.fsPath),
    });
    return { file, looked: [...new Set(folders)] };
  }

  /** In plain words, where a file is when that is not simply the project: a job's copy, or Relay's own storage. */
  function whereOf(file: string): string | null {
    const copy = runtime.worktrees?.list().find((candidate) => candidate.state === 'ready' && relativeInside(candidate.path, file) !== undefined && path.isAbsolute(file) && file.startsWith(candidate.path));
    if (copy) {
      const run = copy.runId ? runtime.orchestration.getRun(copy.runId) : undefined;
      return `In the copy of the project for ${run ? `"${run.objective.split('\n')[0].slice(0, 80)}"` : 'a job'}: not in your project yet.`;
    }
    if (file.startsWith(context.globalStorageUri.fsPath)) {
      return 'A file you attached, kept by Relay.';
    }
    return null;
  }

  /** Whether the chat changed this file (and has not had it kept or undone): its changes can be shown. */
  async function changedIn(sessionId: string, file: string): Promise<boolean> {
    const session = runtime.journal.getSession(sessionId);
    const inside = session?.cwd ? relativeInside(session.cwd, file) : undefined;
    if (!inside) {
      return false;
    }
    const answer = await runtime.request('session.changes', { sessionId });
    return answer.ok && !!answer.value && answer.value.files.some((entry) => entry.path === inside);
  }

  /**
   * Shows a file to be read, in the Relay Viewer, from wherever Relay names it. Every Preview, View and
   * file link on every Relay screen comes here (through openToRead too). A file that is nowhere opens
   * a Viewer that says so and where it looked, rather than an error.
   */
  async function view(target: string, from: { cwd?: string; line?: number; sessionId?: string }): Promise<void> {
    const cleaned = clean(target);
    const { file, looked } = await resolveFile(cleaned, from);
    if (file) {
      viewerLooked.delete(file);
      return openViewer(file, { line: from.line, sessionId: from.sessionId });
    }
    viewerLooked.set(cleaned, looked);
    openViewer(cleaned, { sessionId: from.sessionId });
  }

  useViewer((file, options) => view(file, options));

  /** Viewer tabs, one per file: opening a file already shown brings its tab forward. */
  const viewers = new Map<string, vscode.WebviewPanel>();
  /** For a file that was not found: the folders that were looked in, to say so. */
  const viewerLooked = new Map<string, string[]>();

  function openViewer(file: string, options: { line?: number; sessionId?: string }): void {
    // A web page is shown as a live page, its own scripts running with no network (see showPreview)
    if (!viewerLooked.has(file) && kindOf(file) === 'html') {
      return showPreview(file, options.sessionId);
    }
    const open = viewers.get(file);
    if (open) {
      open.reveal(undefined, true);
      return;
    }
    const dir = vscode.Uri.file(path.dirname(file));
    const panel = vscode.window.createWebviewPanel('relay.viewer', path.basename(file), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: false });
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.svg');
    // (it loads the file itself from where it is: images, a PDF, a video. Its folder only, and the window's folders for what a page refers to)
    const roots = [dir, ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri)];
    const wired = wire(panel.webview, { route: 'viewer', file, sessionId: options.sessionId, line: options.line, src: panel.webview.asWebviewUri(vscode.Uri.file(file)).toString(), pdfWorker: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'pdf.worker.min.mjs')).toString() }, undefined, roots);
    let timer: NodeJS.Timeout | undefined;
    let watcher: fs.FSWatcher | undefined;
    try {
      watcher = fs.watch(path.dirname(file), (_event, name) => {
        if (!name || name === path.basename(file)) {
          timer ??= setTimeout(() => {
            timer = undefined;
            viewerLooked.delete(file);
            void panel.webview.postMessage({ type: 'refresh' } satisfies HostToWebview);
          }, 200);
        }
      });
    } catch {
      // (its folder is not there, or cannot be watched: the page shows the file as it was when opened)
    }
    viewers.set(file, panel);
    panel.onDidDispose(() => {
      viewers.delete(file);
      viewerLooked.delete(file);
      watcher?.close();
      clearTimeout(timer);
      wired.dispose();
    });
  }

  /**
   * A web page, in the Viewer: the Viewer's bar at the top (Edit, Show changes, show it in the file list,
   * open it in the browser), and the page itself live under it. The page runs in a sealed frame: its own
   * scripts run, so its buttons do something, but it reaches nothing outside: no network, no links
   * followed, no windows, and nothing of the bar's or VS Code's (it cannot reach the page around it).
   */
  function showPreview(file: string, sessionId?: string): void {
    const open = previews.get(file);
    if (open) {
      return open.reveal(undefined, true);
    }
    const dir = vscode.Uri.file(path.dirname(file));
    // (a page may load what sits beside it or elsewhere in its project: "../shared/style.css")
    const roots = [dir, icons, ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri), ...(runtime.worktrees?.list().filter((copy) => copy.state === 'ready').map((copy) => vscode.Uri.file(copy.path)) ?? [])];
    const panel = vscode.window.createWebviewPanel('relay.preview', path.basename(file), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, localResourceRoots: roots });
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.svg');
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const draw = async () => {
      let page: string;
      try {
        page = fs.readFileSync(file, 'utf8');
      } catch {
        page = '<p style="font-family: sans-serif; padding: 16px">This file is no longer there.</p>';
      }
      const source = panel.webview.cspSource;
      // The rules for the page and the frame it is in: its own files, inline scripts and styles; no network, no forms sent
      const rules = `default-src 'none'; img-src ${source} data: blob:; style-src ${source} 'unsafe-inline'; font-src ${source} data:; media-src ${source} data: blob:; script-src ${source} 'unsafe-inline'; connect-src 'none'; form-action 'none'`;
      const head = `<meta http-equiv="Content-Security-Policy" content="${rules}; frame-src 'none'"><base href="${panel.webview.asWebviewUri(dir).toString()}/">`;
      // Nothing leaves it: no web links followed, no windows opened, no page reloading itself somewhere else
      const guard = PAGE_GUARD;
      // (its own files go in with it: a sealed frame can load nothing from outside itself)
      const inner = sealedPage(
        inlineAssets(page, path.dirname(file), (asset) => {
          try {
            return fs.statSync(asset).isFile() ? fs.readFileSync(asset) : undefined;
          } catch {
            return undefined;
          }
        }),
        `${head}${guard}`,
      );
      const where = whereOf(file);
      const changed = sessionId ? await changedIn(sessionId, file) : false;
      const codicons = panel.webview.asWebviewUri(vscode.Uri.joinPath(icons, 'codicon.css'));
      const button = (act: string, icon: string, label: string, title: string) => `<button type="button" class="k-btn k-btn-lg" data-act="${act}" title="${escape(title)}"><span class="codicon codicon-${icon}"></span> ${label}</button>`;
      panel.webview.html = `<!doctype html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${rules}; frame-src 'self' about:">
<link rel="stylesheet" href="${codicons}">
<style>
html,body{margin:0;height:100%;}
body{display:flex;flex-direction:column;background:var(--vscode-editor-background);color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);}
.bar{display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid var(--vscode-widget-border,rgba(128,128,128,.35));flex-wrap:wrap;}
.name{font-weight:600;}
.path{color:var(--vscode-descriptionForeground);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;}
.k-btn{display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:5px 12px;border:1px solid color-mix(in srgb,var(--vscode-foreground) 35%,transparent);border-radius:6px;background:var(--vscode-sideBar-background,var(--vscode-editor-background));color:var(--vscode-foreground);font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;}
.k-btn:hover{border-color:#5b5bd6;}
body.vscode-dark .k-btn:hover,body.vscode-high-contrast .k-btn:hover{border-color:#8f8fff;}
.where{padding:6px 12px;border-bottom:1px solid var(--vscode-widget-border,rgba(128,128,128,.35));font-size:12px;background:color-mix(in srgb,var(--vscode-editorWarning-foreground,#cca700) 12%,transparent);}
iframe{flex:1;width:100%;border:0;background:#fff;}
</style></head><body>
<header class="bar"><span class="codicon codicon-globe"></span><span class="name">${escape(path.basename(file))}</span><span class="path">${escape(file)}</span>
${changed ? button('changes', 'diff', 'Show changes', 'What the chat changed in it, as a diff') : ''}${button('browser', 'link-external', 'Open in browser', 'Open it in your web browser')}${button('edit', 'edit', 'Edit', 'Open its source in an editor, to change it')}${button('reveal', 'folder-opened', '', 'Show it in the file list')}</header>
${where ? `<div class="where">${escape(where)}</div>` : ''}
<iframe sandbox="allow-scripts allow-modals" title="${escape(path.basename(file))}" srcdoc="${escape(inner)}"></iframe>
<script>(function(){var api=acquireVsCodeApi();document.querySelectorAll('[data-act]').forEach(function(b){b.addEventListener('click',function(){api.postMessage({act:b.getAttribute('data-act')});});});})();</script>
</body></html>`;
    };
    void draw();
    // (the bar's buttons: the same four things the Viewer's bar does, for this file only)
    const listening = panel.webview.onDidReceiveMessage((message: unknown) => {
      const act = (message as { act?: unknown })?.act;
      if (act === 'edit' || act === 'reveal' || act === 'browser' || (act === 'changes' && sessionId)) {
        void host['host.viewer.act']({ file, action: act, sessionId });
      }
    });
    let timer: NodeJS.Timeout | undefined;
    let watcher: fs.FSWatcher | undefined;
    try {
      watcher = fs.watch(path.dirname(file), (_event, name) => {
        // (the page, or one of its own files beside it: its styles, scripts, pictures)
        if (!name || name === path.basename(file) || /\.(css|m?js|png|jpe?g|gif|svg|webp|woff2?)$/i.test(name)) {
          timer ??= setTimeout(() => ((timer = undefined), void draw()), 150);
        }
      });
    } catch {
      // (not watched: the page shows the file as it was when opened)
    }
    previews.set(file, panel);
    panel.onDidDispose(() => (previews.delete(file), watcher?.close(), clearTimeout(timer), listening.dispose()));
  }

  /** The other screens of the app (a run, the settings), each in a tab; one tab per run. */
  const pages = new Map<string, vscode.WebviewPanel>();
  function openPage(route: 'run' | 'settings' | 'cockpit' | 'agent' | 'topic' | 'teammap', boot: { runId?: string; popped?: boolean; agentName?: string; scope?: EditScope; topicName?: string }, title: string): void {
    // (one team map: opened again for an agent, it is drawn again picking that agent)
    const key = route === 'teammap' ? 'teammap' : `${route}:${boot.runId ?? ''}:${boot.agentName ?? ''}:${boot.scope ?? ''}:${boot.topicName ?? ''}`;
    const existing = pages.get(key);
    if (existing && route === 'teammap' && boot.agentName) {
      existing.dispose();
    } else if (existing) {
      return existing.reveal();
    }
    const panel = vscode.window.createWebviewPanel(`relay.${route}`, title, vscode.ViewColumn.Active, { enableScripts: true });
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.svg');
    const wired = wire(panel.webview, { route, ...boot });
    pages.set(key, panel);
    // (only its own entry: a page drawn again in its place keeps the key)
    panel.onDidDispose(() => (pages.get(key) === panel && pages.delete(key), wired.dispose()));
  }

  // The Cockpit, in the right-hand side bar: the Dashboard and the other tabs. It keeps its page
  // while hidden so the tab the user was on is still there when they come back.
  let cockpit: vscode.WebviewView | undefined;
  let needs = 0;
  const badge = () => {
    if (cockpit) {
      cockpit.badge = needs ? { value: needs, tooltip: `${needs} thing${needs === 1 ? '' : 's'} need${needs === 1 ? 's' : ''} you` } : undefined;
    }
  };
  // Relay's place in the window. It opens filling it (VS Code's own "maximise the secondary side bar"),
  // unless the setting says otherwise or the user collapsed it in this workspace: then it stays beside the
  // code until they ask for the full view again.
  const COLLAPSED = 'relay.window.collapsed';
  /** Where Relay's panel may load a file from, to show it inside Relay: the project's folders, jobs' own copies, and what Relay keeps. */
  const cockpitRoots: vscode.Uri[] = [...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri), vscode.Uri.file(relayDir()), context.globalStorageUri];
  /** A chat the panel is to show, asked for before the panel was there to be told. */
  let showNext: string | undefined;
  async function setFull(full: boolean, byUser: boolean): Promise<string | null> {
    try {
      if (full) {
        await vscode.commands.executeCommand('relay.cockpit.focus');
      }
      await vscode.commands.executeCommand(full ? 'workbench.action.maximizeAuxiliaryBar' : 'workbench.action.restoreAuxiliaryBar');
    } catch {
      log(`[host] window_full_failed ${JSON.stringify({ full })}`);
      return 'This version of VS Code cannot do that for Relay. Its own "Maximize Secondary Side Bar" button, at the top right of this panel, does the same.';
    }
    if (byUser) {
      await context.workspaceState.update(COLLAPSED, !full);
    }
    return null;
  }
  /** Relay is opened: it fills the window. */
  const openRelay = async () => {
    await vscode.commands.executeCommand('relay.cockpit.focus');
    // (always: it fills the window whenever it is opened. Collapse puts it beside the code until it is opened again)
    await setFull(true, false);
  };
  /** A chat started for something done in Relay is shown in Relay, not in a tab of its own. */
  async function showChat(sessionId: string): Promise<void> {
    showNext = sessionId;
    await vscode.commands.executeCommand('relay.cockpit.focus');
    if (cockpit && (await cockpit.webview.postMessage({ type: 'show', sessionId } satisfies HostToWebview))) {
      showNext = undefined;
    }
  }
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'relay.cockpit',
      {
        resolveWebviewView(view) {
          cockpit = view;
          badge();
          const wired = wire(view.webview, { route: 'cockpit' }, undefined, cockpitRoots);
          // (put back by VS Code at start-up, showing: it fills the window as it does when opened)
          if (view.visible) {
            void setFull(true, false);
          }
          view.onDidDispose(() => {
            cockpit = undefined;
            wired.dispose();
          });
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand('relay.cockpit.open', () => openRelay()),
    vscode.commands.registerCommand('relay.setup.open', async () => {
      await vscode.commands.executeCommand('relay.cockpit.focus');
      screens.openSetup();
    }),
    // A slice built from the command palette, by the same rules as the Plan tab's Build button
    vscode.commands.registerCommand('relay.plan.buildSlice', async (specPath: string) => {
      const built = await plan.build(specPath, false);
      if (built.needsAgreement) {
        const answer = await vscode.window.showInformationMessage(
          built.needsAgreement === 'drifted' ? 'This spec was changed after it was agreed. Agents build exactly what it says: agree it as it stands now, then it is built.' : 'This spec has not been agreed yet. Agents build exactly what it says: agree it, then it is built.',
          'Agree and build',
          'Open Relay',
        );
        if (answer === 'Agree and build') {
          const again = await plan.build(specPath, true);
          if (again.problem) {
            void vscode.window.showWarningMessage(again.problem);
          }
        } else if (answer === 'Open Relay') {
          await vscode.commands.executeCommand('relay.cockpit.focus');
        }
      } else if (built.problem) {
        void vscode.window.showWarningMessage(built.problem);
      }
    }),
    vscode.commands.registerCommand('relay.cockpit.popOut', () => openPage('cockpit', { popped: true }, 'Relay Cockpit')),
  );

  // The Relay icon in the activity bar. VS Code ties those icons to the left side bar, so the icon
  // has this placeholder view: when it is shown, the Cockpit on the right is shown (or hidden, when
  // it is already showing: the icon switches it on and off) and the left side bar closes again.
  const startedAt = Date.now();
  const launch = async () => {
    // (VS Code may put this view back at start-up: then the Cockpit is only ever opened, never shut)
    if (cockpit?.visible && Date.now() - startedAt > 5000) {
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    } else {
      await openRelay();
    }
    await vscode.commands.executeCommand('workbench.action.closeSidebar');
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('relay.launcher', {
      resolveWebviewView(view) {
        view.webview.html = '<!doctype html><html><body style="font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); padding: 8px 12px">Relay opens on the right.</body></html>';
        void launch();
        view.onDidChangeVisibility(() => view.visible && void launch());
      },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('relay.chat.new', () => open(undefined)),
    vscode.commands.registerCommand('relay.settings.open', () => openPage('settings', {}, 'Relay settings')),
    vscode.commands.registerCommand('relay.chat.open', async (sessionId?: string) => {
      if (typeof sessionId === 'string') {
        return open(sessionId);
      }
      const sessions = runtime.journal.listSessions().reverse();
      const picked = await vscode.window.showQuickPick(
        sessions.map((session) => ({ label: session.agentName, description: session.state, detail: new Date(session.updatedAt).toLocaleString(), sessionId: session.id })),
        { placeHolder: sessions.length ? 'Open a chat' : 'No chats yet. Use "Relay: New Chat (new engine)".' },
      );
      if (picked) {
        open(picked.sessionId);
      }
    }),
    // A window that reopens gets its chat tabs back; each rebuilds from the journal
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(panel, saved: unknown) {
        const sessionId = typeof (saved as { sessionId?: unknown } | undefined)?.sessionId === 'string' ? (saved as { sessionId: string }).sessionId : undefined;
        attach(panel, sessionId && runtime.journal.getSession(sessionId) ? sessionId : undefined);
      },
    }),
  );
  return {
    needsYou(count) {
      needs = count;
      badge();
    },
    plan: () => plan.get(),
  };
}

/** The page: one script, one stylesheet, both from the extension, under a policy that allows nothing else. */
function html(webview: vscode.Webview, media: vscode.Uri, icons: vscode.Uri, boot: AppBoot): string {
  const nonce = randomBytes(16).toString('base64');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'app.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(media, 'app.css'));
  const codicons = webview.asWebviewUri(vscode.Uri.joinPath(icons, 'codicon.css'));
  // (the Viewer loads the file it shows from where it is: pictures, video and sound, and a PDF with its reader)
  const viewer = boot.route === 'viewer';
  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} data: blob:`,
    `style-src ${webview.cspSource}${viewer ? " 'unsafe-inline'" : ''}`,
    `font-src ${webview.cspSource}${viewer ? ' data:' : ''}`,
    `script-src 'nonce-${nonce}'${viewer ? ` ${webview.cspSource}` : ''}`,
    // (an agent's web page, shown live in a sealed frame: fetched from Relay's own page server on this computer)
    `frame-src http://127.0.0.1:*`,
    ...(viewer ? [`media-src ${webview.cspSource}`, `connect-src ${webview.cspSource}`, `worker-src ${webview.cspSource} blob:`] : []),
  ].join('; ');
  const version = String((vscode.extensions.getExtension('shepless.relay')?.packageJSON as { version?: string } | undefined)?.version ?? '');
  const escaped = JSON.stringify(version ? { ...boot, version } : boot).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${codicons}">
<link rel="stylesheet" href="${style}">
</head>
<body>
<div id="root" data-boot="${escaped}"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
