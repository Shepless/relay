import { isValidCron, parseCron, TRIGGER_EVENT_KINDS, type RenderedSurface, type RpcInput, type RpcOutput, type TriggerEventKind } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { useLastReady, useView } from '../transport/react';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Field, Input, Select, Textarea } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import { Sheet } from './relay/Templates';
import { CADENCES, cronToVisual, describeCron, nextCronRuns, utcText, visualToCron, WEEKDAYS, type VisualSchedule } from './trigger-schedule';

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
function NumberField({ label, value, min, max, onChange }: { readonly label: string; readonly value: number; readonly min: number; readonly max: number; readonly onChange: (value: number) => void }) {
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
    <Field label={label}>
      <Input type="number" inputMode="numeric" min={min} max={max} code value={draft} onChange={(event) => type(event.currentTarget.value)} onBlur={leave} />
    </Field>
  );
}

/** What the schedule will do: its words and cron while it is valid, its next UTC runs, or what is wrong with it. */
function SchedulePreview({ cron, custom }: { readonly cron: string | null; readonly custom: boolean }) {
  const parsed = useMemo(() => (cron === null ? null : parseCron(cron)), [cron]);
  const runs = useMemo(() => (cron === null ? [] : nextCronRuns(cron, Date.now(), 3)), [cron]);
  if (cron === null) return <span role="alert" className="text-destructive">Pick at least one day</span>;
  if (cron === '') return <>Minute hour day-of-month month day-of-week, in UTC</>;
  if (parsed?.ok !== true) return <OwnerSurface variant="inline" prefix="Check the schedule" failure={parsed?.error} />;
  return (
    <span role="status" className="flex flex-col gap-0.5">
      <span>{describeCron(cron)}{!custom && <> · <code className="font-mono">{cron}</code></>}</span>
      <span>Next {runs.map(utcText).join(' · ')}</span>
    </span>
  );
}

/** The Visual Schedule Builder: a cadence, its days and UTC time, or (Custom) the raw cron; both ways stay in step. */
function CronField({ schedule, onChange }: { readonly schedule: VisualSchedule; readonly onChange: (schedule: VisualSchedule) => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const { cadence } = schedule;
  const cron = visualToCron(schedule);
  const change = (more: Partial<VisualSchedule>) => onChange({ ...schedule, ...more });
  // Custom starts from the schedule being left; leaving it adopts what its text says, if that is a plain pattern.
  const setCadence = (next: string) => {
    const chosen = next as VisualSchedule['cadence'];
    if (chosen === 'custom') return change({ cadence: chosen, custom: cron ?? '' });
    const typed = cronToVisual(schedule.custom);
    change(cadence === 'custom' && typed.cadence !== 'custom' ? { ...typed, cadence: chosen } : { cadence: chosen });
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Pad the scrollport so the segments' 44px touch reach is not clipped while the bar stays compact. */}
      <div className="-my-1.5 overflow-x-auto py-1.5 scrollbar-none [&>div]:w-max [&>div]:max-w-none">
        <SegmentedControl aria-label="Repeats" size={phone ? 'touch' : 'sm'} items={CADENCES} value={cadence} onValueChange={setCadence} />
      </div>
      {cadence === 'weekly' && (
        <ToggleGroup type="multiple" aria-label="Days" className="flex w-full" value={schedule.days.map(String)} onValueChange={(days) => change({ days: days.map(Number) })}>
          {WEEKDAYS.map((day) => <ToggleGroupItem key={day.value} value={String(day.value)} className="h-7 min-w-0 flex-1 px-1 text-xs touch-target pointer-coarse:h-8">{day.label}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
      {cadence === 'custom' ? (
        <>
          <Field label="Cron expression">
            <Input placeholder="0 9 * * 1" code invalid={cron !== '' && !isValidCron(cron ?? '')} value={schedule.custom} onChange={(event) => change({ custom: event.currentTarget.value })} />
          </Field>
          <div className="small m-0 break-words text-muted-foreground"><SchedulePreview cron={cron} custom /></div>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            {cadence === 'monthly' && <NumberField label="Day of month" value={schedule.dayOfMonth} min={1} max={31} onChange={(dayOfMonth) => change({ dayOfMonth })} />}
            {cadence !== 'hourly' && <NumberField label="Hour (UTC)" value={schedule.hour} min={0} max={23} onChange={(hour) => change({ hour })} />}
            <NumberField label={cadence === 'hourly' ? 'Minute past the hour' : 'Minute'} value={schedule.minute} min={0} max={59} onChange={(minute) => change({ minute })} />
          </div>
          <div className="small m-0 break-words text-muted-foreground"><SchedulePreview cron={cron} custom={false} /></div>
        </>
      )}
    </div>
  );
}

function EventField({ value, onChange }: { readonly value: TriggerEventKind; readonly onChange: (kind: TriggerEventKind) => void }) {
  return (
    <Field label="Event">
      <Select aria-label="Event" value={value} options={TRIGGER_EVENT_KINDS.map((kind) => ({ value: kind, label: EVENT_LABEL[kind] }))} onValueChange={(kind) => onChange(kind as TriggerEventKind)} className="w-full" />
    </Field>
  );
}

/** The thinking workflows to start; the trigger's own, if it is no longer one, stays listed so opening the sheet never changes it. */
function WorkflowField({ value, workflows, onChange }: { readonly value: string; readonly workflows: readonly Workflows[]; readonly onChange: (slug: string) => void }) {
  const choices = value === '' || workflows.some((workflow) => workflow.slug === value) ? workflows : [...workflows, { slug: value, title: value }];
  return (
    <Field label="Workflow" {...(choices.length === 0 ? { hint: 'This project has no thinking workflow to start' } : {})}>
      <Select aria-label="Workflow" value={value} options={choices.map((workflow) => ({ value: workflow.slug, label: workflow.title }))} onValueChange={onChange} disabled={choices.length === 0} className="w-full" />
    </Field>
  );
}

/** A saved cooldown the presets lack (set by Lead) stays choosable, so opening the sheet never changes it. */
function CooldownField({ value, onChange }: { readonly value: string; readonly onChange: (cooldown: string) => void }) {
  const options = COOLDOWNS.some((option) => option.value === value) ? COOLDOWNS : [...COOLDOWNS, { value, label: `${Math.round(Number(value) / 60_000)} min` }];
  return (
    <Field label="Cooldown" hint="At least this long between runs">
      <Select aria-label="Cooldown" value={value} options={options} onValueChange={onChange} className="w-full" />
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
  readonly error: RenderedSurface | null;
  readonly onSave: (trigger: TriggerSave) => void;
  readonly onClose: () => void;
}

/** Add or change one trigger. Mounted per edit, so each opening starts from the trigger's saved values. */
export function TriggerSheet({ editing, prefill = null, workflows, busy, error, onSave, onClose }: TriggerSheetProps) {
  const form = useTriggerForm(editing, prefill, workflows);
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="form"
      title={editing === null ? 'Add trigger' : 'Edit trigger'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!form.valid || busy} onClick={() => onSave(form.toSave())}>{busy ? 'Saving…' : 'Save'}</Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4 px-4 py-4 md:px-6">
        <p className="small m-0 text-muted-foreground">Starts a thinking workflow by itself.</p>
        <Field label="Name" hint="Optional — defaults to the workflow's title">
          <Input maxLength={120} placeholder="Weekly architecture audit" value={form.name} onChange={(event) => form.setName(event.currentTarget.value)} />
        </Field>
        <SegmentedControl aria-label="Fires" items={FIRES} value={form.fires} onValueChange={(fires) => form.setFires(fires as Fires)} />
        {form.fires === 'event' ? <EventField value={form.eventKind} onChange={form.setEventKind} /> : <CronField schedule={form.schedule} onChange={form.setSchedule} />}
        <WorkflowField value={form.workflowSlug} workflows={workflows} onChange={form.setWorkflowSlug} />
        <Field label="Objective">
          <Textarea rows={4} placeholder="What the workflow should look into" value={form.objective} onChange={(event) => form.setObjective(event.currentTarget.value)} />
        </Field>
        <CooldownField value={form.cooldown} onChange={form.setCooldown} />
        {error !== null && <OwnerSurface variant="inline" surface={error} onRetry={form.valid && !busy ? () => onSave(form.toSave()) : undefined} />}
      </div>
    </Sheet>
  );
}
