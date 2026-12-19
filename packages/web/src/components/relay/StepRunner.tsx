import { BrandIcon } from './BrandIcon';
import { modelBrandOf } from './brands';

/** Steps Relay runs itself (a project check, the merge and its queue's rebase re-test): no model is involved. */
const isRelayStep = (stepType: string | undefined) => stepType === 'command' || stepType === 'merge';

interface StepRunnerProps {
  /** The current step's type; a gate or an unknown step keeps the model badge. */
  readonly stepType: string | undefined;
  readonly model: string | undefined;
  readonly runner: string | undefined;
  /** Already worded for display. */
  readonly effort?: string | undefined;
  readonly className?: string;
}

/** Who is running a step: the Relay mark and "Relay" for Relay's own steps, else the model's brand, name and effort. */
export function StepRunner({ stepType, model, runner, effort, className = 'flex min-w-0 items-center gap-1' }: StepRunnerProps) {
  if (isRelayStep(stepType)) {
    return (
      <span className={className}>
        <BrandIcon name="relay" />
        <span className="truncate"><span className="sr-only">Run by </span>Relay</span>
      </span>
    );
  }
  if (!model) return null;
  return (
    <span className={className}>
      <BrandIcon name={modelBrandOf(model, runner ?? '')} />
      <span className="truncate" title={model}>{model}</span>
      {effort && <span className="shrink-0"> · {effort}</span>}
    </span>
  );
}
