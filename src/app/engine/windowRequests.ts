import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { attach as attachFiles } from '../../host/attachments';
import { PageServer } from '../../host/pageServer';
import { kindOf } from '../../host/viewer';
import type { HostEnv } from '../../plan/hostEnv';
import { searchFolder, viewerFiles } from '../../plan/viewerFiles';
import type { EngineOut } from './hostEnv';
import type { Runtime } from '../../runtime/Runtime';
import type { HostRequestName, Theme } from '../../shared/contracts/webviewProtocol';
import { chatTitle } from '../../shared/title';
import { relayDir } from '../../utils/RelayHome';
import { NodeGitRunner } from '../../runtime/git/Git';
import type { Plan } from '../../shared/contracts/plan';
import type { RemoveData, RemoveWork } from '../../shared/removal';
import { removalOf, takeOut } from './removal';

type Handler = (params: any) => Promise<unknown>;
/** The app's own settings (Settings › General): start at log-in, and notifications. Both on unless turned off. */
export interface AppPrefs {
  startAtLogin: boolean;
  notify: boolean;
}

/** Turning Relay's new core on or off for a project (docs/plans/relay-core.md): what will happen, said in one plain sentence before it does. */
export const CORE_ON = { message: 'Turn on Relay’s new core for this project?', detail: 'Relay checks this project can be installed and tested in a fresh copy, then builds and merges every slice in copies of its own. You can turn it off again.', action: 'Turn it on' };
export const CORE_OFF = { message: 'Turn off Relay’s new core for this project?', detail: 'Relay builds and merges this project as it did before, in the project folder’s own branches. Slices being built now finish the way they started. You can turn it on again.', action: 'Turn it off' };

/**
 * The screens' requests about the window itself, answered by the app (docs/plans/relay-app.md, A.3): in the app
 * there is one window and everything opens inside it, so what opened a VS Code tab shows the thing in the window.
 * Files are shown in Relay's own viewer, in the window; to edit one is to open it in VS Code.
 */
export function windowRequests(env: HostEnv, runtime: Runtime, out: EngineOut, home: string, theme: { get(): Theme; set(theme: Theme): void } = { get: () => 'original', set: () => undefined }, prefs: { get(): AppPrefs; set(key: keyof AppPrefs, value: boolean): void } = { get: () => ({ startAtLogin: true, notify: true }), set: () => undefined }, /** Told when the new core was turned on or off for this project: its plan is moved into Relay's store when it goes on. */ coreSet: (on: boolean) => void = () => undefined, /** The plan, as the screens are given it: what removing the project says of its slices. */ planOf: () => Plan | undefined = () => undefined) {
  const toWindows = out.toWindows;
  const attachments = path.join(relayDir(), 'attachments');
  const files = viewerFiles(runtime, { folders: () => env.folders(), attachments, search: (folder, tail) => searchFolder(folder, tail) });
  // An agent's web page is shown live in the window, from a server on this computer only (see pageServer.ts)
  const pages = new PageServer();
  env.onDispose(() => pages.dispose());
  /** How the window loads a file it shows: through the app's own file address (src/app/main/main.ts). */
  const address = (file: string) => `relay-file://local${pathToFileURL(file).pathname}`;
  const pdfWorker = address(path.join(env.installRoot, 'dist', 'app', 'pdf.worker.min.mjs'));
  /** What a chat changed in a file, read in Relay's viewer: the file as it was when the chat began, against it now. */
  const openDiff = async ({ sessionId, path: target }: { sessionId: string; path: string }) => {
    const at = files.insideChat(sessionId, target);
    if (!at) {
      return undefined;
    }
    const base = await runtime.request('session.fileAtBase', { sessionId, path: at.inside });
    const before = path.join(home, 'shown', 'before', at.inside);
    fs.mkdirSync(path.dirname(before), { recursive: true });
    fs.writeFileSync(before, base.ok ? (base.value.text ?? '') : '');
    await env.showDiff(before, path.join(at.cwd, at.inside), `${path.basename(at.inside)} (${at.agentName}'s changes)`);
    return {};
  };
  const deleteChats = async (ids: string[]) => {
    const chats = ids.map((id) => runtime.journal.getSession(id)).filter((session): session is NonNullable<typeof session> => !!session);
    if (!chats.length) {
      return { deleted: 0, kept: [] as string[], problem: 'Those chats are no longer here.' };
    }
    const sure = await env.confirm({
      message: chats.length === 1 ? `Delete the chat "${chatTitle(chats[0]) ?? `${chats[0].agentName}'s chat`}"?` : `Delete ${chats.length} chats?`,
      detail: 'This deletes their messages, the chats of the agents that helped in them, and the records of their jobs. It cannot be undone. Your files are not touched.',
      action: 'Delete',
    });
    if (!sure) {
      return { deleted: 0, kept: [] as string[], problem: null };
    }
    let deleted = 0;
    const kept: string[] = [];
    for (const chat of chats) {
      const removed = await runtime.request('session.delete', { sessionId: chat.id });
      if (removed.ok) {
        deleted += 1;
      } else {
        kept.push(`${chatTitle(chat) ?? `${chat.agentName}'s chat`}: ${removed.error.issues[0] || 'it could not be deleted'}`);
      }
    }
    return { deleted, kept, problem: null };
  };
  const nothing = async () => ({});
  return {
    'host.window.get': async () => ({ show: null, showFile: null }),
    // (the app's window is the app: there is nothing to make full)
    'host.window.full': async () => ({ problem: null }),
    'host.theme.get': async () => ({ theme: theme.get() }),
    'host.theme.set': async ({ theme: chosen }: { theme: Theme }) => (theme.set(chosen), {}),
    'host.app.get': async () => ({ ...prefs.get(), newCore: runtime.newCore.on(env.root()) }),
    'host.app.set': async (chosen: Partial<AppPrefs> & { newCore?: boolean }) => {
      for (const key of ['startAtLogin', 'notify'] as const) {
        if (typeof chosen[key] === 'boolean') {
          prefs.set(key, chosen[key]);
        }
      }
      // (Relay's new core, for this project: the one switch, kept in its store by `NewCore.set`)
      const root = env.root();
      if (typeof chosen.newCore === 'boolean' && root && chosen.newCore !== runtime.newCore.on(root)) {
        // (never while a slice is between Building and Merged: its pipeline would go on, and the old path would merge it)
        const busy = chosen.newCore ? [] : runtime.coreInFlight(root);
        if (busy.length) {
          return { problem: `${busy.length === 1 ? `"${busy[0]}" is` : `${busy.length} slices are`} being built on the new core. Turn it off once ${busy.length === 1 ? 'it is' : 'they are'} merged, or stopped and put back to Planned.` };
        }
        // (what will happen is said in one plain sentence first, in the app's own dialog; cancelled, nothing changes)
        const said = chosen.newCore ? CORE_ON : CORE_OFF;
        if (await env.confirm({ message: said.message, detail: said.detail, action: said.action })) {
          await runtime.newCore.set(root, chosen.newCore);
          coreSet(chosen.newCore);
        }
      }
      return { problem: null };
    },
    // Taking this project out of Relay (the owner, 2026-11-30, docs/design/mockups/question-cards.html, B): what it
    // would do, read for the drawer; then done as chosen there, and the main process stops this engine and takes it
    // out of the list (deleting Relay's data for it, when that was chosen, once this engine is gone)
    'host.project.removal': async () => (env.root() ? removalOf({ runtime, plan: planOf, root: env.root() as string, home, copiesHome: runtime.copiesHome }) : null),
    'host.project.remove': async ({ work, data, name }: { work: RemoveWork; data: RemoveData; name?: string }) => {
      const root = env.root();
      if (!root) {
        return { problem: 'There is no project here to remove.', said: null };
      }
      if (data === 'delete' && name?.trim() !== path.basename(root)) {
        return { problem: `Type ${path.basename(root)} to delete Relay’s data for it.`, said: null };
      }
      const done = await takeOut({ runtime, plan: planOf, root, home, copiesHome: runtime.copiesHome, git: new NodeGitRunner() }, work, data);
      if ('problem' in done) {
        return { problem: done.problem, said: null };
      }
      out.toMain({ type: 'removeProject', deleteData: data === 'delete', said: done.said });
      return { problem: null, said: done.said };
    },
    'host.openChat': async ({ sessionId }: { sessionId: string }) => (toWindows({ type: 'show', sessionId }), {}),
    'host.openFile': async ({ path: target, cwd }: { path: string; cwd?: string }) => (toWindows({ type: 'showFile', path: path.resolve(cwd ?? env.root() ?? '', target) }), {}),
    'host.preview': async ({ sessionId, path: target }: { sessionId: string; path: string }) => (toWindows({ type: 'showFile', path: path.resolve(env.root() ?? '', target), sessionId }), {}),
    'host.viewer.read': async ({ file, sessionId }: { file: string; sessionId?: string }) => files.read(file, sessionId),
    'host.viewer.inRelay': async ({ path: target, cwd, sessionId }: { path: string; cwd?: string; sessionId?: string }) => {
      const { file, shown } = await files.find(target, { cwd, sessionId });
      if (file && kindOf(file) === 'html') {
        return { file: shown, src: '', pdfWorker: '', external: false, page: await pages.urlFor(file) };
      }
      return { file: shown, src: address(shown), pdfWorker, external: false };
    },
    'host.viewer.act': async ({ file, action, sessionId, line }: { file: string; action: 'edit' | 'open' | 'reveal' | 'browser' | 'changes'; sessionId?: string; line?: number }) => {
      if (action === 'edit') {
        out.toMain({ type: 'editor', path: file, line });
      } else if (action === 'open') {
        // (a kind Relay does not show: the computer opens it with its own app for it)
        out.toMain({ type: 'openPath', path: file });
      } else if (action === 'reveal') {
        out.toMain({ type: 'reveal', path: file });
      } else if (action === 'browser') {
        out.toMain({ type: 'browser', path: file });
      } else if (action === 'changes' && sessionId) {
        await openDiff({ sessionId, path: file });
      }
      return {};
    },
    'host.openDiff': openDiff,
    'host.openExternal': async ({ url }: { url: string }) => (/^(https?|mailto):/i.test(url) && (await env.openExternal(url)), {}),
    'host.searchFiles': async ({ query }: { query: string }) => {
      const root = env.root();
      if (!root) {
        return { paths: [] };
      }
      const wanted = new RegExp(query.replace(/[^\w.\-/]/g, '').split('').map((c) => c.replace(/[.\-/]/g, '\\$&')).join('.*'), 'i');
      let files: string[] = [];
      try {
        files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
      } catch {
        files = [];
      }
      return { paths: files.filter((file) => wanted.test(file)).sort((a, b) => a.length - b.length).slice(0, 30) };
    },
    // (what was dropped on the window, or picked in the file dialog, is kept in Relay's own folder, not in the project)
    'host.attach': async ({ pick, paths, data }: { pick?: boolean; paths?: string[]; data?: { name: string; data: string }[] }) => {
      const picked = pick ? await out.pickFiles(env.root()) : [];
      return attachFiles({ paths: [...(paths ?? []), ...picked], data }, attachments);
    },
    'host.deleteChat': async ({ sessionId }: { sessionId: string }) => {
      const result = await deleteChats([sessionId]);
      return { deleted: result.deleted > 0, problem: result.problem ?? result.kept[0] ?? null };
    },
    'host.deleteChats': async ({ sessionIds }: { sessionIds: string[] }) => deleteChats(sessionIds),
    // (pages the extension opened as tabs: the app's window shows them in its own sections)
    'host.newChat': nothing,
    'host.openRun': nothing,
    'host.openSettings': nothing,
    'host.popOut': nothing,
    'host.openTopic': nothing,
    'host.openAgent': nothing,
    'host.team.map': nothing,
  } satisfies Partial<Record<HostRequestName, Handler>>;
}
