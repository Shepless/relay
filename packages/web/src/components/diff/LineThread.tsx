import { useState, type KeyboardEvent } from 'react';
import { Button } from '../relay/Button';
import { Textarea } from '../relay/Form';
import { Badge } from '../relay/Badge';
import { lineLabel, type Anchor, type Composer, type Draft } from './diff-state';

/** What a diff file needs to let the owner comment: the drafts, the open composer and what each does. */
export interface ThreadControls {
  readonly drafts: readonly Draft[];
  readonly composer: Composer | null;
  readonly onSubmit: (text: string) => void;
  readonly onCancel: () => void;
  readonly onEdit: (draft: Draft) => void;
  readonly onDelete: (draft: Draft) => void;
}

const describe = (anchor: Anchor): string => (anchor.from === anchor.to ? `line ${anchor.from}` : `lines ${anchor.from} to ${anchor.to}`);

/** The box a comment is written in: Cmd/Ctrl+Enter adds it, Esc discards it. */
function LineComposer({ composer, onSubmit, onCancel }: Pick<ThreadControls, 'onSubmit' | 'onCancel'> & { readonly composer: Composer }) {
  const [text, setText] = useState(composer.initial);
  const ready = text.trim() !== '';
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape') onCancel();
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && ready) onSubmit(text.trim());
  };
  return (
    <div role="group" aria-label={`New comment on ${describe(composer)}`} className="m-2 flex max-w-2xl min-w-0 flex-col gap-2 rounded-lg border border-primary bg-background p-2 max-md:max-w-none">
      <div className="flex flex-wrap items-center gap-2 text-xs"><b>{composer.editId === undefined ? 'New comment' : 'Edit comment'}</b><Badge>{lineLabel(composer)}</Badge></div>
      <Textarea aria-label="Comment" autoFocus rows={3} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={keys}
        placeholder="What should change on these lines?" className="max-md:text-base" />
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 text-xs text-muted-foreground">⌘/Ctrl+Enter to add · Esc to discard</span>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="primary" disabled={!ready} onClick={() => onSubmit(text.trim())}>{composer.editId === undefined ? 'Add comment' : 'Save comment'}</Button>
      </div>
    </div>
  );
}

/** The drafts that end on a line, then the composer if it ends there too. */
export function LineThread({ controls, drafts, composer }: { readonly controls: ThreadControls; readonly drafts: readonly Draft[]; readonly composer: Composer | null }) {
  return (
    <div className="flex flex-col gap-2 border-y border-border bg-card px-2 py-2 font-sans">
      {drafts.map((draft) => (
        <div key={draft.id} className="flex flex-col gap-1 rounded-lg border border-border bg-background p-2 text-[13px]">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <b>You</b><Badge>{`Draft · ${lineLabel(draft)}`}</Badge><span className="flex-1" />
            <Button size="sm" variant="ghost" onClick={() => controls.onEdit(draft)}>Edit</Button>
            <Button size="sm" variant="ghost" aria-label="Delete draft" onClick={() => controls.onDelete(draft)}>✕</Button>
          </div>
          <p className="break-words whitespace-pre-wrap">{draft.text}</p>
        </div>
      ))}
      {composer !== null && <LineComposer key={composer.editId ?? 'new'} composer={composer} onSubmit={controls.onSubmit} onCancel={controls.onCancel} />}
    </div>
  );
}
