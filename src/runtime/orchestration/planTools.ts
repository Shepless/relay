import { z } from 'zod';
import { INVESTIGATION_MODES } from '../../shared/contracts/trace';
import { KINDS_FORMAT, SLICE_KINDS } from '../../shared/sliceKinds';
import { MILESTONE, SLICE, id, relay, tool, type Tool } from './toolBase';

/** The tools that change the roadmap: milestones and slices, building them, trying again, marking. */
export const PLAN_TOOLS: readonly Tool[] = [
  tool({
    name: 'roadmap_status',
    audience: 'any',
    description: 'The whole roadmap as the user\'s Board shows it: each milestone with how it stands and how many of its slices are done (merged), each slice with its one status line, and which slices can be started now.',
    input: z.object({}),
    run: (context, caller) => context.procedures.roadmapStatus(caller),
  }),
  tool({
    name: 'roadmap_item',
    audience: 'any',
    description: 'One slice or one milestone in full: its plan, where it stands and why, its checks and evidence, what was tried, the folder its work is in, and what happened to it. Read it before you change or fix an item.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.item(who, args)),
  }),
  tool({
    name: 'milestone_save',
    audience: 'chat',
    description: 'Add a milestone to the roadmap, or change one: its title, what it is for, its status, its place in the order. It is saved at once and shows on the user\'s Roadmap. Use this, not an edit of the roadmap file by hand.',
    input: z.object({
      id: z.string().min(1).optional().describe('The milestone to change. Leave out to add a new one: Relay names it.'),
      title: z.string().min(2).max(120).optional().describe('Its title. Needed for a new one.'),
      purpose: z.string().min(5).max(600).optional().describe('One or two plain sentences on what it is for.'),
      status: z.enum(['active', 'scoped', 'horizon', 'shipped']).optional().describe('active: being worked on. scoped: next in line. horizon: later. A new one is scoped. shipped is Relay\'s to set, when its release is out: a milestone is never marked finished by hand.'),
      after: z.string().min(1).optional().describe('Move it to just after this milestone (its id), or "first".'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveMilestone(who, args)),
  }),
  tool({
    name: 'milestone_remove',
    audience: 'chat',
    description: 'Delete a milestone with every slice plan in it. Only the user\'s click does it: a card is put up in this chat, and this returns at once; what came of it arrives as a message. Refused while one of its slices is being worked on. What was already merged stays in the project.',
    input: z.object({ id: id(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeMilestone(who, args)),
  }),
  tool({
    name: 'slice_save',
    audience: 'chat',
    description: 'Add a slice to a milestone, or change one: its title, its plan, what it needs first, the files it changes, its place in the list. It is saved at once and shows on the user\'s Roadmap. Nobody agrees a plan: one with its checks written is ready to build. Its plan can be changed while it is Planned, while it waits on the user, or while Relay has asked you to re-plan it; its next build is built from the plan as it is then.',
    input: z.object({
      milestone: id(`${MILESTONE} A change asked for in a chat that belongs to no planned milestone goes in "side-requests" (Side Requests), made the first time it is needed.`),
      slice: z.string().min(1).optional().describe('The slice to change, by its plan file. Leave out to add a new one: Relay names its file.'),
      title: z.string().min(2).max(120).optional().describe('Its title. Needed for a new one.'),
      plan: z.string().min(40).optional().describe('Its whole plan, in markdown, with "## Outcome", "## Acceptance" and "## Tasks" as roadmap_status describes. Needed for a new one; for an existing one it replaces the plan.'),
      kind: z.enum(SLICE_KINDS).optional().describe(`What it is. Needed for a new one; with only slice and kind, it changes the kind of an existing slice. ${KINDS_FORMAT}`),
      depends: z.array(z.string().min(1)).optional().describe('The slices of this milestone that must be done first, by file name ("02-guard-digits.md"). An empty list: none.'),
      lanes: z.array(z.string().min(1)).optional().describe('The files it changes, as paths or globs from the project\'s top folder. Slices are built side by side only when these do not meet.'),
      after: z.string().min(1).optional().describe('Move it to just after this slice (its file name), or "first".'),
      from_decision: z.string().min(1).optional().describe('The decision it came from, by its id as roadmap_item lists it ("M13/d2"). It can be set while the slice is being built.'),
      from_investigation: z.string().min(1).optional().describe('The investigation it came from, by its id as roadmap_item lists it ("M13/i1"). It can be set while the slice is being built.'),
    }),
    run: (context, caller, args) => (!args.slice && !args.kind
      ? { ok: false, reason: 'conflict', detail: `a new slice states its kind: ${SLICE_KINDS.join(', ')}. ${KINDS_FORMAT}` }
      : relay(context, caller, async (actions, who) => {
        // (an id that is not this project's is refused before anything is written)
        const checked = args.from_decision || args.from_investigation ? await actions.traceProblem(who, args) : { problem: null };
        return checked.problem ? checked : actions.saveSlice(who, args);
      })),
  }),
  tool({
    name: 'slice_remove',
    audience: 'chat',
    description: 'Delete a slice: its plan and its line in its milestone. Only the user\'s click does it: a card is put up in this chat, and this returns at once; what came of it arrives as a message. Refused while it is being worked on.',
    input: z.object({ slice: id(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeSlice(who, args)),
  }),
  tool({
    name: 'slice_build',
    audience: 'chat',
    description: 'Start building a slice, as the Build button does: Relay builds, tests, checks and merges it by itself. Refused, with the reason, when it cannot start yet (it waits for another slice, the project cannot be built yet, too many builds are under way). With when_ready, it is queued instead, as "Build when ready" does: it starts by itself once what it needs is done. With a milestone and no slice: every slice of it that is ready starts, as the milestone\'s "Build ready" does.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE), when_ready: z.boolean().optional().describe('Queue it to start once what it needs is done.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.build(who, args)),
  }),
  tool({
    name: 'try_again',
    audience: 'chat',
    description: 'Try a slice or a milestone that is held for the user again, as the button on it does: it carries on from where it is, and nothing that is already done is done twice. Use it once what stopped it is settled. Give one of slice or milestone.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.tryAgain(who, args)),
  }),
  tool({
    name: 'slice_mark',
    audience: 'chat',
    description: 'not_done: put a slice that is being built (or held) back to Planned, when it should not be built as it is planned now (its builder found it needs the user first, say): its build is stopped, its copy removed, and it waits to be built from its plan. A slice is done only when Relay merges it, so done is refused where Relay builds slices itself. Your name and reason are kept in its history.',
    input: z.object({ slice: id(SLICE), as: z.enum(['done', 'not_done']), reason: z.string().min(10).max(400).describe('Why, in a plain sentence the user can check: what you looked at and what it showed.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.mark(who, args)),
  }),
  tool({
    name: 'investigation_save',
    audience: 'chat',
    description: 'Write on a milestone what is being looked into for it, so it is kept beyond this chat. To begin one: milestone, question, mode and the task a helper works on (from task_create); it returns its id. To end it when the answer is in: milestone, id and answer (with a one-line short_answer and the report, when there is one). Both show on the milestone\'s page and in roadmap_item.',
    input: z.object({
      milestone: id(MILESTONE),
      question: z.string().min(5).max(600).optional().describe('What is looked into, as a question. Needed to begin one.'),
      mode: z.enum(INVESTIGATION_MODES).optional().describe('look: read and answer. spike: try it out in a throwaway copy. look when left out.'),
      task: z.string().min(1).optional().describe('The task looking into it, as task_create returned it.'),
      id: z.string().min(1).optional().describe('The question to end ("M13/i2"), as it was returned when begun.'),
      answer: z.string().min(1).max(4000).optional().describe('What was found. Needed to end one.'),
      short_answer: z.string().min(1).max(200).optional().describe('The answer in one line.'),
      report: z.string().min(1).optional().describe('Where its report is, when there is one.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveInvestigation(who, args)),
  }),
  tool({
    name: 'decision_save',
    audience: 'chat',
    description: 'Write a decision on a milestone, in one sentence with its reason, so it is kept beyond this chat: it is dated today unless a date is given, and returns its id. With an id, the decision is changed. It shows on the milestone\'s page and in roadmap_item.',
    input: z.object({
      milestone: id(MILESTONE),
      id: z.string().min(1).optional().describe('The decision to change ("M13/d1"). Leave out to add one.'),
      sentence: z.string().min(5).max(400).describe('What was decided, in one plain sentence.'),
      reason: z.string().min(5).max(600).describe('Why.'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('When it was decided, YYYY-MM-DD. Today when left out.'),
      from_investigation: z.string().min(1).optional().describe('The question it follows from ("M13/i2"), when there is one.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveDecision(who, args)),
  }),
];
