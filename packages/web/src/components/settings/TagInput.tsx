import { useState, type KeyboardEvent } from 'react';
import { cn } from '../../ui/cn';
import { IconButton } from '../relay/Button';

interface TagInputProps {
  readonly value: readonly string[];
  readonly onChange: (next: string[]) => void;
  readonly 'aria-label': string;
  readonly placeholder?: string;
  /** Muted text shown before each entry, e.g. `$TOOLS_DIR/`. */
  readonly prefix?: string;
  /** Entries for which this returns true are drawn as invalid. */
  readonly isInvalid?: (entry: string) => boolean;
  readonly disabled?: boolean;
}

/** Inline chip list for file and folder names: Enter or comma adds the trimmed text, duplicates and blanks are ignored. */
export function TagInput({ value, onChange, 'aria-label': label, placeholder, prefix, isInvalid, disabled }: TagInputProps) {
  const [draft, setDraft] = useState('');
  const commit = (raw: string) => {
    const entry = raw.trim();
    setDraft('');
    if (entry !== '' && !value.includes(entry)) onChange([...value, entry]);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commit(draft);
    } else if (e.key === 'Backspace' && draft === '' && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div role="group" aria-label={label} className="flex min-h-8.5 w-full min-w-0 flex-wrap items-center gap-1.5 rounded-sm border border-field-edge bg-foreground/3 px-1.5 py-1 focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-ring max-md:min-h-10">
      {value.map((entry) => (
        <span key={entry} aria-invalid={isInvalid?.(entry) || undefined} className={cn('inline-flex h-6 max-w-full min-w-0 items-center rounded-[4px] bg-secondary pl-2 font-mono text-[13px] text-foreground', isInvalid?.(entry) && 'text-destructive shadow-[inset_0_0_0_1px_var(--destructive)]')}>
          <span className="truncate">{prefix ? <span className="text-muted-foreground">{prefix}</span> : null}{entry}</span>
          <IconButton icon="x" label={`Remove ${entry}`} size="sm" disabled={disabled} className="size-5 min-w-0" onClick={() => onChange(value.filter((v) => v !== entry))} />
        </span>
      ))}
      <input
        aria-label={`Add to ${label}`}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => commit(draft)}
        className="h-6 min-w-24 flex-1 border-0 bg-transparent px-1 font-mono outline-none placeholder:text-muted-foreground/75 max-md:text-[16px] md:text-[13px]"
      />
    </div>
  );
}
