import type { ReactNode, Ref } from 'react';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { ChoiceCards } from './relay/ChoiceCards';
import { Field, Input } from './relay/Form';
import { joinPath } from './FolderPicker';

export type ProjectKind = 'existing' | 'blank';

/** A step's heading: focus moves here when the wizard changes step, so the new step is announced. */
export function StepHeading({ ref, className, children }: { readonly ref: Ref<HTMLHeadingElement>; readonly className?: string; readonly children: ReactNode }) {
  return <h3 ref={ref} tabIndex={-1} className={cn('m-0 heading outline-none wrap-anywhere', className)}>{children}</h3>;
}

const KINDS = [
  { value: 'existing', label: 'Existing project', description: 'Connect a git repository on this host or clone from a URL. Relay detects your branch, checks, .env files, and any older .relay/ setup.' },
  { value: 'blank', label: 'Start blank', description: 'Create a new git repository under your projects folder and start building from scratch.' },
] as const;

/** Step 1: whether the project already exists, which decides how many steps follow. */
export function KindStep({ headingRef, kind, onKind }: { readonly headingRef: Ref<HTMLHeadingElement>; readonly kind: ProjectKind; readonly onKind: (kind: ProjectKind) => void }) {
  return (
    <div className="flex flex-col pt-4">
      <StepHeading ref={headingRef} className="px-4">How do you want to start?</StepHeading>
      <ChoiceCards label="How do you want to start?" value={kind} options={KINDS} onChoose={onKind} />
    </div>
  );
}

export interface BlankDraft {
  readonly name: string;
  readonly parent: string;
  readonly branch: string;
}

interface BlankStepProps {
  readonly headingRef: Ref<HTMLHeadingElement>;
  readonly draft: BlankDraft;
  readonly onChange: (change: Partial<BlankDraft>) => void;
  readonly onBrowse: () => void;
}

/** Step 2 of a blank project: its name and where its folder is made, shown before anything is. */
export function BlankStep({ headingRef, draft, onChange, onBrowse }: BlankStepProps) {
  const name = draft.name.trim();
  return (
    <div className="flex flex-col gap-3.5 p-4">
      <StepHeading ref={headingRef}>Name your project</StepHeading>
      <Field label="Project name" {...(name.includes('/') ? { validation: 'A name cannot contain a slash.' } : {})}>
        <Input placeholder="my-project" value={draft.name} onChange={(event) => onChange({ name: event.target.value })} />
      </Field>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Field label="Parent folder">
            <Input code value={draft.parent} onChange={(event) => onChange({ parent: event.target.value })} />
          </Field>
        </div>
        <Button className="w-full sm:w-auto" onClick={onBrowse}>Browse</Button>
      </div>
      <p role="status" className="m-0 flex flex-wrap items-center gap-2 rounded-md bg-secondary px-3 py-2 text-[13px]">
        <span className="text-muted-foreground">Creates</span>
        <code className="min-w-0 font-mono text-xs wrap-anywhere">{joinPath(draft.parent.trim(), name === '' ? '…' : name)}</code>
      </p>
      <Field label="Initial branch (optional)">
        <Input code placeholder="main" value={draft.branch} onChange={(event) => onChange({ branch: event.target.value })} />
      </Field>
    </div>
  );
}
