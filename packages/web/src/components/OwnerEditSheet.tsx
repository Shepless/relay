import { OwnerSurface } from './relay/OwnerSurface';
import { ENGINEERING_LIMITS, subsystemOwners, type SubsystemOwner, type RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface, ownProblem } from '../transport/error';
import { RpcFailure } from '../transport/rpc';
import { ConfirmModal } from '../ui/modal';
import { Button } from './relay/Button';
import { Input, Switch } from './relay/Form';
import { Sheet } from './relay/Templates';
import { SettingRow } from './settings/SettingRow';
import { TagInput } from './settings/TagInput';

type Proposal = { expectedRev: number; base: string; rows: SubsystemOwner[] };
type Counted = SubsystemOwner & { counts: readonly { current: number }[] };
type Missing = readonly { job: string; path: string }[];
type Page = {
  sites: readonly { path: string; line: number; column: number; pattern: string }[];
  total: number; snapshot: string; nextCursor: string | null;
};
type Preview = { rows: readonly Counted[]; missing: Missing; impacted: Page };

export interface OwnerActions {
  saved: { configured: boolean; rev: number; base: string | null; rows: Counted[]; missing: Missing };
  disabled?: boolean;
  onPreview: (proposal: Proposal, cursor?: string) => Promise<Preview>;
  onLookup: (id: string, cursor?: string) => Promise<Page>;
  onSave: (proposal: Proposal) => Promise<unknown>;
}

interface Props extends OwnerActions {
  initial: SubsystemOwner | null;
  draft: { rev: number; base: string; rows: SubsystemOwner[] } | undefined;
  /** Why this module is being suggested, when the owner didn’t start the edit here. */
  note?: string | undefined;
  onStage: (proposal: Proposal) => void;
  onClose: (saved?: boolean) => void;
  returnFocus: () => void;
}

// Never echo server observations in an approval.
export function editable({ id, job, paths, protectedPatterns, pureRoots }: SubsystemOwner) {
  return { id, job, paths, protectedPatterns, pureRoots };
}

export function outside(row: Counted) {
  const count = row.counts.reduce((sum, rule) => sum + rule.current, 0);
  return count ? count.toLocaleString() + ' outside' : '0 debt';
}

function Sites({ first, load }: { first?: Page; load: (cursor?: string) => Promise<Page> }) {
  const [page, setPage] = useState(first);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  async function read(cursor?: string) {
    setBusy(true);
    setError(null);
    try {
      const next = await load(cursor);
      if (cursor && page?.snapshot !== next.snapshot) throw ownProblem('Locations changed');
      setOffset(cursor && page ? offset + page.sites.length : 0);
      setPage(next);
    } catch (failure) {
      setError(describeSurface(failure));
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-2 tabular-nums">
    {page && <>
      <p>{page.total > 0 && `${offset + 1}–${offset + page.sites.length} of `}{page.total.toLocaleString()} {first ? 'newly exposed' : 'existing'} uses</p>
      {page.sites.map((site, i) => <code className="block wrap-anywhere text-xs" key={i}>
        {site.path}:{site.line}:{site.column} · {site.pattern}
      </code>)}
    </>}
    {error && <OwnerSurface variant="inline" surface={error} />}
    {!page || error ? <Button loading={busy} onClick={() => read()}>{error ? 'Try again' : 'Show outside uses'}</Button>
      : <div className="flex gap-2">
        {offset > 0 && <Button loading={busy} onClick={() => {
          if (!first) return read();
          setOffset(0);
          setPage(first);
        }}>First page</Button>}
        {page.nextCursor && <Button loading={busy} onClick={() => read(page.nextCursor ?? undefined)}>Next page</Button>}
      </div>}
  </div>;
}

function Details({ row }: { row: SubsystemOwner | Counted }) {
  return <div className="space-y-1 border-b border-hairline py-2">
    <strong>{row.job}</strong>{'counts' in row && <span className="tabular-nums"> · {outside(row)}</span>}
    {row.paths.map(path => <code className="block" key={path}>{path}</code>)}
    <p>Protected patterns · {row.protectedPatterns.join(', ')}</p>
    {row.pureRoots.map(root => <p key={root.path}>Forbidden in {root.path} · {root.forbiddenPatterns.join(', ')}</p>)}
  </div>;
}

function Fields({ row, change, missing }: { row: SubsystemOwner; change: (row: SubsystemOwner) => void; missing: string[] }) {
  const roots = row.pureRoots;
  const update = (index: number, patch: Partial<typeof roots[number]>) =>
    change({ ...row, pureRoots: roots.map((root, i) => i === index ? { ...root, ...patch } : root) });
  const addRoot = () => change({ ...row, pureRoots: [...roots, {
    path: row.paths.find(path => path.endsWith('/') && !roots.some(root => root.path === path)) ?? '',
    forbiddenPatterns: [],
  }] });
  return <>
    <SettingRow label="Job title" stacked>
      <Input aria-label="Job title" placeholder="What does this module do?" value={row.job} onChange={e => change({ ...row, job: e.target.value })} />
    </SettingRow>
    <SettingRow label="Canonical paths" stacked hint="End folders with /. Press Enter after each entry.">
      <TagInput aria-label="Canonical paths" placeholder="Add file or folder" value={row.paths}
        isInvalid={path => missing.includes(path)} onChange={paths => change({ ...row, paths })} />
    </SettingRow>
    <SettingRow label="Protected patterns" stacked hint="New matches outside the module’s paths will fail the check.">
      <TagInput aria-label="Protected patterns" placeholder="Add call or import" value={row.protectedPatterns}
        onChange={protectedPatterns => change({ ...row, protectedPatterns })} />
    </SettingRow>
    <SettingRow label="Pure folder" hint="Block specific calls and imports inside this folder.">
      <Switch aria-label="Pure folder" checked={!!roots.length} onCheckedChange={enabled => enabled ? addRoot() : change({ ...row, pureRoots: [] })} />
    </SettingRow>
    {roots.map((root, i) => <SettingRow key={i} stacked label="Forbidden patterns">
      <Input aria-label={`Folder ${i + 1}`} placeholder="Folder ending in /" value={root.path} onChange={e => update(i, { path: e.target.value })} />
      <TagInput aria-label={`Forbidden patterns ${i + 1}`} placeholder="Add pattern" value={root.forbiddenPatterns}
        onChange={forbiddenPatterns => update(i, { forbiddenPatterns })} />
      {roots.length > 1 && <Button variant="ghost" onClick={() => change({ ...row, pureRoots: roots.filter((_, index) => index !== i) })}>Remove folder</Button>}
    </SettingRow>)}
    {!!roots.length && roots.length < ENGINEERING_LIMITS.pureRoots && <Button onClick={addRoot}>Add folder</Button>}
  </>;
}

function isConflict(error: unknown) {
  return error instanceof RpcFailure && error.code === 'conflict';
}

function prepare(row: Props['initial'], basis: Pick<Props['saved'], 'rev' | 'base'> & { rows: SubsystemOwner[] },
  saved: Props['saved'], preview: Preview | undefined, draft: boolean) {
  const rows = basis.rows.map(editable);
  const index = rows.findIndex(item => item.id === row?.id);
  const existing = index >= 0;
  const current = saved.rows.find(item => item.id === row?.id);
  if (row) rows[existing ? index : rows.length] = { ...row, job: row.job.trim() };
  const validation = subsystemOwners.safeParse(rows);
  const proposal = { expectedRev: basis.rev, base: basis.base ?? '', rows };
  const missing = preview?.missing ?? (draft ? [] : saved.missing.filter(item => item.job === current?.job &&
    (row?.paths.includes(item.path) || row?.pureRoots.some(root => root.path === item.path))));
  const invalid = validation.ok ? null : validation.issues[0]!.message;

  const title = !row ? 'Review draft' : existing ? 'Edit module' : 'Add module';

  return { index, existing, current, proposal, missing, invalid, title };
}

export function OwnerEditSheet({ initial, draft, note, saved, disabled, onStage, onPreview, onLookup, onSave, onClose, returnFocus }: Props) {
  const [row, setRow] = useState(initial);
  const [basis, setBasis] = useState(draft ?? saved);
  const [conflict, setConflict] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [confirm, setConfirm] = useState(false);
  const changed = basis.rev !== saved.rev || basis.base !== saved.base;
  const stale = changed || conflict;
  const locked = busy || disabled || stale || !basis.base;
  const { index, existing, current, proposal, missing, invalid, title } = prepare(row, basis, saved, preview, !!draft);
  // Approval validates the whole list, so keep edits together until every owner is valid.
  const staging = !!row && (!!draft || saved.missing.some(item => item.job !== current?.job));

  async function submit(remove = false) {
    setConfirm(false);
    if (locked || (!remove && (invalid || missing.length))) return;
    setBusy(true);
    setError(null);
    try {
      if (remove) proposal.rows.splice(index, 1);
      if (staging) onStage(proposal);
      else if (!preview && !remove) {
        setPreview(await onPreview(proposal));
        return;
      } else await onSave(proposal);
      onClose(!staging);
    } catch (failure) {
      setPreview(undefined);
      if (isConflict(failure)) setConflict(true);
      else setError(describeSurface(failure));
    } finally {
      setBusy(false);
    }
  }

  function footer() {
    const back = preview && row;
    return <>
      {existing && !preview && <Button variant="danger" disabled={locked} onClick={() => setConfirm(true)}>Remove</Button>}
      <Button className="ml-auto" variant="ghost" disabled={busy} onClick={() => back ? setPreview(undefined) : onClose()}>
        {back ? 'Back' : 'Cancel'}
      </Button>
      <Button variant="primary" loading={busy} disabled={locked || !!invalid || !!missing.length} onClick={() => submit()}>
        {buttonText()}
      </Button>
    </>;
  }

  function buttonText() {
    if (staging) return 'Update draft';
    if (!preview) return row ? 'Review changes' : 'Check impacted uses';
    if (draft || !saved.configured) return 'Approve Modules';
    return existing ? 'Save changes' : 'Save module';
  }

  function warning() {
    return <>
      {stale && <div role="alert" className="space-y-2">
        <p>Modules changed. Your edits are still here. Review the latest version before saving.</p>
        {changed && !draft && current && <Details row={current} />}
        {changed && draft && <div>
          <h3>Latest approved modules</h3>
          {saved.rows.map(item => <Details key={item.id} row={item} />)}
        </div>}
        {changed && <Button disabled={busy || disabled || !saved.base} onClick={() => {
          if (!saved.base) return;
          if (draft) {
            onStage({ expectedRev: saved.rev, base: saved.base, rows: draft.rows });
            setBasis({ ...draft, rev: saved.rev, base: saved.base });
          } else setBasis(saved);
          setError(null);
          setConflict(false);
          setPreview(undefined);
        }}>Use latest list with my edits</Button>}
      </div>}
    </>;
  }

  function body() {
    return <>
      {preview || !row ? <>
        {draft && <p>This replaces the entire approved list.</p>}
        {saved.rows.filter(old => !proposal.rows.some(item => item.id === old.id)).map(old => <p key={old.id}>Remove {old.job}</p>)}
        {preview ? <>
          {preview.rows.filter(item => !row || item.id === row.id).map(item => <Details key={item.id} row={item} />)}
          <h3 className="font-medium">Impacted uses</h3>
          <Sites first={preview.impacted} load={async cursor => (await onPreview(proposal, cursor)).impacted} />
        </> : proposal.rows.map(item => <Details key={item.id} row={item} />)}
      </> : <>
        <fieldset disabled={busy || disabled} className="min-w-0 [&_[role=group]>span]:h-auto [&_[role=group]>span>span]:whitespace-normal [&_[role=group]>span>span]:wrap-anywhere">
          <Fields row={row} change={setRow} missing={missing.map(item => item.path)} />
        </fieldset>
        {!draft && current && <div className="space-y-2">
          <p className="tabular-nums">Existing uses · {outside(current)}</p>
          <Sites key={saved.rev + '/' + saved.base} load={cursor => onLookup(current.id, cursor)} />
        </div>}
      </>}
    </>;
  }

  function errors() {
    return <>
      {missing.map(item => <p role="alert" className="text-destructive" key={item.job + item.path}>
        Missing path for {item.job} · {item.path}. Commit the path first or update the module.
      </p>)}
      {invalid && <p role="alert" className="text-destructive">
        {!row?.job.trim() || !row.paths.length || !row.protectedPatterns.length ? 'Enter a job, at least one path and a protected pattern.'
          : invalid}
      </p>}
      {error && <OwnerSurface variant="inline" surface={error} />}
    </>;
  }

  return <Sheet kind="form" open title={title} onOpenChange={open => { if (!open && !busy) onClose(); }}
    onCloseAutoFocus={e => { e.preventDefault(); returnFocus(); }}
    footer={footer()}>
    <div className="space-y-3 px-4 pb-4 text-sm wrap-anywhere md:px-6">
      {note && <p>{note}</p>}
      {warning()}
      {body()}
      {errors()}
    </div>
    <ConfirmModal open={confirm} title={`Remove ${basis.rows[index]?.job}?`} action="Remove module"
      message={staging ? 'This removes the module from the draft only.' : 'Relay will stop checking this module’s paths and patterns. The files will stay in the repository.'}
      onCancel={() => setConfirm(false)} onConfirm={() => submit(true)} />
  </Sheet>;
}
