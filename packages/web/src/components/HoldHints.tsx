export const RETRY_HINT = 'Retry uses saved models to rerun the step or start a repair. It may rebuild if no committed work is available.';

export function HoldHints({ decision, chat = false, resume = false }: { decision: boolean; chat?: boolean; resume?: boolean }) {
  return (
    <div className="caption space-y-1 text-muted-foreground">
      {chat && <p>Switch model opens workflow settings. Save your changes, then retry here.</p>}
      {decision && <p>Allow skips this step and continues without changes.</p>}
      <p>{resume ? 'Resume tries the paused step again with the saved settings.' : RETRY_HINT}</p>
      <p>Put back ends the run, removes its worktree and returns the slice to Planned.</p>
    </div>
  );
}
