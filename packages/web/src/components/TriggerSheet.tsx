import { isValidCron, parseCron, TRIGGER_EVENT_KINDS, type RpcInput, type RpcOutput, type TriggerEventKind } from '@relay-v3/contract';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { CADENCES, cronToVisual, describeCron, nextCronRuns, visualToCron, WEEKDAYS, type VisualSchedule } from './trigger-schedule';

export type Trigger = RpcOutput<'triggers.list'>['triggers'][number];
export type TriggerSave = RpcInput<'triggers.save'>;
/** What a new trigger's sheet starts from instead of blanks (a starter example); nothing is saved until the owner says so. */
export type TriggerPrefill = Pick<Trigger, 'name' | 'eventKind' | 'cron' | 'workflowSlug' | 'objective' | 'cooldownMs'>;

export const EVENT_LABEL: Readonly<Record<TriggerEventKind, string>> = {
  baseline_failed: 'The baseline check fails',
  preview_unhealthy: 'The preview turns unhealthy',
  release_shipped: 'A release ships',
};

type Fires = 'event' | 'cron';
const FIRES: readonly { readonly value: Fires; readonly label: string }[] = [{ value: 'event', label: 'On an event' }, { value: 'cron', label: 'On a schedule' }];
/** A new schedule starts at 09:00 UTC every day. */
const DEFAULT_CRON = '0 9 * * *';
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

/** The thinking workflows in effect for the project: the only ones a trigger may start. */
export function useThinkingWorkflows(projectId: string): readonly Workflows[] {
  const rows = useLastReady(useView({ name: 'projectWorkflows', projectId }))?.workflows;
  return useMemo(() => rows?.flatMap(({ workflow }) => (workflow.kind === 'thinking' ? [{ slug: workflow.slug, title: workflow.title }] : [])) ?? [], [rows]);
}

interface Values {
  readonly name: string;
  readonly fires: Fires;
  readonly eventKind: TriggerEventKind;
  readonly schedule: VisualSchedule;
  readonly workflowSlug: string;
  readonly objective: string;
  readonly cooldown: string;
}

/** A trigger's values as the sheet starts from them: the saved ones, a starter's, or a new trigger's blanks. */
function startingValues(from: TriggerPrefill | null, workflows: readonly Workflows[]): Values {
  if (from === null) return { name: '', fires: 'event', eventKind: TRIGGER_EVENT_KINDS[0], schedule: cronToVisual(DEFAULT_CRON), workflowSlug: workflows[0]?.slug ?? '', objective: '', cooldown: '0' };
  return {
    name: from.name, fires: from.cron === null ? 'event' : 'cron', eventKind: from.eventKind ?? TRIGGER_EVENT_KINDS[0], schedule: cronToVisual(from.cron ?? DEFAULT_CRON),
    workflowSlug: from.workflowSlug, objective: from.objective, cooldown: String(from.cooldownMs),
  };
}

/** The owner's edit of one trigger, from the trigger's saved values (or a starter's, or a blank one). */
function useTriggerForm(editing: Trigger | null, prefill: TriggerPrefill | null, workflows: readonly Workflows[]) {
  const [start] = useState(() => startingValues(editing ?? prefill, workflows));
  const [name, setName] = useState(start.name);
  const [fires, setFires] = useState<Fires>(start.fires);
  const [eventKind, setEventKind] = useState<TriggerEventKind>(start.eventKind);
  const [schedule, setSchedule] = useState(start.schedule);
  const cron = visualToCron(schedule) ?? '';
  const [chosenSlug, setWorkflowSlug] = useState(start.workflowSlug);
  // A new trigger opened before the workflows view arrived defaults to the first one as soon as it does.
  const workflowSlug = chosenSlug || (editing === null ? (workflows[0]?.slug ?? '') : '');
  const [objective, setObjective] = useState(start.objective);
  const [cooldown, setCooldown] = useState(start.cooldown);
  const valid = workflowSlug !== '' && objective.trim() !== '' && (fires === 'event' || isValidCron(cron));
  const toSave = (): TriggerSave => {
    const common = { ...(editing === null ? {} : { triggerId: editing.triggerId }), name: name.trim(), workflowSlug, objective: objective.trim(), cooldownMs: Number(cooldown) };
    return fires === 'event' ? { on: 'event', eventKind, ...common } : { on: 'cron', cron, ...common };
  };
  return { name, setName, fires, setFires, eventKind, setEventKind, schedule, setSchedule, workflowSlug, setWorkflowSlug, objective, setObjective, cooldown, setCooldown, valid, toSave };
}

const wholeNumber = (text: string): number | null => (/^\d{1,3}$/.test(text) ? Number(text) : null);

/**
 * A bounded whole-number input. The owner's text is kept as typed so a digit can be cleared and retyped;
 * only an in-range number is committed while typing, and leaving the field clamps it or restores the last value.
 */
function NumberField({ label, id, value, min, max, onChange }: { readonly label: string; readonly id: string; readonly value: number; readonly min: number; readonly max: number; readonly onChange: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  const [shown, setShown] = useState(value);
  // A value set from outside (a committed edit, or Custom read back into the builder) replaces the draft.
  if (shown !== value) {
    setShown(value);
    setDraft(String(value));
  }
  const type = (text: string) => {
    setDraft(text);
    const next = wholeNumber(text);
    if (next !== null && next >= min && next <= max) onChange(next);
  };
  const leave = () => {
    const next = wholeNumber(draft);
    const settled = next === null ? value : Math.min(max, Math.max(min, next));
    setDraft(String(settled));
    if (settled !== value) onChange(settled);
  };
  return (
    <Field label={label} htmlFor={id}>
      <Input id={id} type="number" inputMode="numeric" min={min} max={max} className="font-mono" value={draft} onChange={(event) => type(event.currentTarget.value)} onBlur={leave} />
    </Field>
  );
}

/** What the schedule will do: its words and cron while it is valid, its next UTC runs, or what is wrong with it. */
function SchedulePreview({ cron, custom }: { readonly cron: string | null; readonly custom: boolean }) {
  const parsed = useMemo(() => (cron === null ? null : parseCron(cron)), [cron]);
  const runs = useMemo(() => (cron === null ? [] : nextCronRuns(cron, Date.now(), 3)), [cron]);
  if (cron === null) return <span role="alert" className="text-destructive">Pick at least one day</span>;
  if (cron === '') return <>Minute hour day-of-month month day-of-week, in UTC</>;
  if (parsed?.ok !== true) return <span role="alert" className="text-destructive">{parsed?.error}</span>;
  return (
    <span role="status" className="flex flex-col gap-0.5">
      <span>{describeCron(cron)}{!custom && <> · <code className="font-mono">{cron}</code></>}</span>
      <span>Next {runs.map(utcText).join(' · ')}</span>
    </span>
  );
}

/** The Visual Schedule Builder: a cadence, its days and UTC time, or (Custom) the raw cron; both ways stay in step. */
function CronField({ id, schedule, onChange }: { readonly id: string; readonly schedule: VisualSchedule; readonly onChange: (schedule: VisualSchedule) => void }) {
  const { cadence } = schedule;
  const cron = visualToCron(schedule);
  const change = (more: Partial<VisualSchedule>) => onChange({ ...schedule, ...more });
  // Custom starts from the schedule being left; leaving it adopts what its text says, if that is a plain pattern.
  const setCadence = (next: VisualSchedule['cadence']) => {
    if (next === 'custom') return change({ cadence: next, custom: cron ?? '' });
    const typed = cronToVisual(schedule.custom);
    change(cadence === 'custom' && typed.cadence !== 'custom' ? { ...typed, cadence: next } : { cadence: next });
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ButtonGroup label="Repeats" options={CADENCES} value={cadence} onChange={setCadence} fill />
      {cadence === 'weekly' && (
        <ToggleGroup type="multiple" aria-label="Days" className="flex w-full" value={schedule.days.map(String)} onValueChange={(days) => change({ days: days.map(Number) })}>
          {WEEKDAYS.map((day) => <ToggleGroupItem key={day.value} value={String(day.value)} className="h-7 min-w-0 flex-1 px-1 text-xs">{day.label}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
      {cadence === 'custom' ? (
        <Field label="Cron expression" htmlFor={id} hint={<SchedulePreview cron={cron} custom />}>
          <Input id={id} placeholder="0 9 * * 1" className="font-mono" aria-invalid={cron !== '' && !isValidCron(cron ?? '')} value={schedule.custom} onChange={(event) => change({ custom: event.currentTarget.value })} />
        </Field>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            {cadence === 'monthly' && <NumberField label="Day of month" id={`${id}-day`} value={schedule.dayOfMonth} min={1} max={31} onChange={(dayOfMonth) => change({ dayOfMonth })} />}
            {cadence !== 'hourly' && <NumberField label="Hour (UTC)" id={`${id}-hour`} value={schedule.hour} min={0} max={23} onChange={(hour) => change({ hour })} />}
            <NumberField label={cadence === 'hourly' ? 'Minute past the hour' : 'Minute'} id={`${id}-minute`} value={schedule.minute} min={0} max={59} onChange={(minute) => change({ minute })} />
          </div>
          <p className="text-xs break-words text-muted-foreground"><SchedulePreview cron={cron} custom={false} /></p>
        </>
      )}
    </div>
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
  /** What a new trigger starts from (a starter example); ignored when editing. */
  readonly prefill?: TriggerPrefill | null;
  /** The thinking workflows a trigger may start. */
  readonly workflows: readonly Workflows[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onSave: (trigger: TriggerSave) => void;
  readonly onClose: () => void;
}

/** Add or change one trigger. Mounted per edit, so each opening starts from the trigger's saved values. */
export function TriggerSheet({ editing, prefill = null, workflows, busy, error, onSave, onClose }: TriggerSheetProps) {
  const ids = useId();
  const form = useTriggerForm(editing, prefill, workflows);
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="min-w-0 overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{editing === null ? 'Add trigger' : 'Edit trigger'}</SheetTitle>
          <SheetDescription>Starts a thinking workflow by itself.</SheetDescription>
        </SheetHeader>
        <div className="flex min-w-0 flex-1 flex-col gap-4 px-4">
          <Field label="Name" htmlFor={`${ids}-name`} hint="Optional — defaults to the workflow's title">
            <Input id={`${ids}-name`} maxLength={120} placeholder="Weekly architecture audit" value={form.name} onChange={(event) => form.setName(event.currentTarget.value)} />
          </Field>
          <ButtonGroup label="Fires" options={FIRES} value={form.fires} onChange={form.setFires} fill />
          {form.fires === 'event' ? <EventField id={`${ids}-event`} value={form.eventKind} onChange={form.setEventKind} /> : <CronField id={`${ids}-cron`} schedule={form.schedule} onChange={form.setSchedule} />}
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
