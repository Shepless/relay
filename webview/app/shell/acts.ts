import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { Plan, PlanMilestone } from '../../../src/shared/contracts/plan';
import { OFFER_TESTS_KEY, milestoneWaits, needsOf } from '../../../src/shared/needs';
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
    answer: (need, optionId) => void bridge.request('session.answer', { sessionId: need.sessionId, questionId: need.questionId as string, answer: { optionId } }).then((answer) => told(answer)),
    decide: (need, option) => void bridge.request('gate.resolve', { gateId: need.gateId as string, resolution: option }).then((answer) => told(answer)),
    carryOn: (need) => void bridge.request('session.resume', { sessionId: need.sessionId }).then((answer) => told(answer)),
  };
}

/** A milestone's own actions: merged again, approved, sent back with changes, fixed by Lead. */
export function roadmapActs(bridge: Bridge, feedback: Feedback): RoadmapActions {
  return {
    retry: (specPath) => void bridge.host('host.plan.retry', { specPath }).then((answer) => feedback.tell(answer, 'Trying again.')),
    retryMilestone: (id) => void bridge.host('host.plan.retryMilestone', { id }).then((answer) => feedback.tell(answer, 'Merging it again.')),
    commitFirst: () => void bridge.host('host.plan.commitFirst', {}).then((answer) => feedback.tell(answer)),
    deleteMilestone: (id) => void bridge.host('host.plan.deleteMilestone', { id }).then((answer) => feedback.tell(answer)),
    approveMilestone: (id) => void bridge.host('host.plan.approveMilestone', { id }).then((answer) => feedback.tell(answer, 'Approved. It is being merged.')),
    milestoneChanges: (id, title, text) => void bridge.host('host.plan.milestoneChanges', { id, title, text }).then((answer) => feedback.tell(answer, 'Sent to Lead, who plans the changes as new slices.')),
    reviewMilestone: (id) => void bridge.host('host.plan.reviewMilestone', { id }).then((answer) => feedback.tell(answer)),
    fixMilestone: (id) => void bridge.host('host.plan.fixWithLead', { milestoneId: id }).then((answer) => feedback.tell(answer, 'Given to Lead. It is merged again by itself when Lead has finished.')),
    settleMilestone: (id, action) => void bridge.host('host.plan.settleFailure', { milestoneId: id, action }).then((answer) => feedback.tell(answer, 'Done. Merging it again.')),
    setUpTests: (answer) => void bridge.host('host.plan.setUpTests', { answer }).then((said) => feedback.tell(said, answer === 'add' ? 'Added to Side Requests: set up tests for this project.' : 'Not now. Relay will not ask again.')),
  };
}

/** A slice's own actions that go to the engine (opening things is the screen's own). */
export type SliceEngineActs = Pick<SliceActions, 'remove' | 'approve' | 'requestChanges' | 'fix' | 'settle' | 'replan' | 'refine' | 'notes' | 'buildWhenReady' | 'unqueue' | 'stop' | 'setAside' | 'seen' | 'changeDone' | 'revert'>;
export function sliceActs(bridge: Bridge, feedback: Feedback): SliceEngineActs {
  return {
    remove: (specPath) => void bridge.host('host.plan.deleteSlice', { specPath }).then((answer) => feedback.tell(answer)),
    approve: (specPath) => void bridge.host('host.plan.approveSlice', { specPath }).then((answer) => feedback.tell(answer, 'Approved. It is being merged.')),
    requestChanges: (specPath, text) => void bridge.host('host.plan.requestChanges', { specPath, text }).then((answer) => feedback.tell(answer, 'Sent to its builder. It is back in Build.')),
    fix: (specPath) => void bridge.host('host.plan.fixWithLead', { specPath }).then((answer) => feedback.tell(answer, 'Given to Lead. It is tried again by itself when Lead has finished.')),
    settle: (specPath, action) => void bridge.host('host.plan.settleFailure', { specPath, action }).then((answer) => feedback.tell(answer, 'Done. Trying again.')),
    replan: (specPath) => void bridge.host('host.plan.replanWithLead', { specPath }).then((answer) => feedback.tell(answer, 'Given to Lead. It is built again from the new plan when Lead has finished.')),
    refine: (specPath) => void bridge.host('host.plan.refine', { specPath }).then((answer) => feedback.tell(answer)),
    notes: (specPath, text) =>
      bridge.host('host.slice.notes', { specPath, text }).then((answer) => feedback.tell(answer, answer.ok && answer.value.sentTo ? `Your notes went to ${answer.value.sentTo}.` : 'Your notes were sent.')),
    buildWhenReady: (specPath) => void bridge.host('host.plan.buildWhenReady', { specPath }).then((answer) => feedback.tell(answer, answer.ok && answer.value.queued ? 'Queued: it starts by itself as soon as it can.' : 'Building.')),
    unqueue: (specPath) => void bridge.host('host.plan.unqueue', { specPath }).then((answer) => feedback.tell(answer, 'Taken out of the queue.')),
    stop: (specPath) => void bridge.host('host.plan.stop', { specPath, ask: true }).then((answer) => feedback.tell(answer)),
    setAside: (specPath) => void bridge.host('host.plan.fixLanding', { specPath }).then((answer) => feedback.tell(answer, 'Your changes are kept aside while it is merged.')),
    // (said nothing of: it only clears a dot)
    seen: (specPath) => void bridge.host('host.plan.seen', { specPath }),
    revert: (specPath, restore) => void bridge.host('host.plan.revert', { specPath, restore }).then((answer) => feedback.tell(answer, restore ? 'Reverting it in a new slice. Your data goes back once it is in.' : 'Reverting it in a new slice.')),
    changeDone: (specPath, text) => void bridge.host('host.plan.changeDone', { specPath, text }).then((answer) => feedback.tell(answer, 'Sent. It is a new slice, being built now.')),
  };
}

/**
 * Every slice with what its own chat asks, and what needs the owner that is not a slice: a milestone that could not
 * be merged or waits for review, and what free chats ask. The one reading, for a project's Home and Home across all.
 */
export function feedOf(plan: Plan | undefined, dashboard: Dashboard | undefined, act: InboxActions, roadmap: RoadmapActions, openMilestone?: (id: string) => void, /** The plan's slices and what needs the owner, when the caller has already read them from this same plan: not read again. */ known?: { entries: SliceEntry[]; needs: { key: string }[] }): { entries: SliceEntry[]; others: InboxRow[] } {
  const milestoneRows = (plan?.milestones ?? []).filter((milestone) => milestoneWaits(milestone)).map((milestone) => milestoneRow(milestone, roadmap, openMilestone ? () => openMilestone(milestone.id) : undefined));
  // A question asked in a slice's own chat is that slice's: it is shown on the slice, which then waits for the answer.
  // The rest (a milestone to review or merge, a question of a free chat) are listed by themselves
  const { entries, rest } = withQuestions(known?.entries ?? entriesOf(plan), chatNeeds({ dashboard }, act));
  // (once, for a project with no tests Relay can run: the need is the one list's, needsOf)
  const offer = (known?.needs ?? needsOf(plan, undefined)).some((need) => need.key === OFFER_TESTS_KEY) && roadmap.setUpTests ? [offerRow(roadmap.setUpTests)] : [];
  return { entries, others: [...milestoneRows, ...rest, ...offer] };
}

/** The one-time offer to set up a project's tests (D.8): Add it makes a Side Request; Not now is never asked again. */
function offerRow(answer: (answer: 'add' | 'not_now') => void): InboxRow {
  return {
    key: OFFER_TESTS_KEY,
    status: 'needs',
    title: 'Set up tests for this project',
    meta: 'Relay found no command that runs this project’s tests. Until there are some, its slices are “not proven by tests” and each gets a reviewer. Adding it makes a Side Request that sets them up.',
    actions: [
      { label: 'Add it', run: () => answer('add') },
      { label: 'Not now', run: () => answer('not_now') },
    ],
  };
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/** A milestone whose slices are all done but which could not be merged: why, with the one step (commit first, or retry). */
export function milestoneRow(milestone: PlanMilestone, act: Pick<RoadmapActions, 'retryMilestone' | 'commitFirst' | 'approveMilestone' | 'fixMilestone' | 'settleMilestone'>, open?: () => void): InboxRow {
  const commit = milestoneWaits(milestone) === 'commit';
  const failure = milestone.record?.failure;
  // Every slice is done and the owner asked to review each milestone: approved here, or opened to ask for changes
  if (milestone.record?.state === 'awaiting') {
    return {
      key: `milestone:${milestone.id}`,
      status: 'needs',
      title: `${milestone.title} is ready for your review`,
      meta: `Every slice is done. Approving merges it into ${milestone.record.baseBranch ?? 'your branch'}. To ask for changes, open the milestone.`,
      actions: [{ label: 'Approve the milestone', run: () => act.approveMilestone?.(milestone.id) }, ...(open ? [{ label: 'Open the milestone', run: open }] : [])],
    };
  }
  return {
    key: `milestone:${milestone.id}`,
    status: commit ? 'needs' : 'prob',
    title: commit ? `${milestone.title} is ready to merge: commit first` : `${milestone.title} could not be merged`,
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
