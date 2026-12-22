import type { FormEvent, Ref } from 'react';
import { Button } from './relay/Button';
import { Callout, TextLink } from './relay/Extras';
import { Field, Input } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusIcon } from './relay/Status';
import { StepHeading } from './AddProjectStepStart';
import type { FolderProblem } from './FolderInspectionCallout';
import { FolderPicker, joinPath } from './FolderPicker';
import type { CloneState } from './useStagedClone';

type Source = 'folder' | 'clone';
const SOURCES = [{ value: 'folder', label: 'Local folder' }, { value: 'clone', label: 'Clone URL' }] as const;

export interface LocateDraft {
  readonly source: Source;
  readonly folder: string;
  readonly url: string;
  /** The destination folder name; `folderOf` the URL until typed over. */
  readonly cloneFolder: string;
  readonly branch: string;
}

interface LocateStepProps {
  readonly headingRef: Ref<HTMLHeadingElement>;
  readonly formId: string;
  readonly onSubmit: (event: FormEvent) => void;
  readonly draft: LocateDraft;
  readonly onChange: (change: Partial<LocateDraft>) => void;
  readonly projectsDir: string | undefined;
  /** Whether the host view has arrived, so an unset `projectsDir` means the host has none rather than still loading. */
  readonly hostLoaded: boolean;
  /** Why the typed folder cannot be added; null while nothing is wrong. */
  readonly folderProblem: FolderProblem | null;
  readonly clone: CloneState;
  readonly canClone: boolean;
  readonly onRetry: () => void;
  readonly onStartBlank: () => void;
}

/** Step 2 of an existing project: a repository already on this host, or one cloned from a URL. */
export function LocateStep({ headingRef, formId, onSubmit, draft, onChange, projectsDir, hostLoaded, folderProblem, clone, canClone, onRetry, onStartBlank }: LocateStepProps) {
  const cloning = clone.status === 'cloning';
  return (
    <div className="flex flex-col">
      <StepHeading ref={headingRef} className="sr-only">Locate your project</StepHeading>
      <form id={formId} onSubmit={onSubmit} className="flex flex-col gap-3.5 px-4 pt-4 pb-1">
        <SegmentedControl block size="sm" aria-label="Source" items={SOURCES.map((item) => ({ ...item, disabled: cloning && item.value !== draft.source }))} value={draft.source} onValueChange={(source) => onChange({ source: source as Source })} />
        {draft.source === 'folder' ? (
          <div className="flex flex-col gap-1.5">
            <Field label="Folder">
              <Input code placeholder="~/Development/my-app" value={draft.folder} invalid={folderProblem !== null} onChange={(event) => onChange({ folder: event.target.value })} />
            </Field>
            {folderProblem !== null && (
              <p role="alert" className="m-0 text-xs leading-[18px] text-destructive wrap-anywhere">
                {folderProblem.message}
                {folderProblem.notRepository && <> Choose a folder that contains .git, or <TextLink onClick={onStartBlank}>start blank</TextLink> instead.</>}
              </p>
            )}
          </div>
        ) : (
          <>
            <Field label="Repository URL" hint="HTTPS or SSH. Private repositories use this host's git credentials.">
              <Input code disabled={cloning} placeholder="git@github.com:owner/repo.git" value={draft.url} onChange={(event) => onChange({ url: event.target.value })} />
            </Field>
            <Field label="Destination" hint={hostLoaded && projectsDir === undefined ? 'This host has no projects folder: set RELAY_PROJECTS_DIR.' : 'Must not exist yet.'}>
              <span className="flex h-[34px] min-w-0 items-center overflow-hidden rounded-sm border border-field-edge bg-background/70 transition-colors focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/30 max-md:h-9">
                <span className="min-w-0 flex-initial truncate pl-2.5 font-mono text-[16px] text-muted-foreground md:text-[13px]">{projectsDir === undefined ? '' : joinPath(projectsDir, '')}</span>
                <input aria-label="Folder name" disabled={cloning} className="h-full min-w-16 flex-1 bg-transparent pr-2.5 font-mono text-[16px] outline-none md:text-[13px]" value={draft.cloneFolder} onChange={(event) => onChange({ cloneFolder: event.target.value })} />
              </span>
            </Field>
            <Field label="Branch (optional)">
              <Input code disabled={cloning} placeholder="Default branch" value={draft.branch} onChange={(event) => onChange({ branch: event.target.value })} />
            </Field>
            <CloneFeedback clone={clone} folder={draft.cloneFolder.trim()} canRetry={canClone} onRetry={onRetry} />
          </>
        )}
      </form>
      {draft.source === 'folder' && (
        <div className="mt-2 border-t border-hairline">
          <FolderPicker start={projectsDir ?? '~'} projectsDir={projectsDir} selected={draft.folder} onPick={(folder) => onChange({ folder })} />
        </div>
      )}
    </div>
  );
}

/** The clone's live state: a progress line while it runs, and a retryable error once it fails. */
function CloneFeedback({ clone, folder, canRetry, onRetry }: { readonly clone: CloneState; readonly folder: string; readonly canRetry: boolean; readonly onRetry: () => void }) {
  if (clone.status === 'cloning') {
    return (
      <p role="status" className="m-0 flex items-center gap-2 rounded-md bg-secondary px-3 py-2 text-[13px]">
        <StatusIcon tone="building" size={14} />
        <span className="min-w-0 truncate">Cloning {folder}…</span>
      </p>
    );
  }
  if (clone.status !== 'failed') return null;
  return (
    <div role="alert">
      <Callout tone="destructive" icon="circle-alert" title="Could not clone this repository" description={clone.message} actions={<Button icon="rotate-cw" disabled={!canRetry} onClick={onRetry}>Try again</Button>} />
    </div>
  );
}
