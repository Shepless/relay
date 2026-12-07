import { EFFORTS, type AcpOptionValue, type RunnerKind } from '@relay-v3/contract';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { Fragment } from 'react';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
import type { ModelRoute } from './chat-text';
import { UsageMeter } from './UsageMeter';

/** What Lead runs on: a subscription (its id is the runner), one of its models, and how hard it thinks (an effort value's id). */
export interface LeadRoute extends ModelRoute {
  readonly effort: string;
}

/** A signed-in subscription the owner can pick, with what its tool advertised. */
export interface Provider {
  readonly runner: RunnerKind;
  readonly label: string;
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

const keepOpen = (event: Event) => event.preventDefault();
const routeValue = (runner: RunnerKind, model: string) => `${runner}\n${model}`;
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

/**
 * One compact `Model · Effort` pill. It opens every signed-in subscription's models grouped under its name, each with
 * a bar of its quota used, and the efforts the chosen subscription advertises. What a pick does is the screen's to decide.
 */
export function ModelPicker({ providers, route, staged, onChange, onOpenChange }: ModelPickerProps) {
  const current = providers.find((provider) => provider.runner === route.runner);
  const efforts = current?.efforts ?? STANDARD_EFFORTS;
  const labels = routeLabels(providers, route);
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 max-w-[60vw] gap-1 rounded-full px-2.5 text-xs font-normal" aria-label="Model and effort">
          {staged && <span aria-label="Not applied yet" className="size-1.5 shrink-0 rounded-full bg-warning" />}
          <span className="truncate font-medium">{labels.model}</span>
          <span className="text-muted-foreground">·</span>
          <span className="truncate text-muted-foreground capitalize">{labels.effort}</span>
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-[70vh] w-64 max-w-[calc(100vw-1rem)] overflow-y-auto">
        {providers.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">No signed-in subscriptions</p>}
        <DropdownMenuRadioGroup
          value={routeValue(route.runner, route.model)}
          onValueChange={(value) => {
            const [runner = '', model = ''] = value.split('\n');
            const chosen = providers.find((provider) => provider.runner === runner)?.efforts ?? STANDARD_EFFORTS;
            onChange({ runner, model, effort: effortFor(chosen, route.effort) });
          }}
        >
          {providers.map((provider, index) => (
            <Fragment key={provider.runner}>
              {index > 0 && <DropdownMenuSeparator />}
              <ProviderHeading provider={provider} />
              <ModelsNote provider={provider} />
              {provider.models.map((model) => (
                <DropdownMenuRadioItem key={model.id} value={routeValue(provider.runner, model.id)} onSelect={keepOpen}>
                  {model.label}
                </DropdownMenuRadioItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
        {efforts.length > 0 && <EffortChoice efforts={efforts} chosen={route.effort} onChoose={(effort) => onChange({ ...route, effort })} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EffortChoice({ efforts, chosen, onChoose }: { readonly efforts: readonly AcpOptionValue[]; readonly chosen: string; readonly onChoose: (effort: string) => void }) {
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-xs text-muted-foreground">Effort</DropdownMenuLabel>
      <div className="flex flex-wrap gap-1 px-1 pb-1" role="radiogroup" aria-label="Effort">
        {efforts.map((effort) => (
          <Button
            key={effort.id}
            role="radio"
            aria-checked={effort.id === chosen}
            size="sm"
            variant={effort.id === chosen ? 'default' : 'outline'}
            className="h-7 min-w-0 flex-1 text-xs capitalize"
            onClick={() => onChoose(effort.id)}
          >
            {effort.label}
          </Button>
        ))}
      </div>
    </>
  );
}

/** A subscription's name over a thin bar of its quota used. */
function ProviderHeading({ provider }: { readonly provider: Provider }) {
  const used = provider.usedPercent === null ? null : Math.min(100, Math.round(provider.usedPercent));
  return (
    <DropdownMenuLabel className="flex flex-col gap-1 text-xs">
      <span className="flex items-center justify-between gap-2">
        <span className="truncate">{provider.label}</span>
        {used !== null && <span className="font-normal text-muted-foreground tabular-nums">{used}% used</span>}
      </span>
      {used !== null && <UsageMeter label={`${provider.label} quota used`} percent={used} />}
    </DropdownMenuLabel>
  );
}

/** Why a subscription lists no models: its tool is being asked, or none were found. */
function ModelsNote({ provider }: { readonly provider: Provider }) {
  if (provider.models.length > 0) return null;
  const note = provider.reading ? 'Reading its models…' : 'No models found: open the menu again to retry';
  return <p className="px-2 py-1 text-xs text-muted-foreground">{note}</p>;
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
