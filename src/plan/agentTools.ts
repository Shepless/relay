import type { Runtime } from '../runtime/Runtime';
import type { RelayActions, Who } from '../runtime/orchestration/relayActions';
import { releaseWaits } from '../shared/needs';
import { CHANGED_NOTICE, changeSaid, type RelayChange } from '../shared/relayChanged';
import * as nodePath from 'node:path';
import type { createPlan } from './PlanService';
import { cardWaits, leadActions } from './leadActions';
import { efficiencySaid } from '../runtime/efficiency/said';
import { noMilestone, traceActions } from './traceActions';
import { setSetting, type LeadSettings } from './agentSettingTools';
import { find, milestoneText, noSlice, refused, said, sliceText, type AgentTextParts } from './agentToolsText';
import { agentProductTools } from './agentProductTools';
import { agentReadTools, type AgentHealth, type AgentKnowledge } from './agentReadTools';

// (moved out, kept here under their old path)
export { BUILD_FIELDS, OFF, ON, RUN_FIELDS, SETTING_ALIASES, setSetting, type LeadSettings, type SettingParts } from './agentSettingTools';
export { day, find, folderOfRun, milestoneText, noSlice, norm, refused, runCard, said, section, sliceText, type AgentTextParts } from './agentToolsText';
export { type AgentHealth, type AgentKnowledge } from './agentReadTools';

/** The owner's go a card Lead put up waits for (`backup_restore`, `release_go`), kept on the card. */
type OwnerGo = { act: 'restore'; backup: string; at: string; project: string } | { act: 'release'; milestone: string; what: string };

/** Who asked, as it is kept with what they changed. */
const by = (who: Who) => `${who.agent}, in the chat "${who.chat}"`;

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
        runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: 'card_running', text: `Restoring ${go.project}'s data…` } });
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
      runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: 'card_running', text: `Releasing ${go.what}…` } });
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
  // (the rest of what the owner does in Relay: the Agents and Knowledge pages, the rules, the AI tools, other chats…;
  // and the ONE way an agent's action is put to the owner, a card in its chat that waits for their click)
  const { card, ...lead } = leadActions(runtime, plan, rootOf, settings, tell, () => settings?.runners?.());
  const parts: AgentTextParts = { runtime, plan, card, projectName };
  const { saveRunRecipe, saveBuildRecipe, ...productRun } = agentProductTools({ ...parts, rootOf, tell });
  const readTools = agentReadTools({ ...parts, rootOf, knowledge, health, showFile });

  return {
    ...lead, ...traceActions(runtime, plan, rootOf),
    async item(_who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (input.slice) {
        const found = find(parts, input.slice);
        return found ? said(await sliceText(parts, root, found.milestone, found.slice)) : noSlice(input.slice);
      }
      const milestone = plan.get().milestones.find((candidate) => candidate.id === input.milestone);
      return milestone ? said(milestoneText(parts, root, milestone)) : input.milestone ? noMilestone(plan, input.milestone) : refused('say which slice or which milestone');
    },
    async saveMilestone(who, input) {
      const saved = await plan.saveMilestone(input, by(who));
      return saved.problem ? refused(saved.problem) : said(`${saved.added ? 'Added' : 'Saved'} the milestone ${saved.id}. It shows on the user's Roadmap now.${saved.added ? ' It has no slices yet: add them with slice_save.' : ''}`);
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
      const warned = saved.warnings?.length ? `\n\nWarning (it is saved; fix its plan or lanes with slice_save before building it):\n${saved.warnings.map((warning) => `- ${warning}`).join('\n')}` : '';
      return said(`${saved.added ? 'Added' : 'Saved'} the slice ${saved.specPath}. It shows on the user's Roadmap now. ${next}${warned}`);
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
      const found = find(parts, input.slice);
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
      const found = input.slice ? find(parts, input.slice) : undefined;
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
      const found = find(parts, input.slice);
      if (!found) {
        return noSlice(input.slice);
      }
      const marked = await plan.mark(found.slice.specPath, input.as, input.reason, by(who));
      return marked.problem ? refused(marked.problem) : marked.did === 'put_back' ? said(`${found.slice.title} is back to Planned: its build was stopped and its copy removed. It waits to be built from its plan; use slice_build when it should be.`) : said(`${found.slice.title} is marked ${input.as === 'done' ? 'done' : 'not done'}, with your reason in its history.${input.as === 'not_done' ? ' Use try_again to have it built again.' : ''}`);
    },
    ...productRun,
    ...readTools,
    efficiency: async (_who, input) => efficiencySaid(runtime.sliceRecords.efficiency, input, plan.get().milestones.flatMap((milestone) => milestone.slices.map((slice) => slice.specPath))),
    // ---- The agent in charge's own: Relay acts, then says it in one line ------------------------------------
    saveRunRecipe,
    saveBuildRecipe,
    async stopSlice(who, input) {
      const root = rootOf();
      const found = find(parts, input.slice);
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
      const { problem } = await plan.stopSlice(specPath);
      if (problem) {
        return refused(problem);
      }
      runtime.sliceRecords.asked(root, specPath, `${by(who)}, asked for it to be stopped`);
      return said(`${tell(who.sessionId, { kind: 'slice_stopped', title, queued: false })} Building it again (slice_build or try_again) carries on from its work.`);
    },
    async revertSlice(who, input) {
      const root = rootOf();
      const found = find(parts, input.slice);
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
    setSetting: (who, input) => setSetting({ runtime, rootOf, settings, tell }, who, input),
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
      if (!releaseWaits({ ...milestone, release: { ...release, notYet: false } })) {
        return refused(`${milestone.title} still has slices that are not done yet, so it is not ready to release`);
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
