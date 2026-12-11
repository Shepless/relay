import { WORKFLOW_KINDS, type StepSlotConfig, type WorkflowDefinition } from '@relay-v3/contract';
import { ArrowRight } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Input } from '../../ui/input';
import { Modal } from '../../ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { type Provider } from '../ModelPicker';
import { BrandIcon } from '../relay/BrandIcon';
import { Button } from '../relay/Button';
import { SegmentedControl } from '../relay/SegmentedControl';
import { slugify } from './workflow-model';
import { slotLabels, SpeedGroup, withSpeed } from './SortableModelList';

type Kind = WorkflowDefinition['kind'];
type Model = Pick<StepSlotConfig, 'runner' | 'model'>;

const keyOf = (model: Model): string => `${model.runner}/${model.model}`;
const KIND_LABEL: Readonly<Record<Kind, string>> = { delivery: 'Delivery', thinking: 'Thinking', release: 'Release' };

const Labelled = ({ label, htmlFor, children }: { readonly label: string; readonly htmlFor?: string; readonly children: ReactNode }) => (
  <div className="flex flex-col gap-1.5">
    <label htmlFor={htmlFor} className="text-xs text-muted-foreground">{label}</label>
    {children}
  </div>
);

// ── Replace model ───────────────────────────────────────────────────────────────────────────────────────────────

/** Every model any workflow's slots use, once each, in first-seen order. */
function usedModels(workflows: readonly WorkflowDefinition[]): readonly Model[] {
  const seen = new Map<string, Model>();
  for (const slot of workflows.flatMap((workflow) => workflow.steps.flatMap((step) => step.models))) {
    if (!seen.has(keyOf(slot))) seen.set(keyOf(slot), { runner: slot.runner, model: slot.model });
  }
  return [...seen.values()];
}

/** How many slots, in how many workflows, are on `from`. */
function affectedBy(workflows: readonly WorkflowDefinition[], from: string): { readonly slots: number; readonly workflows: number } {
  const counts = workflows.map((workflow) => workflow.steps.reduce((count, step) => count + step.models.filter((slot) => keyOf(slot) === from).length, 0));
  return { slots: counts.reduce((sum, count) => sum + count, 0), workflows: counts.filter((count) => count > 0).length };
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

interface ReplaceModelDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workflows: readonly WorkflowDefinition[];
  readonly providers: readonly Provider[];
  /** A call is under way: Replace waits for it. */
  readonly busy: boolean;
  /** This Project scope: `workflows` are the project's overrides, the only ones it swaps in. */
  readonly projectScoped: boolean;
  /** The model to swap out and the slot to swap in, as `global.workflows.replaceModel` takes them. */
  readonly onReplace: (replacement: { readonly from: Model; readonly to: StepSlotConfig }) => void;
}

/** Swaps one used model for another across every workflow in scope, saying how many slots it touches before it does. */
export function ReplaceModelDialog({ open, onOpenChange, workflows, providers, busy, projectScoped, onReplace }: ReplaceModelDialogProps) {
  const description = projectScoped ? 'Swap one model for another in this project’s overrides.' : 'Swap one model for another in every workflow that uses it.';
  return (
    <Modal size="dialog" open={open} onOpenChange={onOpenChange} title="Replace model" description={description}>
      {open && <ReplaceModelBody workflows={workflows} providers={providers} busy={busy} onReplace={onReplace} onCancel={() => onOpenChange(false)} />}
    </Modal>
  );
}

/** `models` grouped by subscription, in the order `providers` lists them; a runner no subscription has goes last. */
function bySubscription(models: readonly Model[], providers: readonly Provider[]): readonly Model[] {
  const rank = (model: Model) => {
    const index = providers.findIndex((provider) => provider.runner === model.runner);
    return index === -1 ? providers.length : index;
  };
  return [...models].sort((a, b) => rank(a) - rank(b));
}

/** One model Select: each option its subscription's logo and the model, in the order given. */
function ModelSelect({ id, models, providers, value, onChange, placeholder }: {
  readonly id: string;
  readonly models: readonly Model[];
  readonly providers: readonly Provider[];
  readonly value: string;
  readonly onChange: (key: string) => void;
  readonly placeholder: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} className="w-full min-w-0"><SelectValue placeholder={placeholder} /></SelectTrigger>
      <SelectContent>
        {models.map((model) => {
          const labels = slotLabels(providers, model);
          return (
            <SelectItem key={keyOf(model)} value={keyOf(model)}>
              <BrandIcon name={labels.logo} />
              <span className="truncate">{labels.model}</span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

function ReplaceModelBody({ workflows, providers, busy, onReplace, onCancel }: Pick<ReplaceModelDialogProps, 'workflows' | 'providers' | 'busy' | 'onReplace'> & { readonly onCancel: () => void }) {
  const used = bySubscription(usedModels(workflows), providers);
  const offered = providers.flatMap((provider) => provider.models.map((model) => ({ runner: provider.runner, model: model.id })));
  const [from, setFrom] = useState(used[0] === undefined ? '' : keyOf(used[0]));
  const [to, setTo] = useState('');
  const [speed, setSpeed] = useState<'standard' | 'fast'>('standard');
  const affected = affectedBy(workflows, from);
  const fromModel = used.find((model) => keyOf(model) === from);
  const toModel = offered.find((model) => keyOf(model) === to);
  // Speed is offered only where the picked subscription has a fast mode; elsewhere the slot keeps the runner's own.
  const fast = providers.find((provider) => provider.runner === toModel?.runner)?.fast === true;
  const ready = !busy && fromModel !== undefined && toModel !== undefined && affected.slots > 0 && to !== from;
  const ids = { from: useId(), to: useId() };
  // No effort is sent: each replaced slot keeps its own.
  const replace = () => fromModel !== undefined && toModel !== undefined && onReplace({ from: fromModel, to: withSpeed(toModel, fast ? speed : 'standard') });
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Labelled label="From" htmlFor={ids.from}>
            <ModelSelect id={ids.from} models={used} providers={providers} value={from} onChange={setFrom} placeholder="No workflow uses a model yet" />
          </Labelled>
        </div>
        <ArrowRight aria-hidden="true" strokeWidth={2.5} className="mb-2 size-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <Labelled label="To" htmlFor={ids.to}>
            <ModelSelect id={ids.to} models={offered} providers={providers} value={to} onChange={setTo} placeholder="Pick a model" />
          </Labelled>
        </div>
      </div>
      {fast && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>Speed</span>
          <SpeedGroup value={speed} onChange={setSpeed} />
        </div>
      )}
      <p aria-live="polite" className="text-sm text-muted-foreground">Replaces {plural(affected.slots, 'slot')} across {plural(affected.workflows, 'workflow')}</p>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!ready} onClick={replace}>Replace</Button>
      </div>
    </div>
  );
}

// ── New workflow ────────────────────────────────────────────────────────────────────────────────────────────────

const KIND_OPTIONS = WORKFLOW_KINDS.map((kind) => ({ value: kind, label: KIND_LABEL[kind] }));
const BLANK = '';
/** A slug as the workflow contract names it: lowercase letters and digits, then `_` or `-` too. */
const SLUG = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * A new workflow: a copy of `template`'s steps, or none, under its own slug, title and kind. Only the definition's own
 * fields are copied, so a stored workflow's `id` and `builtIn` never reach the save.
 */
function newWorkflow(slug: string, title: string, kind: Kind, template: WorkflowDefinition | undefined): WorkflowDefinition {
  if (template !== undefined) return { slug, title, kind, usesWorktree: template.usesWorktree, onFailure: template.onFailure, steps: template.steps };
  return { slug, title, kind, usesWorktree: kind === 'delivery', onFailure: 'pause_owner', steps: [] };
}

interface NewWorkflowDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Every workflow there is: each can be started from, and their slugs are taken. */
  readonly workflows: readonly WorkflowDefinition[];
  readonly onCreate: (workflow: WorkflowDefinition) => void;
}

/** Name, a slug that follows the name until edited, Kind, and an optional workflow of that kind to start from. */
export function NewWorkflowDialog({ open, onOpenChange, workflows, onCreate }: NewWorkflowDialogProps) {
  return (
    <Modal size="dialog" open={open} onOpenChange={onOpenChange} title="New workflow" description="Name a new workflow, choose its kind and what it starts from.">
      {open && <NewWorkflowBody workflows={workflows} onCreate={onCreate} />}
    </Modal>
  );
}

function NewWorkflowBody({ workflows, onCreate }: Pick<NewWorkflowDialogProps, 'workflows' | 'onCreate'>) {
  const [title, setTitle] = useState('');
  const [typedSlug, setTypedSlug] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>('delivery');
  const [start, setStart] = useState(BLANK);
  const slug = typedSlug ?? (title.trim() === '' ? '' : slugify(title));
  const taken = workflows.some((workflow) => workflow.slug === slug);
  const invalid = slug !== '' && !SLUG.test(slug);
  const templates = workflows.filter((workflow) => workflow.kind === kind);
  const ids = { name: useId(), slug: useId(), start: useId() };
  const chooseKind = (next: string) => {
    setKind(WORKFLOW_KINDS.find((each) => each === next) ?? kind);
    setStart(BLANK);
  };
  const create = () => onCreate(newWorkflow(slug, title.trim(), kind, templates.find((workflow) => workflow.slug === start)));
  return (
    <div className="flex flex-col gap-4 p-4">
      <Labelled label="Name" htmlFor={ids.name}>
        <Input id={ids.name} value={title} onChange={(event) => setTitle(event.target.value)} />
      </Labelled>
      <Labelled label="Slug" htmlFor={ids.slug}>
        <Input id={ids.slug} className="font-mono" value={slug} aria-invalid={taken || invalid} onChange={(event) => setTypedSlug(event.target.value)} />
        {taken && <p role="alert" className="text-xs text-destructive">A workflow already uses this slug.</p>}
        {invalid && <p role="alert" className="text-xs text-destructive">Use lowercase letters and digits, then _ or -.</p>}
      </Labelled>
      <Labelled label="Kind">
        <SegmentedControl aria-label="Kind" items={KIND_OPTIONS} value={kind} onValueChange={chooseKind} />
      </Labelled>
      <Labelled label="Start from" htmlFor={ids.start}>
        <Select value={start === BLANK ? 'blank' : start} onValueChange={(value) => setStart(value === 'blank' ? BLANK : value)}>
          <SelectTrigger id={ids.start} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="blank">Blank</SelectItem>
            {templates.map((workflow) => <SelectItem key={workflow.slug} value={workflow.slug}>{workflow.title}</SelectItem>)}
          </SelectContent>
        </Select>
      </Labelled>
      <Button variant="primary" className="w-fit" disabled={title.trim() === '' || !SLUG.test(slug) || taken} onClick={create}>Create</Button>
    </div>
  );
}

// ── Confirm ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The kit's `danger` is red text on an outline; only a confirm dialog's own button is solid red. */
const SOLID_RED = 'border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80';
const CONFIRM = {
  reset: { title: 'Reset workflow', verb: 'Reset', variant: 'primary', solid: '', body: (name: string) => `Put “${name}” back to how Relay ships it? Your changes to it are lost.` },
  delete: { title: 'Delete workflow', verb: 'Delete', variant: 'danger', solid: SOLID_RED, body: (name: string) => `Delete “${name}”? Slices and tasks can no longer use it.` },
} as const;

interface ConfirmWorkflowDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** `reset` for a built-in, `delete` for a custom workflow. */
  readonly action: keyof typeof CONFIRM;
  readonly workflowTitle: string;
  readonly onConfirm: () => void;
}

/** Asks once before a built-in is reset or a custom workflow is deleted. */
export function ConfirmWorkflowDialog({ open, onOpenChange, action, workflowTitle, onConfirm }: ConfirmWorkflowDialogProps) {
  const copy = CONFIRM[action];
  return (
    <Modal size="dialog" open={open} onOpenChange={onOpenChange} title={copy.title} description="This can’t be undone.">
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm">{copy.body(workflowTitle)}</p>
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant={copy.variant} className={copy.solid} onClick={onConfirm}>{copy.verb}</Button>
        </div>
      </div>
    </Modal>
  );
}
