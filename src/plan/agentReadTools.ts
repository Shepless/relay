import type { RelayActions } from '../runtime/orchestration/relayActions';
import type { HealthReport } from '../shared/contracts/health';
import type { KnowledgeMap } from '../shared/contracts/knowledge';
import { day, find, noSlice, refused, said, section, type AgentTextParts } from './agentToolsText';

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

/** What the read tools reach of `agentTools`' closure. */
export interface ReadParts extends AgentTextParts {
  rootOf: () => string | undefined;
  knowledge: AgentKnowledge | undefined;
  health: AgentHealth | undefined;
  /** Opens a file in Relay's viewer for a chat; says why not when the file is nowhere. */
  showFile: (file: string, sessionId: string) => Promise<string | null>;
}

/** The tests, git, knowledge, a file shown and Relay's health, as agents read them (moved out of `agentTools`). */
export function agentReadTools(parts: ReadParts): Pick<RelayActions, 'check' | 'git' | 'knowledge' | 'show' | 'health'> {
  const { runtime, plan, rootOf, knowledge, health, showFile } = parts;
  return {
  async check(who, input) {
    const root = rootOf();
    if (!root) {
      return refused('no project folder is open');
    }
    const found = input.slice ? find(parts, input.slice) : undefined;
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
      const found = find(parts, input.slice);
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
    return problem ? refused(problem) : said('It is shown as a link in your reply (and as a notice if they are elsewhere); it does not open by itself. Say "I\'ve shown you …" and what you want to know from them.');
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
  };
}
