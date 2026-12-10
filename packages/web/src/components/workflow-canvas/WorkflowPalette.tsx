import { WORKFLOW_KINDS, type WorkflowDefinition } from '@relay-v3/contract';
import { Bot, ChevronDown, Eye, FlaskConical, GitMerge, GripVertical, Hand, Rocket, ShieldCheck, Wrench, type LucideIcon } from 'lucide-react';
import type { DragEvent } from 'react';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import { cn } from '../../ui/cn';
import { KIND_VARIANT, WORK_WASH } from '../../ui/work-type-badge';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../ui/dropdown-menu';
import { STEP_DRAG_TYPE } from './WorkflowCanvas';
import type { PaletteId } from './WorkflowNodes';
import { stepPalette } from './workflow-model';

/**
 * The Workflows screen's fixed left panel: the workflow switcher, then the steps this workflow's kind may hold. A card
 * is dragged onto the canvas (the canvas reads where it lands) or clicked to add it where a one-click add lands.
 * From 1024px it sits beside the canvas; below that it slides in over it while `open`.
 */

type Kind = WorkflowDefinition['kind'];

/** One workflow in the switcher, with what its dots say. */
interface SwitcherEntry {
  readonly workflow: WorkflowDefinition;
  readonly custom: boolean;
  /** Where it comes from, when that is worth saying: Custom, or in This Project scope Global, Override or Project only. */
  readonly tag: string | null;
  /** Its draft differs from what is saved. */
  readonly unsaved: boolean;
  /** An enabled AI step has no model yet. */
  readonly needsModel: boolean;
}

interface WorkflowPaletteProps {
  readonly entries: readonly SwitcherEntry[];
  /** The entry shown on the canvas. */
  readonly current: SwitcherEntry;
  readonly onSwitch: (slug: string) => void;
  readonly onAdd: (id: PaletteId) => void;
  /** This Project scope: the panel's footnote says overrides are this project's alone. */
  readonly projectScoped: boolean;
  /** Below 1024px: whether the panel is slid in, and what closes it (a switch, an added step, a drag start or Esc). */
  readonly open: boolean;
  readonly onClose: () => void;
}

const KIND_LABEL: Readonly<Record<Kind, string>> = { delivery: 'Delivery', thinking: 'Thinking', release: 'Release' };
/** A kind in the same colours as its workflows' `WorkTypeBadge`. */
export const KindBadge = ({ kind, className }: { readonly kind: Kind; readonly className?: string }) => (
  <Badge className={cn('border-transparent', WORK_WASH[KIND_VARIANT[kind]], className)}>{KIND_LABEL[kind]}</Badge>
);

/** What each card shows: its name, the mono type it adds, its icon and its group. */
const CARDS: Readonly<Record<PaletteId, { readonly title: string; readonly type: string; readonly icon: LucideIcon; readonly group: 'ai' | 'checks' }>> = {
  agent: { title: 'Agent step', type: 'agent', icon: Bot, group: 'ai' },
  review: { title: 'Review', type: 'review', icon: Eye, group: 'ai' },
  repair: { title: 'Repair', type: 'repair', icon: Wrench, group: 'ai' },
  check: { title: 'Test / Check', type: 'command · project-check', icon: FlaskConical, group: 'checks' },
  gate: { title: 'Human gate', type: 'gate · owner-gate', icon: Hand, group: 'checks' },
  merge: { title: 'Merge', type: 'merge · merge-queue', icon: GitMerge, group: 'checks' },
  release_gate: { title: 'Release gate', type: 'gate · release-gate', icon: ShieldCheck, group: 'checks' },
  publish: { title: 'Publish', type: 'command · release-publish', icon: Rocket, group: 'checks' },
};
const GROUPS = [{ id: 'ai', title: 'AI steps' }, { id: 'checks', title: 'Checks & control' }] as const;

const Dots = ({ entry }: { readonly entry: SwitcherEntry }) => (
  <>
    {entry.unsaved && <span role="img" aria-label="Unsaved changes" className="size-1.5 shrink-0 rounded-full bg-primary" />}
    {entry.needsModel && <span role="img" aria-label="A step needs a model" className="size-1.5 shrink-0 rounded-full bg-warning" />}
  </>
);

/** One 36px button naming the workflow shown; it opens every workflow grouped by kind, built-ins first. */
function WorkflowSwitcher({ entries, current, onSwitch }: Pick<WorkflowPaletteProps, 'entries' | 'current' | 'onSwitch'>) {
  const groups = WORKFLOW_KINDS
    .map((kind) => ({ kind, ofKind: entries.filter((entry) => entry.workflow.kind === kind).sort((a, b) => Number(a.custom) - Number(b.custom)) }))
    .filter((group) => group.ofKind.length > 0);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" aria-label={`Workflow: ${current.workflow.title}`} className="h-9 w-full cursor-pointer justify-start gap-2 px-2">
          <span className="min-w-0 flex-1 truncate text-left">{current.workflow.title}</span>
          <Dots entry={current} />
          <KindBadge kind={current.workflow.kind} />
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuRadioGroup value={current.workflow.slug} onValueChange={onSwitch}>
          {groups.map(({ kind, ofKind }, index) => (
            <div key={kind} role="group" aria-label={KIND_LABEL[kind]}>
              {index > 0 && <DropdownMenuSeparator />}
              <DropdownMenuLabel className="text-xs text-muted-foreground">{KIND_LABEL[kind]}</DropdownMenuLabel>
              {ofKind.map((entry) => (
                <DropdownMenuRadioItem key={entry.workflow.slug} value={entry.workflow.slug} className="cursor-pointer">
                  <span className="min-w-0 flex-1 truncate">{entry.workflow.title}</span>
                  {entry.tag !== null && <span className="text-[11px] text-muted-foreground">{entry.tag}</span>}
                  <Dots entry={entry} />
                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{entry.workflow.steps.length}</span>
                </DropdownMenuRadioItem>
              ))}
            </div>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One step card: dragged onto the canvas, or clicked (Enter, Space) to add it; dimmed with its reason when it can't be added. */
function StepCard({ id, disabledReason, onAdd, onDragStart }: {
  readonly id: PaletteId; readonly disabledReason: string | null; readonly onAdd: (id: PaletteId) => void; readonly onDragStart: () => void;
}) {
  const card = CARDS[id];
  const Icon = card.icon;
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
      aria-label={disabled ? `${card.title}: ${disabledReason}` : `Add ${card.title}`}
      onDragStart={drag}
      onClick={() => onAdd(id)}
      className={cn(
        'flex w-full items-center gap-2 rounded-md border bg-card p-1.5 text-left outline-none hover:border-muted-foreground focus-visible:border-primary',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-grab',
      )}
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground"><Icon className="size-4" /></span>
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate text-xs font-medium">{card.title}</span>
        <span className="truncate font-mono text-[10px] text-muted-foreground">{disabledReason ?? card.type}</span>
      </span>
      {!disabled && <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />}
    </button>
  );
}

export function WorkflowPalette({ entries, current, onSwitch, onAdd, projectScoped, open, onClose }: WorkflowPaletteProps) {
  const cards = stepPalette(current.workflow);
  return (
    <aside
      aria-label="Workflow editor panel"
      onKeyDown={(event) => event.key === 'Escape' && onClose()}
      className={cn(
        'fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 flex-col gap-4 overflow-y-auto border-r bg-background p-3 transition-[transform,visibility] duration-200 motion-reduce:transition-none',
        'lg:visible lg:static lg:z-auto lg:translate-x-0',
        // closed below 1024px it is off-screen: hidden too, so its buttons leave the Tab order once it has slid out
        open ? 'translate-x-0' : 'invisible -translate-x-full',
      )}
    >
      <WorkflowSwitcher entries={entries} current={current} onSwitch={(slug) => (onSwitch(slug), onClose())} />
      {GROUPS.map((group) => {
        const own = cards.filter((card) => CARDS[card.id].group === group.id);
        return (
          <section key={group.id} aria-label={group.title} className="flex flex-col gap-1.5">
            <h3 className="text-[11px] font-medium text-muted-foreground">{group.title}</h3>
            {own.map((card) => <StepCard key={card.id} id={card.id} disabledReason={card.disabledReason} onAdd={(id) => (onAdd(id), onClose())} onDragStart={onClose} />)}
          </section>
        );
      })}
      <p className="mt-auto text-[11px] text-muted-foreground">{projectScoped ? 'This project only: saving overrides the global workflow.' : 'Host-wide: every project runs these.'}</p>
    </aside>
  );
}
