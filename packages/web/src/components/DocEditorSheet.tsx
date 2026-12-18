import { isId } from '@relay-v3/contract';
import { useState } from 'react';
import { useMediaQuery, BELOW_MD } from '../ui/use-media-query';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { ChatMarkdown } from './ChatMarkdown';
import { AttachFilesDialog, DeleteFilesDialog } from './FileAttachDialog';
import type { ProjectFile } from './files-grouping';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Field, Input, Switch, Textarea } from './relay/Form';
import { Icon } from './relay/Icon';
import { Text } from './relay/Layout';
import { Panel, SettingRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { Sheet } from './relay/Templates';
import { useRemote } from './SettingsPanel';

type Attachment = ProjectFile['attachments'][number];

interface DocFields {
  readonly title: string;
  readonly summary: string;
  readonly alwaysInclude: boolean;
  readonly body: string;
}

const DOC_CHROME = 'border-hairline [&>header]:border-b [&>header]:border-hairline md:[&>footer]:px-6';

const BLANK: DocFields = { title: '', summary: '', alwaysInclude: false, body: '' };

/** About four characters to a token: close enough to say what pinning a doc costs every prompt. */
const tokensOf = (doc: DocFields): string => {
  const tokens = Math.ceil((doc.title.length + doc.summary.length + doc.body.length) / 4);
  return tokens < 1000 ? `${tokens}` : `${(tokens / 1000).toFixed(1)}k`;
};

interface DocEditorSheetProps {
  readonly projectId: string;
  /** The Living Doc to edit; null starts a new one. */
  readonly file: ProjectFile | null;
  readonly onClose: () => void;
  /** The doc, or what it is attached to, changed: the file list reads again. */
  readonly onChanged: () => void;
}

/**
 * A Living Doc in an inspector sheet: its title, one-line summary (the prompt index), whether every prompt carries it,
 * what it is attached to, and its Markdown body to edit or preview. Mount it afresh (`key`) for each doc.
 */
export function DocEditorSheet({ file, ...rest }: DocEditorSheetProps) {
  if (file === null) return <DocForm file={null} initial={BLANK} {...rest} />;
  return <ExistingDoc file={file} {...rest} />;
}

/** The doc read in full, then its form: a skeleton while it is read, and why not (with Retry) when it cannot be. */
function ExistingDoc({ projectId, file, onClose, onChanged }: DocEditorSheetProps & { readonly file: ProjectFile }) {
  const socket = useTransport();
  const read = () => socket.call('files.readDoc', { path: file.path }, projectId);
  const doc = useRemote(read);
  if (doc.value !== null) {
    const { title, summary, alwaysInclude, body } = doc.value;
    return <DocForm projectId={projectId} file={file} initial={{ title, summary, alwaysInclude, body }} onClose={onClose} onChanged={onChanged} />;
  }
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" className={DOC_CHROME} title={<Text variant="code" truncate>{file.name}</Text>}>
      <div className="flex flex-col gap-3 p-4 md:px-6">
        {doc.error === null
          ? <div role="status" aria-label="Reading the doc" className="flex flex-col gap-2"><Skeleton className="h-8" /><Skeleton className="h-8" /><Skeleton className="h-40" /></div>
          : (
            <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/12 p-2 text-destructive">
              <span className="small min-w-0 break-words">{doc.error}</span>
              <Button size="sm" variant="outline" onClick={() => void doc.run(read, 'Could not read')}>Retry</Button>
            </div>
          )}
      </div>
    </Sheet>
  );
}

type Asking = 'discard' | 'delete' | 'attach' | null;

interface DocFormProps extends Pick<DocEditorSheetProps, 'projectId' | 'file' | 'onClose' | 'onChanged'> {
  readonly initial: DocFields;
}

function DocForm({ projectId, file, initial, onClose, onChanged }: DocFormProps) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const [draft, setDraft] = useState(initial);
  const [asking, setAsking] = useState<Asking>(null);
  const [saving, setSaving] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const change = (fields: Partial<DocFields>) => setDraft((now) => ({ ...now, ...fields }));
  const dirty = (Object.keys(initial) as (keyof DocFields)[]).some((key) => draft[key] !== initial[key]);
  const requestClose = () => (dirty ? setAsking('discard') : onClose());
  const size = phone ? 'touch' : 'md';

  const save = () => {
    setSaving({ busy: true, error: null });
    socket.call('files.saveDoc', { ...(file === null ? {} : { path: file.path }), title: draft.title.trim(), summary: draft.summary.trim(), alwaysInclude: draft.alwaysInclude, body: draft.body }, projectId).then(
      () => { onChanged(); onClose(); },
      (error: unknown) => setSaving({ busy: false, error: `Not saved: ${messageOf(error)}` }),
    );
  };

  const footer = (
    <>
      {file !== null && <Button size={size} variant="danger" icon="trash-2" disabled={saving.busy} onClick={() => setAsking('delete')}>Delete doc</Button>}
      <span className="flex-1" />
      <Button size={size} disabled={saving.busy} onClick={requestClose}>Cancel</Button>
      <Button size={size} variant="primary" disabled={!dirty || draft.title.trim() === ''} loading={saving.busy} onClick={save}>{saving.busy ? 'Saving…' : 'Save'}</Button>
    </>
  );
  return (
    <>
      <Sheet open onOpenChange={(open) => !open && requestClose()} kind="inspector" className={DOC_CHROME} footer={footer}
        title={file === null ? 'New doc' : <Text variant="code" truncate>{file.name}</Text>}
        badges={dirty ? <Badge variant="outline">Unsaved changes</Badge> : undefined}>
        <div className="flex flex-col gap-4 p-4 md:px-6">
          <Field label="Title"><Input aria-label="Title" size={size} value={draft.title} onChange={(event) => change({ title: event.currentTarget.value })} /></Field>
          <Field label="Summary" hint="One line, shown in the prompt index so agents know when to read this doc.">
            <Input aria-label="Summary" size={size} value={draft.summary} onChange={(event) => change({ summary: event.currentTarget.value })} />
          </Field>
          <Panel>
            <SettingRow label="Always include in every prompt"
              description={draft.alwaysInclude ? `Carried by every step (about ${tokensOf(draft)} tokens each).` : `Off: listed in the index and read on demand (saves about ${tokensOf(draft)} tokens per step).`}
              control={<Switch touch={phone} aria-label="Always include in every prompt" checked={draft.alwaysInclude} onCheckedChange={(alwaysInclude) => change({ alwaysInclude })} />} />
          </Panel>
          <Attached projectId={projectId} file={file} onChanged={onChanged} onAttach={() => setAsking('attach')} />
          <BodyField body={draft.body} onChange={(body) => change({ body })} />
          {saving.error !== null && <p role="alert" className="small m-0 break-words text-destructive">{saving.error}</p>}
        </div>
      </Sheet>
      <DocDialogs asking={asking} projectId={projectId} file={file} onClose={onClose} onChanged={onChanged} onDone={() => setAsking(null)} />
    </>
  );
}

/** The Markdown body, to edit or to preview as it will read. */
function BodyField({ body, onChange }: { readonly body: string; readonly onChange: (body: string) => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="small flex-1 text-muted-foreground">Body</span>
        <SegmentedControl size="sm" aria-label="Body view" items={[{ value: 'edit', label: 'Edit' }, { value: 'preview', label: 'Preview' }]} value={mode} onValueChange={(next) => setMode(next === 'preview' ? 'preview' : 'edit')} />
      </div>
      {mode === 'edit'
        ? <Textarea code aria-label="Markdown body" rows={phone ? 14 : 18} className="field-sizing-fixed resize-y" value={body} onChange={(event) => onChange(event.currentTarget.value)} />
        : (
          <div aria-label="Preview" className="min-h-40 border-t border-hairline py-3 wrap-anywhere">
            {body.trim() === '' ? <Text variant="small" muted>Nothing to preview yet.</Text> : <ChatMarkdown text={body} streaming={false} renderCard={() => null} />}
          </div>
        )}
    </div>
  );
}

interface DocDialogsProps extends Pick<DocFormProps, 'projectId' | 'file' | 'onClose' | 'onChanged'> {
  readonly asking: Asking;
  /** The question was answered without closing the sheet. */
  readonly onDone: () => void;
}

/** The question the editor is asking, over the sheet: whether to discard edits, delete the doc, or what to attach it to. */
function DocDialogs({ asking, projectId, file, onClose, onChanged, onDone }: DocDialogsProps) {
  if (asking === 'discard') return <DiscardDialog onKeep={onDone} onDiscard={onClose} />;
  if (file === null) return null;
  if (asking === 'delete') return <DeleteFilesDialog projectId={projectId} files={[file]} onClose={onDone} onDeleted={() => { onChanged(); onClose(); }} />;
  if (asking === 'attach') return <AttachFilesDialog projectId={projectId} paths={[file.path]} onClose={onDone} onAttached={onChanged} />;
  return null;
}

function DiscardDialog({ onKeep, onDiscard }: { readonly onKeep: () => void; readonly onDiscard: () => void }) {
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && onKeep()} title="Discard changes?" description="The doc has changes that are not saved">
      <p className="m-0 px-4 py-3 text-sm">Your edits to this doc will be lost.</p>
      <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <Button autoFocus onClick={onKeep}>Keep editing</Button>
        <Button variant="danger" onClick={onDiscard}>Discard</Button>
      </div>
    </Modal>
  );
}

interface AttachedProps {
  readonly projectId: string;
  readonly file: ProjectFile | null;
  readonly onChanged: () => void;
  readonly onAttach: () => void;
}

/** The milestones and slices the doc is attached to, each detachable, and a way to attach more (a new doc has no file to attach yet). */
function Attached({ projectId, file, onChanged, onAttach }: AttachedProps) {
  const socket = useTransport();
  const [detaching, setDetaching] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const detach = (path: string, each: Attachment) => {
    const label = each.code ?? each.title;
    const target = each.target === 'milestone' && isId('milestone', each.id) ? { target: 'milestone', milestoneId: each.id } as const
      : each.target === 'slice' && isId('slice', each.id) ? { target: 'slice', sliceId: each.id } as const : null;
    if (target === null) return setError(`Couldn't detach ${label}: it is not a milestone or slice of this project.`);
    setError(null);
    setDetaching((now) => new Set(now).add(each.id));
    socket.call('roadmap.detach', { ...target, path }, projectId)
      .then(onChanged, (failure: unknown) => setError(`Couldn't detach ${label}: ${messageOf(failure)}`))
      .finally(() => setDetaching((now) => { const next = new Set(now); next.delete(each.id); return next; }));
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="small text-muted-foreground">Attached to</span>
      {file === null ? <Text variant="small" muted>Save the doc to attach it to a milestone or slice.</Text> : (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {file.attachments.map((each) => (
            <span key={`${each.target}:${each.id}`} className="caption inline-flex max-w-full min-w-0 items-center overflow-hidden rounded-sm border border-hairline bg-secondary">
              <span className="inline-flex min-w-0 items-center gap-1.5 px-2 py-0.5">
                <Icon name={each.target === 'milestone' ? 'flag' : 'layers'} size={12} className="shrink-0 text-muted-foreground" />
                {each.code !== null && <span className="shrink-0 text-muted-foreground">{each.code}</span>}
                <span className="min-w-0 truncate">{each.title}</span>
              </span>
              <button type="button" aria-label={`Detach ${each.code ?? each.title}`} disabled={detaching.has(each.id)} onClick={() => detach(file.path, each)}
                className="inline-flex w-6 cursor-pointer items-center justify-center self-stretch border-l border-hairline text-muted-foreground outline-none hover:bg-destructive/12 hover:text-destructive focus-visible:shadow-[inset_0_0_0_2px_var(--primary)] disabled:opacity-50">
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          <Button size="sm" icon="paperclip" onClick={onAttach}>Attach to milestone/slice</Button>
        </div>
      )}
      {error !== null && <p role="alert" className="small m-0 break-words text-destructive">{error}</p>}
    </div>
  );
}
