import { useState, type ReactNode } from 'react';
import { useClock } from '../ui';
import type { Work } from '../../../src/shared/contracts/dashboard';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { AskDialog, Button } from '../kit';
import type { InboxRow } from '../next/Needs';
import { NEED_KINDS, OFFER_TESTS_KEY, type NeedKind } from '../../../src/shared/needs';
import { hueOf, initialsOf } from '../projects';
import { ACTION_WORD, actionOf, agoOf, cellOf, linksOf, doneThisWeek, inGroup, milestoneDone, milestoneLine, progressOf, projectLine, tagOf, upNext, type ActionKind, type SliceEntry } from './model';
import { workingLine } from './Slices';

/** One thing the owner has to do: of which kind, about what, why, and the buttons that do it right there. */
export interface HomeAction {
  key: string;
  kind: ActionKind;
  /** Its pill's word, when the kind's own word would not say it ("Couldn't settle", "Suggestion"). */
  word?: string;
  /** Where it belongs, small: "M4 · 02", or the milestone. */
  where: string;
  title: string;
  why: string;
  buttons: { label: string; primary?: boolean; run?(): void; /** Asks for the owner's words first (Ask for changes). */ ask?: { title: string; prompt: string; run(text: string): void } }[];
  open?(): void;
}

/** The order the kinds are shown in: what is stuck first, then what an agent waits on, then the owner's yes. */
const ORDER: ActionKind[] = ['failed', 'question', 'review', 'plan'];

/**
 * Everything that needs the owner as one list of actions (the owner, 2026-11-27: "Actions required"), from the one
 * list of what needs them: each slice that waits for them, then the rest (a milestone to review or merge, a chat's
 * question, work to add). The buttons are the ones its own page has.
 */
export function homeActions(
  entries: SliceEntry[],
  others: InboxRow[],
  act: { agree(specPath: string): void; refine?(specPath: string): void; approve(specPath: string): void; requestChanges(specPath: string, text: string): void; fix?(specPath: string): void; retry(specPath: string): void; open(specPath: string): void; replan?(specPath: string): void; stop?(specPath: string): void },
): HomeAction[] {
  const out: HomeAction[] = [];
  for (const entry of entries) {
    const kind = actionOf(entry);
    if (!kind) {
      continue;
    }
    const { slice } = entry;
    const base = { key: `slice:${slice.specPath}`, kind, where: `${tagOf(entry.milestone.id)} · ${entry.n}`, title: slice.title, open: () => act.open(slice.specPath) };
    const sides = slice.record?.failure?.owner === 'settle' ? (slice.record.failure.sides ?? []) : undefined;
    if (kind === 'question' && sides && !entry.question) {
      // (two rounds of checking could not settle it: what each side says, and the owner's choice of a new plan or stopping)
      const said = sides.map((side) => `${side.reviewer} still wants: ${sentence(side.wants)}${side.says ? ` ${side.builder} says: ${sentence(side.says)}` : ''}`).join(' ');
      out.push({ ...base, word: 'Couldn’t settle', why: `Two rounds of checking weren’t enough.${said ? ` ${said}` : ''}`, buttons: [{ label: 'Let Lead re-plan the slice', primary: true, run: () => act.replan?.(slice.specPath) }, { label: 'Stop the slice', run: () => act.stop?.(slice.specPath) }] });
    } else if (kind === 'question' && entry.question) {
      out.push({ ...base, why: entry.question.title, buttons: entry.question.actions.map((button, index) => ({ label: button.label, primary: index === 0, run: button.run })) });
    } else if (kind === 'plan') {
      out.push({ ...base, why: slice.status === 'drifted' ? 'Its plan changed after you agreed it.' : 'Are its checks the right ones? Agreeing does not start a build.', buttons: [{ label: 'Agree the plan', primary: true, run: () => act.agree(slice.specPath) }, ...(act.refine ? [{ label: 'Review plan', run: () => act.refine?.(slice.specPath) }] : [])] });
    } else if (kind === 'failed') {
      const found = slice.record?.failure?.tried[0];
      out.push({ ...base, why: `${sentence(slice.record?.reason ?? 'It could not be finished')}${found ? ` ${found.agent} looked first: ${sentence(found.said)}` : ''}`, buttons: [...(act.fix ? [{ label: 'Fix it with Lead', primary: true, run: () => act.fix?.(slice.specPath) }] : []), { label: 'Try again', primary: !act.fix, run: () => act.retry(slice.specPath) }] });
    } else if (entry.phase === 'yours') {
      out.push({
        ...base,
        why: 'Its checks are proven and its tests pass on this code.',
        buttons: [
          { label: 'Approve', primary: true, run: () => act.approve(slice.specPath) },
          { label: 'Ask for changes', ask: { title: `Ask for changes to ${entry.n} · ${slice.title}?`, prompt: 'Say what should be different. It goes back to its builder, and comes back to you when proven.', run: (text) => act.requestChanges(slice.specPath, text) } },
        ],
      });
    } else {
      // (approved, and merging by itself is turned off in Settings)
      out.push({ ...base, why: 'Approved, and waiting to be merged: merging by itself is turned off in Settings.', buttons: [] });
    }
  }
  for (const row of others) {
    // (the one-time offer to set up the project's tests is a suggestion, in the plan kind's colour)
    const offer = row.key === OFFER_TESTS_KEY;
    const kind: ActionKind = offer ? 'plan' : row.key.startsWith('milestone:') ? (row.status === 'prob' ? 'failed' : 'review') : 'question';
    out.push({ key: row.key, kind, ...(offer ? { word: 'Suggestion' } : {}), where: offer ? 'This project' : row.key.startsWith('milestone:') ? 'Milestone' : 'Chat', title: row.title, why: row.meta ?? '', buttons: row.actions.map((button, index) => ({ label: button.label, primary: index === 0, run: button.run })), open: row.open });
  }
  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/** A project as Home names it: its square, its name, its folder. */
export interface ProjectTag {
  id: string;
  name: string;
  root?: string;
}

/** A project's square: its two letters in its own colour, the same everywhere. */
export function ProjectMark({ project, size }: { project: ProjectTag; size?: 'sm' | 'lg' }) {
  return (
    <span className={`k-pmark k-pmark-${hueOf(project.id)}${size ? ` k-pmark-${size}` : ''}`} aria-hidden="true">
      {initialsOf(project.name)}
    </span>
  );
}

/**
 * What needs the owner in a project, as a dot for each kind there is, in that kind's colour (the owner, 2026-11-27):
 * red for a failure, yellow for a question, teal for something to review, violet for a plan to agree. With
 * `counts`, how many beside each.
 */
export function NeedDots({ kinds, counts }: { kinds?: Partial<Record<NeedKind, number>>; counts?: boolean }) {
  const present = NEED_KINDS.filter((kind) => (kinds?.[kind] ?? 0) > 0);
  if (!present.length) {
    return null;
  }
  return (
    <span className="k-ndots" title={present.map((kind) => `${kinds?.[kind]} ${ACTION_WORD[kind].toLowerCase()}`).join(', ')}>
      {present.map((kind) => (
        <span key={kind} className={`k-ndot k-act-${kind}`}>
          <i aria-hidden="true" />
          {counts ? kinds?.[kind] : null}
        </span>
      ))}
    </span>
  );
}

/** How many actions there are of each kind. */
export const kindsOf = (actions: { kind: NeedKind }[]): Partial<Record<NeedKind, number>> => actions.reduce<Partial<Record<NeedKind, number>>>((count, action) => ({ ...count, [action.kind]: (count[action.kind] ?? 0) + 1 }), {});

/** The heading of one of Home's parts, its count beside it, and a link at its end. */
function Part({ title, count, needs, link, children }: { title: string; count?: number; needs?: boolean; link?: { label: string; run(): void }; children: ReactNode }) {
  return (
    <section className="k-hpart" aria-label={title}>
      <h2 className="k-hpart-head">
        {title}
        {count !== undefined ? <span className={`k-hpart-n${needs && count ? ' k-hpart-needs' : ''}`}>{count}</span> : null}
        {link ? (
          <button type="button" className="k-hpart-link" onClick={link.run}>
            {link.label} →
          </button>
        ) : null}
      </h2>
      {children}
    </section>
  );
}

/** Actions required, as cards: each in its kind's colour, with its buttons at its foot (and its project, on Home across projects). */
export function ActionCards({ actions, projects }: { actions: (HomeAction & { project?: ProjectTag })[]; projects?: boolean }) {
  const [asking, setAsking] = useState<NonNullable<HomeAction['buttons'][number]['ask']> | null>(null);
  if (!actions.length) {
    return <p className="k-hempty">Nothing needs you. Relay carries on by itself.</p>;
  }
  return (
    <>
      <div className="k-acards">
        {actions.map((action) => (
          <article key={`${action.project?.id ?? ''}:${action.key}`} className={`k-acard k-act k-act-${action.kind}`} aria-label={`${action.word ?? ACTION_WORD[action.kind]}: ${action.title}`}>
            <div className="k-acard-head">
              <span className={`k-actpill k-act-${action.kind}`}>{action.word ?? ACTION_WORD[action.kind]}</span>
              {projects && action.project ? (
                <span className="k-acard-proj">
                  <ProjectMark project={action.project} size="sm" />
                  {action.project.name}
                </span>
              ) : null}
              <span className="k-acard-where">{action.where}</span>
            </div>
            {action.open ? (
              <button type="button" className="k-acard-title" onClick={action.open}>
                {action.title}
              </button>
            ) : (
              <b className="k-acard-title">{action.title}</b>
            )}
            {action.why ? <p className="k-acard-why">{action.why}</p> : null}
            {action.buttons.length ? (
              <div className="k-acard-do">
                {action.buttons.map((button) => (
                  <Button key={button.label} size="sm" variant={button.primary ? 'primary' : 'secondary'} onClick={() => (button.ask ? setAsking(button.ask) : button.run?.())}>
                    {button.label}
                  </Button>
                ))}
              </div>
            ) : null}
          </article>
        ))}
      </div>
      {asking ? (
        <AskDialog
          title={asking.title}
          prompt={asking.prompt}
          placeHolder="What should change"
          onAnswer={(text) => {
            const ask = asking;
            setAsking(null);
            if (text) {
              ask.run(text);
            }
          }}
        />
      ) : null}
    </>
  );
}

/** One row of Home's lists: a mark, what it is, a line under it, and when (or a button) at its end. */
function Row({ tone, project, n, title, line, end, says, onOpen }: { tone: string; project?: ProjectTag; n?: string; title: ReactNode; line: ReactNode; end?: ReactNode; /** Its line is a sentence, which may take two lines. */ says?: boolean; onOpen?(): void }) {
  return (
    <div className="k-hrow" role={onOpen ? 'button' : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen} onKeyDown={(event) => (onOpen && event.key === 'Enter' ? onOpen() : undefined)}>
      <span className={`k-map-dot k-map-dot-${tone}`} aria-hidden="true" />
      <span className="k-hrow-t">
        {project ? <ProjectMark project={project} size="sm" /> : null}
        {n ? <span className="k-hrow-n">{n}</span> : null}
        {title}
      </span>
      <span className="k-hrow-end">{end}</span>
      <span className={`k-hrow-s${says ? ' k-hrow-says' : ''}`}>{line}</span>
    </div>
  );
}

/** A sentence as written, with what is in `backticks` shown as code (an agent's sentence often names a key or a file). */
export function withCode(text: string): ReactNode {
  const parts = text.split(/`([^`]+)`/);
  return parts.length === 1 ? text : parts.map((part, index) => (index % 2 ? <code key={index} className="k-code">{part}</code> : part));
}

/** What is being worked on now: slices being built, tested, reviewed or merged, and chats with an agent at work. */
export function WorkingRows({ rows, now, empty }: { rows: { project?: ProjectTag; entry?: SliceEntry; chat?: Work; open(): void }[]; now: number; empty: string }) {
  if (!rows.length) {
    return <p className="k-hempty">{empty}</p>;
  }
  return (
    <div className="k-hrows">
      {rows.map(({ project, entry, chat, open }) =>
        entry ? (
          // (its stage, what is being done in it, and how long it has been going: the one rule, progressOf; no "usually takes")
          <Row key={`${project?.id ?? ''}:${entry.slice.specPath}`} tone="work" project={project} n={`${entry.milestone.id} · ${entry.n}`} title={entry.slice.title} line={progressOf(entry, now).line} end={progressOf(entry, now).lasted} onOpen={open} />
        ) : chat ? (
          <Row key={`${project?.id ?? ''}:${chat.sessionId}`} tone="work" project={project} n="Chat" title={chat.title} line={workingLine(chat.root) ?? `${chat.root.agent}: working`} end={agoOf(chat.startedAt, now)} onOpen={open} />
        ) : null,
      )}
    </div>
  );
}

/**
 * Done in the last seven days, merged last first (Part E; the signed-off mock-up, screen A): each its title, what it
 * does now in one sentence, and when, with a dot before the time until the owner has opened it. Its proof, files
 * and where it is are on its page's done card; the commit is on its page's top line.
 */
export function DoneRows({ rows, now }: { rows: { project?: ProjectTag; entry: SliceEntry; open(): void }[]; now: number }) {
  // (a slice taken back out by a revert says so, quietly; a revert's own title leads with a light "Revert:")
  const shown = rows.map((row) => row.entry);
  if (!rows.length) {
    return <p className="k-hempty">Nothing finished in the last 7 days.</p>;
  }
  return (
    <div className="k-hrows">
      {rows.map(({ project, entry, open }) => {
        const delivered = entry.slice.delivered;
        return (
          <Row
            key={`${project?.id ?? ''}:${entry.slice.specPath}`}
            tone="done"
            project={project}
            n={`${tagOf(entry.milestone.id)} · ${entry.n}`}
            title={entry.slice.reverts ? <><span className="k-hrow-pre">Revert:</span> {entry.slice.title.replace(/^Revert\s+/, '')}</> : entry.slice.title}
            // (its builder's sentence; a slice done before there was one says what was asked)
            line={withCode(delivered?.doesNow ?? entry.slice.outcome ?? 'Done')}
            says
            end={
              <>
                {linksOf(entry, shown).some((link) => link.kind === 'revertedBy') ? <span className="k-chip">Reverted</span> : null}
                {delivered && !delivered.seen ? <span className="k-hrow-new" title="New: you haven’t opened it yet" /> : null}
                {agoOf(entry.slice.record?.mergedAt ?? entry.at ?? now, now)}
              </>
            }
            onOpen={open}
          />
        );
      })}
    </div>
  );
}

/** A milestone's slices as a bar of squares, one per slice, in the colour of where each stands. */
export function MilestoneBar({ milestone, entries }: { milestone: PlanMilestone; entries: SliceEntry[] }) {
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  if (!own.length) {
    return null;
  }
  return (
    <span className="k-mbar" aria-hidden="true">
      {own.map((entry) => (
        <i key={entry.slice.specPath} className={`k-mbar-${cellOf(entry)}`} />
      ))}
    </span>
  );
}

export interface ProjectHomeProps {
  project: ProjectTag;
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  actions: HomeAction[];
  /** Plain chats with an agent at work. */
  chats: Work[];
  /** The product: running and where, or not. */
  product?: { state: string; url: string | null };
  /** The time now; left out, the shared clock's (`useClock`). */
  now?: number;
  onSlice(specPath: string): void;
  onChat(sessionId: string): void;
  onMilestone(id: string): void;
  onRoadmap(): void;
  onBoard(): void;
  onProduct(): void;
  onBuild(specPath: string): void;
  onPlanMilestone(id: string, title: string): void;
  onNewChat?(): void;
  /** Shown when there is no roadmap yet. */
  empty?: ReactNode;
}

/**
 * A project's Home (the owner, 2026-11-27, mock-up docs/design/mockups/project-home.html): its name, folder and
 * product; one line on where it is; then Actions required, Working now and Up next beside its milestones and what
 * was done this week.
 */
export function HomePage(props: ProjectHomeProps) {
  const { project, milestones, entries, actions, chats, product } = props;
  const now = useClock(props.now);
  const working = inGroup(entries, 'active');
  const line = projectLine(milestones, entries, { needs: actions.length, chats: chats.length });
  const next = upNext(milestones, entries);
  const done = doneThisWeek(entries, now);
  return (
    <div className="k-home">
      <header className="k-hhead">
        <ProjectMark project={project} size="lg" />
        <div className="k-hhead-name">
          <h1>{project.name}</h1>
        </div>
        <button type="button" className="k-hprod" onClick={props.onProduct} title="Open Product">
          <span className={`k-map-dot k-map-dot-${product?.state === 'running' ? 'done' : product?.state === 'failed' ? 'bad' : product?.state === 'starting' || product?.state === 'stopping' ? 'work' : 'quiet'}`} aria-hidden="true" />
          {product?.state === 'running' ? (
            <>
              Product running{product.url ? <span className="k-hprod-url">{product.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}</span> : null}
            </>
          ) : product?.state === 'starting' ? (
            'Product starting'
          ) : product?.state === 'failed' ? (
            'Product could not start'
          ) : (
            'Product stopped'
          )}
        </button>
        {props.onNewChat ? (
          <Button variant="primary" icon="add" onClick={props.onNewChat}>
            New chat
          </Button>
        ) : null}
      </header>
      {props.empty}
      {milestones.length ? (
        <p className="k-hline">
          {line.milestone ? (
            <>
              <b>
                {tagOf(line.milestone.id)} {line.milestone.title}
              </b>{' '}
            </>
          ) : null}
          {line.text}
        </p>
      ) : null}
      <div className="k-hgrid">
        <div className="k-hcol">
          {/* (a part with nothing in it is not shown: the line above says, once, that nothing needs you or is being built) */}
          {actions.length ? (
            <Part title="Actions required" count={actions.length} needs>
              <ActionCards actions={actions} />
            </Part>
          ) : null}
          {working.length + chats.length ? (
            <Part title="Working now" count={working.length + chats.length} link={{ label: 'Board', run: props.onBoard }}>
              <WorkingRows
                rows={[...working.map((entry) => ({ entry, open: () => props.onSlice(entry.slice.specPath) })), ...chats.map((chat) => ({ chat, open: () => props.onChat(chat.sessionId) }))]}
                now={now}
                empty="Nothing is being built or answered right now."
              />
            </Part>
          ) : null}
          {next.length ? (
            <Part title="Up next">
              <div className="k-hrows">
                {next.map((row) =>
                  row.entry ? (
                    <Row
                      key={row.key}
                      tone={row.entry.slice.queued ? 'work' : 'quiet'}
                      n={`${tagOf(row.entry.milestone.id)} · ${row.entry.n}`}
                      title={row.entry.slice.title}
                      line={row.text}
                      end={row.can === 'build' ? <Button size="sm" onClick={(event) => (event.stopPropagation(), props.onBuild((row.entry as SliceEntry).slice.specPath))}>Build</Button> : null}
                      onOpen={() => props.onSlice((row.entry as SliceEntry).slice.specPath)}
                    />
                  ) : row.milestone ? (
                    <Row
                      key={row.key}
                      tone="quiet"
                      n={tagOf(row.milestone.id)}
                      title={row.milestone.title}
                      line={row.text}
                      end={row.can === 'plan' ? <Button size="sm" onClick={(event) => (event.stopPropagation(), props.onPlanMilestone((row.milestone as PlanMilestone).id, (row.milestone as PlanMilestone).title))}>Plan it</Button> : null}
                      onOpen={() => props.onMilestone((row.milestone as PlanMilestone).id)}
                    />
                  ) : null,
                )}
              </div>
            </Part>
          ) : null}
          {/* (what was done sits with the work, under it; the right column is the plan) */}
          <Part title="Done in the last 7 days" count={done.length}>
            <DoneRows rows={done.map((entry) => ({ entry, open: () => props.onSlice(entry.slice.specPath) }))} now={now} />
          </Part>
        </div>
        <div className="k-hcol">
          {milestones.length ? (
            <Part title="Milestones" link={{ label: 'Roadmap', run: props.onRoadmap }}>
              <div className="k-mlist">
                {milestones.map((milestone) =>
                  // (a finished milestone is one quiet line: its bar, its count and "Done" would say the same thing three times)
                  milestoneDone(milestone, entries) ? (
                    <button key={milestone.id} type="button" className="k-mrow k-mrow-done" onClick={() => props.onMilestone(milestone.id)}>
                      <span className="k-mrow-top">
                        <span className="k-mrow-id">{tagOf(milestone.id)}</span>
                        <b>{milestone.title}</b>
                        <span className="k-mrow-line">{milestoneLine(milestone, entries, now)}</span>
                      </span>
                    </button>
                  ) : (
                  <button key={milestone.id} type="button" className={`k-mrow${milestone === line.milestone ? ' k-mrow-now' : ''}`} onClick={() => props.onMilestone(milestone.id)}>
                    <span className="k-mrow-top">
                      <span className="k-mrow-id">{tagOf(milestone.id)}</span>
                      <b>{milestone.title}</b>
                      {milestone.slices.length ? (
                        <span className="k-mrow-n">
                          {milestone.slices.filter((slice) => entries.some((entry) => entry.slice === slice && entry.phase === 'done')).length} / {milestone.slices.length}
                        </span>
                      ) : null}
                    </span>
                    <MilestoneBar milestone={milestone} entries={entries} />
                    <span className="k-mrow-line">{milestoneLine(milestone, entries, now)}</span>
                  </button>
                  ),
                )}
              </div>
            </Part>
          ) : null}
        </div>
      </div>
    </div>
  );
}
