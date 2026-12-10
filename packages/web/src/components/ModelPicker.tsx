import { EFFORTS, type AcpOptionValue, type RunnerKind } from '@relay-v3/contract';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Input } from '../ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import type { ModelRoute } from './chat-text';
import { modelBrandOf, ProviderLogo } from './ProviderLogo';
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

/** How many of a provider's models show before "Show more", when not searching. */
const FOLDED = 5;

/** The pill's logo: the chosen subscription's, its runner id's while subscriptions load, or none while no provider is chosen yet. */
const PillLogo = ({ current, runner }: { readonly current: Provider | undefined; readonly runner: string }) =>
  runner === '' ? null : <ProviderLogo provider={current === undefined ? runner : current.providerKey} className="size-3.5" />;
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

/** The models the middle column shows: those matching `words`, folded unless `expanded` while not searching. */
function modelsOf(provider: Provider, words: string, expanded: boolean): readonly AcpOptionValue[] {
  if (words === '') return expanded ? provider.models : provider.models.slice(0, FOLDED);
  return provider.models.filter((model) => `${model.label} ${model.id}`.toLowerCase().includes(words));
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

/**
 * One compact `Model · Effort` pill over the shared `ModelPickerPanel`. It opens on the route's subscription, else the
 * first. On a fresh chat a pick is passed on at once; on a started one (`switching`) it waits for Switch.
 */
export function ModelPicker({ providers, route, onChange, onOpenChange, switching = false }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [held, setHeld] = useState<LeadRoute | null>(null);
  const current = providers.find((provider) => provider.runner === route.runner);
  const labels = routeLabels(providers, route);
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
  return (
    <DropdownMenu open={open} onOpenChange={toggle}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 max-w-[60vw] gap-1 rounded-full px-2.5 text-xs font-normal" aria-label="Model and effort">
          <PillLogo current={current} runner={route.runner} />
          <span className="truncate font-medium">{labels.model}</span>
          <span className="text-muted-foreground">·</span>
          <span className="truncate text-muted-foreground capitalize">{labels.effort}</span>
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="flex max-h-[min(80vh,var(--radix-dropdown-menu-content-available-height))] w-[34rem] max-w-[calc(100vw-1rem)] flex-col overflow-y-auto p-0 sm:overflow-hidden">
        <ModelPickerPanel providers={providers} route={pending ?? route} onChange={switching ? setHeld : onChange} />
        {switching && <SwitchFooter held={pending !== null && !sameRoute(pending, route) ? pending : null} onDone={() => toggle(false)} onSwitch={switchTo} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Two routes name the same runner, model and effort. */
export const sameRoute = (a: LeadRoute, b: LeadRoute): boolean => a.runner === b.runner && a.model === b.model && a.effort === b.effort;

/** A started chat's picker footer: the quiet cache cue, Done, and Switch while a pick differs from the chat's route. */
function SwitchFooter({ held, onDone, onSwitch }: { readonly held: LeadRoute | null; readonly onDone: () => void; readonly onSwitch: (route: LeadRoute) => void }) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-t px-3 py-1.5">
      <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">Switching mid-chat rebuilds the prompt cache</span>
      <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onDone}>
        Done
      </Button>
      {held !== null && (
        <Button size="sm" className="h-6 px-2 text-xs" onClick={() => onSwitch(held)}>
          Switch
        </Button>
      )}
    </div>
  );
}

/**
 * Three columns: a rail of signed-in subscriptions' logos (one active at a time), the active one's models with a
 * search box and "Show more", and the chosen subscription's reasoning efforts, over the active one's bar of quota
 * used. On a phone the columns stack. Models are plain radio buttons, never menu items, so neither hover nor typing
 * takes focus from the search box. Its host (a menu, a popover or a dialog) mounts it on open, so it opens on the
 * route's subscription and with an empty search.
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
    <div className="flex shrink-0 flex-col sm:min-h-0 sm:flex-1">
      <div className="flex shrink-0 flex-col sm:min-h-0 sm:flex-1 sm:flex-row">
        <ProviderRail providers={providers} active={active?.runner} onTab={setTab} />
        <ModelColumn provider={active} route={route} inStack={inStack} onPick={pick} />
        <ReasoningColumn efforts={effortsOf(current)} chosen={route.effort} onChoose={(effort) => onChange({ ...route, effort })} />
      </div>
      {active !== undefined && <QuotaFooter provider={active} />}
    </div>
  );
}

/** One logo per signed-in subscription; the active one carries a highlight bar (left on desktop, under it on a phone). */
function ProviderRail({ providers, active, onTab }: { readonly providers: readonly Provider[]; readonly active: string | undefined; readonly onTab: (tab: string) => void }) {
  return (
    <div aria-label="Providers" className="flex shrink-0 gap-1 overflow-x-auto border-b p-1 sm:flex-col sm:overflow-x-visible sm:overflow-y-auto sm:border-r sm:border-b-0">
      {providers.map((provider) => (
        <RailTab key={provider.runner} label={provider.label} active={active === provider.runner} onClick={() => onTab(provider.runner)}>
          <ProviderLogo provider={provider.providerKey} />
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
          className={cn('relative flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground', active && 'bg-accent text-foreground')}
        >
          {active && <span aria-hidden="true" className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-primary sm:inset-x-auto sm:inset-y-1.5 sm:left-0 sm:h-auto sm:w-0.5" />}
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Typing filters the models; keys stay in the box, so a host menu's type-to-jump never takes focus. Escape still
 * closes. The box is never re-created while typing; Clear shows only with a query, and gives focus back.
 */
function SearchBox({ query, onQuery }: { readonly query: string; readonly onQuery: (query: string) => void }) {
  const box = useRef<HTMLInputElement>(null);
  const keepKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') event.stopPropagation();
  };
  const clear = () => {
    onQuery('');
    box.current?.focus();
  };
  return (
    <div className="relative shrink-0">
      <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 shrink-0 -translate-y-1/2 text-muted-foreground" />
      <Input ref={box} aria-label="Search models" placeholder="Search models..." value={query} onChange={(event) => onQuery(event.target.value)} onKeyDown={keepKeys} className="h-8 px-7" />
      {query !== '' && (
        <button type="button" aria-label="Clear search" onClick={clear} className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground">
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}

interface ModelColumnProps {
  readonly provider: Provider | undefined;
  readonly route: LeadRoute;
  readonly inStack: readonly ModelRoute[];
  readonly onPick: (provider: Provider, model: string) => void;
}

/** The search box over the active subscription's models, folded behind "Show more" while not searching. Both reset as the panel unmounts. */
function ModelColumn({ provider, route, inStack, onPick }: ModelColumnProps) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const words = query.trim().toLowerCase();
  return (
    <div className="flex min-w-0 flex-col gap-1 p-1 sm:min-h-0 sm:flex-1">
      <SearchBox query={query} onQuery={setQuery} />
      <div className="max-h-[36vh] min-h-0 flex-1 overflow-y-auto sm:max-h-80">
        {provider === undefined ? (
          <Note text="No signed-in subscriptions" />
        ) : (
          <ModelList provider={provider} models={modelsOf(provider, words, expanded)} query={query.trim()} route={route} inStack={inStack} onPick={(model) => onPick(provider, model)} />
        )}
      </div>
      {words === '' && provider !== undefined && provider.models.length > FOLDED && (
        <button type="button" className="shrink-0 self-start rounded-sm px-2 py-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setExpanded((now) => !now)}>
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

interface ModelListProps {
  readonly provider: Provider;
  readonly models: readonly AcpOptionValue[];
  /** The search as typed, trimmed; empty while not searching. */
  readonly query: string;
  readonly route: LeadRoute;
  readonly inStack: readonly ModelRoute[];
  readonly onPick: (model: string) => void;
}

/** The active subscription's models as plain buttons (never Radix menu items, so hover never takes focus), each with its `#n` when it is already in the stack; or why it lists none. */
function ModelList({ provider, models, query, route, inStack, onPick }: ModelListProps) {
  if (provider.models.length === 0) return <Note text={provider.reading ? 'Reading its models…' : 'No models found: open the menu again to retry'} />;
  if (query !== '' && models.length === 0) return <Note text={`No ${provider.label} models match "${query}"`} />;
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
            role="menuitemradio"
            aria-checked={chosen}
            onClick={() => onPick(model.id)}
            className={cn('flex min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent', chosen && 'bg-accent font-medium')}
          >
            <ProviderLogo provider={modelBrandOf(`${model.label} ${model.id}`, provider.providerKey)} className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">{model.label}</span>
            {rank > 0 && (
              <Badge variant="outline" aria-label={`Model ${rank} in the stack`} className="px-1 py-0 text-[10px] tabular-nums">
                #{rank}
              </Badge>
            )}
            {chosen && <Check aria-hidden="true" className="size-3.5 shrink-0 text-primary" />}
          </button>
        );
      })}
    </div>
  );
}

function Note({ text }: { readonly text: string }) {
  return <p className="px-2 py-1 text-xs text-muted-foreground">{text}</p>;
}

/** The efforts the chosen model's subscription advertises, one per line right under the heading, the chosen one checked. */
function ReasoningColumn({ efforts, chosen, onChoose }: { readonly efforts: readonly AcpOptionValue[]; readonly chosen: string; readonly onChoose: (effort: string) => void }) {
  if (efforts.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col gap-0.5 border-t p-1 sm:w-40 sm:overflow-y-auto sm:border-t-0 sm:border-l">
      <p className="px-2 py-1 text-[11px] font-medium text-muted-foreground">Reasoning</p>
      <div className="flex flex-wrap gap-0.5 sm:flex-col" role="radiogroup" aria-label="Effort">
        {efforts.map((effort) => (
          <button
            key={effort.id}
            type="button"
            role="radio"
            aria-checked={effort.id === chosen}
            onClick={() => onChoose(effort.id)}
            className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs capitalize hover:bg-accent sm:flex-none', effort.id === chosen && 'bg-accent font-medium')}
          >
            <span className="min-w-0 flex-1 truncate">{effort.label}</span>
            {effort.id === chosen && <Check aria-hidden="true" className="size-3.5 shrink-0 text-primary" />}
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
    <div className="flex shrink-0 items-center gap-2 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
      <span className="shrink-0">Quota</span>
      <span className="min-w-0 flex-1">
        <UsageMeter label={`${provider.label} quota used`} percent={used} />
      </span>
      <span className="shrink-0 tabular-nums">{used}% used</span>
    </div>
  );
}
