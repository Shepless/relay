import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addProject, listProjects, projectHome, projectId, removedProjects, type ProjectEntry } from '../app/projectList';
import { buildProjectsSnapshot } from '../app/supervisorCore';
import { freeDiskBytes } from '../runtime/core/diskGuard';
import { listStoreBackups, restoreStoreBackup } from '../runtime/store/storeBackups';
import { GLOBAL_ENGINE_ID, type EngineSupervisorHost } from './engineSupervisorTypes';
import { readProjectPreviewUrl } from './previewProxy';
import { readProcessRssBytes } from './serverOps';

export function projectsSnapshot(sup: EngineSupervisorHost, shown: string) {
  return buildProjectsSnapshot({
    shown,
    project: shown === 'all' ? null : shown,
    listed: sup.opts.withRelayHome(() => listProjects()),
    removed: sup.opts.withRelayHome(() => removedProjects()),
    engineFor: (id) => sup.engines.get(id),
    includeMissing: true,
    lastSaid: sup.lastSaid,
    saidTtlMs: 30_000,
  });
}

export function findFallbackEngineId(sup: EngineSupervisorHost): string | null {
  const upProject = [...sup.engines.values()].find((one) => one.up && one.entry !== null);
  if (upProject) {
    return upProject.key;
  }
  const anyProject = [...sup.engines.values()].find((one) => one.entry !== null);
  if (anyProject) {
    return anyProject.key;
  }
  return sup.engines.get(GLOBAL_ENGINE_ID)?.key ?? null;
}

export function health(sup: EngineSupervisorHost) {
  const listed = sup.opts.withRelayHome(() => listProjects());
  const enginesUp = [...sup.engines.values()].filter((e) => e.up).length;
  // One project's fault is not the server's: ok while at least one listed engine is up
  // (a release that breaks every engine still fails health and is rolled back). Known and
  // accepted: a release that breaks only one project of several is not rolled back by
  // health alone; that project shows its problem on its own screen and in projectsUnwell.
  const projectsUnwell = sup.opts.spawnEngines
    ? listed.flatMap((entry) => {
        const eng = sup.engines.get(entry.id);
        return eng && eng.up && eng.problem === null ? [] : [{ id: entry.id, problem: eng?.problem ?? 'Its engine is not up yet.' }];
      })
    : [];
  const enginesReady = !sup.opts.spawnEngines || listed.length === 0 || projectsUnwell.length < listed.length;
  const freeDisk = freeDiskBytes(sup.opts.homeDir);
  let totalDisk: number | null = null;
  try {
    const st = fs.statfsSync(sup.opts.homeDir);
    totalDisk = Number(st.blocks) * Number(st.bsize);
  } catch {
    totalDisk = null;
  }
  const totalSystem = os.totalmem();
  const freeSystem = os.freemem();
  let availableSystem = freeSystem;
  if (process.platform === 'linux') {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
      if (match) {
        availableSystem = Number(match[1]) * 1024;
      }
    } catch {
      // fallback to os.freemem()
    }
  }
  return {
    ok: enginesReady,
    version: sup.opts.version,
    uptimeSec: Math.floor((Date.now() - sup.opts.startedAt) / 1000),
    projects: listed.length,
    projectsUnwell,
    enginesUp,
    clients: sup.opts.hooks.clientCount(),
    freeDiskBytes: freeDisk,
    disk: {
      freeBytes: freeDisk,
      totalBytes: totalDisk,
    },
    cpuCount: os.cpus().length,
    memory: {
      rss: process.memoryUsage().rss,
      freeSystem,
      availableSystem,
      totalSystem,
    },
    loadAvg: os.loadavg(),
  };
}

export function engineStats(sup: EngineSupervisorHost) {
  const listed = sup.opts.withRelayHome(() => listProjects());
  return listed.map((entry) => {
    const eng = sup.engines.get(entry.id);
    const pid = eng?.child.pid ?? null;
    return {
      id: entry.id,
      name: entry.name,
      up: eng?.up ?? false,
      pid,
      rssBytes: pid ? readProcessRssBytes(pid) : null,
      working: eng?.working ?? 0,
      needs: eng?.needs ?? null,
      problem: eng?.problem ?? null,
      startingPhase: eng && !eng.up ? eng.startingPhase : null,
    };
  });
}

export function previewStatus(sup: EngineSupervisorHost) {
  const listed = sup.opts.withRelayHome(() => listProjects());
  const projects = listed
    .map((entry) => {
      const url = readProjectPreviewUrl(entry.id, sup.opts.homeDir);
      return url ? { id: entry.id, name: entry.name, url } : null;
    })
    .filter((one): one is { id: string; name: string; url: string } => Boolean(one));
  const activeId =
    sup.activePreviewProjectId && projects.some((p) => p.id === sup.activePreviewProjectId)
      ? sup.activePreviewProjectId
      : projects[0]?.id ?? null;
  return {
    previewHost: sup.opts.previewHost ?? null,
    activeProjectId: activeId,
    projects,
  };
}

export function selectActivePreview(sup: EngineSupervisorHost, id: string): { ok: boolean; activeProjectId: string | null; message: string } {
  const listed = sup.opts.withRelayHome(() => listProjects());
  const entry = listed.find((one) => one.id === id);
  if (!entry) {
    return { ok: false, activeProjectId: sup.activePreviewProjectId, message: 'Project not found.' };
  }
  sup.activePreviewProjectId = entry.id;
  return { ok: true, activeProjectId: entry.id, message: `Preview switched to ${entry.name}.` };
}

export function listProjectStoreBackups(sup: EngineSupervisorHost, id: string): { id: string; fromVersion: number; toVersion: number; at: number }[] {
  const listed = sup.opts.withRelayHome(() => listProjects());
  if (!listed.some((one) => one.id === id)) {
    return [];
  }
  const storePath = path.join(sup.opts.withRelayHome(() => projectHome(id)), 'relay.db');
  return listStoreBackups(storePath).map((one) => ({
    id: one.id,
    fromVersion: one.fromVersion,
    toVersion: one.toVersion,
    at: one.at,
  }));
}

export async function restoreProjectStoreBackup(sup: EngineSupervisorHost, id: string, backupId: string): Promise<{ ok: boolean; message: string }> {
  const listed = sup.opts.withRelayHome(() => listProjects());
  const entry = listed.find((one) => one.id === id);
  if (!entry) {
    return { ok: false, message: 'Project not found.' };
  }
  const storePath = path.join(sup.opts.withRelayHome(() => projectHome(id)), 'relay.db');
  const target = listStoreBackups(storePath).find((one) => one.id === backupId);
  if (!target) {
    return { ok: false, message: 'Database backup not found.' };
  }
  const existing = sup.engines.get(id);
  if (existing) {
    sup.engines.delete(id);
    await sup.stopEngineChild(existing);
  }
  try {
    restoreStoreBackup(storePath, target.dir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (sup.opts.spawnEngines && !sup.closing) {
      const restarted = sup.startEngine(entry);
      sup.opts.hooks.onEngineRestarted(id, restarted);
      sup.opts.hooks.onProjectsChanged();
    }
    return { ok: false, message };
  }
  sup.opts.log('info', 'restored project store backup', { project: entry.name, backupId: target.id });
  if (sup.opts.spawnEngines && !sup.closing) {
    const restarted = sup.startEngine(entry);
    sup.opts.hooks.onEngineRestarted(id, restarted);
  }
  sup.opts.hooks.onProjectsChanged();
  return { ok: true, message: `Restored ${entry.name} database backup (v${target.fromVersion}). Restarting project…` };
}

export function addProjectFolder(sup: EngineSupervisorHost, folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string } {
  const raw = folder.trim();
  const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  const clean = expanded && path.isAbsolute(expanded) ? path.resolve(expanded) : expanded;
  if (!clean || !path.isAbsolute(clean) || !fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) {
    return { ok: false, problem: `That folder does not exist: ${raw || '(empty)'}` };
  }
  const existingId = projectId(clean);
  const known = sup.opts.withRelayHome(() => listProjects()).find((one) => one.id === existingId);
  const fresh = !known && !fs.existsSync(sup.opts.withRelayHome(() => projectHome(existingId)));
  const entry = sup.opts.withRelayHome(() => addProject(clean));
  if (sup.opts.spawnEngines) {
    sup.startEngine(entry, fresh);
    sup.opts.hooks.onProjectAdded(entry);
    const globalEng = sup.engines.get(GLOBAL_ENGINE_ID);
    if (globalEng) {
      sup.engines.delete(GLOBAL_ENGINE_ID);
      void sup.stopEngineChild(globalEng);
    }
  }
  if (!sup.activePreviewProjectId) {
    sup.activePreviewProjectId = existingId;
  }
  sup.opts.hooks.onProjectsChanged();
  return { ok: true, entry };
}
