import { EFFORTS, type AcpOptionValue, type RunnerKind } from '@relay-v3/contract';
import { Check, ChevronDown, RotateCcw, Search } from 'lucide-react';
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import type { ModelRoute } from './chat-text';
import { ProviderLogo } from './ProviderLogo';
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
}

interface ModelPickerProps {
  readonly providers: readonly Provider[];
  /** The route shown: a staged one when the owner has picked one not yet applied. */
  readonly route: LeadRoute;
  /** The shown route is staged, waiting for Start fresh. */
  readonly staged: boolean;
  /** Called only with a whole route: a provider is committed together with one of its models, never on its own. */
  readonly onChange: (route: LeadRoute) => void;
  /** The menu opened or closed: while open, the screen reads the models it does not have yet. */
  readonly onOpenChange: (open: boolean) => void;
}

/** Relay's own effort values, offered by a subscription that advertises none of its own. */
export const STANDARD_EFFORTS: readonly AcpOptionValue[] = EFFORTS.map((effort) => ({ id: effort, label: effort }));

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
function routeLabels(providers: readonly Provider[], route: LeadRoute): { readonly model: string; readonly effort: string } {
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

/**
 * One compact `Model · Effort` pill. It opens three columns: a rail of signed-in subscriptions' logos, the active one's
 * models with a search box and "Show more", and the chosen subscription's reasoning efforts, over the active one's bar of
 * quota used. It opens on the route's subscription, else the first. On a phone the columns stack. What a pick does is
 * the screen's to decide.
 */
export function ModelPicker({ providers, route, staged, onChange, onOpenChange }: ModelPickerProps) {
  const [tab, setTab] = useState(route.runner);
  const current = providers.find((provider) => provider.runner === route.runner);
  const labels = routeLabels(providers, route);
  const active = providers.find((provider) => provider.runner === tab) ?? current ?? providers[0];
  const openChange = (open: boolean) => {
    if (open) setTab(route.runner);
    onOpenChange(open);
  };
  const pick = (provider: Provider, model: string) => onChange({ runner: provider.runner, model, effort: effortFor(provider.efforts, route.effort) });
  return (
    <DropdownMenu onOpenChange={openChange}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 max-w-[60vw] gap-1 rounded-full px-2.5 text-xs font-normal" aria-label="Model and effort">
          {staged && <span aria-label="Not applied yet" className="size-1.5 shrink-0 rounded-full bg-warning" />}
          <PillLogo current={current} runner={route.runner} />
          <span className="truncate font-medium">{labels.model}</span>
          <span className="text-muted-foreground">·</span>
          <span className="truncate text-muted-foreground capitalize">{labels.effort}</span>
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="flex max-h-[min(80vh,var(--radix-dropdown-menu-content-available-height))] w-[34rem] max-w-[calc(100vw-1rem)] flex-col overflow-y-auto p-0 sm:overflow-hidden">
        <div className="flex shrink-0 flex-col sm:min-h-0 sm:flex-1 sm:flex-row">
          <ProviderRail providers={providers} active={active?.runner} onTab={setTab} />
          <ModelColumn provider={active} route={route} onPick={pick} />
          <ReasoningColumn efforts={current?.efforts ?? STANDARD_EFFORTS} chosen={route.effort} onChoose={(effort) => onChange({ ...route, effort })} />
        </div>
        {active !== undefined && <QuotaFooter provider={active} />}
      </DropdownMenuContent>
    </DropdownMenu>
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

/** Typing filters the models; keys stay in the box, so the menu's type-to-jump never takes focus. Escape still closes. */
function SearchBox({ query, onQuery }: { readonly query: string; readonly onQuery: (query: string) => void }) {
  const keepKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') event.stopPropagation();
  };
  return (
    <label className="flex shrink-0 items-center gap-2 rounded-md border border-input bg-input/30 px-2">
      <Search className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        aria-label="Search models"
        placeholder="Search models..."
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={keepKeys}
        className="h-8 w-full min-w-0 bg-transparent text-[16px] outline-none placeholder:text-muted-foreground md:text-sm"
      />
    </label>
  );
}

/** The search box over the active subscription's models, folded behind "Show more" while not searching. Both reset as the menu closes. */
function ModelColumn({ provider, route, onPick }: { readonly provider: Provider | undefined; readonly route: LeadRoute; readonly onPick: (provider: Provider, model: string) => void }) {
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
          <ModelList provider={provider} models={modelsOf(provider, words, expanded)} searching={words !== ''} route={route} onPick={(model) => onPick(provider, model)} />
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

/**
 * The active subscription's models as plain radio buttons, not menu items: the menu never moves focus to a row on hover
 * or type-to-jump, so the search box keeps it. Or why it lists none.
 */
function ModelList({ provider, models, searching, route, onPick }: { readonly provider: Provider; readonly models: readonly AcpOptionValue[]; readonly searching: boolean; readonly route: LeadRoute; readonly onPick: (model: string) => void }) {
  if (provider.models.length === 0) return <Note text={provider.reading ? 'Reading its models…' : 'No models found: open the menu again to retry'} />;
  if (searching && models.length === 0) return <Note text="No models match" />;
  return (
    <div role="radiogroup" aria-label={provider.label} className="flex flex-col">
      {models.map((model) => {
        const chosen = provider.runner === route.runner && model.id === route.model;
        return (
          <button
            key={model.id}
            type="button"
            role="menuitemradio"
            aria-checked={chosen}
            onClick={() => onPick(model.id)}
            className={cn('flex min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent', chosen && 'bg-accent font-medium')}
          >
            <ProviderLogo provider={provider.providerKey} className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">{model.label}</span>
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

/** The efforts the chosen model's subscription advertises, one per line, the chosen one checked. */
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

/** A model or effort picked mid-thread: it waits for a fresh chat, so this thread's model never changes under it. */
export function StartFreshNotice({ providers, route, onStartFresh, onDiscard }: { readonly providers: readonly Provider[]; readonly route: LeadRoute; readonly onStartFresh: () => void; readonly onDiscard: () => void }) {
  const labels = routeLabels(providers, route);
  return (
    <div role="status" className="mx-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs">
      <span className="min-w-0 flex-1 text-muted-foreground">
        <span className="font-medium text-foreground">
          {labels.model} · <span className="capitalize">{labels.effort}</span>
        </span>{' '}
        applies to a fresh chat; this one keeps its model.
      </span>
      <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onDiscard}>
        Keep current
      </Button>
      <Button size="sm" className="h-6 px-2 text-xs" onClick={onStartFresh}>
        <RotateCcw /> Start fresh
      </Button>
    </div>
  );
}
