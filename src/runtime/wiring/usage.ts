import type { NewCoreDeps } from '../core/NewCore';
import { deleteInternalChats } from '../store/deleteChat';
import type { RuntimeLog } from '../store/StoreCore';
import type { UsageDeps } from '../usage/UsageService';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';
import { NodeGitRunner } from '../git/Git';

/** What the new core is given: the store, git, the commands it runs and how it asks an agent aside. */
export function newCoreDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog }): NewCoreDeps {
  const { log } = parts;
  return {
    core: rt.core,
    state: rt.projectState,
    git: deps.git ?? new NodeGitRunner(),
    changes: rt.changes,
    commands: rt.commands,
    log,
    home: deps.worktreesHome,
    activity: () => rt.git,
    ask: (folder, text) => rt.askAside(deps, folder, text),
    testSlots: deps.testSlots,
    // (and in a store of another Relay home's: its project's baseline and spare copy are that Relay's)
    quiet: () => rt.startsNothing,
  };
}

/** What the usage service is given: how it reads an AI tool's limits, and where a reading is shared. */
export function usageDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog }): UsageDeps {
  const { log } = parts;
  return {
    core: rt.core,
    commands: rt.commands,
    log,
    commandFor: deps.runnerCommandFor,
    readCodex: deps.readCodexUsage,
    noted: (runnerKind, limits, full) => rt.shareReading({ kind: 'usage', runnerKind, limits, full }),
    // A chat of Relay's own on that runner: opened, asked the one command, closed. Never listed anywhere.
    askRunner: async (runnerKind, command, cwd) => {
      const agent = (deps.agents?.() ?? []).find((candidate) => candidate.runnerKind === runnerKind);
      if (!agent || rt.quietStart) {
        return undefined;
      }
      const opened = await rt.sessions.open({ agentName: agent.name, runnerKind, cwd, internal: true });
      if (!opened.ok) {
        return undefined;
      }
      try {
        rt.sessions.send(opened.value.id, { source: 'system', text: command });
        await rt.sessions.settled(opened.value.id);
        return rt.journal
          .listItems(opened.value.id)
          .filter((item) => item.kind === 'assistant_message')
          .map((item) => String(item.payload.text ?? ''))
          .join('\n');
      } finally {
        await rt.sessions.close(opened.value.id);
        // (read and done with: nothing of it is kept)
        deleteInternalChats(rt.core, [opened.value.id]);
      }
    },
  };
}
