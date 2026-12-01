import type { Runtime } from '../runtime/Runtime';
import type { RelayActions, Said, Who } from '../runtime/orchestration/relayActions';
import type { Recipe } from '../shared/contracts/core';
import type { PlanMilestone, PlanSlice } from '../shared/contracts/plan';
import { MAIN_TARGET, type RunRecipe } from '../shared/contracts/product';
import type { HealthReport } from '../shared/contracts/health';
import type { KnowledgeMap } from '../shared/contracts/knowledge';
import type { AgentEdit, AgentSave } from '../shared/contracts/team';
import { sliceStands } from '../shared/planStatus';
import { CHANGED_NOTICE, changeSaid, type RelayChange } from '../shared/relayChanged';
import * as nodePath from 'node:path';
import type { createPlan } from './PlanService';
import { sliceInFlight } from './switchOver';
import { cardWaits, fallbacksProblem, leadActions, type LeadParts } from './leadActions';
import { DEFAULTS, SETTING_LABELS, SETTING_LIMITS, type SettingKey } from '../shared/settings';
import { THEMES } from '../shared/contracts/webviewProtocol';

/**
 * What the agent in charge may change (`project_setting_set` and the rest of its own tools), written the way the
 * screens write it. Secrets and sign-ins are not here: they cannot be reached from a chat.
 */
export interface LeadSettings extends Omit<LeadParts, 'team'> {
  /** Any of Relay's settings, as Settings writes it: the project's own file for a project's key, Relay's for the rest. */
  write(key: SettingKey | 'theme' | 'startAtLogin' | 'notify', value: unknown): Promise<void>;
  /** The Team page's "change for this project": an agent's own settings here, over the shared agent's. */
  team?: LeadParts['team'] & {
    read(name: string, scope: 'project_change' | 'project' | 'shared'): { problem: string } | { problem: null; edit: AgentEdit };
    save(save: AgentSave): { problem: string | null };
  };
  /** The AI tools that are set up, by name (what a fallback may name). */
  runners?(): string[];
  /** Told when the new core was turned on or off here (its plan is moved into Relay's store when it goes on). */
  coreSet?(on: boolean): void;
}

/** The owner's go a card Lead put up waits for (`backup_restore`, `release_go`), kept on the card. */
type OwnerGo = { act: 'restore'; backup: string; at: string; project: string } | { act: 'release'; milestone: string; what: string };

/** The names `project_setting_set` took before it took every setting by its own key. */
const SETTING_ALIASES: Record<string, string> = { pull_requests: 'merge.pullRequests', release_by_itself: 'release.byItself', newCore: 'new_core', start_at_login: 'startAtLogin', notifications: 'notify' };
const ON = /^(on|yes|true|1)$/i;
const OFF = /^(off|no|false|0)$/i;
/** The run recipe's fields as the line says them. */
const RUN_FIELDS: Record<string, string> = { start: 'its start command', stop: 'its stop command', url: 'its address', content: 'where its data is', backup: 'its backup command', restore: 'its restore command', refresh: 'what is done to it after a merge' };
const BUILD_FIELDS: Record<string, string> = { install: 'what it installs', test: 'its test command', link: 'the folders a copy is linked', copy: 'the files a copy is given', ports: 'its ports', data: 'its data files' };

/** The knowledge topics, as the Knowledge screen has them (the extension's knowledge part; the app's in stage 1 step 4). */
export interface AgentKnowledge {
  get(): KnowledgeMap;
  refresh(name: string, depth: 'quick' | 'deep'): Promise<{ problem: string | null }>;
  /** Checks every topic's health again now (the Knowledge page's "Check now"). */
  check?(): Promise<void>;
}
/** What Relay has noticed about itself (the extension's health part; the app's in stage 1 step 4). */
export interface AgentHealth {
  get(): HealthReport;
  /** Puts what was found away until something is found again (Settings' "Dismiss"). */
  clear?(): void;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');
const said = (text: string): Said => ({ problem: null, said: text });
const refused = (problem: string): Said => ({ problem });
/** Who asked, as it is kept with what they changed. */
const by = (who: Who) => `${who.agent}, in the chat "${who.chat}"`;
const section = (title: string, lines: string[]) => (lines.length ? ['', `${title}:`, ...lines] : []);

/**
 * Relay's own actions as agents are given them (see relayActions.ts): each one is what a button on a screen
 * does, called here with who asked. What an agent reads is the same picture the screens show, said in words.
 */
export function agentTools(
  runtime: Runtime,
  plan: ReturnType<typeof createPlan>,
  /** The project's main folder. */
  rootOf: () => string | undefined,
  knowledge: AgentKnowledge | undefined,
  health: AgentHealth | undefined,
  /** Opens a file in Relay's viewer for a chat; says why not when the file is nowhere. */
  showFile: (file: string, sessionId: string) => Promise<string | null>,
  /** The settings the agent in charge may change; without them `project_setting_set` says it cannot here. */
  settings?: LeadSettings,
): RelayActions {
  /**
   * What the agent in charge changed, said as ONE line in its chat (`changeSaid`, the one wording), kept with its reply
   * under way, or as a note of the chat when none is (what came of a card the owner answered). Returns the line.
   */
  const tell = (sessionId: string, change: RelayChange): string => {
    const text = changeSaid(change);
    runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: CHANGED_NOTICE, text } });
    return text;
  };
  const projectName = () => nodePath.basename(rootOf() ?? '') || 'the project';
  // The owner's answer to a card Lead put up: only "Restore it" restores, only "Release it" releases, through the same
  // paths as the Run page and the release card. What came of it is said in the chat, and told to Lead as a message
  runtime.sessions.onRuntimeAnswer((sessionId, question, answer) => {
    const go = question.payload.ownerGo as OwnerGo | undefined;
    // (a card of the rest of Lead's tools is answered in leadActions.ts)
    if (!go || !('optionId' in answer) || (go.act !== 'restore' && go.act !== 'release')) {
      return;
    }
    void (async () => {
      const root = rootOf();
      if (go.act === 'restore') {
        if (answer.optionId !== 'restore' || !root) {
          tell(sessionId, { kind: 'restore_kept', project: go.project });
          runtime.orchestrator.tellChat(sessionId, `The user chose "Keep the data as it is": nothing was restored.`);
          return;
        }
        const done = await runtime.request('product.restore', { project: root, id: go.backup });
        const problem = done.ok ? done.value.problem : 'it could not be restored';
        tell(sessionId, { kind: 'restored', project: go.project, at: go.at, problem });
        runtime.orchestrator.tellChat(sessionId, problem ? `The user said "Restore it", and restoring the data to the backup of ${go.at} did not finish: ${problem}` : `The user said "Restore it": the data is restored to the backup of ${go.at}. Relay backed up the data as it was just before, so this can be undone from the Run page.`);
        return;
      }
      if (answer.optionId !== 'release') {
        await plan.releaseNotYet(go.milestone);
        tell(sessionId, { kind: 'release_not_yet', what: go.what });
        runtime.orchestrator.tellChat(sessionId, `The user said "Not yet": ${go.what} is not released. It stays ready to release on its milestone's page.`);
        return;
      }
      const problem = await plan.release(go.milestone);
      const release = plan.get().milestones.find((milestone) => milestone.id === go.milestone)?.release;
      const failed = problem ?? (release?.state === 'failed' ? (release.found ?? 'the release recipe failed') : null);
      tell(sessionId, { kind: 'released', what: go.what, problem: failed });
      runtime.orchestrator.tellChat(sessionId, failed ? `The user said "Release it", and releasing ${go.what} did not go through: ${failed}` : `The user said "Release it": ${go.what} is released. ${release?.runs ?? ''}`.trim());
    })().catch(() => undefined);
  });
  // The roadmap as agents read it whole (`roadmap_status`, a fresh start's project state): the plan service's own
  // text, from the plan the screens are drawn from. One place decides where a slice stands, for a screen and a tool alike
  runtime.roadmapText = (project) => ((root) => (root && nodePath.resolve(root) === nodePath.resolve(project) ? plan.statusText() : undefined))(rootOf());
  const norm = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '');
  const find = (slice: string): { milestone: PlanMilestone; slice: PlanSlice } | undefined => {
    const want = norm(slice);
    for (const milestone of plan.get().milestones) {
      const found = milestone.slices.find((candidate) => candidate.specPath === want) ?? milestone.slices.find((candidate) => candidate.specFile === want);
      if (found) {
        return { milestone, slice: found };
      }
    }
    return undefined;
  };
  const noSlice = (slice: string) => refused(`${slice} is not a slice of this project's roadmap. Read roadmap_status for the slices there are.`);
  const folderOfRun = (runId: string | null | undefined) => {
    const run = runId ? runtime.orchestration.getRun(runId) : undefined;
    const copy = run?.worktreeId ? runtime.worktrees?.get(run.worktreeId) : undefined;
    return copy?.state === 'ready' ? copy : undefined;
  };

  const sliceText = async (root: string, milestone: PlanMilestone, slice: PlanSlice): Promise<string> => {
    const record = slice.record;
    const copy = folderOfRun(record?.runId);
    const history = await plan.history(slice.specPath);
    const spec = plan.spec(slice.specPath);
    return [
      `Slice: ${slice.title} (${slice.specPath}), in ${milestone.id}: ${milestone.title}`,
      `Stands: ${sliceStands(slice)}`,
      ...(slice.blockedOn.length ? [`Waits for: ${slice.blockedOn.join(', ')}`] : []),
      ...(record?.state === 'failed'
        ? [
            `Why it failed: ${record.reason ?? 'no reason was recorded'}`,
            ...(record.failure ? [`Trying again: ${record.failure.again}`, ...(record.failure.owner ? [`Only the user can settle it: ${{ switch: 'they switch back to the branch it needs', commit: 'they commit their own uncommitted changes first', allow: 'they allow the test command to run', rebuild: 'they have it built again', settle: 'two rounds of checking were not enough; they let Lead re-plan it, or stop it', closed: 'its pull request was closed without being merged; they have it built again, or drop the slice', replan: 'its check was still not satisfied after its rounds and a re-plan; they have it built again from a new plan, or stop it', declined: 'its builder did not build it, on purpose; they put it back to Planned, or have it built again' }[record.failure.owner]}.`] : [])] : []),
          ]
        : []),
      copy ? (record?.core ? `Its work: in ${copy.path}, on the branch ${copy.branch}. Read it there: its builder changes it, and Relay merges it.` : `Its work: in ${copy.path}, on the branch ${copy.branch}. Work there, never in the project's own folder.`) : record ? 'Its work: not in a folder of its own (it was merged, or the folder was removed).' : 'Its work: it has never been built.',
      ...section('What was already tried', (record?.failure?.tried ?? []).map((tried) => `- ${tried.agent}: ${tried.said}`)),
      ...(record?.failure?.output ? ['', 'The end of the output of what failed:', '```', record.failure.output, '```'] : []),
      // (a slice of the pipeline's is proven as a whole, from its event list: its checks are what it asks, never ruled one by one)
      ...(record?.core
        ? [...(record.core.proof ? ['', `Proof: ${record.core.proof}`] : []), ...section('Checks', (slice.checks ?? []).map((check) => `- ${check.text} (${check.id})`))]
        : section('Checks', (slice.checks ?? []).map((check) => `- [${check.status === 'met' ? 'met' : check.status === 'not-met' ? 'not met' : 'not ruled yet'}] ${check.text} (${check.id})${check.why ? `: ${check.why}` : ''}`))),
      ...section('Tasks', (slice.tasks ?? []).map((task, index) => `${index + 1}. [${task.done ? 'x' : ' '}] ${task.text}`)),
      ...section('Evidence, newest last', (slice.evidence ?? []).slice(-8).map((entry) => `- ${day(entry.at)} ${entry.result}${entry.current ? '' : ' (on older code)'}, ${entry.kind === 'tests' ? 'tests' : entry.by || entry.kind}: ${entry.text}`)),
      ...section('What happened to it, newest last', history.slice(-15).map((event) => `- ${day(event.at)} ${event.kind === 'state' ? (event.state ?? '') : event.kind}${event.text ? `: ${event.text}` : ''}`)),
      '',
      spec === null ? 'Its plan has not been written yet.' : `Its plan (${root ? slice.specPath : ''}):\n\n${spec.trim()}`,
    ].join('\n');
  };

  const milestoneText = (root: string, milestone: PlanMilestone): string => {
    const record = milestone.record;
    const kept = runtime.milestones.get(root, milestone.id);
    const copy = kept?.worktreeId ? runtime.worktrees?.get(kept.worktreeId) : undefined;
    return [
      `Milestone: ${milestone.id}: ${milestone.title}`,
      `Stands: ${milestone.status} (${milestone.done} of ${milestone.total} slices done)`,
      ...(milestone.summary.length ? [`For: ${milestone.summary.join(' ')}`] : []),
      ...(record?.state === 'failed'
        ? [`Why it could not be merged: ${record.reason ?? 'no reason was recorded'}`, ...(record.failure ? [`Trying again: ${record.failure.again}`] : [])]
        : []),
      copy?.state === 'ready' ? `Its work: in ${copy.path}, on the branch ${copy.branch} (its slices are merged there, then it is merged into ${record?.baseBranch ?? 'the user\'s branch'}).` : 'Its work: it has no folder of its own now.',
      ...section('What was already tried', (record?.failure?.tried ?? []).map((tried) => `- ${tried.agent}: ${tried.said}`)),
      ...(record?.failure?.output ? ['', 'The end of the output of what failed:', '```', record.failure.output, '```'] : []),
      ...section('Its slices, in order', milestone.slices.map((slice) => `- ${slice.specPath}: ${slice.title}. ${sliceStands(slice)}`)),
      ...(milestone.slices.length ? [] : ['', 'It has no slices yet. Add them with slice_save.']),
    ].join('\n');
  };

  // (the rest of what the owner does in Relay: the Agents and Knowledge pages, the rules, the AI tools, other chats…;
  // and the ONE way an agent's action is put to the owner, a card in its chat that waits for their click)
  const { card, ...lead } = leadActions(runtime, plan, rootOf, settings, tell, () => settings?.runners?.());
  /**
   * An agent's run of the product, when the recipe's commands are not allowed yet: a card that allows them, as shown,
   * and then does `then`. Never the app's dialog. Undefined when they are allowed (it runs at once).
   */
  const runCard = (who: Who, recipe: { start: string; stop: string }, then: 'start' | 'stop' | 'restart' | undefined, target = MAIN_TARGET, next = then ? undefined : 'Save the run recipe again with prove now: its commands may run.'): Said | undefined => {
    if (plan.commandsAllowed(recipe)) {
      return undefined;
    }
    const project = projectName();
    const doing = then === 'start' ? 'start it' : then === 'stop' ? 'stop it' : then === 'restart' ? 'restart it' : '';
    return card(
      who,
      {
        steps: [{ do: 'run', start: recipe.start, stop: recipe.stop, ...(then ? { then, target } : {}) }],
        what: `let Relay run ${project} with the commands \`${recipe.start}\` and \`${recipe.stop}\`${doing ? `, and ${doing}` : ''}`,
        did: `Relay may run ${project} with those commands${then === 'start' ? ', and it is started' : then === 'stop' ? ', and it is stopped' : then === 'restart' ? ', and it is started again' : ''}`,
        yes: doing ? `Allow and ${doing}` : 'Allow them',
        no: 'Not now',
        ...(next ? { next } : {}),
      },
      `Run ${project} with these commands? To start it: ${recipe.start}. To stop it: ${recipe.stop}. Relay runs them for you from now on.`,
    );
  };

  return {
    ...lead,
    async item(_who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (input.slice) {
        const found = find(input.slice);
        return found ? said(await sliceText(root, found.milestone, found.slice)) : noSlice(input.slice);
      }
      const milestones = plan.get().milestones;
      const milestone = milestones.find((candidate) => candidate.id === input.milestone);
      return milestone ? said(milestoneText(root, milestone)) : refused(input.milestone ? `there is no milestone "${input.milestone}". Milestones: ${milestones.map((candidate) => candidate.id).join(', ') || 'none'}` : 'say which slice or which milestone');
    },
    async saveMilestone(who, input) {
      const saved = await plan.saveMilestone(input, by(who));
      return saved.problem ? refused(saved.problem) : said(`${saved.added ? 'Added' : 'Saved'} the milestone ${saved.id}. It shows on the user's Roadmap now.${saved.added ? ' It has no slices yet: add them with slice_save.' : ''}`);
    },
    // (a delete is the owner's click on a card in this chat: it waits there, and in Needs you, with no window too)
    async removeMilestone(who, input) {
      const milestone = plan.get().milestones.find((candidate) => candidate.id === input.id);
      const problem = milestone ? plan.deleteMilestoneProblem(milestone.id) : `there is no milestone "${input.id}". Milestones: ${plan.get().milestones.map((candidate) => candidate.id).join(', ') || 'none'}`;
      if (problem || !milestone) {
        return refused(problem ?? 'that milestone is no longer in the roadmap');
      }
      const plans = `${milestone.slices.length} slice plan${milestone.slices.length === 1 ? '' : 's'}`;
      return card(who, { steps: [{ do: 'milestone_remove', id: milestone.id }], what: `delete the milestone "${milestone.title}"`, did: `The milestone "${milestone.title}" is deleted`, yes: 'Delete it', no: 'Keep it' }, `Delete the milestone "${milestone.title}"? Its entry in the roadmap and its ${plans} are removed. Work already merged stays in your project.`);
    },
    async saveSlice(who, input) {
      const saved = await plan.saveSlice(input, by(who));
      if (saved.problem) {
        return refused(saved.problem);
      }
      const root = rootOf();
      if (root && !saved.added && saved.specPath) {
        runtime.sliceRecords.asked(root, saved.specPath, `${by(who)}, changed its ${input.plan ? 'plan' : 'line in its milestone'}`);
      }
      // (asked for in a chat with the owner: building it is the next step, as asking was the go-ahead)
      const chat = runtime.journal.getSession(who.sessionId);
      const askedInChat = !!chat && chat.dispatchId === null && chat.runner?.byOwner === true;
      const next = askedInChat ? 'The user asked for it in this chat, so start it now with slice_build.' : 'It can be built when its turn comes (slice_build).';
      return said(`${saved.added ? 'Added' : 'Saved'} the slice ${saved.specPath}. It shows on the user's Roadmap now. ${next}`);
    },
    async removeSlice(who, input) {
      const found = find(input.slice);
      if (!found) {
        return noSlice(input.slice);
      }
      const problem = plan.deleteSliceProblem(found.slice.specPath);
      if (problem) {
        return refused(problem);
      }
      const merged = found.slice.record?.state === 'done' ? ' The work it merged stays in your project.' : '';
      return card(who, { steps: [{ do: 'slice_remove', specPath: found.slice.specPath }], what: `delete the slice "${found.slice.title}"`, did: `The slice "${found.slice.title}" is deleted`, yes: 'Delete it', no: 'Keep it' }, `Delete the slice "${found.slice.title}"? Its plan and its line in ${found.milestone.title} are removed.${merged}`);
    },
    async build(who, input) {
      const root = rootOf();
      if (!input.slice) {
        const milestone = plan.get().milestones.find((candidate) => candidate.id === input.milestone);
        if (!milestone) {
          return refused(input.milestone ? `there is no milestone "${input.milestone}". Milestones: ${plan.get().milestones.map((candidate) => candidate.id).join(', ') || 'none'}` : 'say which slice, or which milestone to build every ready slice of');
        }
        const started = await plan.buildReady(milestone.id);
        return started.problem ? refused(started.problem) : said(started.said ?? `Nothing of ${milestone.title} is ready to build.`);
      }
      const found = find(input.slice);
      if (!root || !found) {
        return noSlice(input.slice);
      }
      if (input.when_ready) {
        const queued = await plan.buildWhenReady(found.slice.specPath);
        if (queued.problem) {
          return refused(queued.problem);
        }
        runtime.sliceRecords.asked(root, found.slice.specPath, `${by(who)}, asked for it to be built once it can be`);
        return said(queued.queued ? `${found.slice.title} is queued: it starts by itself once what it needs is done.` : `Building ${found.slice.title} has started, in a chat of its own.`);
      }
      // (built from its plan as written: nothing is agreed first)
      const chat = runtime.journal.getSession(who.sessionId);
      const askedInChat = !!chat && chat.dispatchId === null && chat.runner?.byOwner === true;
      const started = await plan.build(found.slice.specPath);
      if (started.problem) {
        return refused(started.problem);
      }
      runtime.sliceRecords.asked(root, found.slice.specPath, `${by(who)}, asked for it to be built${askedInChat ? ', as the user asked in that chat' : ''}`);
      return said(`Building ${found.slice.title} has started, in a chat of its own. Relay builds, tests, reviews and merges it; you do not need to wait for it or watch it.`);
    },
    async tryAgain(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (input.milestone && !input.slice) {
        const problem = await plan.retryMilestone(input.milestone);
        return problem ? refused(problem) : said(`Merging the milestone ${input.milestone} is being tried again. Read roadmap_item in a moment to see how it went.`);
      }
      const found = input.slice ? find(input.slice) : undefined;
      if (!found) {
        return input.slice ? noSlice(input.slice) : refused('say which slice or which milestone');
      }
      // (in its history only once it is tried, and before the new build's own history begins: one that is refused
      // asked for nothing, and a slice whose last job is still under way is not built again)
      const failed = found.slice.record?.state === 'failed';
      const problem = await plan.retry(found.slice.specPath, failed ? () => runtime.sliceRecords.asked(root, found.slice.specPath, `${by(who)}, asked for it to be tried again`) : undefined);
      return problem ? refused(problem) : said(`${found.slice.title} is being tried again. Read roadmap_item in a moment to see how it went.`);
    },
    async mark(who, input) {
      const found = find(input.slice);
      if (!found) {
        return noSlice(input.slice);
      }
      const marked = await plan.mark(found.slice.specPath, input.as, input.reason, by(who));
      return marked.problem ? refused(marked.problem) : marked.did === 'put_back' ? said(`${found.slice.title} is back to Planned: its build was stopped and its copy removed. It waits to be built from its plan; use slice_build when it should be.`) : said(`${found.slice.title} is marked ${input.as === 'done' ? 'done' : 'not done'}, with your reason in its history.${input.as === 'not_done' ? ' Use try_again to have it built again.' : ''}`);
    },
    async services(_who, input) {
      const services = await plan.runServices();
      if (!services.length) {
        return refused('the product has no services Relay can see: Relay does not know how to run it yet, or it has never been started');
      }
      if (input.do === 'list') {
        return said(services.map((service) => `- ${service.name}: ${service.state}${service.port ? `, port ${service.port}` : ''}${service.exitCode !== null ? `, exit code ${service.exitCode}` : ''}`).join('\n'));
      }
      const service = services.find((candidate) => candidate.name === input.name);
      if (!service) {
        return refused(`there is no service "${input.name ?? ''}". The services: ${services.map((candidate) => candidate.name).join(', ')}`);
      }
      if (input.do === 'log') {
        const log = await plan.runServiceLog(service.name);
        return said(log.trim() ? `${service.name}'s log, newest last:\n${log.slice(-8000)}` : `${service.name} has printed nothing.`);
      }
      const problem = await plan.runRestartService(service.name);
      return problem ? refused(problem) : said(`${service.name} is restarted. Tell the user.`);
    },
    async backups(_who, input) {
      const view = await plan.runGet();
      if (input.do === 'now') {
        const problem = await plan.runBackup();
        return problem ? refused(problem) : said("The user's data is backed up. They can restore it from Product › Your data.");
      }
      const backups = view.backups ?? [];
      const where = view.recipe?.content?.length ? view.recipe.content.join(', ') : view.recipe?.backup ? 'its database, with its own backup command' : '';
      return said(
        [
          where ? `What is backed up: ${where}. A backup is taken before any work goes into the project.` : 'Relay does not know where the product keeps its data yet, so nothing is backed up. Lead can set it with run_recipe_save ("content", or "backup" and "restore").',
          backups.length ? `The last ${backups.length}, newest first, each by its id (only the user's own click restores one):` : 'No backups yet.',
          ...backups.map((backup) => `- ${backup.id} (${new Date(backup.at).toISOString().slice(0, 16).replace('T', ' ')}): ${backup.why}`),
        ].join('\n'),
      );
    },
    async product(who, input) {
      const view = await plan.runGet();
      const titleOf = (key: string) => view.targets.find((target) => target.key === key)?.title ?? key;
      const running = view.run && view.run.state !== 'stopped' && view.run.state !== 'failed' ? view.run : null;
      if (input.do === 'status') {
        return said(
          [
            view.recipe ? `Started with: ${view.recipe.start}` : `Relay does not know how to run this project yet${view.problem ? `: ${view.problem}` : '.'}`,
            view.run ? `Now: ${titleOf(view.run.target)} is ${view.run.state}${view.run.outside ? ' (started outside Relay)' : ''}${view.run.url ? ` at ${view.run.url}` : ''}${view.run.reason ? ` (${view.run.reason})` : ''}.` : 'Now: nothing is running.',
            ...section('What can be started (give the part before the colon as target)', view.targets.map((target) => `- ${target.key}: ${target.title}`)),
          ].join('\n'),
        );
      }
      if (input.do === 'log') {
        const log = await plan.runLogText();
        return said(log.trim() ? log.slice(-6000) : 'There is no log: nothing has been run.');
      }
      if (input.do === 'refresh') {
        const done = await plan.runRefresh(input.paths);
        return done.ok ? said(`${done.text}. Tell the user in a line.`) : refused(done.text);
      }
      // (the recipe's commands not allowed yet: the owner allows them on a card here, and their click runs it)
      if (input.do === 'restart') {
        const asking = view.recipe ? runCard(who, view.recipe, 'restart') : undefined;
        if (asking) {
          return asking;
        }
        const problem = await plan.runRestart(true);
        return problem ? refused(problem) : said('The product is stopped and started again. Tell the user; ask for status to see when it is up.');
      }
      if (input.do === 'stop') {
        if (!running) {
          return refused('nothing is running');
        }
        const asking = running.outside && view.recipe ? runCard(who, view.recipe, 'stop') : undefined;
        if (asking) {
          return asking;
        }
        const problem = await plan.runStop(true);
        return problem ? refused(problem) : said(`${titleOf(running.target)} is stopped.`);
      }
      if (!view.recipe) {
        return refused(view.problem ?? 'Relay does not know how to run this project yet. It is set in Relay\'s records (run.json): Lead sets it with run_recipe_save, or the user on the Run page.');
      }
      const target = input.target ?? MAIN_TARGET;
      if (!view.targets.some((candidate) => candidate.key === target)) {
        return refused(`"${target}" cannot be run. What can: ${view.targets.map((candidate) => candidate.key).join(', ') || 'nothing yet'}`);
      }
      const asking = runCard(who, view.recipe, 'start', target);
      if (asking) {
        return asking;
      }
      const problem = await plan.runStart(target, true);
      if (problem) {
        return refused(problem);
      }
      const now = (await plan.runGet()).run;
      return now && now.target === target && now.state !== 'stopped' && now.state !== 'failed'
        ? said(`${titleOf(target)} is ${now.state === 'running' ? 'running' : 'starting'}${now.url ? ` at ${now.url}` : ''}. Tell the user; ask for status to see when it is up.`)
        : refused(now?.state === 'failed' ? `it could not be started: ${now.reason ?? 'no reason was given'}` : 'it was not started');
    },
    async check(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      const found = input.slice ? find(input.slice) : undefined;
      if (input.slice && !found) {
        return noSlice(input.slice);
      }
      const milestones = plan.get().milestones;
      if (!found && input.milestone && !milestones.some((candidate) => candidate.id === input.milestone)) {
        return refused(`there is no milestone "${input.milestone}". Milestones: ${milestones.map((candidate) => candidate.id).join(', ') || 'none'}`);
      }
      const problem = runtime.checkFor(who.sessionId, root, found ? { slice: found.slice.specPath } : { milestone: input.milestone });
      return problem ? refused(problem) : said(`The tests are running on ${found ? 'its work' : input.milestone ? 'the milestone\'s combined work' : 'the project as it is'}. End your turn; the result arrives as a message.`);
    },
    async git(_who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (input.slice) {
        const found = find(input.slice);
        if (!found) {
          return noSlice(input.slice);
        }
        const runId = found.slice.copyRunId ?? found.slice.record?.runId;
        const job = runId ? await runtime.request('git.job', { runId }) : undefined;
        if (!job?.ok || !job.value) {
          const record = found.slice.record;
          return said(record?.mergeCommit ? `${found.slice.title} has no folder of its own now: it was merged into ${record.mergedInto ?? 'the user\'s branch'} as ${record.mergeCommit}.` : `${found.slice.title} has no work of its own in git: it has not been built, or its folder was removed.`);
        }
        const value = job.value;
        return said(
          [
            `${found.slice.title}: the branch ${value.branch}, in ${value.path}`,
            `Started from ${value.startedFrom.sha.slice(0, 7)} (${value.startedFrom.subject}). ${value.yourBranch ?? 'The branch it goes into'} has gained ${value.behind} commit${value.behind === 1 ? '' : 's'} since.`,
            `${value.uncommitted} file${value.uncommitted === 1 ? '' : 's'} changed and not committed there.`,
            value.tested ? `Last tested ${day(value.tested.at)} with \`${value.tested.command}\`: ${value.tested.passed ? 'passed' : 'failed'}.` : 'Not tested by Relay yet.',
            ...section('Its commits', value.commits.map((commit) => `- ${commit.sha.slice(0, 7)} ${commit.subject}`)),
            ...section('The files it changed', value.files.map((file) => `- ${file.path} (+${file.added ?? '?'} -${file.removed ?? '?'})`)),
            ...section('Against what the user has changed and not committed', value.preview.filter((file) => file.state !== 'same').map((file) => `- ${file.path}: ${file.state === 'overlaps' ? 'both changed the same lines' : 'both changed it, in different places'}`)),
          ].join('\n'),
        );
      }
      const view = await runtime.request('git.view', { cwd: root });
      if (!view.ok || !view.value.repoRoot) {
        return said('This project is not in git.');
      }
      const copies = (runtime.worktrees?.list() ?? []).filter((copy) => copy.repoRoot === view.value.repoRoot && copy.state === 'ready');
      return said(
        [
          `The user's folder: ${view.value.repoRoot}, on the branch ${view.value.branch ?? '(none)'}. ${view.value.changed ?? 0} file${view.value.changed === 1 ? '' : 's'} changed and not committed.`,
          ...section('Copies Relay made (each on its own branch)', copies.map((copy) => `- ${copy.kind === 'milestone' ? 'milestone' : 'job'}: ${copy.branch}, in ${copy.path}`)),
          ...section('Left behind, for the user to keep or drop', view.value.leftovers.map((left) => `- ${left.kind === 'stash' ? 'put aside' : 'a finished job\'s copy'}: ${left.title}. ${left.text}`)),
          ...section('What Relay did with git lately, newest first', view.value.actions.slice(0, 12).map((action) => `- ${day(action.at)} ${action.outcome === 'failed' ? 'FAILED: ' : ''}${action.text}`)),
        ].join('\n'),
      );
    },
    async knowledge(_who, input) {
      if (!knowledge) {
        return refused('knowledge is not in the Relay app yet; it comes with its next step');
      }
      const topics = knowledge.get().topics;
      if (input.check) {
        if (!knowledge.check) {
          return refused('the topics cannot be checked from here');
        }
        void knowledge.check().catch(() => undefined);
        return said('Every topic\'s health is being checked again now (no model is used). Read knowledge_status in a moment.');
      }
      if (input.refresh) {
        const topic = topics.find((candidate) => candidate.name === input.refresh || candidate.title === input.refresh);
        if (!topic) {
          return refused(`there is no topic "${input.refresh}". Topics: ${topics.map((candidate) => candidate.name).join(', ') || 'none'}`);
        }
        const started = await knowledge.refresh(topic.name, input.deep ? 'deep' : 'quick');
        return started.problem ? refused(started.problem) : said(`${topic.title} is being ${input.deep ? 'researched properly' : 'brought up to date'}. It shows on the Knowledge screen; you do not need to wait for it.`);
      }
      return said(
        topics.length
          ? topics
              .map((topic) => {
                const standing = topic.upkeep.state === 'running' ? 'being brought up to date now' : topic.upkeep.state === 'waiting' ? 'waiting to be brought up to date' : topic.toCheck.length ? 'out of date' : 'up to date';
                return [`- ${topic.name} (${topic.title}): ${standing}${topic.verified ? `, last checked ${topic.verified}` : ''}`, ...topic.toCheck.map((issue) => `    - ${issue.text}${issue.file ? ` (${issue.file})` : ''}`)].join('\n');
              })
              .join('\n')
          : 'This project has no knowledge topics.',
      );
    },
    async show(who, input) {
      const problem = await showFile(input.path, who.sessionId);
      return problem ? refused(problem) : said('It is open in Relay in front of the user. Tell them in a line what they are looking at and what you want to know from them.');
    },
    async health(_who, input) {
      if (!health) {
        return refused('Relay’s health check is not in the Relay app yet; it comes with its next step');
      }
      if (input?.dismiss) {
        if (!health.clear) {
          return refused('what Relay noticed cannot be put away from here');
        }
        health.clear();
        return said('What Relay noticed about itself is put away until something is noticed again.');
      }
      const report = health.get();
      const line = (finding: (typeof report.now)[number]) => `- ${day(finding.at)} [${finding.severity}] ${finding.what} (${finding.count} time${finding.count === 1 ? '' : 's'})`;
      return said(report.now.length + report.earlier.length ? [...section('Wrong now', report.now.map(line)), ...section('Seen earlier in this window', report.earlier.slice(0, 20).map(line))].join('\n').trim() : 'Relay has noticed nothing wrong with itself.');
    },

    // ---- The agent in charge's own: Relay acts, then says it in one line ------------------------------------

    async saveRunRecipe(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      const { prove, ...given } = input;
      const changes = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
      const before = runtime.product.recipe(root).recipe;
      if (!Object.keys(changes).length) {
        return refused('say what changes: start, stop, url, content, backup, restore or refresh');
      }
      if (!before && (!changes.start || !changes.stop)) {
        return refused('Relay does not know how to run this project yet, so give both its start and its stop command');
      }
      const next = { ...(before ?? {}), ...changes } as RunRecipe;
      const fields = Object.keys(changes).map((key) => RUN_FIELDS[key] ?? key);
      if (!prove) {
        const saved = await runtime.product.saveRecipe(root, next);
        if (saved.problem) {
          return refused(`nothing was saved: ${saved.problem}`);
        }
        return said(`${tell(who.sessionId, { kind: 'run_recipe', fields })} The previous way is kept, to be put back. It is used the next time the product is started (product_run); tell the user.`);
      }
      // (commands the owner has not allowed yet: a card first, and nothing changed until their click; then it is proved)
      const running = (await plan.runGet()).run;
      const asking = before && running?.outside && running.state !== 'stopped' && running.state !== 'failed' ? runCard(who, before, 'stop', MAIN_TARGET, 'Save the run recipe again with prove now.') : runCard(who, next, undefined);
      if (asking) {
        return asking;
      }
      // Proved: stopped with the commands that started it, the new ones saved and started through the Run path. A
      // start that fails puts the previous way back (`putBackRecipe`), and that is started again
      const startedOrWhy = async (): Promise<string | null> => {
        const problem = await plan.runStart(MAIN_TARGET, true);
        const now = (await plan.runGet()).run;
        return problem ?? (now && now.target === MAIN_TARGET && (now.state === 'running' || now.state === 'starting') ? null : now?.state === 'failed' ? (now.reason ?? 'it did not start') : 'it did not start');
      };
      if (before) {
        const stopped = await plan.runStop(true);
        if (stopped) {
          return refused(`the product could not be stopped first, so nothing was changed: ${stopped}`);
        }
      }
      const saved = await runtime.product.saveRecipe(root, next);
      if (saved.problem) {
        const again = before ? await startedOrWhy() : null;
        return refused(`nothing was saved: ${saved.problem}${before ? (again ? ` It was stopped to prove it, and starting it again the previous way failed: ${again}` : ' It is running the previous way again.') : ''}`);
      }
      const failed = await startedOrWhy();
      if (!failed) {
        return said(`${tell(who.sessionId, { kind: 'run_recipe', fields, proved: 'started' })} Tell the user it is running with the new commands.`);
      }
      // (what the failed start left up is stopped with its own stop command, before the previous way is put back)
      await plan.runStop(true);
      if (!runtime.product.putBackRecipe(root)) {
        return refused(`it is saved, but the product did not start with it: ${failed}. There was no previous way to put back.`);
      }
      const again = await startedOrWhy();
      tell(who.sessionId, { kind: 'run_recipe', fields, proved: 'put_back' });
      return refused(`it did not start with the new commands: ${failed}. Relay put the previous way back${again ? `, and starting it that way failed too: ${again}` : ', and it is running that way again'}.`);
    },
    async saveBuildRecipe(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (!runtime.newCore.on(root)) {
        return refused('Relay\'s new core is not on for this project, so it has no recipe for building and testing it. It can be turned on with project_setting_set (new_core)');
      }
      const changes = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      if (!Object.keys(changes).length) {
        return refused('say what changes: install, test, link, copy, ports or data');
      }
      const base: Omit<Recipe, 'source'> = runtime.newCore.baselineOf(root)?.recipe ?? { install: [], test: null, link: [], copy: [], ports: [], data: [] };
      const test = input.test === undefined ? base.test : /^none$/i.test(input.test.trim()) ? null : input.test.trim();
      const next: Omit<Recipe, 'source'> = { install: input.install ?? base.install, test, link: input.link ?? base.link, copy: input.copy ?? base.copy, ports: input.ports ?? base.ports, data: input.data ?? base.data };
      const fields = Object.keys(changes).map((key) => BUILD_FIELDS[key] ?? key);
      const done = await runtime.newCore.saveRecipe(root, next);
      const kept = done.baseline?.recipe?.test;
      // (the owner's own `check-command:` in the rules names the test command, whatever was given)
      const theirs = input.test !== undefined && done.baseline?.recipe && kept !== next.test ? ` The project's rules name ${kept ? `\`${kept}\`` : 'no test command'} as its tests, and that is what Relay runs.` : '';
      if (done.problem) {
        if (done.baseline) {
          tell(who.sessionId, { kind: 'build_recipe', fields, passed: false });
        }
        const tail = done.baseline?.tail?.trim() ? `\n\nThe end of its output:\n\`\`\`\n${done.baseline.tail.trim().slice(-1500)}\n\`\`\`` : '';
        return refused(`${done.baseline ? 'it did not pass the check that the project can be built, so the previous recipe stays' : 'nothing was saved'}: ${done.problem}${theirs}${tail}`);
      }
      return said(`${tell(who.sessionId, { kind: 'build_recipe', fields, passed: true, tookMs: done.baseline?.tookMs ?? undefined })}${theirs}`);
    },
    async stopSlice(who, input) {
      const root = rootOf();
      const found = find(input.slice);
      if (!root || !found) {
        return noSlice(input.slice);
      }
      const { specPath, title } = found.slice;
      const state = runtime.sliceRecords.get(root, specPath)?.state;
      const building = state === 'building' || state === 'checking' || state === 'reviewing' || state === 'merging';
      if (!building && found.slice.queued) {
        plan.unqueue(specPath);
        return said(`${tell(who.sessionId, { kind: 'slice_stopped', title, queued: true })} It is built when someone asks for it again (slice_build).`);
      }
      const problem = await plan.stopSlice(specPath);
      if (problem) {
        return refused(problem);
      }
      runtime.sliceRecords.asked(root, specPath, `${by(who)}, asked for it to be stopped`);
      return said(`${tell(who.sessionId, { kind: 'slice_stopped', title, queued: false })} Building it again (slice_build or try_again) carries on from its work.`);
    },
    async revertSlice(who, input) {
      const root = rootOf();
      const found = find(input.slice);
      if (!root || !found) {
        return noSlice(input.slice);
      }
      const done = await plan.revertDone(found.slice.specPath, false);
      if (done.problem || !done.specPath) {
        return refused(done.problem ?? 'the revert could not be started');
      }
      runtime.sliceRecords.asked(root, done.specPath, `${by(who)}, asked for "${found.slice.title}" to be reverted`);
      return said(`${tell(who.sessionId, { kind: 'slice_revert', title: found.slice.title })} Its slice is ${done.specPath}; you do not need to watch it.`);
    },
    async setSetting(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (!settings) {
        return refused('this project\'s settings cannot be changed from a chat here');
      }
      const value = input.value;
      const setting = SETTING_ALIASES[input.setting] ?? input.setting;
      const said1 = (change: Extract<RelayChange, { kind: 'setting' }>) => said(tell(who.sessionId, change));
      const onOff = (): boolean | undefined => (ON.test(value.trim()) ? true : OFF.test(value.trim()) ? false : undefined);
      if (setting === 'new_core') {
        const on = onOff();
        if (on === undefined) {
          return refused(`${input.setting} is "on" or "off", not "${value}"`);
        }
        const label = 'Relay\'s new core';
        if (runtime.newCore.on(root) === on) {
          return said(`${label} is already ${on ? 'on' : 'off'} for this project. Nothing changed.`);
        }
        if (sliceInFlight(runtime, root)) {
          return refused(`a slice is between building and merged, so Relay's new core cannot be turned ${on ? 'on' : 'off'} now. Ask again once it is merged or stopped`);
        }
        await runtime.newCore.set(root, on);
        settings.coreSet?.(on);
        return said1({ kind: 'setting', label, value: on ? 'on' : 'off' });
      }
      // (the app's own: Settings › General)
      if (setting === 'theme') {
        const theme = value.trim().toLowerCase();
        if (!(THEMES as readonly string[]).includes(theme)) {
          return refused(`the theme is one of ${THEMES.join(', ')}, not "${value}"`);
        }
        await settings.write('theme', theme);
        return said1({ kind: 'setting', label: 'the theme', value: theme });
      }
      if (setting === 'startAtLogin' || setting === 'notify') {
        const on = onOff();
        if (on === undefined) {
          return refused(`${input.setting} is "on" or "off", not "${value}"`);
        }
        await settings.write(setting, on);
        return said1({ kind: 'setting', label: setting === 'notify' ? 'notifications' : 'starting Relay at log-in', value: on ? 'on' : 'off' });
      }
      // (every other setting, from the settings' own schema: its kind is its default's, its limits SETTING_LIMITS)
      if (Object.hasOwn(DEFAULTS, setting)) {
        const key = setting as SettingKey;
        const limit = SETTING_LIMITS[key];
        let next: boolean | number | string;
        if (typeof DEFAULTS[key] === 'boolean') {
          const on = onOff();
          if (on === undefined) {
            return refused(`${input.setting} is "on" or "off", not "${value}"`);
          }
          next = on;
        } else if (typeof DEFAULTS[key] === 'number') {
          const number = Number(value.trim());
          const range = limit && 'min' in limit ? limit : undefined;
          if (!value.trim() || !Number.isFinite(number) || (range && (number < range.min || number > range.max || (range.whole && !Number.isInteger(number))))) {
            return refused(`${input.setting} is ${range ? `a${range.whole ? ' whole' : ''} number from ${range.min} to ${range.max}` : 'a number'}, not "${value}"`);
          }
          next = number;
        } else {
          const text = value.trim();
          const words = limit && 'oneOf' in limit ? limit.oneOf : undefined;
          if (words && !words.includes(text)) {
            return refused(`${input.setting} is one of ${words.join(', ')}, not "${value}"`);
          }
          // (what knowledge upkeep runs on: an AI tool, and a model; "usual" for Relay's own choice)
          if (!words && /^(usual|default|none)$/i.test(text)) {
            next = '';
          } else {
            const problem = words ? null : fallbacksProblem([text], settings.runners?.());
            if (problem) {
              return refused(problem);
            }
            next = text;
          }
        }
        if (key === 'merge.pullRequests' && next === true) {
          const cannot = await runtime.request('pullRequests.cannot', { project: root });
          const problem = cannot.ok ? cannot.value.problem : 'Relay could not check whether pull requests can be opened';
          if (problem) {
            return refused(problem);
          }
        }
        await settings.write(key, next);
        return said1({ kind: 'setting', label: SETTING_LABELS[key], value: typeof next === 'boolean' ? (next ? 'on' : 'off') : next === '' ? 'Relay\'s usual choice' : String(next) });
      }
      // An agent's own settings for this project, over the shared agent's
      if (setting !== 'access' && setting !== 'model' && setting !== 'fallbacks') {
        return refused(`there is no setting "${input.setting}"`);
      }
      const agent = input.agent?.trim();
      if (!agent) {
        return refused(`say which agent's ${setting} to set (agent)`);
      }
      if (!settings.team) {
        return refused('agents cannot be changed from a chat here');
      }
      let text = value.trim();
      if (setting === 'access') {
        text = text.toLowerCase().replace(/\s+/g, '-');
        if (!['read-only', 'auto', 'asks'].includes(text)) {
          return refused(`access is one of read-only, auto or asks, not "${value}"`);
        }
      } else if (setting === 'model') {
        if (!/^[\w.:[\]-]{1,80}$/.test(text)) {
          return refused(`"${value}" is not a model's name`);
        }
      } else {
        const entries = text.split(',').map((entry) => entry.trim()).filter(Boolean);
        const problem = fallbacksProblem(entries, settings.runners?.());
        if (problem) {
          return refused(problem);
        }
        text = entries.join(', ');
      }
      const read = settings.team.read(agent, 'project_change');
      if (read.problem !== null) {
        return refused(read.problem);
      }
      const saved = settings.team.save({ name: agent, scope: 'project_change', values: { ...read.edit.own, [setting]: text }, instructions: read.edit.instructions });
      if (saved.problem) {
        return refused(saved.problem);
      }
      return said1({ kind: 'setting', label: setting, value: text, agent });
    },
    async askRestore(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      const view = await plan.runGet();
      const backup = (view.backups ?? []).find((one) => one.id === input.backup.trim());
      if (!view.recipe) {
        return refused('Relay does not know how this project runs, so it cannot restore its data');
      }
      if (!backup) {
        return refused(`there is no backup "${input.backup}". The backups: ${(view.backups ?? []).map((one) => one.id).join(', ') || 'none'}`);
      }
      const when = new Date(backup.at);
      const sameDay = when.toDateString() === new Date().toDateString();
      const clock = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
      const at = sameDay ? clock : `${when.getDate()} ${when.toLocaleString('en-GB', { month: 'short' })} ${clock}`;
      const project = projectName();
      const go: OwnerGo = { act: 'restore', backup: backup.id, at, project };
      const asked = runtime.sessions.askUser(who.sessionId, { title: `Restore ${project}'s data to the backup of ${at}? Everything since then is replaced.`, options: [{ id: 'restore', label: 'Restore it' }, { id: 'keep', label: 'Keep the data as it is' }], context: { ownerGo: go } });
      if (!asked.ok) {
        return refused(asked.detail ?? 'the question could not be put to the user');
      }
      tell(who.sessionId, { kind: 'restore_asked', project, at });
      return said(`${cardWaits('Restore it')} Relay backs up the data as it is first.`);
    },
    async askRelease(who, input) {
      const milestones = plan.get().milestones;
      const milestone = milestones.find((candidate) => candidate.id === input.milestone) ?? milestones.find((candidate) => candidate.tag === input.milestone);
      if (!milestone) {
        return refused(`there is no milestone "${input.milestone}". Milestones: ${milestones.map((candidate) => candidate.id).join(', ') || 'none'}`);
      }
      const release = milestone.release;
      if (!release || (release.state !== 'ready' && release.state !== 'failed')) {
        return refused(release?.state === 'released' ? `${milestone.title} is released already` : release?.state === 'releasing' ? `${milestone.title} is being released now` : `no release of ${milestone.title} is prepared: one is prepared when its last slice is merged`);
      }
      const what = `${release.version ?? milestone.title} of ${projectName()}`;
      const go: OwnerGo = { act: 'release', milestone: milestone.id, what };
      const asked = runtime.sessions.askUser(who.sessionId, { title: `Release ${what}?`, options: [{ id: 'release', label: 'Release it' }, { id: 'not_yet', label: 'Not yet' }], context: { ownerGo: go } });
      if (!asked.ok) {
        return refused(asked.detail ?? 'the question could not be put to the user');
      }
      tell(who.sessionId, { kind: 'release_asked', what });
      return said(cardWaits('Release it'));
    },
  };
}
