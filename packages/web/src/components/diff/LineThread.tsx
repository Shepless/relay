import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Button, IconButton } from '../relay/Button';
import { Textarea } from '../relay/Form';
import { Badge } from '../relay/Badge';
import type { LookItem } from './LookClosely';
import { lineLabel, type Anchor, type Composer, type Draft } from './diff-state';

/** What a diff file needs to let the owner comment: the drafts, the open composer and what each does. */
export interface ThreadControls {
  readonly drafts: readonly Draft[];
  readonly composer: Composer | null;
  readonly onChange: (text: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  readonly onEdit: (draft: Draft) => void;
  readonly onDelete: (draft: Draft) => void;
}

const describe = (anchor: Anchor): string => (anchor.from === anchor.to ? `line ${anchor.from}` : `lines ${anchor.from} to ${anchor.to}`);

/** True when a key event comes from a higher overlay (a menu or another dialog) that owns Esc first. */
const inOtherOverlay = (group: HTMLElement | null, target: EventTarget | null): boolean => {
  const overlay = target instanceof Element ? target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') : null;
  return overlay !== null && overlay !== group?.closest('[role="dialog"]');
};

/** The box a comment is written in: Cmd/Ctrl+Enter adds it, Esc discards it without closing the enclosing sheet. */
function LineComposer({ composer, onChange, onSubmit, onCancel }: Pick<ThreadControls, 'onChange' | 'onSubmit' | 'onCancel'> & { readonly composer: Composer }) {
  const groupRef = useRef<HTMLDivElement>(null);
  // Radix DismissableLayer listens on document in capture phase, so intercept Escape on window capture first.
  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || inOtherOverlay(groupRef.current, event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', onEscape, { capture: true });
    return () => window.removeEventListener('keydown', onEscape, { capture: true });
  }, [onCancel]);
  const ready = composer.text.trim() !== '';
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && ready) {
      event.preventDefault();
      onSubmit();
    }
  };
  return (
    <div ref={groupRef} role="group" aria-label={`New comment on ${describe(composer)}`} className="flex max-w-2xl min-w-0 flex-col gap-2 rounded-xl border border-raised-edge bg-composer p-3 motion-safe:transition-[border-color,box-shadow] focus-within:border-primary/70 focus-within:ring-2 focus-within:ring-primary/20 max-md:max-w-none">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-foreground">{composer.editId === undefined ? 'New comment' : 'Edit comment'}</span>
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{lineLabel(composer)}</span>
      </div>
      <Textarea aria-label="Comment" autoFocus rows={3} value={composer.text} onChange={(event) => onChange(event.target.value)} onKeyDown={keys}
        placeholder="What should change on these lines?" className="border-0 bg-transparent px-0 py-1 focus-visible:ring-0" />
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <span className="mr-auto text-xs text-muted-foreground max-md:hidden">⌘/Ctrl+Enter to add · Esc to discard</span>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="primary" disabled={!ready} onClick={onSubmit}>{composer.editId === undefined ? 'Add comment' : 'Save comment'}</Button>
      </div>
    </div>
  );
}

/** The drafts that end on a line, then the composer if it ends there too. */
export function LineThread({ controls, drafts, composer }: { readonly controls: ThreadControls; readonly drafts: readonly Draft[]; readonly composer: Composer | null }) {
  return (
    <div className="flex flex-col gap-2 border-y border-hairline bg-background/60 px-3 py-2.5 font-sans">
      {drafts.map((draft) => (
        <div key={draft.id} className="flex max-w-2xl flex-col gap-1.5 rounded-lg border border-hairline bg-card px-3 py-2.5 text-[13px] max-md:max-w-none">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-foreground">You</span>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{`Draft · ${lineLabel(draft)}`}</span>
            <span className="flex-1" />
            <Button size="sm" variant="ghost" onClick={() => controls.onEdit(draft)}>Edit</Button>
            <IconButton icon="x" size="sm" label="Delete draft" onClick={() => controls.onDelete(draft)} />
          </div>
          <p className="break-words whitespace-pre-wrap text-foreground">{draft.text}</p>
        </div>
      ))}
      {composer !== null && <LineComposer key={composer.editId ?? 'new'} composer={composer} onChange={controls.onChange} onSubmit={controls.onSubmit} onCancel={controls.onCancel} />}
    </div>
  );
}

/** A reviewer's callout, shown under the line it points at. */
export const ReviewerCallout = ({ item }: { readonly item: LookItem }) => (
  <div className="flex items-start gap-2 border-y border-hairline bg-background/60 px-3 py-2 font-sans text-xs">
    <Badge className="bg-primary text-primary-foreground">{item.n}</Badge>
    <p className="min-w-0 flex-1 break-words text-foreground">{item.by !== undefined && <span className="font-medium">{`${item.by}: `}</span>}{item.note}</p>
  </div>
);
