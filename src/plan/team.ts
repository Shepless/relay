import * as fs from 'node:fs';
import * as path from 'node:path';
import { invalidateAgentConfigs } from '../config/AgentConfig';
import { listBuiltinAgentStatuses, resetBuiltinAgent } from '../config/Builtins';
import type { Runtime } from '../runtime/Runtime';
import type { AgentSave, EditScope, Team } from '../shared/contracts/team';
import { projectAreas } from '../team/AgentKnowledge';
import { agentFile, buildTeam, readAgentForEdit, removeAgent, saveAgent, type TeamPlaces } from '../team/TeamModel';
import { recordsRoot } from '../runtime/records';
import { relayDir } from '../utils/RelayHome';
import { onRelaySettingsChange, relayAgentsSetting } from '../utils/Workspace';
import type { HostEnv } from './hostEnv';

/**
 * The Team tab's side of the host: where the agent files are, and the edits the editor asks for.
 * Every edit is a file write; the team is read again from the files afterwards, so a file changed
 * by hand shows the same way.
 */
export function teamHost(env: HostEnv, runtime: Runtime, catalog: () => Team['catalog'], changed: (shared?: boolean) => void) {
  const places = (): TeamPlaces => ({
    relay: relayDir(),
    project: env.root(),
    runners: Object.keys(relayAgentsSetting()),
    builtins: listBuiltinAgentStatuses(env.installRoot).map((status) => ({ name: status.name, state: status.state })),
    catalog: catalog(),
    topics: projectAreas().map((area) => ({ name: area.name, title: area.title, everyone: area.everyone === true })),
    // What the agent's AI tool refused last time it started: the one honest test of a model name
    notOffered: (agent) => {
      const last = runtime.journal
        .listSessions()
        .filter((session) => session.agentName === agent)
        .at(-1);
      return last
        ? runtime.journal
            .listItems(last.id)
            .filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'setting_unavailable')
            .map((item) => `Last time it started, its AI tool did not offer ${String(item.payload.setting)} "${String(item.payload.wanted)}", so it ran on the tool's own choice.`)
        : [];
    },
  });
  const after = <T>(result: T, shared = false): T => {
    if (typeof result !== 'string') {
      invalidateAgentConfigs();
      changed(shared);
    }
    return result;
  };
  const answer = <T extends object>(result: T | string) => (typeof result === 'string' ? { problem: result } : { problem: null, ...result });

  // Agent files changed outside the editor (by hand, by git) show too
  const watch = () => {
    for (const dir of [path.join(relayDir(), 'agents'), ...env.folders().map((folder) => path.join(recordsRoot(folder), 'agents'))]) {
      try {
        let timer: NodeJS.Timeout | undefined;
        const watcher = fs.watch(dir, () => {
          timer ??= setTimeout(() => {
            timer = undefined;
            invalidateAgentConfigs();
            changed();
          }, 200);
        });
        env.onDispose(() => watcher.close());
      } catch {
        // (the folder does not exist yet: the editor's own writes still refresh the view)
      }
    }
  };
  watch();
  // The AI tools that are set up are part of the same picture
  env.onDispose(
    onRelaySettingsChange(() => {
      invalidateAgentConfigs();
      changed();
    }),
  );

  return {
    get: () => buildTeam(places()),
    read: (name: string, scope: EditScope) => {
      const edit = readAgentForEdit(places(), name, scope);
      return answer(typeof edit === 'string' ? edit : { edit });
    },
    fileOf: (name: string, scope: EditScope) => agentFile(places(), name, scope),
    save: (save: AgentSave) => answer(after(saveAgent(places(), save), save.scope === 'shared')),
    remove: (name: string, scope: EditScope) => answer(after(removeAgent(places(), name, scope), scope === 'shared')),
    reset: (name: string) => {
      const result = after(resetBuiltinAgent(env.installRoot, name), true);
      return answer(typeof result === 'string' ? result : { file: result.sharedFile });
    },
  };
}
