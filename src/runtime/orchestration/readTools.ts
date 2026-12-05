import { z } from 'zod';
import { MILESTONE, SLICE, relay, tool, type Tool } from './toolBase';

/** The tools that only look: Relay's tests, git, knowledge and health. */
export const READ_TOOLS: readonly Tool[] = [
  tool({
    name: 'tests_run',
    audience: 'chat',
    description: 'Have Relay run the project\'s tests: on a slice\'s work in its copy as it is now (slice), or, with no slice, on the project as it is merged. Returns at once; the result arrives as a message.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.check(who, args)),
  }),
  tool({
    name: 'git_status',
    audience: 'any',
    description: 'What git holds for this project, as the Git screen shows it: the branch, what is uncommitted, the copies Relay made and what each holds, and what was put aside. With a slice: what its branch changed. It only reads.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.git(who, args)),
  }),
  tool({
    name: 'knowledge_status',
    audience: 'any',
    description: 'The project\'s knowledge topics with how each stands (up to date, out of date and why). With refresh: has that topic brought up to date (with deep: researched properly); that takes a while and it shows on the Knowledge screen. With check: every topic\'s health is checked again now, as "Check now" does.',
    input: z.object({ refresh: z.string().min(1).optional().describe('A topic to bring up to date, by name.'), deep: z.boolean().optional().describe('With refresh: research it properly, not a quick check.'), check: z.boolean().optional().describe('Check every topic\'s health again now.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.knowledge(who, args)),
  }),
  tool({
    name: 'relay_health',
    audience: 'any',
    description: 'What Relay has noticed going wrong with itself in this project (slow screens, failed steps, stuck work), as its Settings show. Read it when the user asks what Relay is complaining about. With dismiss: put away, as Settings\' Dismiss does.',
    input: z.object({ dismiss: z.boolean().optional().describe('Put what was noticed away until something is noticed again.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.health(who, args)),
  }),
  tool({
    name: 'efficiency_report',
    audience: 'any',
    description: 'What the project\'s slices cost, with the numbers the Efficiency page shows. With no argument: every milestone\'s tokens per slice, share merged first try and minutes per slice, each against the milestone before. With milestone: its report (slices, step minutes, token split). With slice: its usage, tries and findings. It only reads.',
    input: z.object({ milestone: z.string().min(1).optional().describe(MILESTONE), slice: z.string().min(1).optional().describe(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.efficiency(who, args)),
  }),
];
