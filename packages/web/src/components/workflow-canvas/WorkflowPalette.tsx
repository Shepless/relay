import { WORKFLOW_KINDS, type WorkflowDefinition } from '@relay-v3/contract';
import type { DragEvent, ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon, type IconName } from '../relay/Icon';
import { PickRow } from '../relay/Mobile';
import { IconTile } from '../relay/Panel';
import { RailItem, RailLabel, Sheet } from '../relay/Templates';
import { StatusDot, WorkTypeLabel, workTypeFromSlug } from '../relay/Status';
import type { Origin } from './WorkflowNotices';
import { STEP_DRAG_TYPE } from './WorkflowCanvas';
import type { PaletteId } from './WorkflowNodes';
import { PALETTE_TITLE, stepPalette } from './workflow-model';

/**
 * The Workflows screen's palette: the workflows to switch between, then the steps this workflow's kind may hold. On a
 * desktop both are one 280px `Rail` beside the canvas; on a phone the same two lists are bottom sheets opened from the
 * toolbar. A step card is dragged onto the canvas (the canvas reads where it lands) or clicked to add it where a
 * one-click add lands.
 */

type Kind = WorkflowDefinition['kind'];

/** One workflow in the list, with what its dots say. */
interface ListEntry {
  readonly workflow: WorkflowDefinition;
  readonly custom: boolean;
  readonly origin: Origin;
  /** Its draft differs from what is saved. */
  readonly unsaved: boolean;
  /** An enabled AI step has no model yet. */
  readonly needsModel: boolean;
}

const KIND_LABEL: Readonly<Record<Kind, string>> = { delivery: 'Delivery', thinking: 'Thinking', release: 'Release' };

/** What each card shows beside its `PALETTE_TITLE`: what it does, its icon and its group. */
const CARDS: Readonly<Record<PaletteId, { readonly hint: string; readonly icon: IconName; readonly group: 'ai' | 'checks' }>> = {
  agent: { hint: 'Runs an agent with a brief', icon: 'bot', group: 'ai' },
  review: { hint: 'A second model gives a verdict', icon: 'eye', group: 'ai' },
  repair: { hint: 'Fixes what a check or review found', icon: 'wrench', group: 'ai' },
  check: { hint: 'Runs the project check', icon: 'flask-conical', group: 'checks' },
  gate: { hint: 'Waits for the owner', icon: 'hand', group: 'checks' },
  merge: { hint: 'Merges through the queue', icon: 'git-merge', group: 'checks' },
  release_gate: { hint: 'Waits for the release approval', icon: 'shield', group: 'checks' },
  publish: { hint: 'Publishes the release', icon: 'rocket', group: 'checks' },
};
const GROUPS = [{ id: 'ai', title: 'AI steps' }, { id: 'checks', title: 'Checks & control' }] as const;

const DELIVERY_CHECKS_NOTE = 'Checks run inside the merge step, so delivery workflows have no Test card.';

const Dots = ({ entry }: { readonly entry: ListEntry }) => (
  <>
    {entry.unsaved && <StatusDot tone="primary" label="Unsaved changes" />}
    {entry.needsModel && <StatusDot tone="warning" label="A step needs a model" />}
  </>
);

const PROJECT_GROUPS = [
  { origin: 'override', label: 'Overridden' },
  { origin: 'project', label: 'Project-only' },
  { origin: 'inherited', label: 'Inherited' },
] as const;

function workflowGroups(entries: readonly ListEntry[]) {
  const groups = entries[0]?.origin === 'global'
    ? WORKFLOW_KINDS.map((kind) => ({
        label: KIND_LABEL[kind],
        rows: entries.filter((entry) => entry.workflow.kind === kind).sort((a, b) => Number(a.custom) - Number(b.custom)),
      }))
    : PROJECT_GROUPS.map(({ origin, label }) => ({ label, rows: entries.filter((entry) => entry.origin === origin) }));
  return groups.filter(({ rows }) => rows.length > 0);
}

interface WorkflowListProps {
  readonly entries: readonly ListEntry[];
  /** The entry shown on the canvas. */
  readonly current: ListEntry;
  readonly onSwitch: (slug: string) => void;
}

/** The workflows, grouped by kind or project origin, as the rail's rows. */
function RailWorkflows({ entries, current, onSwitch }: WorkflowListProps) {
  return workflowGroups(entries).map(({ label, rows }) => (
    <div key={label} role="group" aria-label={label} className="flex flex-col gap-0.5">
      <RailLabel>{label}</RailLabel>
      {rows.map((entry) => (
        <RailItem key={entry.workflow.slug} selected={entry.workflow.slug === current.workflow.slug} onClick={() => onSwitch(entry.workflow.slug)}>
          {/* The label is a nowrap inline-flex row: laid out as a block here, so a long custom title ends in an ellipsis. */}
          <span className="min-w-0 flex-1 overflow-hidden [&>[data-work-type]]:block [&>[data-work-type]]:truncate [&>[data-work-type]]:text-sm [&>[data-work-type]]:text-foreground [&_svg]:mr-1 [&_svg]:inline-block [&_svg]:align-[-1px]">
            <WorkTypeLabel type={workTypeFromSlug(entry.workflow.slug)} label={entry.workflow.title} />
          </span>
          <span className="flex shrink-0 items-center gap-1.5 self-center">
            {entry.origin === 'global' && entry.custom && <span className="caption text-muted-foreground">Custom</span>}
            <Dots entry={entry} />
          </span>
        </RailItem>
      ))}
    </div>
  ));
}

interface StepCardProps {
  readonly id: PaletteId;
  readonly disabledReason: string | null;
  readonly onAdd: (id: PaletteId) => void;
  readonly onDragStart: () => void;
}

/** One flat 40px step row: dragged onto the canvas, or clicked (Enter, Space) to add it; dimmed with its reason when it can't be added. */
function StepCard({ id, disabledReason, onAdd, onDragStart }: StepCardProps) {
  const card = CARDS[id];
  const disabled = disabledReason !== null;
  const drag = (event: DragEvent) => {
    event.dataTransfer.setData(STEP_DRAG_TYPE, id);
    event.dataTransfer.effectAllowed = 'copy';
    onDragStart();
  };
  return (
    <button
      type="button"
      draggable={!disabled}
      disabled={disabled}
      aria-label={disabled ? `${PALETTE_TITLE[id]}: ${disabledReason}` : `Add ${PALETTE_TITLE[id]}`}
      onDragStart={drag}
      onClick={() => onAdd(id)}
      className={cn(
        'group flex h-10 w-full min-w-0 shrink-0 items-center gap-2.5 rounded-md px-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-grab hover:bg-secondary',
      )}
    >
      <IconTile icon={card.icon} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13px] leading-[17px] font-medium text-foreground">{PALETTE_TITLE[id]}</span>
        <span className="truncate text-[12px] leading-[15px] text-muted-foreground">{disabledReason ?? card.hint}</span>
      </span>
      {!disabled && <Icon name="plus" size={14} className="hidden text-muted-foreground group-hover:inline-flex group-focus-visible:inline-flex" />}
    </button>
  );
}

interface StepCardsProps {
  readonly workflow: WorkflowDefinition;
  readonly onAdd: (id: PaletteId) => void;
  readonly onDragStart: () => void;
  /** Renders a group's heading: the rail's overline, or the sheet's. */
  readonly heading: (title: string) => ReactNode;
}

/** The steps this workflow's kind may hold, in the two groups. */
function StepCards({ workflow, onAdd, onDragStart, heading }: StepCardsProps) {
  const cards = stepPalette(workflow);
  return GROUPS.map((group) => (
    <section key={group.id} aria-label={group.title} className="flex flex-col gap-0.5">
      {heading(group.title)}
      {group.id === 'checks' && workflow.kind === 'delivery' && <p className="caption px-2 text-muted-foreground">{DELIVERY_CHECKS_NOTE}</p>}
      {cards.filter((card) => CARDS[card.id].group === group.id).map((card) => (
        <StepCard key={card.id} id={card.id} disabledReason={card.disabledReason} onAdd={onAdd} onDragStart={onDragStart} />
      ))}
    </section>
  ));
}

const footnote = (projectScoped: boolean): string => (projectScoped ? 'This project only: saving overrides the global workflow.' : 'Host-wide: every project runs these.');

interface WorkflowRailShellProps {
  /** Scope picker rendered in the 40px rail header. */
  readonly scopeControl: ReactNode;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}

/** Shared desktop rail frame with a 40px header slot for the Scope picker (reused across loading, empty, error and editor states). */
export function WorkflowRailShell({ scopeControl, footer, children }: WorkflowRailShellProps) {
  return (
    <aside aria-label="Workflows" className="flex min-h-0 w-rail-list shrink-0 flex-col border-r border-hairline">
      <div className="flex h-10 shrink-0 items-center border-b border-hairline px-2">{scopeControl}</div>
      <div className="chat-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">{children}</div>
      {footer != null && <div className="caption shrink-0 border-t border-hairline px-4 pt-2 pb-3 text-muted-foreground">{footer}</div>}
    </aside>
  );
}

interface WorkflowRailProps extends WorkflowListProps {
  readonly scopeControl: ReactNode;
  readonly onAdd: (id: PaletteId) => void;
  /** This Project scope: the footnote says overrides are this project's alone. */
  readonly projectScoped: boolean;
}

/** The desktop's palette: the Scope picker header, the workflows, then the flat step rows, in one rail. */
export function WorkflowRail({ scopeControl, entries, current, onSwitch, onAdd, projectScoped }: WorkflowRailProps) {
  return (
    <WorkflowRailShell scopeControl={scopeControl} footer={footnote(projectScoped)}>
      <RailWorkflows entries={entries} current={current} onSwitch={onSwitch} />
      <div className="mt-2.5 flex flex-col gap-0.5 border-t border-hairline pt-0.5">
        <StepCards workflow={current.workflow} onAdd={onAdd} onDragStart={() => undefined} heading={(title) => <RailLabel>{title}</RailLabel>} />
      </div>
    </WorkflowRailShell>
  );
}

interface PickerSheetProps {
  readonly scopeControl: ReactNode;
  readonly entries: readonly ListEntry[];
  /** The entry shown on the canvas, if any. */
  readonly current: ListEntry | undefined;
  readonly onSwitch: (slug: string) => void;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** The phone's scope + workflow picker: a bottom sheet with Scope pinned at the top above touch rows grouped by kind or project origin. */
export function WorkflowPickerSheet({ scopeControl, entries, current, onSwitch, open, onOpenChange }: PickerSheetProps) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      kind="picker"
      side="bottom"
      title="Workflows"
      below={<div className="shrink-0 border-b border-hairline px-4 pb-3">{scopeControl}</div>}
    >
      {entries.length === 0 ? (
        <p className="caption px-4 py-6 text-center text-muted-foreground">No workflows in this scope.</p>
      ) : (
        workflowGroups(entries).map(({ label, rows }) => (
          <div key={label} role="group" aria-label={label} className="flex flex-col">
            <div className="px-2"><RailLabel>{label}</RailLabel></div>
            {rows.map((entry) => (
              <PickRow
                key={entry.workflow.slug}
                selected={current !== undefined && entry.workflow.slug === current.workflow.slug}
                leading={<Icon name="workflow" size={18} className="text-muted-foreground" />}
                trailing={<><Dots entry={entry} />{entry.origin === 'global' && entry.custom && <span className="caption text-muted-foreground">Custom</span>}</>}
                onClick={() => (onSwitch(entry.workflow.slug), onOpenChange(false))}
              >
                {entry.workflow.title}
              </PickRow>
            ))}
          </div>
        ))
      )}
    </Sheet>
  );
}

interface AddStepSheetProps {
  readonly workflow: WorkflowDefinition;
  readonly onAdd: (id: PaletteId) => void;
  readonly projectScoped: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** The phone's step cards: tapping one adds it where a one-click add lands and closes the sheet. */
export function AddStepSheet({ workflow, onAdd, projectScoped, open, onOpenChange }: AddStepSheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} kind="picker" side="bottom" title="Add a step">
      <div className="flex flex-col gap-3 px-4 pb-4">
        <StepCards workflow={workflow} onAdd={(id) => (onAdd(id), onOpenChange(false))} onDragStart={() => undefined} heading={(title) => <RailLabel>{title}</RailLabel>} />
        <p className="caption text-muted-foreground">{footnote(projectScoped)}</p>
      </div>
    </Sheet>
  );
}
