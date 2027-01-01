import { ENGINEERING_LIMITS, engineeringStandards, renderEngineeringStandards, type EngineeringStandard, type RenderedSurface } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { openSettings } from '../layouts/nav';
import { describeSurface } from '../transport/error';
import { RpcFailure } from '../transport/rpc';
import { Input } from '../ui/input';
import { Button, IconButton } from './relay/Button';
import { Icon } from './relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { SaveBar, saveNotice } from './settings/SaveBar';

type Rows = readonly EngineeringStandard[];
type Snapshot = { readonly rev: number; readonly rows: Rows };
type Entry = { key: number; row: EngineeringStandard };

interface StandardsEditorProps {
  readonly saved: Snapshot;
  /** Present even when the project inherits zero host rows. */
  readonly inherited?: Rows;
  readonly disabled?: boolean;
  readonly onSave: (input: { expectedRev: number; rows: EngineeringStandard[] }) => Promise<Snapshot>;
}

const columns = [['do', 'Do'], ['dont', 'Don’t']] as const;
const guides = [
  ['testing', 'Choose a focused test for each change.'],
  ['boundaries', 'Check which module owns a decision.'],
  ['performance', 'Keep repeated work and memory use bounded.'],
  ['hygiene', 'Find unused files, exports and temporary fixes.'],
] as const;

function ReadOnlyRows({ rows }: { rows: Rows }) {
  if (!rows.length) return <p className="px-4 py-2 text-xs text-muted-foreground md:px-0">No saved standards.</p>;
  return (
    <FlatList>
      {rows.map((row, index) => (
        <FlatListRow key={index} className="grid gap-2 px-4 py-2 text-[13px] md:grid-cols-2 md:px-3">
          {columns.map(([field, label]) => (
            <div key={field}><span className="text-xs text-muted-foreground">{label} </span>{row[field]}</div>
          ))}
        </FlatListRow>
      ))}
    </FlatList>
  );
}

function GuideIndex() {
  return (
    <FlatGroup label="On-demand guides" icon="book-open" actions={<span className="text-xs text-muted-foreground">Built in</span>}>
      <FlatList>
        {guides.map(([name, summary]) => (
          <FlatListRow key={name} className="flex items-center gap-2 px-4 py-2 text-xs md:px-3">
            <code className="w-24 shrink-0">{name}</code>
            <span className="text-muted-foreground">{summary}</span>
          </FlatListRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

function validate(entries: Entry[], inherited: Rows | undefined) {
  const rows = entries.map(({ row }) => ({ do: row.do.trim(), dont: row.dont.trim() }));
  const result = engineeringStandards.safeParse(rows);
  const meter = result.ok ? renderEngineeringStandards(inherited ?? [], rows) : null;
  const invalid = rows.some(row => !row.do || !row.dont) ? 'Fill in both cells before saving.'
    : !result.ok ? 'Use short, single-line entries and keep the table within the size limit.' : undefined;

  return { rows, meter, invalid };
}

function EditorHeading({ project, meter }: { project: boolean; meter: ReturnType<typeof renderEngineeringStandards> | null }) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 md:px-0">
        <div>
          <h2 className="font-semibold">Engineering standards</h2>
          <p className="text-xs text-muted-foreground">{project ? 'Relay uses host and project rules together.' : 'These rules apply to every project.'}</p>
        </div>
        <output className="text-xs tabular-nums text-muted-foreground">
          <strong className="text-foreground">{meter ? '~' + meter.tokens.toLocaleString() : '—'}</strong> / {ENGINEERING_LIMITS.warningTokens.toLocaleString()} tokens
        </output>
      </div>
      {meter?.warning && <p role="status" className="flex items-center gap-2 px-4 text-xs text-muted-foreground md:px-0">
        <Icon name="circle-alert" size={14} />Over the suggested length. All rows will still be included.
      </p>}
    </>
  );
}

function useStandards({ saved, inherited, disabled = false, onSave }: StandardsEditorProps) {
  const [confirmed, setConfirmed] = useState(saved);
  const latest = saved.rev >= confirmed.rev ? saved : confirmed;
  const [draft, setDraft] = useState<{ base: Snapshot; entries: Entry[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [rejectedRev, setRejectedRev] = useState<number>();
  const [error, setError] = useState<RenderedSurface>();
  const nextKey = useRef<number>(ENGINEERING_LIMITS.standards);
  const entries = draft?.entries ?? latest.rows.map((row, key) => ({ row, key }));
  const base = draft?.base ?? latest;
  const canReview = base.rev !== latest.rev;
  const stale = canReview || base.rev === rejectedRev;
  const locked = disabled || saving;
  const section = inherited ? 'Project standards' : 'Host standards';
  const { rows, meter, invalid } = validate(entries, inherited);

  function update(next: Entry[], revision = base) {
    setError(undefined);
    const unchanged = next.length === revision.rows.length && next.every(({ row }, i) =>
      row.do === revision.rows[i]?.do && row.dont === revision.rows[i]?.dont);
    setDraft(unchanged ? null : { base: revision, entries: next });
  }

  function review() {
    update(entries, latest);
  }

  function move(from: number, to: number) {
    const next = entries.slice();
    next.splice(to, 0, ...next.splice(from, 1));
    update(next);
  }

  function add() {
    update([...entries, { key: nextKey.current++, row: { do: '', dont: '' } }]);
  }

  function discard() {
    setDraft(null);
    setError(undefined);
  }

  async function save() {
    if (!draft || locked || stale || invalid) return;
    setSaving(true);
    setError(undefined);
    try {
      setConfirmed(await onSave({ expectedRev: base.rev, rows }));
      setDraft(null);
    } catch (failure) {
      if (failure instanceof RpcFailure && failure.code === 'conflict') setRejectedRev(base.rev);
      else setError(describeSurface(failure));
    } finally {
      setSaving(false);
    }
  }

  return { section, entries, locked, update, move, add, latest, canReview, review, stale, draft, saving, invalid, error, discard, save, meter };
}

function saveMessage({ canReview, stale, error, invalid }: ReturnType<typeof useStandards>): RenderedSurface | undefined {
  if (canReview) return saveNotice('Compare the saved rows with your edits. Choose Review changes to keep your edits or Discard to load the saved rows.');
  if (stale) return saveNotice('Standards changed. Waiting for the latest version.');
  return error ?? (invalid ? saveNotice(invalid) : undefined);
}

function EditableRows({ section, entries, locked, update, move, add }: ReturnType<typeof useStandards>) {
  return (
    <FlatGroup label={section} actions={
      <Button size="sm" icon="plus" disabled={locked || entries.length >= ENGINEERING_LIMITS.standards}
        onClick={add}>Add row</Button>
    }>
      {!entries.length && <p className="px-4 py-2 text-xs text-muted-foreground md:px-0">No standards yet.</p>}
      <FlatList>
        {entries.map(({ key, row }, index) => (
          <FlatListRow key={key} className="flex flex-col gap-2 px-4 py-2 md:flex-row md:items-end md:px-3">
            {columns.map(([field, label]) => (
              <label key={field} className="min-w-0 flex-1 text-xs text-muted-foreground">
                <span className={index ? 'md:sr-only' : undefined}>{label}</span>
                <Input aria-label={label + ' ' + (index + 1)} className="bg-composer" value={row[field]}
                  disabled={locked} maxLength={ENGINEERING_LIMITS.cell} aria-invalid={!row[field].trim()}
                  onChange={event => update(entries.with(index, { key, row: { ...row, [field]: event.target.value } }))} />
              </label>
            ))}
            <div className="flex justify-end max-md:gap-4 pointer-coarse:gap-3">
              <IconButton size="sm" icon="arrow-up" label={`Move row ${index + 1} up`} disabled={locked || !index} onClick={() => move(index, index - 1)} />
              <IconButton size="sm" icon="arrow-down" label={`Move row ${index + 1} down`} disabled={locked || index === entries.length - 1} onClick={() => move(index, index + 1)} />
              <IconButton size="sm" icon="trash-2" label={`Remove row ${index + 1}`} disabled={locked} onClick={() => update(entries.toSpliced(index, 1))} />
            </div>
          </FlatListRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

/** Mount once per scope. Only explicit review advances a draft’s base revision. */
export function StandardsEditor(props: StandardsEditorProps) {
  const { inherited, disabled = false } = props;
  const editor = useStandards(props);
  const { section, latest, stale, draft, saving, invalid, discard, save, meter } = editor;
  return (
    <section aria-label="Engineering standards" className="flex min-w-0 flex-col gap-2">
      <EditorHeading project={!!inherited} meter={meter} />
      {inherited && (
        <FlatGroup label="Host standards" count={inherited.length} actions={
          <Button size="sm" variant="ghost" iconRight="arrow-up-right" onClick={() => openSettings('general', 'rules')}>Edit host standards</Button>
        }>
          <ReadOnlyRows rows={inherited} />
        </FlatGroup>
      )}
      <EditableRows {...editor} />
      {editor.canReview && (
        <FlatGroup label="Latest saved standards" actions={
          <Button size="sm" disabled={editor.locked} onClick={editor.review}>Review changes</Button>
        }>
          <ReadOnlyRows rows={latest.rows} />
        </FlatGroup>
      )}
      {disabled && <p className="px-4 text-xs text-muted-foreground md:px-0">Read-only. Reconnect to edit standards.</p>}
      {!inherited && <GuideIndex />}
      <SaveBar sections={draft ? [section] : []} saving={saving} invalid={disabled || stale || !!invalid}
        error={saveMessage(editor)}
        onDiscard={discard} onSave={save} />
    </section>
  );
}
