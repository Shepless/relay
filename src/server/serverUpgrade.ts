import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { listProjects, projectHome } from '../app/projectList';
import { GLOBAL_ENGINE_ID } from './engineSupervisor';
import { proxyPreviewUpgrade } from './previewProxy';
import { readTailLines } from './projectsFs';
import type { UpgradeContext } from './serverTypes';
import { upgradeWebSocket, type WsConnection } from './ws';

export interface ClientSession {
  id: string;
  ws: WsConnection;
  shown: string; // projectId or 'all'
  mainProjectId: string | null;
  mainPortId: string | null;
  extraPorts: Map<string, string>; // projectId -> portId
  logSub?: {
    source: 'server' | 'project';
    file?: string;
    lastSize: number;
    timer?: ReturnType<typeof setInterval>;
  };
}

/** Points a client's main channel at a project's engine (or at none), closing the port it had. */
export function attachClientMain(ctx: Pick<UpgradeContext, 'supervisor' | 'withRelayHome'>, client: ClientSession, projectIdTarget: string | null): void {
  const { supervisor, withRelayHome } = ctx;
  if (client.mainProjectId && client.mainPortId) {
    supervisor.closeVirtualPort(supervisor.engines.get(client.mainProjectId), client.mainPortId);
  }
  client.mainProjectId = projectIdTarget;
  client.mainPortId = null;
  if (!projectIdTarget) {
    return;
  }
  const engine = supervisor.engines.get(projectIdTarget);
  if (!engine) {
    return;
  }
  if (projectIdTarget !== GLOBAL_ENGINE_ID) {
    const listed = withRelayHome(() => listProjects());
    if (!supervisor.activePreviewProjectId || !listed.some((p) => p.id === supervisor.activePreviewProjectId)) {
      supervisor.activePreviewProjectId = projectIdTarget;
    }
  }
  client.mainPortId = supervisor.openVirtualPort(engine, (data) => {
    if (!client.ws.closed) {
      client.ws.sendJson({ ch: 'main', data });
    }
  });
}

/** Handles a connection upgrade: preview WebSockets are proxied, `/ws` opens a client session. */
export function handleUpgrade(ctx: UpgradeContext, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  const { state, auth, supervisor, version, assetTag, homeDir, serverLogRing, withRelayHome, resolvePreviewRoute, handleNoEngineMain, broadcastProjects } = ctx;
  socket.on('error', () => socket.destroy());
  void (async () => {
    const checked = await auth.verifyRequest(req);
    if (!checked.ok) {
      if (!socket.destroyed && socket.writable) {
        socket.write(`HTTP/1.1 ${checked.status} Unauthorized\r\nConnection: close\r\n\r\n`);
      }
      socket.destroy();
      return;
    }

    const preview = resolvePreviewRoute(req);
    if (preview) {
      if (preview.kind !== 'proxy') {
        if (!socket.destroyed && socket.writable) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        }
        socket.destroy();
        return;
      }
      proxyPreviewUpgrade(req, socket, head, preview.target, preview.forwardPath);
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/ws') {
      if (!socket.destroyed && socket.writable) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      }
      socket.destroy();
      return;
    }

    // CSWSH guard: if browser sends an Origin header, it must match our Host
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim()) {
      let originHost = '';
      try {
        originHost = new URL(originHeader).host.toLowerCase();
      } catch {
        originHost = '';
      }
      const expectedHost = String(req.headers.host ?? '').toLowerCase();
      if (!originHost || originHost !== expectedHost) {
        if (!socket.destroyed && socket.writable) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        }
        socket.destroy();
        return;
      }
    }

    const ws = upgradeWebSocket(req, socket, head);
    if (!ws) {
      return;
    }

    const listed = withRelayHome(() => listProjects());
    const queryProject = url.searchParams.get('project');
    const initialShown = queryProject === 'all' ? 'all' : listed.find((p) => p.id === queryProject)?.id ?? listed[0]?.id ?? 'all';
    const client: ClientSession = {
      id: `c-${state.nextClientSeq++}`,
      ws,
      shown: initialShown,
      mainProjectId: null,
      mainPortId: null,
      extraPorts: new Map(),
    };
    state.clients.add(client);
    const initialMainTarget = initialShown !== 'all' ? initialShown : supervisor.findFallbackEngineId();
    if (initialMainTarget) {
      attachClientMain(ctx, client, initialMainTarget);
    }
    ws.sendJson({ ch: 'shell', type: 'hello', version, assetTag });
    ws.sendJson({ ch: 'shell', type: 'theme', theme: state.currentTheme });
    ws.sendJson({ ch: 'projects', value: supervisor.projectsSnapshot(client.shown) });
    supervisor.setShown(true);
    supervisor.broadcastAttended();

    ws.onMessage((text) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      const ch = parsed.ch;
      if (ch === 'ping') {
        ws.sendJson({ ch: 'pong', at: Date.now() });
      } else if (ch === 'main') {
        let eng = client.mainProjectId ? supervisor.engines.get(client.mainProjectId) : undefined;
        if (!eng || !client.mainPortId) {
          const fallback = supervisor.findFallbackEngineId();
          if (fallback) {
            attachClientMain(ctx, client, fallback);
            eng = client.mainProjectId ? supervisor.engines.get(client.mainProjectId) : undefined;
          }
        }
        if (!eng || !client.mainPortId) {
          handleNoEngineMain(ws, parsed.data);
          return;
        }
        supervisor.forwardWithDedupe(eng, client.mainPortId, parsed.data, (resp) => {
          if (!ws.closed) {
            ws.sendJson({ ch: 'main', data: resp });
          }
        });
      } else if (ch === 'port:open' && typeof parsed.projectId === 'string') {
        const eng = supervisor.engines.get(parsed.projectId);
        if (eng && !client.extraPorts.has(parsed.projectId)) {
          const pid = supervisor.openVirtualPort(eng, (data) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'port', projectId: parsed.projectId, data });
            }
          });
          if (pid) {
            client.extraPorts.set(parsed.projectId, pid);
          }
        }
      } else if (ch === 'port:msg' && typeof parsed.projectId === 'string') {
        const eng = supervisor.engines.get(parsed.projectId);
        const pid = client.extraPorts.get(parsed.projectId) ?? null;
        supervisor.forwardWithDedupe(eng, pid, parsed.data, (resp) => {
          if (!ws.closed) {
            ws.sendJson({ ch: 'port', projectId: parsed.projectId, data: resp });
          }
        });
      } else if (ch === 'port:close' && typeof parsed.projectId === 'string') {
        const pid = client.extraPorts.get(parsed.projectId) ?? null;
        client.extraPorts.delete(parsed.projectId);
        supervisor.closeVirtualPort(supervisor.engines.get(parsed.projectId), pid);
      } else if (ch === 'projects:switch' && typeof parsed.to === 'string') {
        const listedNow = withRelayHome(() => listProjects());
        const to = parsed.to === 'all' ? 'all' : listedNow.find((p) => p.id === parsed.to)?.id ?? listedNow[0]?.id ?? 'all';
        client.shown = to;
        attachClientMain(ctx, client, to === 'all' ? supervisor.findFallbackEngineId() : to);
        ws.sendJson({ ch: 'projects', value: supervisor.projectsSnapshot(client.shown) });
      } else if (ch === 'projects:add' && typeof parsed.folder === 'string') {
        const added = supervisor.addProjectFolder(parsed.folder);
        if (added.ok) {
          client.shown = added.entry.id;
          attachClientMain(ctx, client, added.entry.id);
          broadcastProjects();
          ws.sendJson({ ch: 'shell', type: 'navigate', url: `/p/${encodeURIComponent(added.entry.id)}` });
        } else {
          ws.sendJson({ ch: 'shell', type: 'say', text: added.problem });
        }
      } else if (ch === 'logs:sub') {
        if (client.logSub?.timer) {
          clearInterval(client.logSub.timer);
        }
        const source = parsed.source === 'project' ? 'project' : 'server';
        const reqLines = typeof parsed.lines === 'number' && Number.isFinite(parsed.lines) ? Math.max(10, Math.min(500, Math.floor(parsed.lines))) : 250;
        if (source === 'server') {
          client.logSub = { source: 'server', lastSize: 0 };
          ws.sendJson({ ch: 'logs', kind: 'snapshot', lines: serverLogRing.slice(-reqLines) });
        } else {
          const listedNow = withRelayHome(() => listProjects());
          const pid = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
          const target = pid ? listedNow.find((p) => p.id === pid) : listedNow[0];
          const logFile = target
            ? path.join(withRelayHome(() => projectHome(target.id)), 'relay.log')
            : path.join(homeDir, 'global', 'relay.log');
          const initial = readTailLines(logFile, reqLines);
          let lastSize = 0;
          try {
            lastSize = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
          } catch {
            lastSize = 0;
          }
          const timer = setInterval(() => {
            if (ws.closed || client.logSub?.file !== logFile) {
              clearInterval(timer);
              return;
            }
            try {
              if (!fs.existsSync(logFile)) {
                return;
              }
              const st = fs.statSync(logFile);
              if (st.size < lastSize) {
                lastSize = 0;
              }
              if (st.size > lastSize) {
                const fd = fs.openSync(logFile, 'r');
                try {
                  const delta = Math.min(64 * 1024, st.size - lastSize);
                  const buf = Buffer.allocUnsafe(delta);
                  const n = fs.readSync(fd, buf, 0, delta, lastSize);
                  lastSize += n;
                  const appended = buf.subarray(0, n).toString('utf8').split(/\r?\n/).filter(Boolean);
                  if (appended.length) {
                    ws.sendJson({ ch: 'logs', kind: 'append', lines: appended });
                  }
                } finally {
                  fs.closeSync(fd);
                }
              }
            } catch {
              // ignore transient read error
            }
          }, 1500);
          timer.unref();
          client.logSub = { source: 'project', file: logFile, lastSize, timer };
          ws.sendJson({ ch: 'logs', kind: 'snapshot', lines: initial });
        }
      } else if (ch === 'logs:unsub') {
        if (client.logSub?.timer) {
          clearInterval(client.logSub.timer);
        }
        client.logSub = undefined;
      } else if (ch === 'projects:addAgain' && typeof parsed.root === 'string') {
        const added = supervisor.addProjectFolder(parsed.root);
        if (added.ok) {
          client.shown = added.entry.id;
          attachClientMain(ctx, client, added.entry.id);
          broadcastProjects();
          ws.sendJson({ ch: 'shell', type: 'navigate', url: `/p/${encodeURIComponent(added.entry.id)}` });
        }
      }
    });

    ws.onClose(() => {
      if (client.logSub?.timer) {
        clearInterval(client.logSub.timer);
      }
      client.logSub = undefined;
      state.clients.delete(client);
      attachClientMain(ctx, client, null);
      for (const [pid, vpid] of client.extraPorts) {
        supervisor.closeVirtualPort(supervisor.engines.get(pid), vpid);
      }
      client.extraPorts.clear();
      if (state.clients.size === 0) {
        supervisor.setShown(false);
      }
      supervisor.broadcastAttended();
    });
  })().catch(() => {
    socket.destroy();
  });
}
