import { WORKFLOW_KINDS, type StepSlotConfig, type WorkflowDefinition } from '@relay-v3/contract';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '../../ui/button';
import { ButtonGroup } from '../../ui/button-group';
import { Input } from '../../ui/input';
import { Modal } from '../../ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { ModelPickerPanel, type LeadRoute, type Provider } from '../ModelPicker';
import { slugify } from './workflow-model';
import { slotLabels, slotOfRoute, SpeedGroup, withSpeed } from './SortableModelList';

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

/** Each workflow with a slot on `from`, with the steps those slots are on. */
function affectedBy(workflows: readonly WorkflowDefinition[], from: string): readonly { readonly workflow: WorkflowDefinition; readonly steps: readonly string[]; readonly slots: number }[] {
  return workflows.flatMap((workflow) => {
    const steps = workflow.steps.filter((step) => step.models.some((slot) => keyOf(slot) === from));
    const slots = steps.reduce((count, step) => count + step.models.filter((slot) => keyOf(slot) === from).length, 0);
    return steps.length === 0 ? [] : [{ workflow, steps: steps.map((step) => step.step_name), slots }];
  });
}

interface ReplaceModelDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workflows: readonly WorkflowDefinition[];
  readonly providers: readonly Provider[];
  /** The model to swap out and the slot to swap in, as `global.workflows.replaceModel` takes them. */
  readonly onReplace: (replacement: { readonly from: Model; readonly to: StepSlotConfig }) => void;
}

/** Swaps one used model for another across every workflow, showing which slots it touches before it does. */
export function ReplaceModelDialog({ open, onOpenChange, workflows, providers, onReplace }: ReplaceModelDialogProps) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Replace model" description="Swap one model for another in every workflow that uses it.">
      {open && <ReplaceModelBody workflows={workflows} providers={providers} onReplace={onReplace} />}
    </Modal>
  );
}

function ReplaceModelBody({ workflows, providers, onReplace }: Pick<ReplaceModelDialogProps, 'workflows' | 'providers' | 'onReplace'>) {
  const used = usedModels(workflows);
  const [from, setFrom] = useState(used[0] === undefined ? '' : keyOf(used[0]));
  const [to, setTo] = useState<LeadRoute>({ runner: providers[0]?.runner ?? '', model: '', effort: 'default' });
  const [speed, setSpeed] = useState<'standard' | 'fast'>('standard');
  const affected = affectedBy(workflows, from);
  const slots = affected.reduce((count, each) => count + each.slots, 0);
  const ready = to.model !== '' && slots > 0 && keyOf(to) !== from;
  const fromId = useId();
  const fromModel = used.find((model) => keyOf(model) === from);
  const replace = () => fromModel !== undefined && onReplace({ from: fromModel, to: withSpeed(slotOfRoute(to), speed) });
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      <Labelled label="From" htmlFor={fromId}>
        <Select value={from} onValueChange={setFrom}>
          <SelectTrigger id={fromId} className="w-full sm:w-80"><SelectValue placeholder="No workflow uses a model yet" /></SelectTrigger>
          <SelectContent>
            {used.map((model) => {
              const labels = slotLabels(providers, model);
              return <SelectItem key={keyOf(model)} value={keyOf(model)}>{`${labels.model} · ${labels.provider}`}</SelectItem>;
            })}
          </SelectContent>
        </Select>
      </Labelled>
      <Labelled label="To">
        <div className="flex flex-col overflow-hidden rounded-md border sm:h-80">
          <ModelPickerPanel providers={providers} route={to} allowDefaultEffort onChange={setTo} />
        </div>
      </Labelled>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="w-11">Speed</span>
        <SpeedGroup value={speed} onChange={setSpeed} />
      </div>
      <section aria-live="polite" className="flex flex-col gap-1 text-sm">
        <p className="font-medium">{slots === 1 ? '1 slot' : `${slots} slots`} in {affected.length === 1 ? '1 workflow' : `${affected.length} workflows`}</p>
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {affected.map(({ workflow, steps }) => <li key={workflow.slug} className="truncate">{workflow.title}: {steps.join(', ')}</li>)}
        </ul>
      </section>
      <Button type="button" className="w-fit" disabled={!ready} onClick={replace}>Replace</Button>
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
    <Modal open={open} onOpenChange={onOpenChange} title="New workflow" description="Name a new workflow, choose its kind and what it starts from.">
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
  const chooseKind = (next: Kind) => {
    setKind(next);
    setStart(BLANK);
  };
  const create = () => onCreate(newWorkflow(slug, title.trim(), kind, templates.find((workflow) => workflow.slug === start)));
  return (
    <div className="flex flex-col gap-4 p-4 sm:max-w-md">
      <Labelled label="Name" htmlFor={ids.name}>
        <Input id={ids.name} value={title} onChange={(event) => setTitle(event.target.value)} />
      </Labelled>
      <Labelled label="Slug" htmlFor={ids.slug}>
        <Input id={ids.slug} className="font-mono" value={slug} aria-invalid={taken || invalid} onChange={(event) => setTypedSlug(event.target.value)} />
        {taken && <p role="alert" className="text-xs text-destructive">A workflow already uses this slug.</p>}
        {invalid && <p role="alert" className="text-xs text-destructive">Use lowercase letters and digits, then _ or -.</p>}
      </Labelled>
      <Labelled label="Kind">
        <ButtonGroup label="Kind" size="lg" options={KIND_OPTIONS} value={kind} onChange={chooseKind} />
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
      <Button type="button" className="w-fit" disabled={title.trim() === '' || !SLUG.test(slug) || taken} onClick={create}>Create</Button>
    </div>
  );
}

// ── Confirm ─────────────────────────────────────────────────────────────────────────────────────────────────────

const CONFIRM = {
  reset: { title: 'Reset workflow', verb: 'Reset', body: (name: string) => `Put “${name}” back to how Relay ships it? Your changes to it are lost.` },
  delete: { title: 'Delete workflow', verb: 'Delete', body: (name: string) => `Delete “${name}”? Slices and tasks can no longer use it.` },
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
    <Modal open={open} onOpenChange={onOpenChange} title={copy.title} description="This can’t be undone.">
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm">{copy.body(workflowTitle)}</p>
        <div className="flex gap-2">
          <Button type="button" variant="destructive" onClick={onConfirm}>{copy.verb}</Button>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
        </div>
      </div>
    </Modal>
  );
}
