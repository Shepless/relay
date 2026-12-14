import type { ReactNode } from 'react';
import { Panel } from './relay/Panel';

interface PipelineStageProps {
  readonly step: number;
  readonly title: string;
  readonly sub: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

/** One numbered stage of a project's pipeline: the shared header of Code & PRs, Builds & Releases, Preview and Agent Tools. */
export function PipelineStage({ step, title, sub, actions, children }: PipelineStageProps) {
  return (
    <Panel
      title={(
        <span className="flex min-w-0 items-center gap-3 py-2">
          <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-primary/15 text-xs text-primary">{step}</span>
          <span className="flex min-w-0 flex-col"><span>{title}</span><span className="small font-normal text-muted-foreground">{sub}</span></span>
        </span>
      )}
      actions={actions}
    >
      {children}
    </Panel>
  );
}
