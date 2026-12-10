import { isValidCron, nextCronRun, parseCron, TRIGGER_EVENT_KINDS, type RpcInput, type RpcOutput, type TriggerEventKind } from '@relay-v3/contract';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';

export type Trigger = RpcOutput<'triggers.list'>['triggers'][number];
export type TriggerSave = RpcInput<'triggers.save'>;

export const EVENT_LABEL: Readonly<Record<TriggerEventKind, string>> = {
  baseline_failed: 'The baseline check fails',
  preview_unhealthy: 'The preview turns unhealthy',
  release_shipped: 'A release ships',
};

type Fires = 'event' | 'cron';
const FIRES: readonly { readonly value: Fires; readonly label: string }[] = [{ value: 'event', label: 'On an event' }, { value: 'cron', label: 'On a schedule' }];
const COOLDOWNS: readonly { readonly value: string; readonly label: string }[] = [
  { value: '0', label: 'None' }, { value: '900000', label: '15 min' }, { value: '3600000', label: '1 hour' }, { value: '21600000', label: '6 hours' }, { value: '86400000', label: '1 day' },
];

/** `2026-12-11 09:00 UTC`: a cron's next run is always read in UTC, as the schedule is. */
const utcText = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function Field({ label, htmlFor, hint, children }: { readonly label: string; readonly htmlFor?: string; readonly hint?: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium">{label}</label>
      {children}
      {hint !== undefined && <p className="text-xs break-words text-muted-foreground">{hint}</p>}
    </div>
  );
}

interface Workflows {
  readonly slug: string;
  readonly title: string;
}

interface Values {
  readonly fires: Fires;
  readonly eventKind: TriggerEventKind;
  readonly cron: string;
  readonly workflowSlug: string;
  readonly objective: string;
  readonly cooldown: string;
}

/** A trigger's values as the sheet starts from them: the saved ones, or a new trigger's blanks. */
function startingValues(editing: Trigger | null, workflows: readonly Workflows[]): Values {
  if (editing === null) return { fires: 'event', eventKind: TRIGGER_EVENT_KINDS[0], cron: '', workflowSlug: workflows[0]?.slug ?? '', objective: '', cooldown: '0' };
  return {
    fires: editing.cron === null ? 'event' : 'cron', eventKind: editing.eventKind ?? TRIGGER_EVENT_KINDS[0], cron: editing.cron ?? '',
    workflowSlug: editing.workflowSlug, objective: editing.objective, cooldown: String(editing.cooldownMs),
  };
}

/** The owner's edit of one trigger, from the trigger's saved values (or a blank one). */
function useTriggerForm(editing: Trigger | null, workflows: readonly Workflows[]) {
  const [start] = useState(() => startingValues(editing, workflows));
  const [fires, setFires] = useState<Fires>(start.fires);
  const [eventKind, setEventKind] = useState<TriggerEventKind>(start.eventKind);
  const [cron, setCron] = useState(start.cron);
  const [chosenSlug, setWorkflowSlug] = useState(start.workflowSlug);
  // A new trigger opened before the workflows view arrived defaults to the first one as soon as it does.
  const workflowSlug = chosenSlug || (editing === null ? (workflows[0]?.slug ?? '') : '');
  const [objective, setObjective] = useState(start.objective);
  const [cooldown, setCooldown] = useState(start.cooldown);
  const valid = workflowSlug !== '' && objective.trim() !== '' && (fires === 'event' || isValidCron(cron));
  const toSave = (): TriggerSave => {
    const common = { ...(editing === null ? {} : { triggerId: editing.triggerId }), workflowSlug, objective: objective.trim(), cooldownMs: Number(cooldown) };
    return fires === 'event' ? { on: 'event', eventKind, ...common } : { on: 'cron', cron: cron.trim(), ...common };
  };
  return { fires, setFires, eventKind, setEventKind, cron, setCron, workflowSlug, setWorkflowSlug, objective, setObjective, cooldown, setCooldown, valid, toSave };
}

/** A cron field: its live check, and the next UTC run while it parses. */
function CronField({ id, cron, onChange }: { readonly id: string; readonly cron: string; readonly onChange: (cron: string) => void }) {
  const parsed = useMemo(() => parseCron(cron), [cron]);
  const next = useMemo(() => (parsed.ok ? nextCronRun(parsed.schedule, Date.now()) : null), [parsed]);
  const blank = cron.trim() === '';
  let hint: ReactNode = 'Minute hour day-of-month month day-of-week, in UTC';
  if (!blank && !parsed.ok) hint = <span role="alert" className="text-destructive">{parsed.error}</span>;
  else if (!blank && next !== null) hint = <span role="status">Next run {utcText(next)}</span>;
  return (
    <Field label="Cron expression" htmlFor={id} hint={hint}>
      <Input id={id} placeholder="0 9 * * 1" className="font-mono" aria-invalid={!blank && !parsed.ok} value={cron} onChange={(event) => onChange(event.currentTarget.value)} />
    </Field>
  );
}

function EventField({ id, value, onChange }: { readonly id: string; readonly value: TriggerEventKind; readonly onChange: (kind: TriggerEventKind) => void }) {
  return (
    <Field label="Event" htmlFor={id}>
      <Select value={value} onValueChange={(kind) => onChange(kind as TriggerEventKind)}>
        <SelectTrigger id={id} className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TRIGGER_EVENT_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{EVENT_LABEL[kind]}</SelectItem>)}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** The thinking workflows to start; the trigger's own, if it is no longer one, stays listed so opening the sheet never changes it. */
function WorkflowField({ id, value, workflows, onChange }: { readonly id: string; readonly value: string; readonly workflows: readonly Workflows[]; readonly onChange: (slug: string) => void }) {
  const choices = value === '' || workflows.some((workflow) => workflow.slug === value) ? workflows : [...workflows, { slug: value, title: value }];
  return (
    <Field label="Workflow" htmlFor={id} hint={choices.length === 0 ? 'This project has no thinking workflow to start' : undefined}>
      <Select value={value} onValueChange={onChange} disabled={choices.length === 0}>
        <SelectTrigger id={id} className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((workflow) => <SelectItem key={workflow.slug} value={workflow.slug}>{workflow.title}</SelectItem>)}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** A saved cooldown the presets lack (set by Lead) stays choosable, so opening the sheet never changes it. */
function CooldownField({ value, onChange }: { readonly value: string; readonly onChange: (cooldown: string) => void }) {
  const options = COOLDOWNS.some((option) => option.value === value) ? COOLDOWNS : [...COOLDOWNS, { value, label: `${Math.round(Number(value) / 60_000)} min` }];
  return (
    <Field label="Cooldown" hint="At least this long between runs">
      <ButtonGroup label="Cooldown" options={options} value={value} onChange={onChange} fill />
    </Field>
  );
}

interface TriggerSheetProps {
  /** The trigger being changed; null adds one. */
  readonly editing: Trigger | null;
  /** The thinking workflows a trigger may start. */
  readonly workflows: readonly Workflows[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onSave: (trigger: TriggerSave) => void;
  readonly onClose: () => void;
}

/** Add or change one trigger. Mounted per edit, so each opening starts from the trigger's saved values. */
export function TriggerSheet({ editing, workflows, busy, error, onSave, onClose }: TriggerSheetProps) {
  const ids = useId();
  const form = useTriggerForm(editing, workflows);
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="min-w-0 overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{editing === null ? 'Add trigger' : 'Edit trigger'}</SheetTitle>
          <SheetDescription>Starts a thinking workflow by itself.</SheetDescription>
        </SheetHeader>
        <div className="flex min-w-0 flex-1 flex-col gap-4 px-4">
          <ButtonGroup label="Fires" options={FIRES} value={form.fires} onChange={form.setFires} fill />
          {form.fires === 'event' ? <EventField id={`${ids}-event`} value={form.eventKind} onChange={form.setEventKind} /> : <CronField id={`${ids}-cron`} cron={form.cron} onChange={form.setCron} />}
          <WorkflowField id={`${ids}-workflow`} value={form.workflowSlug} workflows={workflows} onChange={form.setWorkflowSlug} />
          <Field label="Objective" htmlFor={`${ids}-objective`}>
            <Textarea id={`${ids}-objective`} rows={4} placeholder="What the workflow should look into" value={form.objective} onChange={(event) => form.setObjective(event.currentTarget.value)} />
          </Field>
          <CooldownField value={form.cooldown} onChange={form.setCooldown} />
          {error !== null && <p role="alert" className="text-sm break-words text-destructive">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t px-4 py-3">
          <Button size="sm" variant="outline" onClick={onClose}>Cancel</Button>
          <Button size="sm" disabled={!form.valid || busy} onClick={() => onSave(form.toSave())}>{busy ? 'Saving…' : 'Save'}</Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
