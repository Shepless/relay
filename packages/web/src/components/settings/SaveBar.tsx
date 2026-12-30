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

/** Tab-level save bar for typed fields (switches and choices save at once). */
export function SaveBar({ sections, onSave, onDiscard, saving, invalid, error }: SaveBarProps) {
  if (sections.length === 0 && !error) return null;
  const bad = Boolean(error);
  const summary = error ?? sections.join(', ');
  return (
    <div
      role="region"
      aria-label={saving ? 'Saving changes' : bad ? 'Changes not saved' : 'Unsaved changes'}
      aria-busy={saving || undefined}
      className="sticky bottom-3 z-5 flex min-w-0 items-center gap-2 rounded-xl border border-raised-edge bg-card py-2 pr-2 pl-3 shadow-glass md:bottom-4 md:pl-3.5"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <b className={bad ? 'flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-destructive' : 'flex items-center gap-1.5 text-[13px] leading-[18px] font-medium'}>
          {bad ? <Icon name="circle-alert" size={14} /> : saving ? null : <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />}
          {saving ? 'Saving…' : bad ? 'Not saved' : 'Unsaved changes'}
        </b>
        <span className="truncate text-xs leading-4 text-muted-foreground max-md:hidden">{summary}</span>
      </div>
      <Button variant="ghost" size="sm" onClick={onDiscard} disabled={saving ?? false}>Discard</Button>
      <Button variant="primary" size="sm" onClick={onSave} loading={saving ?? false} disabled={invalid ?? false}>{saving ? 'Saving' : 'Save'}</Button>
    </div>
  );
}
