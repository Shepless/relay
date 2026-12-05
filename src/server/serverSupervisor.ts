import type * as http from 'node:http';
import * as os from 'node:os';
import { listProjects, projectHome, projectId } from '../app/projectList';
import type { ApiRoutesContext } from './apiRoutes';
import { isLoopbackHost } from './cfAccess';
import { GLOBAL_ENGINE_ID, type ManagedEngine } from './engineSupervisor';
import type { SupervisorHooks } from './engineSupervisorTypes';
import type { StaticAssetsContext } from './httpAssets';
import { matchPreviewPath, readProjectPreviewUrl, type PreviewTarget } from './previewProxy';
import { pruneDockerBuildCache } from './serverOps';
import type { PreviewRoute, ServerWiring, SupervisorHooksContext } from './serverTypes';
import {
  checkUpdaterStatus,
  triggerUpdaterApply,
  triggerUpdaterBackup,
  triggerUpdaterRestart,
} from './serverUpdater';
import { attachClientMain } from './serverUpgrade';

/** The hooks `startRelayServer` gives its `EngineSupervisor`: they keep every open client in step with the engines. */
export function supervisorHooks(ctx: SupervisorHooksContext): SupervisorHooks {
  const { state, dispatchNotification, broadcastProjects } = ctx;
  return {
    onProjectsChanged: broadcastProjects,
    onThemeChanged: (theme) => {
      state.currentTheme = theme;
      for (const client of state.clients) {
        if (!client.ws.closed) {
          client.ws.sendJson({ ch: 'shell', type: 'theme', theme: state.currentTheme });
        }
      }
    },
    onOpenUrl: (engineKey, url) => {
      for (const client of state.clients) {
        if (!client.ws.closed && client.mainProjectId === engineKey) {
          client.ws.sendJson({ ch: 'shell', type: 'openUrl', url });
        }
      }
    },
    onNotify: (payload) => {
      dispatchNotification(payload);
    },
    onEngineRestarted: (engineKey, restarted: ManagedEngine) => {
      const supervisor = ctx.supervisor();
      for (const client of state.clients) {
        let reattached = false;
        if (client.mainProjectId === engineKey) {
          client.mainPortId = supervisor.openVirtualPort(restarted, (data) => {
            if (!client.ws.closed) {
              client.ws.sendJson({ ch: 'main', data });
            }
          });
          reattached = true;
        }
        if (restarted.entry && client.extraPorts.has(restarted.entry.id)) {
          const pid = supervisor.openVirtualPort(restarted, (data) => {
            if (!client.ws.closed) {
              client.ws.sendJson({ ch: 'port', projectId: restarted.entry!.id, data });
            }
          });
          if (pid) {
            client.extraPorts.set(restarted.entry.id, pid);
            reattached = true;
          }
        }
        if (reattached && !client.ws.closed) {
          client.ws.sendJson({ ch: 'shell', type: 'resubscribe', ...(restarted.entry ? { projectId: restarted.entry.id } : {}) });
        }
      }
    },
    onProjectAdded: (entry) => {
      for (const client of state.clients) {
        if (!client.mainPortId || client.mainProjectId === GLOBAL_ENGINE_ID) {
          attachClientMain(ctx.upgradeCtx(), client, entry.id);
        }
      }
    },
    onProjectRemoved: (removedId, nextProjectId, nextUrl) => {
      const fallbackEngine = nextProjectId ?? (ctx.supervisor().engines.has(GLOBAL_ENGINE_ID) ? GLOBAL_ENGINE_ID : null);
      for (const client of state.clients) {
        client.extraPorts.delete(removedId);
        const wasViewingRemoved = client.shown === removedId;
        if (client.mainProjectId === removedId) {
          client.mainPortId = null;
          client.mainProjectId = null;
          if (wasViewingRemoved) {
            client.shown = nextProjectId ?? 'all';
          }
          if (fallbackEngine) {
            attachClientMain(ctx.upgradeCtx(), client, fallbackEngine);
          }
        }
        if (!client.ws.closed) {
          if (wasViewingRemoved) {
            // Navigate clients that were on `/p/<removedId>` cleanly to `/p/<next>` or `/all` (matching Electron reloadWindows)
            client.ws.sendJson({ ch: 'shell', type: 'navigate', url: nextUrl });
          } else if (fallbackEngine === GLOBAL_ENGINE_ID && client.mainProjectId === GLOBAL_ENGINE_ID) {
            client.ws.sendJson({ ch: 'shell', type: 'resubscribe' });
          }
        }
      }
    },
    onSharedTeamChanged: (sourceEngineKey) => {
      for (const client of state.clients) {
        if (!client.ws.closed && client.mainProjectId !== sourceEngineKey && !client.mainPortId) {
          client.ws.sendJson({ ch: 'main', data: { type: 'topic', topic: 'team' } });
        }
      }
    },
    hasActiveClients: () => state.clients.size > 0,
    clientCount: () => state.clients.size,
  };
}

export function resolvePreviewTarget(ctx: ServerWiring, explicitProjectId?: string): PreviewTarget | null {
  const listed = ctx.withRelayHome(() => listProjects());
  const id = explicitProjectId ?? ctx.supervisor.activePreviewProjectId ?? listed[0]?.id;
  const entry = listed.find((one) => one.id === id) ?? listed[0];
  if (!entry) {
    return null;
  }
  const url = readProjectPreviewUrl(entry.id, ctx.homeDir);
  return url ? { projectId: entry.id, projectName: entry.name, url } : null;
}

export function resolvePreviewRoute(ctx: ServerWiring, req: http.IncomingMessage): PreviewRoute | null {
  const { previewHost } = ctx;
  const reqHost = String(req.headers.host ?? '')
    .split(':')[0]
    .toLowerCase();
  if (previewHost && reqHost === previewHost) {
    return { kind: 'proxy', target: resolvePreviewTarget(ctx), forwardPath: req.url ?? '/', isolatedOrigin: true };
  }
  const matched = matchPreviewPath(req.url ?? '/');
  if (matched) {
    if (previewHost) {
      return { kind: 'redirect', location: `https://${previewHost}${matched.strippedPath}`, projectId: matched.projectId };
    }
    if (!isLoopbackHost(ctx.host)) {
      return {
        kind: 'forbidden',
        reason: 'Path-based /preview/ is disabled without RELAY_PREVIEW_HOST to preserve origin isolation.',
      };
    }
    return { kind: 'proxy', target: resolvePreviewTarget(ctx, matched.projectId), forwardPath: matched.strippedPath, isolatedOrigin: false };
  }
  return null;
}

export async function serverStatus(ctx: ServerWiring): Promise<Record<string, unknown>> {
  const updater = await checkUpdaterStatus(ctx.updaterCtx);
  return {
    ...ctx.supervisor.health(),
    hostname: os.hostname(),
    updater,
    updateAvailable: Boolean(updater?.updateAvailable),
    latestTag: typeof updater?.latestTag === 'string' ? updater.latestTag : null,
    updateInProgress: ctx.state.updateInProgress || Boolean(updater?.busy),
  };
}

/** What the `/api/*` routes are given. */
export function apiContext(ctx: ServerWiring): ApiRoutesContext {
  const { state, supervisor, withRelayHome } = ctx;
  return {
    homeDir: ctx.homeDir,
    projectsRoot: ctx.projectsRoot,
    listProjects: () => withRelayHome(() => listProjects()),
    projectHome: (id: string) => withRelayHome(() => projectHome(id)),
    projectIdFor: (dir: string) => projectId(dir),
    health: () => supervisor.health(),
    serverStatus: () => serverStatus(ctx),
    serverOps: ctx.serverOps,
    triggerUpdaterApply: () => triggerUpdaterApply(ctx.updaterCtx),
    triggerUpdaterRestart: () => triggerUpdaterRestart(ctx.updaterCtx),
    triggerUpdaterBackup: () => triggerUpdaterBackup(ctx.updaterCtx),
    pruneDockerBuildCache,
    stopProjectEngine: (id: string) => supervisor.stopProjectEngine(id),
    uploads: ctx.uploads,
    restartProjectEngine: (id: string) => supervisor.restartProjectEngine(id),
    previewStatus: () => supervisor.previewStatus(),
    selectActivePreview: (id: string) => supervisor.selectActivePreview(id),
    isUpdateInProgress: () => state.updateInProgress,
    setUpdateInProgress: (busy: boolean) => {
      state.updateInProgress = busy;
    },
    addProjectFolder: (folder: string) => supervisor.addProjectFolder(folder),
    listProjectStoreBackups: (id: string) => supervisor.listProjectStoreBackups(id),
    restoreProjectStoreBackup: (id: string, backupId: string) => supervisor.restoreProjectStoreBackup(id, backupId),
    getServerLogs: (limit: number) => ctx.serverLogRing.slice(-limit),
    webPush: ctx.webPush,
    log: ctx.log,
  };
}

/** What the static, PWA and page routes are given. */
export function staticContext(ctx: ServerWiring): StaticAssetsContext {
  const { state, withRelayHome } = ctx;
  return {
    installRoot: ctx.installRoot,
    homeDir: ctx.homeDir,
    version: ctx.version,
    assetTag: ctx.assetTag,
    getTheme: () => state.currentTheme,
    getActualPort: () => state.actualPort,
    updaterPort: ctx.updaterPort,
    listProjects: () => withRelayHome(() => listProjects()),
  };
}
