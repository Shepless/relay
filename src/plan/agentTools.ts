import type { Runtime } from '../runtime/Runtime';
import type { RelayActions, Said, Who } from '../runtime/orchestration/relayActions';
import type { PlanMilestone, PlanSlice } from '../shared/contracts/plan';
import { MAIN_TARGET } from '../shared/contracts/product';
import type { HealthReport } from '../shared/contracts/health';
import type { KnowledgeMap } from '../shared/contracts/knowledge';
import { sliceStands } from '../shared/planStatus';
import * as nodePath from 'node:path';
import type { createPlan } from './PlanService';

/** The knowledge topics, as the Knowledge screen has them (the extension's knowledge part; the app's in stage 1 step 4). */
export interface AgentKnowledge {
  get(): KnowledgeMap;
  refresh(name: string, depth: 'quick'): Promise<{ problem: string | null }>;
}
/** What Relay has noticed about itself (the extension's health part; the app's in stage 1 step 4). */
export interface AgentHealth {
  get(): HealthReport;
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
): RelayActions {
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

  return {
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
    async removeMilestone(who, input) {
      const before = plan.get().milestones.some((candidate) => candidate.id === input.id);
      const problem = await plan.deleteMilestone(input.id, by(who));
      if (problem) {
        return refused(problem);
      }
      return before && !plan.get().milestones.some((candidate) => candidate.id === input.id) ? said(`The milestone ${input.id} is deleted.`) : refused('the user did not confirm, so nothing was deleted. Do not ask again unless they tell you to.');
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
      const problem = await plan.deleteSlice(found.slice.specPath, by(who));
      if (problem) {
        return refused(problem);
      }
      return find(found.slice.specPath) ? refused('the user did not confirm, so nothing was deleted. Do not ask again unless they tell you to.') : said(`The slice ${found.slice.specPath} is deleted.`);
    },
    async build(who, input) {
      const root = rootOf();
      const found = find(input.slice);
      if (!root || !found) {
        return noSlice(input.slice);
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
          where ? `What is backed up: ${where}. A backup is taken before any work goes into the project.` : 'Relay does not know where the product keeps its data yet, so nothing is backed up. Lead can add it to .relay/run.json ("content", or "backup" and "restore").',
          backups.length ? `The last ${backups.length}, newest first (only the user can restore one, from Product › Your data):` : 'No backups yet.',
          ...backups.map((backup) => `- ${new Date(backup.at).toISOString().slice(0, 16).replace('T', ' ')}: ${backup.why}`),
        ].join('\n'),
      );
    },
    async product(_who, input) {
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
      if (input.do === 'stop') {
        if (!running) {
          return refused('nothing is running');
        }
        const problem = await plan.runStop();
        return problem ? refused(problem) : said(`${titleOf(running.target)} is stopped.`);
      }
      if (!view.recipe) {
        return refused(view.problem ?? 'Relay does not know how to run this project yet. The user sets that up from the Run button.');
      }
      const target = input.target ?? MAIN_TARGET;
      if (!view.targets.some((candidate) => candidate.key === target)) {
        return refused(`"${target}" cannot be run. What can: ${view.targets.map((candidate) => candidate.key).join(', ') || 'nothing yet'}`);
      }
      const problem = await plan.runStart(target);
      if (problem) {
        return refused(problem);
      }
      const now = (await plan.runGet()).run;
      return now && now.target === target && now.state !== 'stopped' && now.state !== 'failed'
        ? said(`${titleOf(target)} is ${now.state === 'running' ? 'running' : 'starting'}${now.url ? ` at ${now.url}` : ''}. Tell the user; ask for status to see when it is up.`)
        : refused(now?.state === 'failed' ? `it could not be started: ${now.reason ?? 'no reason was given'}` : 'the user did not allow the commands that run it, so it was not started');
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
      if (input.refresh) {
        const topic = topics.find((candidate) => candidate.name === input.refresh || candidate.title === input.refresh);
        if (!topic) {
          return refused(`there is no topic "${input.refresh}". Topics: ${topics.map((candidate) => candidate.name).join(', ') || 'none'}`);
        }
        const started = await knowledge.refresh(topic.name, 'quick');
        return started.problem ? refused(started.problem) : said(`${topic.title} is being brought up to date. It shows on the Knowledge screen; you do not need to wait for it.`);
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
    async health() {
      if (!health) {
        return refused('Relay’s health check is not in the Relay app yet; it comes with its next step');
      }
      const report = health.get();
      const line = (finding: (typeof report.now)[number]) => `- ${day(finding.at)} [${finding.severity}] ${finding.what} (${finding.count} time${finding.count === 1 ? '' : 's'})`;
      return said(report.now.length + report.earlier.length ? [...section('Wrong now', report.now.map(line)), ...section('Seen earlier in this window', report.earlier.slice(0, 20).map(line))].join('\n').trim() : 'Relay has noticed nothing wrong with itself.');
    },
  };
}
