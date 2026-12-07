import { EFFORTS, type RunnerKind } from '@relay-v3/contract';
import { RefreshCw, X } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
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
}

interface ModelPickerProps {
  readonly providers: readonly Provider[];
  readonly route: LeadRoute;
  /** Called only with a whole route: a provider is committed together with one of its models, never on its own. */
  readonly onChange: (route: LeadRoute) => void;
  /** The menu opened or closed: while open, the screen reads the models it does not have yet. */
  readonly onOpenChange: (open: boolean) => void;
}

const keepOpen = (event: Event) => event.preventDefault();

/**
 * One Provider → Model → Effort menu: radio groups that stay open, and effort as a three-way segmented control. A
 * provider picked is only browsed (its models listed) until one of its models is picked; then the route changes.
 */
export function ModelPicker({ providers, route, onChange, onOpenChange }: ModelPickerProps) {
  const [browsed, setBrowsed] = useState<RunnerKind | null>(null);
  const shown = browsed ?? route.runner;
  const current = providers.find((provider) => provider.runner === route.runner);
  const listed = providers.find((provider) => provider.runner === shown);
  const openChange = (open: boolean) => {
    if (!open) setBrowsed(null);
    onOpenChange(open);
  };
  return (
    <DropdownMenu onOpenChange={openChange}>
      <PickerTrigger label={current?.label ?? route.runner} route={route} />
      <DropdownMenuContent align="start" side="top" className="w-60">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Provider</DropdownMenuLabel>
        {providers.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">No signed-in subscriptions</p>}
        <DropdownMenuRadioGroup value={shown} onValueChange={(runner) => setBrowsed(runner === route.runner ? null : (providers.find((each) => each.runner === runner)?.runner ?? null))}>
          {providers.map((provider) => (
            <DropdownMenuRadioItem key={provider.runner} value={provider.runner} onSelect={keepOpen}>
              {provider.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">Model</DropdownMenuLabel>
        <ModelsNote models={listed === undefined ? undefined : listed.models} />
        <DropdownMenuRadioGroup
          value={shown === route.runner ? route.model : ''}
          onValueChange={(model) => {
            setBrowsed(null);
            onChange({ ...route, runner: shown, model });
          }}
        >
          {(listed?.models ?? []).map((model) => (
            <DropdownMenuRadioItem key={model} value={model} onSelect={keepOpen}>
              {model}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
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
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PickerTrigger({ label, route }: { readonly label: string; readonly route: LeadRoute }) {
  return (
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="sm" className="h-8 max-w-[60vw] gap-1.5 px-2 text-xs" aria-label="Provider, model and effort">
        <span className="hidden text-muted-foreground sm:inline">{label}</span>
        <span className="hidden text-muted-foreground sm:inline">/</span>
        <span className="truncate font-medium">{route.model || 'Choose a model'}</span>
        <Badge variant="secondary" className="px-1.5 py-0 text-[10px] capitalize">
          {route.effort}
        </Badge>
      </Button>
    </DropdownMenuTrigger>
  );
}

/** Why the browsed provider lists no models: still reading them, or none found. */
function ModelsNote({ models }: { readonly models: readonly string[] | null | undefined }) {
  if (models === null) return <p className="px-2 py-1.5 text-sm text-muted-foreground">Reading its models…</p>;
  if (models?.length === 0) return <p className="px-2 py-1.5 text-sm text-muted-foreground">No models found: open the menu again to retry</p>;
  return null;
}

/** What a mid-thread change costs: a new model or effort rebuilds the prompt cache on the next message. */
export function cacheCueFor(from: LeadRoute, to: LeadRoute): string | null {
  if (from.runner !== to.runner || from.model !== to.model) return `Model ${from.model || from.runner} → ${to.model || to.runner}`;
  if (from.effort !== to.effort) return `Effort ${from.effort} → ${to.effort}`;
  return null;
}

export function CacheRebuildCue({ cue, onDismiss }: { readonly cue: string; readonly onDismiss: () => void }) {
  return (
    <div role="status" className="mx-2 flex items-start gap-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
      <RefreshCw className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{cue}: the prompt cache rebuilds on your next message, so that reply is slower and costs more.</span>
      <button type="button" aria-label="Dismiss" onClick={onDismiss} className="rounded-sm p-0.5 hover:bg-warning/15">
        <X className="size-3" />
      </button>
    </div>
  );
}
