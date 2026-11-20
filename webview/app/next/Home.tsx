import type { ReactNode } from 'react';
import { Button } from '../Button';
import type { Dashboard, NeedsYou, Work } from '../../../src/shared/contracts/dashboard';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { Plan } from '../../../src/shared/contracts/plan';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { Worktree } from '../../../src/shared/contracts/worktrees';
import { stepStatus, stepsOf } from '../cockpit/Cockpit';
import { completedWork, nextSlices } from '../cockpit/Plan';
import { Icon, ago, elapsed } from '../ui';
import { Mark, Pip, slicePip, statusOfWork, type Status, type Step } from './status';
import { landingAdvice } from './PlanBoard';

/** One row of Home: what it is, how it stands, and what can be done about it right there. */
export interface InboxRow {
  key: string;
  status: Status;
  title: string;
  meta?: string;
  pip?: Step[];
  /** The buttons on the row, the main one first. */
  actions: { label: string; run(): void }[];
  /** A click on the row itself: the side panel, or the chat. */
  open?(): void;
  /** Waits on something else first. */
  locked?: boolean;
}

/** What Home's rows can do. Each is one request to the host or the engine. */
export interface InboxActions {
  openChat(sessionId: string): void;
  answer(need: NeedsYou, optionId: string): void;
  decide(need: NeedsYou, option: string): void;
  carryOn(need: NeedsYou): void;
  markDone(sessionId: string): void;
  keepAll(sessionId: string): void;
  addCopy(worktree: Worktree): void;
  discardCopy(worktree: Worktree): void;
  agree(specPath: string): void;
  openSpec(specPath: string): void;
  build(specPath: string): void;
  land(specPath: string): void;
  fixLanding(specPath: string): void;
  setupFix(id: string): void;
  setupLater(): void;
  copyHealth(): void;
  dismissHealth(): void;
  resolveProposal(id: string, accept: boolean): void;
  stop(sessionId: string): void;
  openJob(work: Work): void;
  openSlice(specPath: string): void;
}

const NEEDS_LEAD: Record<NeedsYou['kind'], string> = { answer: 'asks', decision: 'needs your decision', cut_off: 'was cut off', failed: 'has a problem' };
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * Everything that needs the user, in one list: questions and decisions, chats waiting for a reply,
 * changes to keep, work in a job's copy to add, specs to agree, work that could not be added, setup
 * steps, suggestions for knowledge, and what Relay noticed about itself. Problems first.
 */
export function needsYouRows(input: { dashboard?: Dashboard; plan?: Plan; setup?: ProjectSetup; health?: HealthReport; chats: { work: Work; files: FileChange[] }[]; copies: { worktree: Worktree; files: FileChange[] }[]; proposals: Proposal[] }, act: InboxActions): InboxRow[] {
  const rows: InboxRow[] = [];
  const { dashboard, plan, setup, health } = input;
  for (const need of dashboard?.needsYou ?? []) {
    rows.push({
      key: `need:${need.sessionId}:${need.questionId ?? need.gateId ?? need.kind}`,
      status: need.kind === 'failed' || need.kind === 'cut_off' ? 'prob' : 'needs',
      title: `${need.agent} ${NEEDS_LEAD[need.kind]}`,
      meta: need.text,
      actions:
        need.kind === 'answer'
          ? need.options.slice(0, 3).map((option) => ({ label: option.label, run: () => act.answer(need, option.id) }))
          : need.kind === 'decision'
            ? need.options.slice(0, 3).map((option) => ({ label: option.label, run: () => act.decide(need, option.id) }))
            : [{ label: 'Carry on', run: () => act.carryOn(need) }],
      open: () => act.openChat(need.chatId),
    });
  }
  // (a chat that asks something is already above, by its question)
  const asked = new Set((dashboard?.needsYou ?? []).map((need) => need.chatId));
  for (const work of (dashboard?.yourTurn ?? []).filter((candidate) => !asked.has(candidate.sessionId))) {
    rows.push({ key: `turn:${work.sessionId}`, status: work.asks ? 'prob' : 'needs', title: work.title, meta: work.why || `${work.root.agent} is waiting for your reply`, actions: [{ label: 'Reply', run: () => act.openChat(work.sessionId) }, { label: 'Mark as done', run: () => act.markDone(work.sessionId) }], open: () => act.openChat(work.sessionId) });
  }
  for (const { work, files } of input.chats) {
    rows.push({ key: `keep:${work.sessionId}`, status: 'needs', title: `${plural(files.length, 'change')} to keep or undo`, meta: `${work.title} · ${files.slice(0, 3).map((file) => file.path).join(', ')}${files.length > 3 ? '…' : ''}`, actions: [{ label: 'Keep all', run: () => act.keepAll(work.sessionId) }, { label: 'Review', run: () => act.openChat(work.sessionId) }], open: () => act.openChat(work.sessionId) });
  }
  for (const { worktree, files } of input.copies.filter((copy) => copy.files.length)) {
    rows.push({ key: `copy:${worktree.id}`, status: 'needs', title: `Add a job's work to your project?`, meta: `${plural(files.length, 'file')} in its own copy: ${files.slice(0, 3).map((file) => file.path).join(', ')}${files.length > 3 ? '…' : ''}`, actions: [{ label: 'Add to project', run: () => act.addCopy(worktree) }, { label: 'Throw away', run: () => act.discardCopy(worktree) }] });
  }
  for (const milestone of plan?.milestones ?? []) {
    for (const slice of milestone.slices) {
      const landing = slice.landing;
      if (landing && landing.state !== 'waiting' && landing.state !== 'adding') {
        rows.push({
          key: `land:${slice.specPath}`,
          status: 'prob',
          title: `${slice.title} could not be added`,
          meta: landingAdvice(landing).problem,
          actions: [...(landingAdvice(landing).fix ? [{ label: landingAdvice(landing).fix as string, run: () => act.fixLanding(slice.specPath) }] : []), { label: 'Try again', run: () => act.land(slice.specPath) }],
          open: () => act.openSlice(slice.specPath),
        });
      }
    }
  }
  for (const { slice, milestone } of plan ? nextSlices(plan, 50).filter((entry) => entry.state === 'agree') : []) {
    rows.push({ key: `agree:${slice.specPath}`, status: 'needs', title: `Agree the spec: ${slice.title}`, meta: `${milestone.title} · ${plural(slice.acceptance.total, 'acceptance item')}${slice.status === 'drifted' ? ' · changed since it was agreed' : ''}`, actions: [{ label: 'Read and agree', run: () => act.openSlice(slice.specPath) }, { label: 'Agree', run: () => act.agree(slice.specPath) }], open: () => act.openSlice(slice.specPath) });
  }
  if (setup && !setup.hidden) {
    for (const item of setup.items.filter((candidate) => candidate.state === 'todo')) {
      rows.push({ key: `setup:${item.id}`, status: 'needs', title: `Set up: ${item.title}`, meta: item.detail, actions: [...item.actions.slice(0, 2).map((action) => ({ label: action.label, run: () => act.setupFix(action.id) })), { label: 'Not now', run: act.setupLater }] });
    }
  }
  for (const proposal of input.proposals) {
    rows.push({ key: `proposal:${proposal.id}`, status: 'needs', title: proposal.kind === 'note' ? `${proposal.agent} suggests a note for ${proposal.topic}` : `${proposal.agent} suggests a new topic: ${proposal.title}`, meta: proposal.text, actions: [{ label: 'Add it', run: () => act.resolveProposal(proposal.id, true) }, { label: 'No', run: () => act.resolveProposal(proposal.id, false) }] });
  }
  for (const finding of health?.now ?? []) {
    rows.push({ key: `health:${finding.kind}:${finding.ids.join(',')}`, status: finding.severity === 'problem' ? 'prob' : 'needs', title: `Relay noticed: ${finding.what}`, meta: `${finding.count > 1 ? `${finding.count} times · ` : ''}${finding.ids.join(', ')} · kept on this computer only`, actions: [{ label: 'Copy report', run: act.copyHealth }, { label: 'Dismiss', run: act.dismissHealth }] });
  }
  return [...rows.filter((row) => row.status === 'prob'), ...rows.filter((row) => row.status !== 'prob')];
}

/** Every chat with an agent at work, its steps as a pip, and how long it has been going. */
export function workingRows(dashboard: Dashboard | undefined, now: number, act: InboxActions): InboxRow[] {
  return (dashboard?.now ?? []).map((work) => {
    const steps = stepsOf(work);
    const pip = steps.slice(-6).map((part) => toStatus(stepStatus(part).tone));
    const busy = steps.flatMap((part) => part.nodes).find((node) => node.state === 'working' || node.state === 'starting');
    return {
      key: `work:${work.sessionId}`,
      status: statusOfWork(work.root.state === 'idle' ? (busy?.state ?? 'working') : work.root.state),
      title: work.title,
      meta: `${busy ? `${busy.agent}${busy.activity ? `: ${busy.activity}` : ' is working'}` : `${work.root.agent} is working`} · ${elapsed(work.startedAt, now)}`,
      pip: pip.length ? pip : undefined,
      actions: [{ label: 'Open', run: () => act.openChat(work.sessionId) }],
      open: () => act.openJob(work),
    };
  });
}

const toStatus = (tone: string): Status => (tone === 'working' ? 'work' : tone === 'waiting' ? 'needs' : tone === 'failed' ? 'prob' : tone === 'done' ? 'done' : 'idle');

/** The slices that can be built now, or wait their turn, each with its pip. (Specs to agree are in Needs you.) */
export function nextRows(plan: Plan | undefined, act: InboxActions): InboxRow[] {
  return (plan ? nextSlices(plan, 6).filter((entry) => entry.state !== 'agree') : []).map(({ slice, milestone, state }) => ({
    key: `next:${slice.specPath}`,
    status: 'idle',
    title: slice.title,
    meta: state === 'ready' ? milestone.title : `${milestone.title} · waits its turn`,
    pip: slicePip(slice),
    actions: [{ label: 'Build', run: () => act.build(slice.specPath) }],
    open: () => act.openSlice(slice.specPath),
  }));
}

/** What was finished most recently: slices built and checked, and chats that are done. */
export function doneRows(plan: Plan | undefined, dashboard: Dashboard | undefined, now: number, act: InboxActions): InboxRow[] {
  return completedWork(plan?.recent ?? [], dashboard?.recent ?? []).map((item) => ({
    key: `done:${item.sessionId}`,
    status: 'done',
    title: item.title,
    meta: `${item.slice ? 'Built and checked' : 'Done'} · ${ago(item.at, now)}`,
    actions: item.reportPath ? [{ label: 'Report', run: () => act.openSpec(item.reportPath as string) }] : [],
    open: () => act.openChat(item.sessionId),
  }));
}

/** One row: its mark, title, what it is about, its pip, and its buttons right there. */
export function Row({ row }: { row: InboxRow }) {
  return (
    <div className={`in-row in-${row.status}${row.locked ? ' locked' : ''}`}>
      <Mark of={row.status} />
      <button type="button" className="in-main" onClick={row.open} disabled={!row.open} title={row.open ? 'Open' : undefined}>
        <span className="in-title">{row.title}</span>
        {row.meta || row.pip ? (
          <span className="in-meta">
            {row.pip ? <Pip steps={row.pip} /> : null} {row.meta}
          </span>
        ) : null}
      </button>
      {row.actions.length ? (
        <span className="in-actions">
          {row.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 && (row.status === 'needs' || row.status === 'prob' || row.status === 'idle') ? 'primary' : 'secondary'} onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </span>
      ) : null}
    </div>
  );
}

/** A lane of Home: its name, how many, and its rows (or that there is nothing). */
export function Lane({ title, rows, empty }: { title: string; rows: InboxRow[]; empty: string }) {
  return (
    <section className="lane-next" aria-label={title}>
      <h3>
        {title} <span className="lane-n">{rows.length || ''}</span>
      </h3>
      {rows.length ? rows.map((row) => <Row key={row.key} row={row} />) : <p className="lane-empty">{empty}</p>}
    </section>
  );
}

/** Home: what needs you, what is working, what can be built next, and what was just finished. */
export function HomeView({ needs, working, next, done, onNewChat, project, top }: { needs: InboxRow[]; working: InboxRow[]; next: InboxRow[]; done: InboxRow[]; onNewChat(): void; /** "Your project": git at a glance, last. */ project?: ReactNode; /** "Run the product", first. */ top?: ReactNode }) {
  return (
    <div className="home-next">
      {top}
      <Lane title="Needs you" rows={needs} empty="Nothing needs you." />
      <Lane title="Working now" rows={working} empty="No agent is working." />
      {next.length ? <Lane title="Up next" rows={next} empty="" /> : null}
      <Lane title="Done" rows={done} empty="Nothing finished yet." />
      {project}
      {!needs.length && !working.length ? (
        <div className="home-quiet">
          <Icon name="comment-discussion" />
          <span>All quiet.</span>
          <Button variant="primary" onClick={onNewChat}>
            <Icon name="add" /> New chat
          </Button>
        </div>
      ) : null}
    </div>
  );
}
