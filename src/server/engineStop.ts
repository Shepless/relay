import { forgetProjectData, listProjects, rememberRemoved, removeProject } from '../app/projectList';
import { pickReader } from './engineStart';
import { type EngineSupervisorHost, type ManagedEngine } from './engineSupervisorTypes';

export async function stopProjectEngine(sup: EngineSupervisorHost, id: string): Promise<boolean> {
  const existing = sup.engines.get(id);
  if (!existing) {
    return false;
  }
  sup.engines.delete(id);
  await sup.stopEngineChild(existing);
  return true;
}

export async function restartProjectEngine(sup: EngineSupervisorHost, id: string): Promise<{ ok: boolean; message: string }> {
  const listed = sup.opts.withRelayHome(() => listProjects());
  const entry = listed.find((one) => one.id === id);
  if (!entry) {
    return { ok: false, message: 'Project not found.' };
  }
  const existing = sup.engines.get(id);
  if (existing) {
    sup.engines.delete(id);
    await sup.stopEngineChild(existing);
  }
  if (sup.opts.spawnEngines && !sup.closing) {
    const restarted = sup.startEngine(entry);
    sup.opts.hooks.onEngineRestarted(id, restarted);
  }
  sup.opts.hooks.onProjectsChanged();
  return { ok: true, message: `Restarted ${entry.name} engine.` };
}

export async function closeAll(sup: EngineSupervisorHost): Promise<void> {
  sup.closing = true;
  const live = [...sup.engines.values()].filter((one) => {
    if (one.restartTimer) {
      clearTimeout(one.restartTimer);
    }
    return one.child.pid !== undefined && one.child.exitCode === null && one.child.signalCode === null;
  });
  if (live.length) {
    await new Promise<void>((resolve) => {
      let left = live.length;
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        for (const one of live) {
          if (one.child.exitCode === null) {
            try {
              one.child.kill('SIGKILL');
            } catch {
              // already gone
            }
          }
        }
        resolve();
      }, 7_000);
      for (const one of live) {
        let settled = false;
        const step = () => {
          if (settled) {
            return;
          }
          settled = true;
          if (--left <= 0) {
            done();
          }
        };
        one.child.once('exit', step);
        if (!sup.safeSend(one, { type: 'quit' })) {
          step();
        }
      }
    });
  }
  sup.engines.clear();
}

export async function stopEngineChild(sup: EngineSupervisorHost, engine: ManagedEngine): Promise<void> {
  if (engine.restartTimer) {
    clearTimeout(engine.restartTimer);
  }
  sup.recentSendIds.clearPorts(engine.ports.keys());
  engine.ports.clear();
  sup.coordinator.forgetEngine(engine);
  if (engine.child.pid !== undefined && engine.child.exitCode === null && engine.child.signalCode === null) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          engine.child.kill('SIGKILL');
        } catch {
          // already gone
        }
        finish();
      }, 7_000);
      engine.child.once('exit', finish);
      if (!sup.safeSend(engine, { type: 'quit' })) {
        finish();
      }
    });
  }
  sup.coordinator.forgetEngine(engine);
}

export async function takeOutEngine(sup: EngineSupervisorHost, engine: ManagedEngine, deleteData: boolean, said?: string): Promise<void> {
  if (!engine.entry || sup.engines.get(engine.key) !== engine) {
    return;
  }
  const removedEntry = engine.entry;
  sup.engines.delete(engine.key);

  // Wait for the engine child to finish shutting down and close SQLite before deleting project data
  await sup.stopEngineChild(engine);

  sup.opts.withRelayHome(() => {
    removeProject(removedEntry.id);
    if (deleteData) {
      forgetProjectData(removedEntry.id);
    } else {
      rememberRemoved(removedEntry);
    }
  });
  if (said) {
    sup.lastSaid = { at: Date.now(), text: said };
  }

  const remaining = sup.opts.withRelayHome(() => listProjects());
  if (sup.activePreviewProjectId === removedEntry.id) {
    sup.activePreviewProjectId = remaining[0]?.id ?? null;
  }
  if (sup.opts.spawnEngines && remaining.length === 0 && !sup.closing) {
    sup.startEngine(null);
  }
  pickReader(sup);

  const nextProjectId = remaining[0]?.id ?? null;
  const nextUrl = nextProjectId ? `/p/${encodeURIComponent(nextProjectId)}` : '/all';
  sup.opts.hooks.onProjectRemoved(removedEntry.id, nextProjectId, nextUrl);
  sup.opts.hooks.onProjectsChanged();
}
