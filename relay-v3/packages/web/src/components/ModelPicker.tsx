import { EFFORTS, type RunnerKind } from '@relay-v3/contract';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { Fragment } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
import type { ModelRoute } from './chat-text';

type Effort = (typeof EFFORTS)[number];

/** What Lead runs on: an AI tool, one of its models, and how hard it thinks. */
export interface LeadRoute extends ModelRoute {
  readonly effort: Effort;
}

/** An AI tool the owner can pick, one per runner; `models` is null while they are being read, empty if none were found. */
export interface Provider {
  readonly runner: RunnerKind;
  readonly label: string;
  readonly models: readonly string[] | null;
  /** How much of its subscription's quota is used, in percent; null when not known. */
  readonly usedPercent: number | null;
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

const keepOpen = (event: Event) => event.preventDefault();
const routeValue = (runner: RunnerKind, model: string) => `${runner}\n${model}`;

/**
 * One compact `Model · Effort` pill. It opens every provider's models grouped under the provider, each with a bar of
 * its quota used, and effort as a three-way toggle. What a pick does to the chat is the screen's to decide.
 */
export function ModelPicker({ providers, route, staged, onChange, onOpenChange }: ModelPickerProps) {
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 max-w-[60vw] gap-1 rounded-full px-2.5 text-xs font-normal" aria-label="Model and effort">
          {staged && <span aria-label="Not applied yet" className="size-1.5 shrink-0 rounded-full bg-warning" />}
          <span className="truncate font-medium">{route.model || 'Choose a model'}</span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground capitalize">{route.effort}</span>
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-[70vh] w-64 overflow-y-auto">
        {providers.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">No signed-in subscriptions</p>}
        <DropdownMenuRadioGroup
          value={routeValue(route.runner, route.model)}
          onValueChange={(value) => {
            const [runner, model = ''] = value.split('\n');
            const provider = providers.find((each) => each.runner === runner);
            if (provider !== undefined) onChange({ ...route, runner: provider.runner, model });
          }}
        >
          {providers.map((provider, index) => (
            <Fragment key={provider.runner}>
              {index > 0 && <DropdownMenuSeparator />}
              <ProviderHeading provider={provider} />
              <ModelsNote models={provider.models} />
              {(provider.models ?? []).map((model) => (
                <DropdownMenuRadioItem key={model} value={routeValue(provider.runner, model)} onSelect={keepOpen}>
                  {model}
                </DropdownMenuRadioItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">Effort</DropdownMenuLabel>
        <div className="grid grid-cols-3 gap-1 px-1 pb-1" role="radiogroup" aria-label="Effort">
          {EFFORTS.map((effort) => (
            <Button
              key={effort}
              role="radio"
              aria-checked={effort === route.effort}
              size="sm"
              variant={effort === route.effort ? 'default' : 'outline'}
              className="h-7 text-xs capitalize"
              onClick={() => onChange({ ...route, effort })}
            >
              {effort}
            </Button>
          ))}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A provider's name over a thin bar of its quota used: amber past 80 %. */
function ProviderHeading({ provider }: { readonly provider: Provider }) {
  const used = provider.usedPercent === null ? null : Math.min(100, Math.round(provider.usedPercent));
  return (
    <DropdownMenuLabel className="flex flex-col gap-1 text-xs">
      <span className="flex items-center justify-between gap-2">
        <span>{provider.label}</span>
        {used !== null && <span className="font-normal text-muted-foreground tabular-nums">{used}% used</span>}
      </span>
      {used !== null && (
        <span role="meter" aria-label={`${provider.label} quota used`} aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} className="h-1 overflow-hidden rounded-full bg-muted">
          <span className={cn('block h-full rounded-full', used >= 80 ? 'bg-warning' : 'bg-primary/70')} style={{ width: `${used}%` }} />
        </span>
      )}
    </DropdownMenuLabel>
  );
}

/** Why a provider lists no models: still reading them, or none found. */
function ModelsNote({ models }: { readonly models: readonly string[] | null }) {
  if (models === null) return <p className="px-2 py-1 text-xs text-muted-foreground">Reading its models…</p>;
  if (models.length === 0) return <p className="px-2 py-1 text-xs text-muted-foreground">No models found: open the menu again to retry</p>;
  return null;
}

/** A model or effort picked mid-thread: it waits for a fresh chat, so this thread's model never changes under it. */
export function StartFreshNotice({ route, onStartFresh, onDiscard }: { readonly route: LeadRoute; readonly onStartFresh: () => void; readonly onDiscard: () => void }) {
  return (
    <div role="status" className="mx-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs">
      <span className="min-w-0 flex-1 text-muted-foreground">
        <span className="font-medium text-foreground">
          {route.model || route.runner} · <span className="capitalize">{route.effort}</span>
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
