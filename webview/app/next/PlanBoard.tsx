import { Button } from '../Button';
import { useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import type { PlanActions } from '../cockpit/Plan';
import { Markdown } from '../Markdown';
import { useQuery } from '../query';
import { Icon } from '../ui';
import { Mark, Pip, slicePip, sliceStatus, type Status } from './status';

/** The four columns of a milestone's board, in the order a slice moves through them. */
export const COLUMNS = ['Up next', 'Building', 'Checking', 'In project'] as const;
export type Column = (typeof COLUMNS)[number];

/** Which column a slice is in: in the project, built and being checked or added, being built, or still to come. */
export function columnOf(slice: Pick<PlanSlice, 'status' | 'checked' | 'runId'>): Column {
  if (slice.checked || slice.status === 'shipped') {
    return 'In project';
  }
  if (slice.status === 'verified') {
    return 'Checking';
  }
  if (slice.status === 'building' || slice.runId) {
    return 'Building';
  }
  return 'Up next';
}

/** What a slice's card says under its title: what it waits for, or where it stands. */
/**
 * Why a slice's work was not added, and the one step Relay proposes for it (null: only trying again
 * makes sense). Said the same on Home, in the side panel and on the board.
 */
export function landingAdvice(landing: NonNullable<PlanSlice['landing']>): { problem: string; fix: string | null } {
  const named = (files: string[]) => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`;
  if (landing.state === 'clash') {
    return { problem: `It clashes with newer work in ${named(landing.files)}.`, fix: 'Have it fixed' };
  }
  if (landing.state === 'tests_failed') {
    return { problem: 'The tests fail once it is combined with newer work.', fix: 'Have it fixed' };
  }
  if (landing.state === 'in_the_way') {
    return {
      problem: `Your uncommitted changes to ${named(landing.files)} overlap the job's. Relay can keep yours aside, add the job's work, then have its chat put yours back on top, combined. Nothing of yours is committed or lost.`,
      fix: 'Add it and combine my changes',
    };
  }
  return { problem: landing.text || 'Adding it was stopped.', fix: null };
}

export function cardNote(slice: PlanSlice): string {
  if (slice.blockedOn.length) {
    return `Waits for ${slice.blockedOn.join(', ')}`;
  }
  if (!slice.hasSpec) {
    return 'Its spec is not written yet';
  }
  const landing = slice.landing?.state;
  if (landing === 'adding') {
    return 'Being added to the project';
  }
  if (landing === 'waiting') {
    return 'Waiting to be added';
  }
  if (landing === 'clash') {
    return 'Clashes with newer work';
  }
  if (landing === 'tests_failed') {
    return 'Tests fail once combined';
  }
  if (landing === 'in_the_way') {
    return 'Your changes are in the way';
  }
  if (landing) {
    return 'Could not be added';
  }
  if (slice.status === 'draft') {
    return 'Spec to agree';
  }
  if (slice.status === 'drifted') {
    return 'Changed since it was agreed';
  }
  if (slice.status === 'building' || slice.runId) {
    return 'Being built';
  }
  if (slice.status === 'verified') {
    return 'Built and checked';
  }
  return slice.status === 'agreed' ? 'Ready to build' : 'In the project';
}

/**
 * A milestone's mark, from its slices: it moves only while something in it is being built, checked or
 * added (or its slices are being written). "In progress" with nothing under way is still, not working.
 */
export function milestoneStatus(milestone: Pick<PlanMilestone, 'tone' | 'planning' | 'slices'>): Status {
  if (milestone.planning) {
    return 'work';
  }
  if (milestone.tone === 'done') {
    return 'done';
  }
  const slices = milestone.slices.map(sliceStatus);
  return (['prob', 'work', 'needs'] as const).find((status) => slices.includes(status)) ?? (milestone.tone === 'waiting' ? 'needs' : 'idle');
}

/**
 * The Plan: the whole roadmap at a glance (a dot per slice, in its status), then a board per milestone
 * with its slices in four columns. A slice opens in the side panel, where its spec is read and agreed.
 */
export function PlanBoard({ plan, actions, onSlice }: { plan: Plan; actions: PlanActions; onSlice(slice: PlanSlice, milestone: PlanMilestone): void }) {
  // The milestone being worked on is open; the rest are folded until opened
  const focus = plan.milestones.find((milestone) => milestone.tone === 'working' || milestone.slices.some((slice) => slice.runId)) ?? plan.milestones.find((milestone) => milestone.tone !== 'done');
  const [opened, setOpened] = useState<Set<string>>(() => new Set(focus ? [focus.id] : []));
  const toggle = (id: string) => setOpened((current) => new Set(current.has(id) ? [...current].filter((other) => other !== id) : [...current, id]));
  if (!plan.hasRoadmap) {
    return (
      <div className="pb-empty">
        <p>This project has no roadmap yet. Lead asks what you want it to do next, then writes the milestones.</p>
        {plan.planning ? (
          <Button onClick={() => actions.openChat(plan.planning as string)}>
            <Icon name="comment" /> Being planned: open the chat
          </Button>
        ) : (
          <Button variant="primary" onClick={actions.planRoadmap}>
            <Icon name="milestone" /> Plan a roadmap with Lead
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="plan-board">
      {!plan.check ? (
        <div className="pb-note">
          <Mark of="needs" /> Relay does not know how to test this project's builds.
          {actions.setCheck ? (
            <Button variant="link" onClick={actions.setCheck}>
              Set the test command
            </Button>
          ) : null}
        </div>
      ) : null}
      {plan.problems.length ? <div className="pb-note">{plan.problems.slice(0, 3).join(' ')}</div> : null}
      <section className="pb-overview" aria-label="The whole roadmap">
        <div className="pb-overview-head">
          <b>{plan.title}</b>
          <span className="sp-note">{plan.total ? `${plan.done} of ${plan.total} slices done` : `${plan.milestones.length} milestone${plan.milestones.length === 1 ? '' : 's'}, none planned yet`}</span>
          <span className="spacer" />
          {actions.map ? (
            <Button variant="link" onClick={() => actions.map?.('', plan.title)}>
              Show map
            </Button>
          ) : null}
        </div>
        {/* (nothing planned yet: a row per milestone would only say so again; the milestones are listed below) */}
        {(plan.total ? plan.milestones : []).map((milestone) => (
          <div key={milestone.id} className="pb-dots">
            <button type="button" className="pb-ms" onClick={() => setOpened((current) => new Set([...current, milestone.id]))} title={milestone.title}>
              {milestone.id}
            </button>
            <span className="pb-line">
              {milestone.slices.map((slice) => (
                <button type="button" key={slice.specPath} className={`pb-dot dot-${sliceStatus(slice)}`} title={`${slice.title}: ${cardNote(slice)}`} aria-label={`${slice.title}: ${cardNote(slice)}`} onClick={() => onSlice(slice, milestone)} />
              ))}
              {!milestone.slices.length ? <span className="sp-note">{milestone.canPlan ? 'not planned yet' : 'no slices'}</span> : null}
            </span>
          </div>
        ))}
      </section>
      {plan.milestones.map((milestone) => (
        <Milestone key={milestone.id} milestone={milestone} plan={plan} open={opened.has(milestone.id)} onToggle={() => toggle(milestone.id)} actions={actions} onSlice={(slice) => onSlice(slice, milestone)} />
      ))}
    </div>
  );
}

function Milestone({ milestone, plan, open, onToggle, actions, onSlice }: { milestone: PlanMilestone; plan: Plan; open: boolean; onToggle(): void; actions: PlanActions; onSlice(slice: PlanSlice): void }) {
  const columns = new Map<Column, PlanSlice[]>(COLUMNS.map((column) => [column, []]));
  for (const slice of milestone.slices) {
    columns.get(columnOf(slice))?.push(slice);
  }
  return (
    <section className={`pb-milestone${open ? ' open' : ''}`}>
      <header className="pb-ms-head">
        <button type="button" className="pb-ms-toggle" aria-expanded={open} onClick={onToggle}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} />
          <Mark of={milestoneStatus(milestone)} title={milestone.status} />
          <span className="pb-ms-title">
            {milestone.id} · {milestone.title}
          </span>
          <span className="sp-note">
            {milestone.status}
            {milestone.total ? ` · ${milestone.done} of ${milestone.total}` : ''}
          </span>
        </button>
        <span className="pb-ms-actions">
          {milestone.planning ? (
            <Button onClick={() => actions.openChat(milestone.planning as string)}>
              Being planned
            </Button>
          ) : milestone.canPlan ? (
            <Button variant="primary" onClick={() => actions.planMilestone(milestone.id, milestone.title)}>
              Plan this milestone
            </Button>
          ) : null}
          {milestone.ready.length > 1 && plan.parallel && actions.buildReady ? (
            <Button title={`Builds up to ${plan.limit} at once, each in its own copy of the project`} onClick={() => actions.buildReady?.(milestone.id)}>
              <Icon name="run-all" /> Build all {milestone.ready.length} ready
            </Button>
          ) : null}
        </span>
      </header>
      {open ? (
        <div className="pb-columns">
          {COLUMNS.map((column) => (
            <div key={column} className="pb-col">
              <h4>
                {column} <span className="lane-n">{columns.get(column)?.length || ''}</span>
              </h4>
              {(columns.get(column) ?? []).map((slice) => (
                <button type="button" key={slice.specPath} className={`pb-card${slice.blockedOn.length ? ' locked' : ''}`} onClick={() => onSlice(slice)}>
                  <span className="pb-card-title">
                    {slice.blockedOn.length ? <Icon name="lock" /> : null} {slice.title}
                  </span>
                  <Pip steps={slicePip(slice)} />
                  <span className="pb-card-note">{cardNote(slice)}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/** A slice's spec as the page it makes, read where it is agreed. */
export function SpecText({ bridge, specPath }: { bridge: Bridge; specPath: string }) {
  const text = useQuery(bridge, async () => {
    const answer = await bridge.host('host.plan.spec', { path: specPath });
    return answer.ok ? (answer.value.text ?? '') : '';
  }, { topics: ['plan'], key: [specPath] }).value;
  if (text === undefined) {
    return <p className="sp-note">Reading the spec…</p>;
  }
  return text ? (
    <div className="pb-spec">
      <Markdown text={text} />
    </div>
  ) : (
    <p className="sp-note">Its spec could not be read.</p>
  );
}
