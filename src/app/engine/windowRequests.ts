import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { attach as attachFiles } from '../../host/attachments';
import { describe } from '../../host/viewer';
import type { HostEnv } from '../../plan/hostEnv';
import type { Runtime } from '../../runtime/Runtime';
import type { HostRequestName } from '../../shared/contracts/webviewProtocol';
import { chatTitle } from '../../shared/title';
import { relayDir } from '../../utils/RelayHome';

type Handler = (params: any) => Promise<unknown>;

/**
 * The screens' requests about the window itself, answered by the app (docs/plans/relay-app.md, A.3): in the app
 * there is one window and everything opens inside it, so what opened a VS Code tab shows the thing in the window.
 * Relay's own viewer with its pages, the file dialog and the change viewer come with stage 1 step 5.
 */
export function windowRequests(env: HostEnv, runtime: Runtime, toWindows: (message: unknown) => void) {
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
    'host.window.get': async () => ({ show: null, showFile: null, planReview: env.settings.planReview(), outcomeReview: env.settings.outcomeReview() }),
    // (the app's window is the app: there is nothing to make full)
    'host.window.full': async () => ({ problem: null }),
    'host.openChat': async ({ sessionId }: { sessionId: string }) => (toWindows({ type: 'show', sessionId }), {}),
    'host.openFile': async ({ path: target, cwd }: { path: string; cwd?: string }) => (toWindows({ type: 'showFile', path: path.resolve(cwd ?? env.root() ?? '', target) }), {}),
    'host.preview': async ({ sessionId, path: target }: { sessionId: string; path: string }) => (toWindows({ type: 'showFile', path: path.resolve(env.root() ?? '', target), sessionId }), {}),
    'host.viewer.read': async ({ file }: { file: string }) => describe(file, { where: null }),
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
    // (what was dropped on the window is kept in Relay's own folder, not in the project; picking files comes with step 5)
    'host.attach': async ({ paths, data }: { pick?: boolean; paths?: string[]; data?: { name: string; data: string }[] }) => attachFiles({ paths: paths ?? [], data }, path.join(relayDir(), 'attachments')),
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
