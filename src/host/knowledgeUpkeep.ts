import * as path from 'node:path';
import { settings } from './settings';
import { getAgentConfigs } from '../config/AgentConfig';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import type { UpkeepHost, UpkeepResult, UpkeepTask } from '../runtime/knowledge/Upkeep';
import type { SessionRoute } from '../runtime/sessions/SessionManager';
import { areaOwners } from '../team/AgentKnowledge';
import { knowledgeDirs, listAreas, type KnowledgeArea } from '../team/Knowledge';
import { defaultRunsOn, fixRenames, parseRunsOn, planFor, resultOf, stampVerified, upkeepTask, type Flag, type UpkeepPlan, type UpkeepRunsOn } from '../team/KnowledgeUpkeep';
import { checkLibrarian } from '../team/Librarian';
import { log } from '../utils/Logger';

/** Told when a piece of upkeep has ended, and when a job found a topic that needs researching properly. */
/** A small event, the same shape as VS Code's (`event(listener)` gives back something to dispose; `fire(value)`). */
class Emitter<T> {
  private readonly listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void) => (this.listeners.add(listener), { dispose: () => void this.listeners.delete(listener) });
  fire(value: T): void {
    [...this.listeners].forEach((listener) => listener(value));
  }
}

export const upkeepFinished = new Emitter<{ task: UpkeepTask; result: UpkeepResult }>();
export const upkeepStarted = new Emitter<{ task: UpkeepTask; sessionId?: string }>();
export const deepWanted = new Emitter<{ topic: string; why: string }>();

export function upkeepSettings() {
  return settings.upkeep();
}

/** What quick checks and deep research run on: the settings when given, else taken from Researcher's file. */
export function upkeepRunsOn(): { quick: UpkeepRunsOn; deep: UpkeepRunsOn } | undefined {
  const configs = getAgentConfigs();
  const runners = Object.entries(configs).filter(([, config]) => !config.definition).map(([name]) => name);
  const agents = Object.values(configs).flatMap((config) => (config.definition && !config.definition.variantOf ? [config.definition] : []));
  const researcher = agents.find((agent) => agent.name === 'Researcher') ?? agents.find((agent) => agent.isDefault) ?? agents[0];
  if (!researcher) {
    return undefined;
  }
  const usual = defaultRunsOn(researcher, runners);
  return {
    quick: parseRunsOn(settings.quickRunsOn(), researcher.agent, runners) ?? usual.quick,
    deep: parseRunsOn(settings.deepRunsOn(), researcher.agent, runners) ?? usual.deep,
  };
}

const say = (on: UpkeepRunsOn) => [on.runner, on.model, on.effort].filter(Boolean).join(' · ');
export const runsOnText = () => {
  const on = upkeepRunsOn();
  return on ? { quick: say(on.quick), deep: say(on.deep) } : { quick: '', deep: '' };
};

/** Who looks after a topic: the agent that has it as its own, else Researcher, else the agent new chats start with. */
function agentFor(topic: string): string | undefined {
  const agents = Object.values(getAgentConfigs()).flatMap((config) => (config.definition && !config.definition.variantOf ? [config.definition] : []));
  return areaOwners().get(topic)?.[0] ?? agents.find((agent) => agent.name === 'Researcher')?.name ?? agents.find((agent) => agent.isDefault)?.name ?? agents[0]?.name;
}

/** A plan as a task for an agent, on what its kind runs on. `folder`: where it will work; `area`: the topic as it is there. */
export function taskOf(plan: UpkeepPlan, area: KnowledgeArea, folder: string, changed: string[]): UpkeepTask | undefined {
  const agent = agentFor(plan.topic);
  const on = upkeepRunsOn()?.[plan.kind];
  if (!agent) {
    return undefined;
  }
  const configs = getAgentConfigs();
  // (inside the folder, as a path from it; kept outside it, as the app keeps a project's records, its whole path)
  const relative = path.relative(folder, area.dir);
  const dir = (relative.startsWith('..') || path.isAbsolute(relative) ? area.dir : relative).replace(/\\/g, '/');
  const route: SessionRoute | undefined =
    on && configs[on.runner]
      ? {
          runner: on.runner,
          runnerKind: runnerKindOfCommand(configs[on.runner].command, configs[on.runner].args ?? []),
          model: on.model,
          effort: on.effort,
          why: plan.kind === 'quick' ? `A quick knowledge check runs on ${say(on)}.` : `Deep knowledge research runs on ${say(on)}.`,
          tag: plan.kind === 'quick' ? 'quick knowledge check' : 'deep knowledge research',
        }
      : undefined;
  return { topic: plan.topic, kind: plan.kind, agent, dir, route, ...upkeepTask(plan, dir, changed) };
}

/**
 * The project's own topics as they are in a folder (the project, or a job's copy of it), wherever its records are
 * kept: in the app that is outside the project, so a topic is never asked to be inside the folder (it was, and every
 * Quick check said "That topic is not one of this project's own").
 */
export const topicsIn = (folder: string) => listAreas(knowledgeDirs([folder])).filter((area) => area.scope === 'project');

/** At most this many topics are checked after one job: more than that says the job was a large one, and health will catch the rest. */
const PER_JOB = 3;

/** The host's side of knowledge upkeep (see `UpkeepHost`). */
export const upkeepHost: UpkeepHost = {
  async afterJob({ folder, changed, renames }) {
    const settings = upkeepSettings();
    if (settings.mode === 'off') {
      return { mode: 'off', fixed: [], tasks: [] };
    }
    // Renamed and moved files first, with no AI: the topics that cite them are corrected where they stand
    const fixed = fixRenames(topicsIn(folder), renames).map((file) => path.relative(folder, file));
    const areas = topicsIn(folder);
    const report = await checkLibrarian({ root: folder, areas, changedFiles: changed, renames: [], diffStat: [] });
    const tasks: UpkeepTask[] = [];
    for (const area of areas) {
      const flags: Flag[] = report.staleRefs
        .filter((stale) => stale.area === area.name)
        .map((stale) => ({ kind: stale.kind === 'deleted' ? 'missing-ref' : 'changed-ref', ref: stale.ref, text: `${stale.file} points to ${stale.ref}, which this job ${stale.kind === 'deleted' ? 'removed' : 'changed'}.` }));
      const plan = flags.length ? planFor(area, flags, settings.deepShare) : undefined;
      if (!plan) {
        continue;
      }
      if (plan.kind === 'deep') {
        // More than a job should take on: it waits its turn for deep research, and the job gets a quick check of what it touched
        deepWanted.fire({ topic: area.name, why: plan.why });
      }
      const task = tasks.length < PER_JOB ? taskOf({ ...plan, kind: 'quick' }, area, folder, changed) : undefined;
      if (task) {
        tasks.push(task);
      }
    }
    return { mode: settings.mode, fixed, tasks };
  },
  async finished({ folder, task, result }) {
    try {
      // Relay, not the agent, records that a topic was confirmed correct
      const area = topicsIn(folder).find((candidate) => candidate.name === task.topic);
      if (area && (result === 'updated' || result === 'still_true')) {
        stampVerified(area, new Date().toISOString().slice(0, 10));
      }
    } catch {
      log('knowledge upkeep: a topic could not be marked as confirmed');
    }
    upkeepFinished.fire({ task, result });
  },
  started: (input) => upkeepStarted.fire(input),
  resultOf: (reply) => resultOf(reply),
};
