import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { settings } from '../host/settings';
import { inspectProject, suggestCheck } from '../host/projectSetup';
import type { Runtime } from '../runtime/Runtime';
import { setupItemSchema, type SetupItem } from '../shared/contracts/projectSetup';
import type { Plan } from '../shared/contracts/plan';
import { keptSaid, notReadyNote, outsideSaid, putRightSaid, readySaid } from '../shared/core';
import type { NoteAction } from '../shared/notes';
import { milestoneProgress } from '../shared/needs';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import type { UpdateTopic } from '../shared/contracts/webviewProtocol';
import type { addingHost } from './adding';
import type { healthHost } from './health';
import type { HostEnv } from './hostEnv';
import type { knowledgeHost } from './knowledge';
import type { createPlan } from './PlanService';
import type { subscriptionsHost } from './subscriptions';
import type { teamHost } from './team';

/** Project setup and Relay's set-up notes (`screenRequests.ts`): what is left to set up, and what each note says. */

export interface ScreenParts {
  env: HostEnv;
  runtime: Runtime;
  plan: ReturnType<typeof createPlan>;
  knowledge: ReturnType<typeof knowledgeHost>;
  team: ReturnType<typeof teamHost>;
  subs: ReturnType<typeof subscriptionsHost>;
  health: ReturnType<typeof healthHost>;
  /** Tells the screens that what they show under this topic changed. */
  tell(topic: UpdateTopic): void;
  /** Adding this project: the note "What Relay did" and its one button are its (src/plan/adding.ts). */
  adding?: Pick<ReturnType<typeof addingHost>, 'next'>;
}

/** The note that offers, once, to have a project's tests set up (D.8). */
export const TESTS_NOTE = 'tests';
/** The note that asks how the project is released (docs/plans/relay-core.md, rule 7), once it has a milestone whose every slice is merged. */
export const RELEASE_NOTE = 'release';
/** The note that says the project cannot be built yet (docs/plans/relay-core.md, rule 4): one for each thing found missing. */
export const BASELINE_NOTE = 'baseline:';
/** The project-set-up things a note of `syncNotes` can be about: the first part of its id. */
export const SETUP_IDS: readonly string[] = setupItemSchema.shape.id.options;
/** What Relay did in the project folder by itself is said for this long after it happened, and not when it is found later than that. */
export const SAID_FOR_MS = 2 * 24 * 60 * 60_000;

/** The project setup's own state, shared by the screens' requests: the card open, and the last reading of what is left. */
export interface SetupState {
  open: boolean;
  openedAt: number | null;
  cache: { root: string; at: number; items: SetupItem[]; left: string; proved: string | undefined } | undefined;
}

/** What the set-up group reaches: the screens' parts, and the setup's shared state. */
export interface SetupHost extends ScreenParts {
  setup: SetupState;
}

/** Project setup: what is left to set up, read at most every 20 seconds. */
export async function setupOf(host: SetupHost, project: string): Promise<{ items: SetupItem[]; left: string }> {
  const { runtime, setup } = host;
  // (the test command the new core proved: read afresh the moment it changes, as when a project is switched over)
  const proved = runtime.newCore.on(project) ? runtime.testCommandOf(project) : undefined;
  if (setup.cache && setup.cache.root === project && setup.cache.proved === proved && Date.now() - setup.cache.at < 20_000) {
    return setup.cache;
  }
  // Agents are purely global; legacy per-project agent folders are ignored.
  const items = await inspectProject(project, { agentErrors: [], buildAtOnce: settings.buildAtOnce(), proved });
  setup.cache = { root: project, at: Date.now(), items, left: items.filter((item) => item.state === 'todo').map((item) => item.id).join(','), proved };
  return setup.cache;
}

/** What Relay would suggest now, by the id each note is kept under. */
export async function suggested(host: SetupHost, project: string, currentPlan: Plan): Promise<Map<string, { text: string; actions: NoteAction[]; item: SetupItem['id'] }>> {
  const { runtime } = host;
  const { items } = await setupOf(host, project);
  const out = new Map<string, { text: string; actions: NoteAction[]; item: SetupItem['id'] }>();
  // How the project is released: asked once it has a milestone whose every slice is merged, and nobody has said
  const recipe = await runtime.request('release.recipe', { project });
  if (recipe.ok && !recipe.value.saved && currentPlan.milestones.some((milestone) => milestone.id !== SIDE_REQUESTS.id && milestone.slices.length > 0 && milestoneProgress(milestone).done === milestone.slices.length)) {
    const found = recipe.value.suggestion;
    const name = path.basename(project);
    const foundLabel = found
      ? found.recipe.kind === 'command'
        ? `Use \`${found.recipe.command}\``
        : found.recipe.kind === 'registry'
          ? `Publish to \`${found.recipe.registry}/${found.recipe.image}\``
          : 'Tag the version and push'
      : 'Tag the version and push';
    out.set(RELEASE_NOTE, {
      text: found ? `How is ${name} released? Relay looked: ${found.why}.` : `How is ${name} released? Relay found no release script and no version tags in it.`,
      actions: [
        ...(found ? [{ id: 'releaseFound', label: foundLabel }] : [{ id: 'releaseTag', label: 'Tag the version and push' }]),
        { id: 'releaseOther', label: 'Something else…' },
        { id: 'releaseNone', label: 'This project is not released' },
      ],
      item: 'release' as SetupItem['id'],
    });
  }
  // The project cannot be built yet (the new core's baseline failed): said once for each thing found missing, with
  // the two things that can be done about it. Not a card in "Needs you": nothing is asked, and Relay can have it fixed
  const core = currentPlan.core;
  const notReady = notReadyNote(core);
  if (notReady) {
    out.set(`${BASELINE_NOTE}${createHash('sha1').update((core?.need?.missing ?? []).join('\n')).digest('hex').slice(0, 8)}`, { text: notReady, actions: [{ id: 'baselineFix', label: 'Ask Lead to fix it' }, { id: 'baselineRun', label: 'Check again' }], item: 'baseline' as SetupItem['id'] });
  }
  for (const item of items.filter((candidate) => candidate.state === 'todo')) {
    if (item.id === 'check' && !suggestCheck(project)) {
      // (no command, and none that looks like one: the project has no tests Relay can run. Offered once, with the
      // way to have them set up; "Not now" is never asked again)
      if (currentPlan.offerTests) {
        out.set(TESTS_NOTE, { text: 'Relay found no command that runs this project\'s tests. Until there are some, its slices are "not proven by tests" and each gets a reviewer. Relay can add a Side Request that sets them up.', actions: [{ id: 'setUpTests', label: 'Set up tests' }, { id: 'setCheck', label: 'Set the test command' }], item: 'check' });
      }
      continue;
    }
    // (agent files that cannot be read: a new set of them is a new suggestion)
    out.set(item.id === 'agents' ? `agents:${createHash('sha1').update(item.detail).digest('hex').slice(0, 8)}` : item.id, { text: item.detail, actions: item.actions, item: item.id });
  }
  return out;
}

/** How the thing a note was about stands now, in a sentence: said when the owner chose a button, and when it went away by itself. */
export async function standsNow(host: SetupHost, project: string, item: SetupItem['id'], currentCore?: Plan['core']): Promise<string | undefined> {
  const { runtime } = host;
  if ((item as string) === 'baseline') {
    const ready = readySaid(currentCore ?? runtime.newCore.view(project), Date.now());
    return ready?.state === 'ready' ? `${ready.text}.` : undefined;
  }
  const now = (await setupOf(host, project)).items.find((candidate) => candidate.id === item);
  return now && now.state !== 'todo' ? now.detail : undefined;
}

export const itemOfNote = (id: string): SetupItem['id'] => (id === TESTS_NOTE ? 'check' : (id.split(':')[0] as SetupItem['id']));

/**
 * What Relay did in the project folder by itself, said afterwards as notes with no buttons (rule 1: it acts, then
 * tells): what was changed there outside Relay and committed, once for each such commit, and when the folder had
 * to be put right (another branch checked out, a merge left half way). Oldest first, as they happened.
 */
export function sayFolder(host: ScreenParts, project: string, currentCore: Plan['core']): void {
  const { env, runtime } = host;
  const since = Date.now() - SAID_FOR_MS;
  const said: { id: string; at: number; text: string }[] = (currentCore?.outside ?? []).map((change) => ({ id: `outside:${change.commit ?? change.at}`, at: change.at, text: outsideSaid(change) }));
  let folder = project;
  try {
    folder = fs.realpathSync(project);
  } catch {
    // (the folder is gone: nothing was done in it)
  }
  if (runtime.newCore.on(project)) {
    said.push(...runtime.git.list(folder, 200).filter((action) => action.kind === 'folder_put_right').slice(0, 5).map((action) => ({ id: `putright:${action.id}`, at: action.at, text: putRightSaid(action) })));
  }
  // (and, for any project, when its old .relay folder went and held something the records did not)
  said.push(...runtime.git.list(folder, 200).filter((action) => action.kind === 'relay_folder_kept').slice(0, 5).map((action) => ({ id: `kept:${action.id}`, at: action.at, text: keptSaid(action) })));
  for (const note of said.filter((candidate) => candidate.at >= since).sort((a, b) => a.at - b.at)) {
    if (runtime.projectChats.post(project, { id: note.id, text: note.text, actions: [] }, env.leadAgent())) {
      runtime.projectChats.settle(project, note.id, { state: 'done' });
    }
  }
}
