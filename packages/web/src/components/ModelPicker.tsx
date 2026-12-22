import { EFFORTS, type AcpOptionValue, type RunnerKind } from '@relay-v3/contract';
import { useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import type { ModelRoute } from './chat-text';
import { Badge } from './relay/Badge';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider, modelBrandOf } from './relay/brands';
import { Button, ButtonGroup } from './relay/Button';
import { Icon } from './relay/Icon';
import { Sheet } from './relay/Templates';
import { UsageMeter } from './UsageMeter';

/** What Lead runs on: a subscription (its id is the runner), one of its models, and how hard it thinks (an effort value's id). */
export interface LeadRoute extends ModelRoute {
  readonly effort: string;
}

/** A signed-in subscription the owner can pick, with what its tool advertised. */
export interface Provider {
  readonly runner: RunnerKind;
  readonly label: string;
  /** Whose logo it wears (`claude`, `agy`, `codex`, `acp`): its subscription's provider key, never its id. */
  readonly providerKey: string;
  readonly models: readonly AcpOptionValue[];
  /** Its tool is being asked what it offers now. */
  readonly reading: boolean;
  /** How much of its quota is used, in percent: its fullest window in force; null when not known. */
  readonly usedPercent: number | null;
  /** The effort values it advertised, else `STANDARD_EFFORTS`. */
  readonly efforts: readonly AcpOptionValue[];
  /** Its tool advertises a fast mode (a speed option), so a workflow slot may ask for `fast`. */
  readonly fast?: boolean;
  /** Its tool advertises steering (`AcpCapabilities.steer`): a steer joins the running reply rather than interrupting it. */
  readonly steer?: boolean;
}

interface ModelPickerProps {
  readonly providers: readonly Provider[];
  /** The chat's own route, the one the pill shows. */
  readonly route: LeadRoute;
  /** Called only with a whole route: a provider is committed together with one of its models, never on its own. */
  readonly onChange: (route: LeadRoute) => void;
  /**
   * Given on a started chat: a pick is only held in the menu, and its footer's Switch (shown once the pick differs from
   * `route`) passes it on with `onChange`, switching that chat in place.
   */
  readonly switching?: boolean;
  /** The menu opened or closed: while open, the screen reads the models it does not have yet. */
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * Relay's own effort values, offered by a subscription that advertises none of its own: the ones every runner takes.
 * `default` is the picker's own choice, and `xhigh` and `max` show only where a subscription advertises them.
 */
export const STANDARD_EFFORTS: readonly AcpOptionValue[] = EFFORTS.filter((effort) => ['low', 'medium', 'high'].includes(effort)).map((effort) => ({ id: effort, label: effort }));

/** An effort a slot stores: `default` is the runner's own, which a slot says by storing none. */
export const isEffort = (value: string): value is Exclude<(typeof EFFORTS)[number], 'default'> => value !== 'default' && (EFFORTS as readonly string[]).includes(value);

/** How many of a provider's models show before "Show N more". */
const FOLDED = 6;

/** The pill's logo: the chosen subscription's, its runner id's while subscriptions load, or none while no provider is chosen yet. */
const PillLogo = ({ current, runner }: { readonly current: Provider | undefined; readonly runner: string }) =>
  runner === '' ? null : <BrandIcon name={brandOfProvider(current === undefined ? runner : current.providerKey)} size={14} />;
const labelOf = (values: readonly AcpOptionValue[], id: string): string => values.find((value) => value.id === id)?.label ?? id;

/** The effort kept on a move to a subscription offering `efforts`: the same one if it offers it, else `medium`, else its first. */
const effortFor = (efforts: readonly AcpOptionValue[], effort: string): string =>
  efforts.find((value) => value.id === effort)?.id ?? efforts.find((value) => value.id === 'medium')?.id ?? efforts[0]?.id ?? effort;

/** A route as the owner reads it: its model's and effort's labels as its subscription advertised them. */
export function routeLabels(providers: readonly Provider[], route: LeadRoute): { readonly model: string; readonly effort: string } {
  const provider = providers.find((each) => each.runner === route.runner);
  return {
    model: route.model === '' ? 'Choose a model' : labelOf(provider?.models ?? [], route.model),
    effort: labelOf(provider?.efforts ?? STANDARD_EFFORTS, route.effort),
  };
}

/** What `ModelPickerPanel` shows and does; the Lead pill passes the first three, Workflows the badges too. */
interface ModelPickerPanelProps {
  readonly providers: readonly Provider[];
  /** The route whose model and effort are checked; its provider's tab is active when the panel opens. */
  readonly route: LeadRoute;
  /** Called only with a whole route: a provider is committed together with one of its models, never on its own. */
  readonly onChange: (route: LeadRoute) => void;
  /** Offer a `Default` effort first (id `default`): the runner's own, as a workflow slot may leave it. */
  readonly allowDefaultEffort?: boolean;
  /** Models already in a step's stack, in rank order: each matching row shows its `#n`. */
  readonly inStack?: readonly ModelRoute[];
}

const DEFAULT_EFFORT: AcpOptionValue = { id: 'default', label: 'Default' };

/** The `Model · Effort` pill that opens the picker. A trigger's props (a Radix `asChild` hands them on) land on the button. */
function Pill({ current, route, labels, ...props }: ComponentProps<'button'> & { readonly current: Provider | undefined; readonly route: LeadRoute; readonly labels: ReturnType<typeof routeLabels> }) {
  return (
    <Button variant="ghost" size="sm" className="min-w-0 max-w-full shrink gap-1 px-2 text-xs font-normal md:max-w-[min(100%,18rem)]" aria-label="Model and effort" {...props}>
      <PillLogo current={current} runner={route.runner} />
      <span className="truncate font-medium">{labels.model}</span>
      <span className="text-muted-foreground @max-[12rem]/composer:hidden">·</span>
      <span className="shrink-0 text-muted-foreground capitalize @max-[12rem]/composer:hidden">{labels.effort}</span>
      <Icon name="chevron-down" size={12} className="text-muted-foreground" />
    </Button>
  );
}

/**
 * One compact `Model · Effort` pill over the shared `ModelPickerPanel`: a popover from `md` up, a bottom sheet below it.
 * It opens on the route's subscription, else the first. On a fresh chat a pick is passed on at once; on a started one
 * (`switching`) it waits for Switch.
 */
export function ModelPicker({ providers, route, onChange, onOpenChange, switching = false }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [held, setHeld] = useState<LeadRoute | null>(null);
  const phone = useMediaQuery(BELOW_MD);
  const content = useRef<HTMLDivElement>(null);
  const current = providers.find((provider) => provider.runner === route.runner);
  const pill = { current, route, labels: routeLabels(providers, route) };
  // a pick is held only while the chat is started: one held as it turns out empty is dropped, never left showing
  const pending = switching ? held : null;
  const toggle = (next: boolean) => {
    setOpen(next);
    setHeld(null);
    onOpenChange(next);
  };
  const switchTo = (next: LeadRoute) => {
    toggle(false);
    onChange(next);
  };
  const panel = <ModelPickerPanel providers={providers} route={pending ?? route} onChange={switching ? setHeld : onChange} />;
  const footer = switching ? <SwitchFooter stacked={phone} held={pending !== null && !sameRoute(pending, route) ? pending : null} onDone={() => toggle(false)} onSwitch={switchTo} /> : null;
  if (phone) {
    return (
      <>
        <Pill {...pill} aria-haspopup="dialog" aria-expanded={open} onClick={() => toggle(true)} />
        <Sheet open={open} onOpenChange={toggle} kind="picker" side="bottom" title="Model and effort" footer={footer}>
          {panel}
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Pill {...pill} />
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        align="start"
        side="top"
        // the popover itself takes focus: its first tab stop is a provider, whose tooltip would open with it
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus();
        }}
        className="flex max-h-[min(80vh,var(--radix-popover-content-available-height))] w-[29rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0 text-[13px]"
      >
        {panel}
        {footer}
      </PopoverContent>
    </Popover>
  );
}

/** Two routes name the same runner, model and effort. */
export const sameRoute = (a: LeadRoute, b: LeadRoute): boolean => a.runner === b.runner && a.model === b.model && a.effort === b.effort;

/**
 * A started chat's picker footer: the quiet cache cue, Done, and Switch while a pick differs from the chat's route.
 * Inline in the popover; stacked on a phone, the cue over touch-size buttons that share the width, where Done reads
 * Cancel once there is a held pick to drop.
 */
function SwitchFooter({ stacked, held, onDone, onSwitch }: { readonly stacked: boolean; readonly held: LeadRoute | null; readonly onDone: () => void; readonly onSwitch: (route: LeadRoute) => void }) {
  const compact = stacked ? undefined : 'h-6 px-2 text-xs';
  return (
    <div className={cn(stacked ? 'flex w-full flex-col items-stretch gap-2' : 'flex shrink-0 flex-row items-center gap-2 border-t px-3 py-1.5')}>
      <span className={cn('min-w-0 text-[11px] text-muted-foreground', !stacked && 'flex-1')}>Switching mid-chat rebuilds the prompt cache</span>
      <ButtonGroup stretch={stacked}>
        <Button variant={stacked ? 'outline' : 'ghost'} size={stacked ? 'md' : 'sm'} className={compact} onClick={onDone}>
          {stacked && held !== null ? 'Cancel' : 'Done'}
        </Button>
        {held !== null && (
          <Button variant="primary" size={stacked ? 'md' : 'sm'} className={compact} onClick={() => onSwitch(held)}>
            Switch
          </Button>
        )}
      </ButtonGroup>
    </div>
  );
}

/**
 * Three columns: a rail of signed-in subscriptions' logos (one active at a time), the active one's models with
 * "Show N more", and the chosen subscription's reasoning efforts, over the active one's bar of quota used. Below `md`
 * they stack, the rail and efforts as segmented tracks. Its host (a menu, a popover or a dialog) mounts it on open,
 * so it opens folded on the route's subscription.
 */
export function ModelPickerPanel({ providers, route, onChange, allowDefaultEffort = false, inStack = [] }: ModelPickerPanelProps) {
  const [tab, setTab] = useState(route.runner);
  const current = providers.find((provider) => provider.runner === route.runner);
  const active = providers.find((provider) => provider.runner === tab) ?? current ?? providers[0];
  const effortsOf = (provider: Provider | undefined) => {
    const efforts = provider?.efforts ?? STANDARD_EFFORTS;
    return allowDefaultEffort && !efforts.some((effort) => effort.id === DEFAULT_EFFORT.id) ? [DEFAULT_EFFORT, ...efforts] : efforts;
  };
  const pick = (provider: Provider, model: string) => onChange({ runner: provider.runner, model, effort: effortFor(effortsOf(provider), route.effort) });
  return (
    <div className="flex shrink-0 flex-col md:min-h-0 md:flex-1">
      <div className="flex shrink-0 flex-col md:min-h-0 md:flex-1 md:flex-row">
        <ProviderRail providers={providers} active={active?.runner} onTab={setTab} />
        <ModelColumn provider={active} route={route} inStack={inStack} onPick={pick} />
        <ReasoningColumn efforts={effortsOf(current)} chosen={route.effort} onChoose={(effort) => onChange({ ...route, effort })} />
      </div>
      {active !== undefined && <QuotaFooter provider={active} />}
    </div>
  );
}

/** The matte segmented track the rail and the efforts become below `md`; it scrolls sideways once its segments no longer fit. */
const PHONE_TRACK = 'max-md:flex max-md:gap-0.5 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:rounded-full max-md:border max-md:border-edge max-md:bg-track max-md:p-[3px]';
/** One segment of `PHONE_TRACK`: an even share of it, never narrower than its own words. */
const PHONE_SEGMENT = 'max-md:h-9 max-md:min-w-fit max-md:flex-1 max-md:justify-center max-md:rounded-full max-md:px-3 max-md:whitespace-nowrap';

/** One tab per signed-in subscription: a logo rail with a highlight bar on desktop, labelled segments on a phone. */
function ProviderRail({ providers, active, onTab }: { readonly providers: readonly Provider[]; readonly active: string | undefined; readonly onTab: (tab: string) => void }) {
  return (
    <div aria-label="Providers" className={cn('shrink-0 max-md:mx-4 max-md:my-1', PHONE_TRACK, 'md:flex md:flex-col md:gap-1 md:overflow-y-auto md:border-r md:p-1')}>
      {providers.map((provider) => (
        <RailTab key={provider.runner} label={provider.label} active={active === provider.runner} onClick={() => onTab(provider.runner)}>
          <BrandIcon name={brandOfProvider(provider.providerKey)} />
        </RailTab>
      ))}
    </div>
  );
}

function RailTab({ label, active, onClick, children }: { readonly label: string; readonly active: boolean; readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={active}
          onClick={onClick}
          className={cn('relative flex touch-target shrink-0 items-center gap-1.5 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:size-8 md:justify-center md:rounded-md md:hover:bg-accent', PHONE_SEGMENT, active && 'text-foreground max-md:bg-selected md:bg-accent')}
        >
          {active && <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-primary max-md:hidden" />}
          {children}
          <span className="md:hidden">{label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-md:hidden">{label}</TooltipContent>
    </Tooltip>
  );
}

interface ModelColumnProps {
  readonly provider: Provider | undefined;
  readonly route: LeadRoute;
  readonly inStack: readonly ModelRoute[];
  readonly onPick: (provider: Provider, model: string) => void;
}

/** The active subscription's models, folded behind "Show N more". */
function ModelColumn({ provider, route, inStack, onPick }: ModelColumnProps) {
  const [expanded, setExpanded] = useState(false);
  const hidden = (provider?.models.length ?? 0) - FOLDED;
  return (
    <div className="flex min-w-0 flex-col gap-1 py-1 md:min-h-0 md:flex-1 md:px-1">
      <div className="max-h-[36vh] min-h-0 flex-1 overflow-y-auto md:max-h-80">
        {provider === undefined ? (
          <Note text="No signed-in subscriptions" />
        ) : (
          <ModelList provider={provider} models={expanded ? provider.models : provider.models.slice(0, FOLDED)} route={route} inStack={inStack} onPick={(model) => onPick(provider, model)} />
        )}
      </div>
      {hidden > 0 && (
        <button type="button" className="shrink-0 self-start rounded-sm touch-target px-4 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary md:px-2" onClick={() => setExpanded((now) => !now)}>
          {expanded ? 'Show less' : `Show ${hidden} more`}
        </button>
      )}
    </div>
  );
}

interface ModelListProps {
  readonly provider: Provider;
  readonly models: readonly AcpOptionValue[];
  readonly route: LeadRoute;
  readonly inStack: readonly ModelRoute[];
  readonly onPick: (model: string) => void;
}

/** The active subscription's models as plain buttons (never Radix menu items, so hover never takes focus), each with its `#n` when it is already in the stack; or why it lists none. */
function ModelList({ provider, models, route, inStack, onPick }: ModelListProps) {
  if (provider.models.length === 0) return <Note text={provider.reading ? 'Reading its models…' : 'No models found: open the menu again to retry'} />;
  const rankOf = (model: string) => inStack.findIndex((slot) => slot.runner === provider.runner && slot.model === model) + 1;
  return (
    <div role="radiogroup" aria-label={`${provider.label} models`} className="flex flex-col">
      {models.map((model) => {
        const chosen = provider.runner === route.runner && model.id === route.model;
        const rank = rankOf(model.id);
        return (
          <button
            key={model.id}
            type="button"
            role="radio"
            aria-checked={chosen}
            onClick={() => onPick(model.id)}
            className={cn('flex min-w-0 items-center gap-2 touch-row px-4 py-2 text-left text-[13px] hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:min-h-11 md:rounded-md md:px-2 md:py-1.5', chosen && 'bg-selected font-medium')}
          >
            <BrandIcon name={modelBrandOf(`${model.label} ${model.id}`, provider.providerKey)} size={14} />
            <span className="min-w-0 flex-1 truncate">{model.label}</span>
            {rank > 0 && (
              <Badge variant="outline" aria-label={`Model ${rank} in the stack`} className="h-4 px-1 text-[10px]">
                #{rank}
              </Badge>
            )}
            {chosen && <Icon name="check" size={14} className="text-primary" />}
          </button>
        );
      })}
    </div>
  );
}

function Note({ text }: { readonly text: string }) {
  return <p className="px-4 py-1 text-xs text-muted-foreground md:px-2">{text}</p>;
}

/** The efforts the chosen model's subscription advertises: one per line on desktop, the chosen one checked; a segmented track on a phone. */
function ReasoningColumn({ efforts, chosen, onChoose }: { readonly efforts: readonly AcpOptionValue[]; readonly chosen: string; readonly onChoose: (effort: string) => void }) {
  if (efforts.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col gap-0.5 border-t max-md:gap-1 max-md:px-4 max-md:py-2 md:w-36 md:overflow-y-auto md:border-t-0 md:border-l md:p-1">
      <p className="text-[11px] font-medium text-muted-foreground md:px-2 md:py-1">Reasoning</p>
      <div className={cn(PHONE_TRACK, 'md:flex md:flex-col md:gap-0.5')} role="radiogroup" aria-label="Effort">
        {efforts.map((effort) => (
          <button
            key={effort.id}
            type="button"
            role="radio"
            aria-checked={effort.id === chosen}
            onClick={() => onChoose(effort.id)}
            className={cn('flex touch-target items-center gap-2 text-[13px] capitalize focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:text-muted-foreground md:min-w-0 md:rounded-md md:px-2 md:py-1.5 md:text-left md:hover:bg-accent', PHONE_SEGMENT, effort.id === chosen && 'bg-selected font-medium max-md:text-foreground')}
          >
            <span className="md:min-w-0 md:flex-1 md:truncate">{effort.label}</span>
            {effort.id === chosen && <Icon name="check" size={14} className="text-primary max-md:hidden" />}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A thin bar of the active subscription's quota used, when it is known. */
function QuotaFooter({ provider }: { readonly provider: Provider }) {
  if (provider.usedPercent === null) return null;
  const used = Math.min(100, Math.round(provider.usedPercent));
  return (
    <div className="flex shrink-0 items-center gap-2 border-t px-4 py-1.5 text-[11px] text-muted-foreground md:px-3">
      <span className="shrink-0">Quota</span>
      <span className="min-w-0 flex-1">
        <UsageMeter label={`${provider.label} quota used`} percent={used} />
      </span>
      <span className="shrink-0 tabular-nums">{used}% used</span>
    </div>
  );
}
