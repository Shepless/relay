import { ENGINEERING_LIMITS, type SubsystemOwner } from '@relay-v3/contract';
import { useEffect, useRef, useState } from 'react';
import { editable, outside, OwnerEditSheet, type OwnerActions } from './OwnerEditSheet';
import { mintKey } from './quick-task-state';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';

type Draft = { rev: number; base: string; rows: SubsystemOwner[] };
type Editor = { row: SubsystemOwner | null; trigger: HTMLElement };
interface Props extends OwnerActions {
  onDraft: (signal: AbortSignal) => Promise<{ hasCode: boolean | null; rows: readonly SubsystemOwner[] }>;
}

function waitingForCode({ base, configured }: OwnerActions['saved'], emptyBase?: string) {
  return !base || (!configured && emptyBase === base);
}

export function OwnerList({ onDraft, ...actions }: Props) {
  const { saved, disabled } = actions;
  const [draft, setDraft] = useState<Draft>();
  const [editor, setEditor] = useState<Editor>();
  const [scan, setScan] = useState<'idle' | 'scanning' | 'cancelled' | 'empty' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  const scanning = scan === 'scanning';
  const [emptyBase, setEmptyBase] = useState<string>();
  const deferred = waitingForCode(saved, emptyBase);
  const locked = disabled || scanning || deferred;
  const rows = draft?.rows ?? saved.rows;

  function close(committed = false) {
    if (committed) setDraft(undefined);
    setEditor(undefined);
  }

  async function start() {
    if (request.current || !saved.base) return;
    const controller = new AbortController();
    request.current = controller;
    setScan('scanning');
    try {
      const result = await onDraft(controller.signal);
      if (controller.signal.aborted) return;
      setEmptyBase(result.hasCode === false ? saved.base : undefined);
      if (result.hasCode && result.rows.length) setDraft({ rev: saved.rev, base: saved.base, rows: result.rows.map(editable) });
      setScan(result.hasCode === null ? 'error' : result.rows.length ? 'idle' : 'empty');
    } catch {
      if (!controller.signal.aborted) setScan('error');
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function status() {
    return (
      <div role="status" className="flex flex-wrap items-center justify-between gap-2 empty:hidden max-md:px-4 text-sm text-muted-foreground">
        {disabled ? 'Read-only. Reconnect to edit owners.' : deferred ? 'Waiting for code. Commit code to start setup.'
          : scanning ? <>Scanning tracked code · 0 tokens<Button onClick={() => {
            request.current?.abort();
            request.current = null;
            setScan('cancelled');
          }}>Cancel</Button></>
          : draft ? <>Draft only. Review before replacing the Owner List.
            <Button variant="primary" disabled={!saved.configured && !rows.length} onClick={e => setEditor({ row: null, trigger: e.currentTarget })}>Review draft</Button></>
          : scan === 'error' ? 'Couldn’t read the repository. Check access and try again.'
          : scan === 'cancelled' ? 'Scan cancelled. Nothing was saved.'
          : scan === 'empty' ? 'No owners suggested. Add an owner manually.'
          : !rows.length ? 'No owners yet. Draft a list from tracked code for 0 tokens.' : null}
      </div>
    );
  }

  return (
    <section className="min-w-0 space-y-3 border-t border-hairline max-md:border-0 md:pt-5">
      <div className="flex flex-wrap items-center justify-between gap-3 max-md:px-4">
        <div>
          <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">Subsystem Owner List</h2>
          <p className="text-[13px] text-muted-foreground">New uses outside these paths fail the check.</p>
        </div>
        <div className="flex flex-wrap gap-2 max-md:[&>button]:min-h-11">
          {draft ? <Button variant="ghost" onClick={() => setDraft(undefined)}>Discard draft</Button>
            : <Button icon="scan" disabled={locked} onClick={start}>{scan === 'error' ? 'Try again' : 'Draft from repo'}</Button>}
          <Button icon="plus" disabled={locked || rows.length >= ENGINEERING_LIMITS.owners}
            onClick={e => setEditor({ trigger: e.currentTarget, row: { id: mintKey(), job: '', paths: [], protectedPatterns: [], pureRoots: [] } })}>
            Add owner
          </Button>
        </div>
      </div>
      {status()}
      {rows.length > 0 && <FlatGroup label={draft ? 'Proposed owners' : 'Approved owners'} count={rows.length} className="pt-0">
        <FlatList>
          {rows.map((row, i) => {
            const count = draft ? 'Draft' : outside(saved.rows[i]!);
            const missing = !draft && saved.missing.some(item => item.job === row.job);
            return <FlatListRow key={row.id}>
              <Button variant="ghost" disabled={locked} onClick={e => setEditor({ row: editable(row), trigger: e.currentTarget })}
                className="grid h-auto pointer-coarse:h-auto text-foreground min-h-11 w-full grid-cols-[minmax(0,1fr)_auto_auto] gap-x-2 gap-y-1 py-3 text-left whitespace-normal md:grid-cols-[auto_minmax(0,1fr)_auto_auto]">
                <span className="hidden text-muted-foreground md:row-span-2 md:block"><Icon name="folder" /></span>
                <span className="wrap-anywhere text-sm font-medium">{row.job} {row.pureRoots.length > 0 && <Badge>Pure folder</Badge>}</span>
                <span className="text-xs tabular-nums">{missing ? <span className="text-destructive">Missing path</span>
                  : count}</span>
                <Icon name="chevron-right" size={14} />
                <span className="col-span-full min-w-0 text-xs font-normal text-muted-foreground md:col-start-2 md:col-end-3">
                  {row.paths.map(path => <code key={path} className="block wrap-anywhere">{path}</code>)}
                </span>
              </Button>
            </FlatListRow>;
          })}
        </FlatList>
      </FlatGroup>}
      {editor && <OwnerEditSheet {...actions} initial={editor.row} draft={draft}
        onStage={({ expectedRev, base, rows }) => setDraft({ rev: expectedRev, base, rows })}
        onClose={close}
        returnFocus={() => (editor.trigger.isConnected ? editor.trigger : heading.current)?.focus()} />}
    </section>
  );
}
