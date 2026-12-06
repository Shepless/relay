import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import { entriesOf } from './model';

// The plain data fixtures of the shell screen tests: the sample plan, its slices and their events (see shellTestKit.tsx).

export const noop = () => undefined;
export const MIN = 60_000;
export const NOW = new Date(2026, 10, 20, 18, 0).getTime();
export const record = (state: 'building' | 'checking' | 'reviewing' | 'awaiting' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({ id: `rec-${state}`, project: '/w', specPath: 'x', state, reason: null, runId: `run-${state}`, mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: NOW - 60 * MIN, updatedAt: NOW - 3 * MIN, detail: '', tries: null, retry: null, ...extra });
export const slice = (file: string, title: string, line: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${file}`, specFile: file, title, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 4 }, report: null, noTests: false, runId: null, sessionId: null, line, ...extra });
export const slices = [
  slice('01-core.md', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', { record: record('done', { mergeCommit: '3f2a91c', mergedInto: 'milestone/v1', mergedAt: NOW - 120 * MIN, updatedAt: NOW - 120 * MIN, workChat: { sessionId: 'chat-1', agent: 'Lead' } }) as never, chatId: 'chat-1' }),
  slice('02-queue.md', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', { record: record('merging', { detail: 'settling a clash in index.ts, then the tests again', updatedAt: NOW - 1 * MIN, workChat: { sessionId: 'coder-2', agent: 'Coder' } }) as never, chatId: 'chat-2' }),
  slice('03-grid.md', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', { record: record('failed', { reason: 'the tests still fail after 3 tries (npm test)', retry: 'build', tries: { n: 3, of: 3 }, updatedAt: NOW - 12 * MIN, workChat: { sessionId: 'coder-3', agent: 'Coder' } }) as never, chatId: 'chat-3' }),
  slice('04-prompts.md', 'Prompts', 'Plan · ready to build'),
  // (a plan never agreed, as plans once were: it gates nothing, and is built from as it is written)
  slice('05-arcs.md', 'Arcs', 'Plan · ready to build', { status: 'draft' }),
  slice('06-voices.md', 'Voices', 'Plan · waits for Prompts', { blockedOn: ['Prompts'] }),
  slice('07-timeline.md', 'Timeline', 'Build · try 2 of 3, fixing what the review asked for', { record: record('building', { detail: 'try 2 of 3, fixing what the review asked for', tries: { n: 2, of: 3 }, sentBack: [{ n: 1, at: NOW - 6 * MIN, why: 'review', by: [{ agent: 'Reviewer', said: 'Rename **it** to parse.' }, { agent: 'UIDesigner', said: null }], command: null, state: 'fixing' }], updatedAt: NOW - 5 * MIN }) as never }),
  slice('08-stitcher.md', 'Stitcher', 'Plan · waits for Timeline', { status: 'draft', blockedOn: ['Timeline'] }),
];
export const milestone = (extra: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'v1', title: 'Foundation', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: slices.length, done: 1, canPlan: false, ready: ['.relay/milestones/v1/04-prompts.md'], serial: false, next: null, planning: null, slices, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null }, ...extra });
export const plan = (m: PlanMilestone = milestone()): Plan => ({ title: 'WAN Editor roadmap', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', problems: [], total: slices.length, done: 1, milestones: [m] });
export const entries = entriesOf(plan());
export const entry = (n: string) => entries.find((candidate) => candidate.n === n) as (typeof entries)[number];
export const event = (seq: number, kind: SliceEvent['kind'], state: SliceEvent['state'], text: string, minutesAgo: number): SliceEvent => ({ seq, sliceId: 's', runId: 'r', at: NOW - minutesAgo * MIN, kind, state, text });
export const history = [event(1, 'state', 'building', '', 40), event(2, 'state', 'checking', '', 20), event(2.5, 'state', 'reviewing', '', 15), event(3, 'state', 'merging', '', 10), event(4, 'clash', null, 'a clash in index.ts was settled by its builder', 8), event(5, 'state', 'failed', 'the tests fail once it is combined with what was merged before it', 6), event(6, 'retry', null, 'merging it was tried again', 4), event(7, 'state', 'merging', '', 4), event(8, 'state', 'done', 'merged into milestone/v1 as 3f2a91c', 2)];
export const sliceAct = { retry: noop, openChat: noop, openFile: noop, openAgent: noop, remove: noop, fix: noop, settle: noop, refine: noop };
export const bridge = { host: async () => ({ ok: false }), request: async () => ({ ok: false }), onChanges: () => noop, on: () => noop } as never;
