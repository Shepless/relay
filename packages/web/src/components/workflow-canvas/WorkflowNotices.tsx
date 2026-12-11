import type { WorkflowStep } from '@relay-v3/contract';
import { Button } from '../relay/Button';
import { Banner } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { StatusBadge, StatusIcon } from '../relay/Status';
import type { formatWorkflowProblems } from './workflow-model';

/**
 * The strips between the toolbar and the canvas: where this workflow comes from, what stops its save, and which steps
 * still need a model. Each is a full-width notice, so the canvas below keeps its whole width.
 */

type Notice = ReturnType<typeof formatWorkflowProblems>[number];
export type Fix = Notice['fixes'][number];
/** A step's title as the canvas draws it. */
export type Label = (step: string) => string;
export type Origin = 'global' | 'inherited' | 'override' | 'project';

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Where This Project scope's workflow comes from: an override is reset to the global one in a click; an inherited one says saving overrides it. */
export function ScopeBanner({ origin, busy, onReset }: { readonly origin: Origin; readonly busy: boolean; readonly onReset: () => void }) {
  if (origin === 'inherited') return <Banner icon="globe"><span role="status">Inherited from global. Saving creates a project override.</span></Banner>;
  if (origin !== 'override') return null;
  return (
    <section aria-label="Project override">
      <Banner icon="workflow" actions={<Button size="sm" disabled={busy} onClick={onReset}>Reset to global</Button>}>
        <span className="font-medium">Project override</span> · This project runs its own copy of this workflow.
      </Banner>
    </section>
  );
}

/** What stops a save, in plain sentences, each with the quick fixes that clear it. */
export function ProblemBanner({ notices, onFix }: { readonly notices: readonly Notice[]; readonly onFix: (fix: Fix) => void }) {
  if (notices.length === 0) return null;
  return (
    <section role="alert" className="flex shrink-0 flex-col gap-2 border-b border-border bg-card px-4 py-2.5 text-[13px]">
      <StatusBadge tone="failed">{plural(notices.length, 'issue', 'issues')}</StatusBadge>
      <ul className="flex flex-col gap-1.5">
        {notices.map((notice) => (
          <li key={notice.text} className="flex flex-wrap items-center gap-2">
            <StatusIcon tone="failed" size={14} />
            <span className="min-w-0">{notice.text}</span>
            {notice.fixes.map((each) => <Button key={each.label} size="sm" onClick={() => onFix(each)}>{each.label}</Button>)}
          </li>
        ))}
      </ul>
    </section>
  );
}

interface ModelBannerProps {
  readonly steps: readonly WorkflowStep[];
  readonly label: Label;
  readonly onPick: (step: string) => void;
}

/** The steps with no model yet: a click on one opens its models. Never a save error. */
export function ModelBanner({ steps, label, onPick }: ModelBannerProps) {
  if (steps.length === 0) return null;
  return (
    <section role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-4 py-2.5 text-[13px]">
      <StatusBadge tone="needs_user">{plural(steps.length, 'step needs a model', 'steps need a model')}</StatusBadge>
      {steps.map((step) => (
        <Button key={step.step_name} size="sm" onClick={() => onPick(step.step_name)}>{label(step.step_name)}</Button>
      ))}
      <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <Icon name="clock" size={14} />It pauses for the owner before running. Saving is still allowed.
      </span>
    </section>
  );
}

/** The last failed call, until the next one starts. */
export function CallError({ message }: { readonly message: string | null }) {
  if (message === null) return null;
  return <p role="alert" className="shrink-0 border-b border-border px-4 py-2 text-[13px] break-words text-destructive">{message}</p>;
}
