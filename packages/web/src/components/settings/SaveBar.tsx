import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';

interface SaveBarProps {
  /** Names of the sections with unsaved edits; the bar shows only while there are some. */
  readonly sections: readonly string[];
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly saving?: boolean;
  /** A field is invalid: Save stays off until it is fixed. */
  readonly invalid?: boolean;
  /** Plain sentence for a failed save or an invalid field. */
  readonly error?: string | undefined;
}

/** Status line and detail: the section list is optional context on phones, a failure reason never is. */
function SaveStatus({ sections, saving, error }: Pick<SaveBarProps, 'sections' | 'saving' | 'error'>) {
  if (error) {
    return (
      <div className="flex min-w-0 flex-1 flex-col text-destructive">
        <b className="flex items-center gap-1.5 text-[13px] leading-[18px] font-medium"><Icon name="circle-alert" size={14} />Not saved</b>
        <span className="text-xs leading-4 wrap-anywhere">{error}</span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <b className="flex items-center gap-1.5 text-[13px] leading-[18px] font-medium">
        {saving ? 'Saving…' : <><span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />Unsaved changes</>}
      </b>
      <span className="truncate text-xs leading-4 text-muted-foreground max-md:hidden">{sections.join(', ')}</span>
    </div>
  );
}

const regionLabel = (saving: boolean | undefined, error: string | undefined) => (saving ? 'Saving changes' : error ? 'Changes not saved' : 'Unsaved changes');

/** Tab-level save bar for typed fields (switches and choices save at once). */
export function SaveBar({ sections, onSave, onDiscard, saving = false, invalid = false, error }: SaveBarProps) {
  if (sections.length === 0 && !error) return null;
  return (
    <div
      role="region"
      aria-label={regionLabel(saving, error)}
      aria-busy={saving || undefined}
      className="sticky bottom-3 z-5 flex min-w-0 items-center gap-2 rounded-xl border border-raised-edge bg-card py-2 pr-2 pl-3 shadow-glass md:bottom-4 md:pl-3.5"
    >
      <SaveStatus sections={sections} saving={saving} error={error} />
      <Button variant="ghost" size="sm" onClick={onDiscard} disabled={saving}>Discard</Button>
      <Button variant="primary" size="sm" onClick={onSave} loading={saving} disabled={invalid}>{saving ? 'Saving' : 'Save'}</Button>
    </div>
  );
}
