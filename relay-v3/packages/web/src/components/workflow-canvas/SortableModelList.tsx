import { EFFORTS, type StepSlotConfig } from '@relay-v3/contract';
import { GripVertical, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Button } from '../../ui/button';
import { ButtonGroup } from '../../ui/button-group';
import { cn } from '../../ui/cn';
import { ModelPickerPanel, STANDARD_EFFORTS, type LeadRoute, type Provider } from '../ModelPicker';
import { modelBrandOf, ProviderLogo } from '../ProviderLogo';

type Effort = (typeof EFFORTS)[number];
type StoredEffort = Exclude<Effort, 'default'>;
type Speed = 'standard' | 'fast';

const DEFAULT_EFFORT = { value: 'default', label: 'Default' } as const;
const SPEED_OPTIONS: readonly { readonly value: Speed; readonly label: string }[] = [{ value: 'standard', label: 'Standard' }, { value: 'fast', label: 'Fast' }];

/** An effort a slot stores: `default` is the runner's own, which a slot says by storing none. */
const isEffort = (value: string): value is StoredEffort => value !== 'default' && (EFFORTS as readonly string[]).includes(value);

const pickOf = (slot: StepSlotConfig) => ({ runner: slot.runner, model: slot.model });
const effortOf = (slot: StepSlotConfig) => (slot.effort === undefined ? {} : { effort: slot.effort });
const speedOf = (slot: StepSlotConfig) => (slot.speed === undefined ? {} : { speed: slot.speed });

/** `slot` with an effort, or none for the runner's default (`default`, or one Relay does not store). */
const withEffort = (slot: StepSlotConfig, effort: string): StepSlotConfig => ({ ...pickOf(slot), ...speedOf(slot), ...(isEffort(effort) ? { effort } : {}) });

/** `slot` with a speed; Standard is the runner's default, so it is left out. */
export const withSpeed = (slot: StepSlotConfig, speed: Speed): StepSlotConfig => ({ ...pickOf(slot), ...effortOf(slot), ...(speed === 'fast' ? { speed } : {}) });

/** `slot` on `provider`: an effort it does not advertise, or a fast mode it does not offer, is dropped. */
const fittedTo = (provider: Provider | undefined, slot: StepSlotConfig): StepSlotConfig => ({
  ...pickOf(slot),
  ...(effortOptions(provider).some((option) => option.value === slot.effort) ? effortOf(slot) : {}),
  ...(provider?.fast === true ? speedOf(slot) : {}),
});

/** A slot as the model picker reads it: an omitted effort is `default`. */
const routeOfSlot = (slot: StepSlotConfig): LeadRoute => ({ runner: slot.runner, model: slot.model, effort: slot.effort ?? 'default' });

/**
 * The model picker for a workflow slot: providers and models only. Effort lives in `SlotTuning` alone, so the panel is
 * given no efforts (its Reasoning column then shows nothing) and a pick keeps the slot's own effort and speed where the
 * picked subscription offers them.
 */
export function SlotModelPicker({ providers, slot, inStack, onPick }: {
  readonly providers: readonly Provider[];
  /** The slot being changed, or undefined when one is being added. */
  readonly slot: StepSlotConfig | undefined;
  readonly inStack: readonly StepSlotConfig[];
  readonly onPick: (slot: StepSlotConfig) => void;
}) {
  const modelsOnly = useMemo(() => providers.map((provider) => ({ ...provider, efforts: [] })), [providers]);
  const route = slot === undefined ? { runner: providers[0]?.runner ?? '', model: '', effort: 'default' } : routeOfSlot(slot);
  return (
    <ModelPickerPanel
      providers={modelsOnly} route={route} inStack={inStack}
      onChange={(picked) => onPick(fittedTo(providers.find((each) => each.runner === picked.runner), { ...(slot ?? {}), runner: picked.runner, model: picked.model }))}
    />
  );
}

/** A picker route as a slot. */
export const slotOfRoute = (route: LeadRoute): StepSlotConfig => withEffort({ runner: route.runner, model: route.model }, route.effort);

/** What a slot reads as: its model's label and its subscription's, as the subscription advertised them. */
export function slotLabels(providers: readonly Provider[], slot: Pick<StepSlotConfig, 'runner' | 'model'>): { readonly model: string; readonly provider: string; readonly logo: string } {
  const provider = providers.find((each) => each.runner === slot.runner);
  const model = provider?.models.find((each) => each.id === slot.model)?.label ?? slot.model;
  return { model, provider: provider?.label ?? slot.runner, logo: modelBrandOf(`${model} ${slot.model}`, provider?.providerKey ?? slot.runner) };
}

/** A slot's Speed group alone: Replace model offers it beside its picker. */
export function SpeedGroup({ value, onChange }: { readonly value: Speed; readonly onChange: (speed: Speed) => void }) {
  return <ButtonGroup label="Speed" options={SPEED_OPTIONS} value={value} onChange={onChange} />;
}

const capitalised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** `Default`, then the efforts the slot's subscription advertises (else Relay's own) that a slot can store. */
function effortOptions(provider: Provider | undefined): readonly { readonly value: Effort; readonly label: string }[] {
  const advertised = (provider?.efforts ?? STANDARD_EFFORTS).flatMap((effort) => (isEffort(effort.id) ? [{ value: effort.id, label: capitalised(effort.label) }] : []));
  return [DEFAULT_EFFORT, ...advertised];
}

/** A slot's Effort and, only when its subscription advertises a fast mode, Speed: each label beside its own group on its own row. */
export function SlotTuning({ slot, providers, onChange }: { readonly slot: StepSlotConfig; readonly providers: readonly Provider[]; readonly onChange: (slot: StepSlotConfig) => void }) {
  const provider = providers.find((each) => each.runner === slot.runner);
  const efforts = effortOptions(provider);
  // a saved effort the subscription does not advertise runs as its default, so Default reads as chosen
  const effort = efforts.find((option) => option.value === slot.effort)?.value ?? 'default';
  return (
    <div className="grid grid-cols-[44px_auto] items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
      <span>Effort</span>
      <ButtonGroup label="Effort" options={efforts} value={effort} onChange={(effort) => onChange(withEffort(slot, effort))} />
      {provider?.fast === true && (
        <>
          <span>Speed</span>
          <SpeedGroup value={slot.speed ?? 'standard'} onChange={(speed) => onChange(withSpeed(slot, speed))} />
        </>
      )}
    </div>
  );
}

interface Drag {
  readonly from: number;
  /** Where the dragged slot would land: before row `before` (0…length). */
  readonly before: number;
  readonly x: number;
  readonly y: number;
}

/** The row a pointer at `y` drops before: the count of rows whose middle is above it. */
function dropBefore(rows: readonly (HTMLElement | null)[], y: number): number {
  return rows.filter((row) => {
    const box = row?.getBoundingClientRect();
    return box !== undefined && box.top + box.height / 2 < y;
  }).length;
}

/** The rank a slot dragged from `from` and dropped before row `before` ends at, once it has left its own place. */
const rankAfter = (from: number, before: number): number => (before > from ? before - 1 : before);

/**
 * A pointer drag of one row by its grip: a ghost of the row follows the pointer, a line marks where it will land, and
 * release moves it. Window listeners (not pointer capture) follow the pointer, so touch and mouse behave the same.
 */
function useRowDrag(rows: RefObject<(HTMLElement | null)[]>, onMove: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const current = useRef<Drag | null>(null);
  const update = (next: Drag | null) => {
    current.current = next;
    setDrag(next);
  };
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return undefined;
    const move = (event: PointerEvent) => {
      const was = current.current;
      if (was !== null) update({ ...was, x: event.clientX, y: event.clientY, before: dropBefore(rows.current, event.clientY) });
    };
    const drop = () => {
      const done = current.current;
      update(null);
      if (done === null) return;
      const to = rankAfter(done.from, done.before);
      if (to !== done.from) onMove(done.from, to);
    };
    /** A drag the browser or OS cancelled moves nothing. */
    const abort = () => update(null);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', abort);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', abort);
    };
  }, [dragging, rows, onMove]);
  /** Starts a drag from the primary button (or a touch) only; true when it started. */
  const start = (from: number, event: ReactPointerEvent): boolean => {
    if (event.button !== 0) return false;
    event.preventDefault();
    update({ from, before: from, x: event.clientX, y: event.clientY });
    return true;
  };
  return { drag, start };
}

interface SortableModelListProps {
  readonly slots: readonly StepSlotConfig[];
  readonly providers: readonly Provider[];
  /** A slot moved from rank `from` to rank `to` (0-based, `to` counted once it has left its place). */
  readonly onMove: (from: number, to: number) => void;
  /** The whole list, after a slot was added, changed or removed. */
  readonly onChange: (slots: readonly StepSlotConfig[]) => void;
}

/**
 * A step's fallback models in rank order. Each row drags by its grip (Arrow Up/Down on the grip move it too) with a
 * ghost and a drop line; Change and `+ Add model` open one inline `ModelPickerPanel`, which closes on a pick (the
 * model replaced, or appended) and gives `+ Add model` back.
 */
export function SortableModelList({ slots, providers, onMove, onChange }: SortableModelListProps) {
  const rows = useRef<(HTMLElement | null)[]>([]);
  const { drag, start } = useRowDrag(rows, onMove);
  const [editing, setEditing] = useState<number | 'add' | null>(null);
  /** Counts each time the picker opens on a new target, so it remounts on that target's provider. */
  const [session, setSession] = useState(0);
  const edit = (target: number | 'add' | null) => {
    setEditing(target);
    setSession((count) => count + 1);
  };
  const editedSlot = typeof editing === 'number' ? slots[editing] : undefined;
  const replaceAt = (index: number, slot: StepSlotConfig) => onChange(slots.map((each, at) => (at === index ? slot : each)));
  const pick = (slot: StepSlotConfig) => {
    setEditing(null);
    if (typeof editing === 'number') replaceAt(editing, slot);
    else onChange([...slots, slot]);
  };
  const remove = (index: number) => {
    setEditing(null);
    onChange(slots.filter((_, at) => at !== index));
  };
  const keyMove = (index: number, event: KeyboardEvent) => {
    const to = index + (event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0);
    if (to === index || to < 0 || to >= slots.length) return;
    event.preventDefault();
    setEditing(null);
    onMove(index, to);
  };
  const ghost = drag === null ? undefined : slots[drag.from];
  return (
    <div className="flex flex-col gap-2">
      <ol aria-label="Models" className="flex flex-col">
        {slots.map((slot, index) => (
          <li key={`${slot.runner}/${slot.model}/${index}`} ref={(row) => { rows.current[index] = row; }} className="relative py-1">
            {drag?.before === index && drag.from !== index && drag.from + 1 !== index && <DropLine />}
            <SlotRow
              slot={slot} rank={index + 1} providers={providers} dragged={drag?.from === index} editing={editing === index}
              onGrip={(event) => start(index, event) && setEditing(null)} onGripKey={(event) => keyMove(index, event)}
              onChangeModel={() => edit(editing === index ? null : index)} onRemove={() => remove(index)} onTune={(next) => replaceAt(index, next)}
            />
          </li>
        ))}
        {drag !== null && drag.before === slots.length && drag.from !== slots.length - 1 && <li className="relative h-1"><DropLine /></li>}
      </ol>
      {editing === null ? (
        <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => edit('add')}>
          <Plus /> Add model
        </Button>
      ) : (
        <div className="flex flex-col overflow-hidden rounded-md border">
          <SlotModelPicker key={session} providers={providers} slot={editedSlot} inStack={slots} onPick={pick} />
          <Button type="button" size="sm" className="m-2 self-end" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
        </div>
      )}
      {drag !== null && ghost !== undefined && (
        <div data-slot="drag-ghost" aria-hidden="true" style={{ left: drag.x, top: drag.y }} className="pointer-events-none fixed z-50 w-64 -translate-y-1/2 rounded-md border border-primary bg-card px-2 py-1.5 opacity-90 shadow-lg">
          <SlotName slot={ghost} rank={drag.from + 1} providers={providers} />
        </div>
      )}
    </div>
  );
}

/** Where the dragged slot will land: a highlight line along the top of the row it drops before. */
const DropLine = () => <span data-slot="drop-indicator" aria-hidden="true" className="absolute inset-x-0 -top-px h-0.5 rounded-full bg-primary" />;

function SlotName({ slot, rank, providers }: { readonly slot: StepSlotConfig; readonly rank: number; readonly providers: readonly Provider[] }) {
  const labels = slotLabels(providers, slot);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums">{rank}</span>
      <ProviderLogo provider={labels.logo} />
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="truncate text-sm font-medium">{labels.model}</span>
        <span className="truncate text-[11px] text-muted-foreground">{labels.provider}</span>
      </span>
    </span>
  );
}

interface SlotRowProps {
  readonly slot: StepSlotConfig;
  readonly rank: number;
  readonly providers: readonly Provider[];
  readonly dragged: boolean;
  readonly editing: boolean;
  readonly onGrip: (event: ReactPointerEvent) => void;
  readonly onGripKey: (event: KeyboardEvent) => void;
  readonly onChangeModel: () => void;
  readonly onRemove: () => void;
  readonly onTune: (slot: StepSlotConfig) => void;
}

/** Row 1: grip · rank · logo · name and provider · Change · remove. Row 2: Effort and Speed, indented to the name. */
function SlotRow({ slot, rank, providers, dragged, editing, onGrip, onGripKey, onChangeModel, onRemove, onTune }: SlotRowProps) {
  const name = slotLabels(providers, slot).model;
  return (
    <div className={cn('flex flex-col gap-2 rounded-md border bg-card p-2', dragged && 'opacity-40', editing && 'border-primary')}>
      <div className="flex items-center gap-1">
        <button
          type="button" aria-label={`Drag ${name} to reorder`} aria-roledescription="sortable" onPointerDown={onGrip} onKeyDown={onGripKey}
          className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 active:cursor-grabbing"
        >
          <GripVertical className="size-4" />
        </button>
        <SlotName slot={slot} rank={rank} providers={providers} />
        <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" aria-expanded={editing} onClick={onChangeModel}>Change</Button>
        <Button type="button" variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-destructive" aria-label={`Remove ${name}`} onClick={onRemove}>
          <Trash2 />
        </Button>
      </div>
      <div className="pl-12">
        <SlotTuning slot={slot} providers={providers} onChange={onTune} />
      </div>
    </div>
  );
}
