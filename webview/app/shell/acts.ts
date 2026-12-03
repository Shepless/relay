import type { Dashboard, LimitStop } from '../../../src/shared/contracts/dashboard';
import type { Plan, PlanMilestone } from '../../../src/shared/contracts/plan';
import { limitKey, milestoneWaits, releaseKey, releaseWaits } from '../../../src/shared/needs';
import type { Bridge } from '../bridge';
import type { useFeedback } from '../feedback';
import { chatNeeds, type InboxActions, type InboxRow } from '../next/Needs';
import type { RoadmapActions } from '../next/Roadmap';
import { entriesOf, withQuestions, type SliceEntry } from './model';
import type { SliceActions } from './Slices';

/**
 * What the owner can do from a project's screens, each on that project's own line to its engine (A.12): the same
 * buttons whether they are pressed on the project's own Home or on Home across every project.
 */
type Feedback = ReturnType<typeof useFeedback>;

/** What is asked in chats: answered, decided, carried on. */
export function inboxActs(bridge: Bridge, feedback: Feedback, openChat: (sessionId: string) => void): InboxActions {
  const told = (answer: Parameters<Feedback['tell']>[0], done?: string) => feedback.tell(answer, done);
  return {
    openChat,
    answer: (need, optionId, files) => bridge.request('session.answer', { sessionId: need.sessionId, questionId: need.questionId as string, answer: { optionId, ...(files?.length ? { files } : {}) } }).then((answer) => (told(answer), answer.ok)),
    say: (need, text, files) => bridge.request('session.answer', { sessionId: need.sessionId, questionId: need.questionId as string, answer: { text, ...(files?.length ? { files } : {}) } }).then((answer) => (told(answer), answer.ok)),
    answerAll: (sessionId, answers) => bridge.request('session.answers', { sessionId, answers }).then((answer) => (told(answer), answer.ok)),
    decide: (need, option) => bridge.request('gate.resolve', { gateId: need.gateId as string, resolution: option }).then((answer) => (told(answer), answer.ok)),
    carryOn: (need) => void bridge.request('session.resume', { sessionId: need.sessionId }).then((answer) => told(answer)),
    dismiss: (need) => void bridge.request('needs.dismiss', { sessionId: need.sessionId, ...(need.kind === 'decision' && need.gateId ? { gateId: need.gateId } : need.kind === 'answer' && need.questionId ? { questionId: need.questionId } : {}) }).then((answer) => told(answer)),
    carryOnLimit: (runnerKind) => void bridge.request('usage.carryOn', { runnerKind }).then((answer) => told(answer, answer.ok && answer.value.carriedOn ? 'Carrying on.' : 'Nothing could be carried on yet: its usage is still out.')),
  };
}

/** A milestone's own actions: merged again, fixed by Lead. */
export function roadmapActs(bridge: Bridge, feedback: Feedback): RoadmapActions {
  return {
    retry: (specPath) => void bridge.host('host.plan.retry', { specPath }).then((answer) => feedback.tell(answer, 'Trying again.')),
    retryMilestone: (id) => void bridge.host('host.plan.retryMilestone', { id }).then((answer) => feedback.tell(answer, 'Merging it again.')),
    commitFirst: () => void bridge.host('host.plan.commitFirst', {}).then((answer) => feedback.tell(answer)),
    deleteMilestone: (id) => void bridge.host('host.plan.deleteMilestone', { id }).then((answer) => feedback.tell(answer)),
    reviewMilestone: (id) => void bridge.host('host.plan.reviewMilestone', { id }).then((answer) => feedback.tell(answer)),
    release: (id) => void bridge.host('host.release.go', { id }).then((answer) => feedback.tell(answer, 'Released.')),
    releaseNotYet: (id) => void bridge.host('host.release.notYet', { id }).then((answer) => feedback.tell(answer, 'Kept ready. Release it from its milestone’s page when you want to.')),
    fixRelease: (id) => void bridge.host('host.release.fix', { id }).then((answer) => feedback.tell(answer, 'Given to Lead, in the project’s chat.')),
    fixMilestone: (id) => void bridge.host('host.plan.fixWithLead', { milestoneId: id }).then((answer) => feedback.tell(answer, 'Given to Lead. It is merged again by itself when Lead has finished.')),
    settleMilestone: (id, action) => void bridge.host('host.plan.settleFailure', { milestoneId: id, action }).then((answer) => feedback.tell(answer, 'Done. Merging it again.')),
  };
}

/** A slice's own actions that go to the engine (opening things is the screen's own). */
export type SliceEngineActs = Pick<SliceActions, 'remove' | 'fix' | 'settle' | 'replan' | 'refine' | 'notes' | 'buildWhenReady' | 'unqueue' | 'stop' | 'putBack' | 'setAside' | 'seen' | 'changeDone' | 'revert'>;
export function sliceActs(bridge: Bridge, feedback: Feedback): SliceEngineActs {
  return {
    remove: (specPath) => void bridge.host('host.plan.deleteSlice', { specPath }).then((answer) => feedback.tell(answer)),
    fix: (specPath) => void bridge.host('host.plan.fixWithLead', { specPath }).then((answer) => feedback.tell(answer, 'Given to Lead. It is tried again by itself when Lead has finished.')),
    settle: (specPath, action) => void bridge.host('host.plan.settleFailure', { specPath, action }).then((answer) => feedback.tell(answer, 'Done. Trying again.')),
    replan: (specPath) => void bridge.host('host.plan.replanWithLead', { specPath }).then((answer) => feedback.tell(answer, 'Given to Lead. It is built again from the new plan when Lead has finished.')),
    refine: (specPath) => void bridge.host('host.plan.refine', { specPath }).then((answer) => feedback.tell(answer)),
    notes: (specPath, text) =>
      bridge.host('host.slice.notes', { specPath, text }).then((answer) => feedback.tell(answer, answer.ok && answer.value.sentTo ? `Your notes went to ${answer.value.sentTo}.` : 'Your notes were sent.')),
    buildWhenReady: (specPath) => void bridge.host('host.plan.buildWhenReady', { specPath }).then((answer) => feedback.tell(answer, answer.ok && answer.value.queued ? 'Queued: it starts by itself as soon as it can.' : 'Building.')),
    unqueue: (specPath) => void bridge.host('host.plan.unqueue', { specPath }).then((answer) => feedback.tell(answer, 'Taken out of the queue.')),
    stop: (specPath) =>
      bridge.host('host.plan.stop', { specPath, ask: true }).then((answer) => {
        const value = answer.ok ? (answer.value as { problem: string | null; cancelled?: boolean }) : undefined;
        feedback.tell(answer);
        return !!value && !value.problem && !value.cancelled;
      }),
    putBack: (specPath) => void bridge.host('host.plan.putBack', { specPath }).then((answer) => feedback.tell(answer, 'Put back to Planned. It waits to be built.')),
    setAside: (specPath) => void bridge.host('host.plan.fixLanding', { specPath }).then((answer) => feedback.tell(answer, 'Your changes are kept aside while it is merged.')),
    // (said nothing of: it only clears a dot)
    seen: (specPath) => void bridge.host('host.plan.seen', { specPath }),
    revert: (specPath, restore) => void bridge.host('host.plan.revert', { specPath, restore }).then((answer) => feedback.tell(answer, restore ? 'Reverting it in a new slice. Your data goes back once it is in.' : 'Reverting it in a new slice.')),
    changeDone: (specPath, text) => void bridge.host('host.plan.changeDone', { specPath, text }).then((answer) => feedback.tell(answer, 'Sent. It is a new slice, being built now.')),
  };
}

/**
 * Every slice with what its own chat asks, and what needs the owner that is not a slice: work an earlier version left
 * on a milestone's branch that could not be merged, a usage limit that has stopped work, and what free chats ask. The
 * one reading, for a project's page and Home across all.
 */
export function feedOf(plan: Plan | undefined, dashboard: Dashboard | undefined, act: InboxActions, roadmap: RoadmapActions, openMilestone?: (id: string) => void, /** The plan's slices and what needs the owner, when the caller has already read them from this same plan: not read again. */ known?: { entries: SliceEntry[]; needs: { key: string }[] }): { entries: SliceEntry[]; others: InboxRow[] } {
  const milestoneRows = (plan?.milestones ?? []).filter((milestone) => milestoneWaits(milestone)).map((milestone) => milestoneRow(milestone, roadmap, openMilestone ? () => openMilestone(milestone.id) : undefined));
  const releaseRows = (plan?.milestones ?? []).filter(releaseWaits).map((milestone) => releaseRow(milestone, roadmap, openMilestone ? () => openMilestone(milestone.id) : undefined));
  const limitRows = (dashboard?.limits ?? []).map((limit) => limitRow(limit, act));
  // A question asked in a slice's own chat is that slice's: it is shown on the slice, which then waits for the answer.
  // The rest (a question of a free chat) are listed by themselves
  const { entries, rest } = withQuestions(known?.entries ?? entriesOf(plan), chatNeeds({ dashboard }, act));
  // (what Relay itself suggests, the tests to set up say, is a note in the project's chat: never a row here)
  return { entries, others: [...milestoneRows, ...releaseRows, ...limitRows, ...rest] };
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;
const listed = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? ''));

/** When something starts again, as a card says it: "at 14:00" today, "on Tuesday at 09:00" another day. */
export function startsAgain(at: number, now = Date.now()): string {
  const when = new Date(at);
  const time = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
  return when.toDateString() === new Date(now).toDateString() ? `at ${time}` : `on ${when.toLocaleDateString('en-GB', { weekday: 'long' })} at ${time}`;
}

/**
 * A usage limit that has stopped work, as its card says it (docs/plans/relay-core.md, rule 5): which AI tool is out,
 * who was stopped part-way, and when it starts again. Relay carries the work on by itself then; "Carry on now" tries
 * at once (the owner may know the usage is back, or have added more).
 */
export function limitRow(limit: LimitStop, act: Pick<InboxActions, 'carryOnLimit' | 'openUsage'>, now = Date.now()): InboxRow {
  const who = listed(limit.agents);
  const stopped = `${who} stopped part-way, with nothing else to run on.`;
  return {
    key: limitKey(limit.runnerKind),
    status: 'needs',
    title: `${limit.tool} is out of usage`,
    meta: limit.resetsAt ? `${stopped} Its usage starts again ${startsAgain(limit.resetsAt, now)}: Relay carries on by itself then.` : `${stopped} ${limit.tool} does not say when its usage starts again: carry on when it is back.`,
    actions: [{ label: 'Carry on now', run: () => act.carryOnLimit?.(limit.runnerKind) }, ...(act.openUsage ? [{ label: 'See usage', run: act.openUsage }] : [])],
    ...(act.openUsage ? { open: act.openUsage } : {}),
  };
}

/**
 * A milestone that is ready to release, as its card says it (docs/plans/relay-core.md, rule 7; the owner's go is the
 * final approval): its notes folded, what will run in one plain line, and Release or Not yet. One whose release
 * failed says what Lead found and what was already done, with buttons that name what they do: never a bare Retry,
 * and no "Try the release again" where trying again is not safe.
 */
export function releaseRow(milestone: PlanMilestone, act: Pick<RoadmapActions, 'release' | 'releaseNotYet' | 'fixRelease'>, open?: () => void): InboxRow {
  const release = milestone.release as NonNullable<PlanMilestone['release']>;
  const name = `${milestone.tag ? `${milestone.tag} · ` : ''}${milestone.title}`;
  const failed = release.state === 'failed';
  return {
    key: releaseKey(milestone.id),
    status: failed ? 'prob' : 'needs',
    title: failed ? `The release of ${name} failed` : `${name} is ready to release`,
    meta: failed ? [release.found, release.already].filter(Boolean).join(' ') : `${release.version ? `It would be ${release.version}. ` : ''}${release.runs}`,
    fold: failed && release.output ? { title: 'The output', text: `\`\`\`\n${release.output}\n\`\`\`` } : { title: 'Release notes', text: release.notes },
    actions: failed
      ? [...(release.safe !== false ? [{ label: 'Try the release again', run: () => act.release?.(milestone.id) }] : []), { label: 'Ask Lead to fix the release', run: () => act.fixRelease?.(milestone.id) }, { label: 'Not yet', run: () => act.releaseNotYet?.(milestone.id) }]
      : [{ label: 'Release', run: () => act.release?.(milestone.id) }, { label: 'Not yet', run: () => act.releaseNotYet?.(milestone.id) }],
    ...(open ? { open } : {}),
  };
}

/** Work an earlier version left on a milestone's branch that could not be merged: why, with the one step (commit first, or retry). */
export function milestoneRow(milestone: PlanMilestone, act: Pick<RoadmapActions, 'retryMilestone' | 'commitFirst' | 'fixMilestone' | 'settleMilestone'>, open?: () => void): InboxRow {
  const failure = milestone.record?.failure;
  // (their own uncommitted changes are in the way: the one thing only they can do)
  const commit = failure?.owner === 'commit';
  return {
    key: `milestone:${milestone.id}`,
    status: 'prob',
    title: commit ? `${milestone.title} could not be merged: your changes are in the way` : `${milestone.title} could not be merged`,
    meta: sentence(milestone.record?.reason ?? 'it could not be merged'),
    // (never a bare Retry: the one thing only the owner can do, or Lead looks into it; why and what was tried are on its page)
    actions: commit
      ? [{ label: 'Commit and carry on', run: act.commitFirst }]
      : [
          ...(failure?.owner === 'switch' && failure.branch && act.settleMilestone
            ? [{ label: `Switch back to ${failure.branch}`, run: () => act.settleMilestone?.(milestone.id, 'switch') }]
            : failure?.owner === 'allow' && act.settleMilestone
              ? [{ label: 'Allow the tests and try again', run: () => act.settleMilestone?.(milestone.id, 'allow') }]
              : act.fixMilestone
                ? [{ label: 'Fix it with Lead', run: () => act.fixMilestone?.(milestone.id) }]
                : []),
          { label: 'Try again', run: () => act.retryMilestone(milestone.id) },
          ...(open ? [{ label: 'See why', run: open }] : []),
        ],
  };
}
