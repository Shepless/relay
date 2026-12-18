import type { ComponentProps } from 'react';
import { cn } from '../ui/cn';
import { Icon } from './relay/Icon';
import type { StepTrack } from './relay/Panel';

type Step = Pick<ComponentProps<typeof StepTrack>['steps'][number], 'label' | 'state'> & { readonly duration?: string };

function StepNode({ state }: Pick<Step, 'state'>) {
  const current = state === 'active' || state === 'needs_user';
  return (
    <span className={cn('grid size-4 place-items-center rounded-full border-[1.5px] border-muted-foreground/50',
      current && 'border-[1.75px] border-primary bg-selection ring-[2.5px] ring-selection',
      state === 'done' && 'border-0 bg-primary text-primary-foreground',
      state === 'failed' && 'border-destructive text-destructive')}>
      {current && <span className="size-[5px] rounded-full bg-primary" />}
      {state === 'done' && <Icon name="check" className="size-[13px]" />}
      {state === 'failed' && <Icon name="x" size={12} />}
    </span>
  );
}

export function S1StepTrack({ steps }: { readonly steps: readonly Step[] }) {
  if (!steps.length) return null;
  return (
    <ol aria-label="Steps" className="flex min-w-0 overflow-x-auto py-1 tabular-nums">
      {steps.map(({ label, state, duration }, index) => (
        <li key={index} aria-current={state === 'active' || state === 'needs_user' ? 'step' : undefined}
          className={cn('relative grid min-w-12 flex-1 content-start justify-items-center gap-[5px] text-center text-[10.5px] leading-[14px] text-muted-foreground aria-[current=step]:text-primary aria-[current=step]:font-semibold',
            'after:absolute after:top-[7px] after:left-[calc(50%+13px)] after:h-[1.5px] after:w-[calc(100%-26px)] after:rounded-full last:after:hidden',
            state === 'done' ? 'after:bg-primary/70' : 'after:bg-muted-foreground/50', state === 'failed' && 'text-foreground')}>
          <StepNode state={state} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{label}<span className="sr-only">, {state === 'needs_user' ? 'needs your input' : state}</span></span>
          {duration && <span className="font-normal text-muted-foreground">{duration}</span>}
        </li>
      ))}
    </ol>
  );
}
