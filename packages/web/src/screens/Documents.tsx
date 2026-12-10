import type { RecordKind, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChatMarkdown } from '../components/ChatMarkdown';
import { listRecords, OpenedRecord, RECORD_KIND_STYLE, type RecordFile } from '../components/records';
import { Failure, messageOf, Panel, Saving, useDraft, useRemote, waiting } from '../components/SettingsPanel';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { cn } from '../ui/cn';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

const TABS = [
  { value: 'files', label: 'Files' },
  { value: 'packs', label: 'Knowledge packs' },
  { value: 'rules', label: 'House rules' },
] as const;
type Tab = (typeof TABS)[number]['value'];

const isTab = (value: string | null): value is Tab => TABS.some((tab) => tab.value === value);

/**
 * Documents (`#/p/<id>/documents?tab=files|packs|rules`): the reports, designs and Visual QA screenshots agents kept,
 * the project's knowledge packs with the proposals waiting on the owner, and its house rules. The tab lives in the
 * URL, so Back, Forward and bookmarks restore it. A design only ever runs inside the file viewer's sandboxed frame.
 */
export function Documents({ projectId }: { readonly projectId: string }) {
  const requested = useLocation().params.get('tab');
  const tab = isTab(requested) ? requested : 'files';
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2">
        <ButtonGroup label="Documents" size="lg" options={TABS} value={tab} onChange={(next) => navigate(projectHref(projectId, 'documents', { tab: next }))} className="[&>button]:cursor-pointer" />
      </div>
      {tab === 'files' && <Files key={projectId} projectId={projectId} />}
      {tab === 'packs' && <KnowledgePacks key={projectId} projectId={projectId} />}
      {tab === 'rules' && <HouseRules key={projectId} projectId={projectId} />}
    </div>
  );
}

type Pack = RpcOutput<'knowledge.list'>['packs'][number];
type Proposal = RpcOutput<'knowledge.proposals'>['proposals'][number];
type Loaded<T> = { readonly status: 'loading' } | { readonly status: 'ready'; readonly value: T } | { readonly status: 'failed'; readonly error: string };

/**
 * What `load` answers, read on mount and again by `reload`; a reload keeps the last answer shown until the new one.
 * Only the latest read's answer is shown, and none after unmount; `reload` settles once its answer is shown.
 */
function useLoaded<T>(load: () => Promise<T>) {
  const [state, setState] = useState<Loaded<T>>({ status: 'loading' });
  const live = useRef(true);
  /** Bumped by every read and every unmount. */
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const id = ++seq.current;
    const current = () => live.current && id === seq.current;
    try {
      const value = await load();
      if (current()) setState({ status: 'ready', value });
    } catch (error) {
      if (current()) setState({ status: 'failed', error: messageOf(error) });
    }
  }, [load]);
  useEffect(() => {
    live.current = true;
    void reload();
    return () => {
      live.current = false;
      seq.current += 1;
    };
  }, [reload]);
  return [state, reload] as const;
}

/** The packs, with a banner above them while proposals wait on the owner. */
function KnowledgePacks({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const [packs, reloadPacks] = useLoaded(useCallback(() => socket.call('knowledge.list', {}, projectId).then((out) => out.packs), [socket, projectId]));
  const [proposals, reloadProposals] = useLoaded(useCallback(() => socket.call('knowledge.proposals', {}, projectId).then((out) => out.proposals), [socket, projectId]));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  /** Resolves a proposal; its buttons stay disabled until the list without it is shown, so it is never resolved twice. */
  const resolve = async (id: string, accept: boolean) => {
    setBusy(id);
    setError(null);
    try {
      await socket.call('knowledge.resolveProposal', { id, accept }, projectId);
      await Promise.all([reloadProposals(), accept && reloadPacks()]); // an accepted proposal may add a pack or a file
    } catch (failure) {
      if (live.current) setError(messageOf(failure));
    } finally {
      if (live.current) setBusy(null);
    }
  };

  const waiting = proposals.status === 'ready' ? proposals.value : [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {proposals.status === 'failed' && <Said alert>{`The proposals could not be read: ${proposals.error}`}</Said>}
      {(waiting.length > 0 || error !== null) && <Proposals proposals={waiting} busy={busy} error={error} onResolve={(id, accept) => void resolve(id, accept)} />}
      <Loads state={packs} what="packs">{(list) => <Packs projectId={projectId} packs={list} />}</Loads>
    </div>
  );
}

/** A read's value once it is in; until then, that it is being read, or why it failed. */
function Loads<T>({ state, what, children }: { readonly state: Loaded<T>; readonly what: string; readonly children: (value: T) => ReactNode }) {
  if (state.status === 'ready') return <>{children(state.value)}</>;
  if (state.status === 'failed') return <Said alert>{`The ${what} could not be read: ${state.error}`}</Said>;
  return <Said>{`Reading the ${what}…`}</Said>;
}

function Said({ alert = false, children }: { readonly alert?: boolean; readonly children: ReactNode }) {
  return (
    <p role={alert ? 'alert' : 'status'} className={cn('p-4 text-sm', alert ? 'text-destructive' : 'text-muted-foreground')}>
      {children}
    </p>
  );
}

const STANDING: Readonly<Record<Pack['standing'], { readonly variant: BadgeVariant; readonly label: string }>> = {
  fresh: { variant: 'success', label: 'Fresh' },
  stale: { variant: 'warning', label: 'Stale' },
  unverified: { variant: 'secondary', label: 'Unverified' },
  orphaned: { variant: 'warning', label: 'Orphaned' },
};

/** A list item: tinted with the highlight when chosen, so a badge inside stays legible. */
function Choice({ chosen, onClick, children }: { readonly chosen: boolean; readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <Button
      variant="ghost"
      aria-pressed={chosen}
      onClick={onClick}
      className={cn('h-auto w-full cursor-pointer justify-between gap-2 px-2 py-1.5 text-left font-normal', chosen && 'bg-primary/14 hover:bg-primary/14')}
    >
      {children}
    </Button>
  );
}

/** The packs beside the chosen pack's files and the chosen file, rendered; on a phone they stack. */
function Packs({ projectId, packs }: { readonly projectId: string; readonly packs: readonly Pack[] }) {
  const [chosen, setChosen] = useState<{ readonly pack: string; readonly file: string } | null>(null);
  if (packs.length === 0) return <Said>This project has no knowledge packs yet.</Said>;
  const pack = packs.find((each) => each.pack === chosen?.pack) ?? packs[0];
  if (pack === undefined) return null;
  const file = chosen !== null && pack.files.includes(chosen.file) ? chosen.file : pack.files[0];
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto md:flex-row md:overflow-hidden">
      <nav aria-label="Packs" className="flex shrink-0 flex-col gap-0.5 border-b p-2 md:w-64 md:overflow-auto md:border-r md:border-b-0">
        {packs.map((each) => (
          <Choice key={each.pack} chosen={each.pack === pack.pack} onClick={() => setChosen({ pack: each.pack, file: each.files[0] ?? '' })}>
            <span className="min-w-0 truncate">{each.title}</span>
            <Badge variant={STANDING[each.standing].variant}>{STANDING[each.standing].label}</Badge>
          </Choice>
        ))}
      </nav>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col md:overflow-auto">
        <div role="toolbar" aria-label="Files" className="flex flex-wrap gap-1 border-b p-2">
          {pack.files.map((each) => (
            <Button key={each} size="sm" variant={each === file ? 'default' : 'ghost'} aria-pressed={each === file} onClick={() => setChosen({ pack: pack.pack, file: each })} className="cursor-pointer">
              {each}
            </Button>
          ))}
        </div>
        <PackFile key={`${pack.pack}/${file ?? ''}`} projectId={projectId} pack={pack.pack} file={file} />
      </div>
    </div>
  );
}

function PackFile({ projectId, pack, file }: { readonly projectId: string; readonly pack: string; readonly file: string | undefined }) {
  const socket = useTransport();
  const [read] = useLoaded(useCallback(() => socket.call('knowledge.read', { pack, ...(file === undefined ? {} : { file }) }, projectId).then((out) => out.text), [socket, projectId, pack, file]));
  return (
    <Loads state={read} what="file">
      {(text) => (
        <div className="mx-auto w-full max-w-3xl px-4 py-4 md:px-6">
          <ChatMarkdown text={text} streaming={false} renderCard={() => null} />
        </div>
      )}
    </Loads>
  );
}

const dateOf = (at: string | number): string => new Date(at).toLocaleString();

/** The owner's pending proposals, a banner above the packs; absent when none wait. */
function Proposals({ proposals, busy, error, onResolve }: { readonly proposals: readonly Proposal[]; readonly busy: string | null; readonly error: string | null; readonly onResolve: (id: string, accept: boolean) => void }) {
  return (
    <section aria-label="Pending proposals" className="shrink-0 border-b bg-primary/8">
      <h2 className="px-4 pt-3 text-sm font-semibold">Pending proposals <Badge variant="highlight">{proposals.length}</Badge></h2>
      {error !== null && <Said alert>{error}</Said>}
      <ul className="flex max-h-60 flex-col divide-y overflow-auto">
        {proposals.map((proposal) => (
          <li key={proposal.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="flex min-w-0 items-center gap-2">
                <Badge variant="highlight">{proposal.pack}</Badge>
                <span className="text-xs text-muted-foreground">{dateOf(proposal.at)}</span>
              </span>
              <span className="text-sm break-words">{proposal.summary}</span>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button size="sm" disabled={busy !== null} onClick={() => onResolve(proposal.id, true)} className="cursor-pointer">
                Accept
              </Button>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => onResolve(proposal.id, false)} className="cursor-pointer">
                Dismiss
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

type KindFilter = 'all' | RecordKind;
const KIND_FILTERS: readonly { readonly value: KindFilter; readonly label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'report', label: 'Reports' },
  { value: 'design', label: 'Designs' },
  { value: 'screenshot', label: 'Screenshots' },
];

/** The name a record is listed by: its path without the folder. */
const nameOf = (record: RecordFile): string => record.path.slice(record.path.indexOf('/') + 1);

function Files({ projectId }: { readonly projectId: string }) {
  const [records] = useLoaded(useCallback(() => listRecords(projectId), [projectId]));
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  /** The record last clicked, and which click it was: clicking it again reads its type again. */
  const [opened, setOpened] = useState<{ readonly record: RecordFile; readonly attempt: number } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const open = (record: RecordFile) => {
    setFailed(null);
    setOpened((last) => ({ record, attempt: (last?.attempt ?? 0) + 1 }));
  };
  const needle = query.trim().toLowerCase();
  const shown = useMemo(
    () => (records.status === 'ready' ? records.value.filter((record) => (kind === 'all' || record.kind === kind) && nameOf(record).toLowerCase().includes(needle)) : []),
    [records, kind, needle],
  );
  return (
    <Loads state={records} what="files">
      {(list) =>
        list.length === 0 ? (
          <Said>No reports, designs or screenshots have been kept yet.</Said>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2">
            <div className="flex flex-wrap items-center gap-2 px-1 pb-2">
              <Input aria-label="Search files" type="search" placeholder="Search files by name" value={query} onChange={(event) => setQuery(event.currentTarget.value)} className="min-w-48 flex-1 sm:max-w-xs" />
              <ButtonGroup label="Kind" options={KIND_FILTERS} value={kind} onChange={setKind} className="[&>button]:cursor-pointer" />
            </div>
            {failed !== null && <Said alert>{failed}</Said>}
            {shown.length === 0 ? (
              <Said>No files match.</Said>
            ) : (
              <ul aria-label="Reports, designs and screenshots" className="flex flex-col gap-0.5">
                {shown.map((record) => (
                  <li key={record.path}>
                    <Choice chosen={false} onClick={() => open(record)}>
                      <span className="flex min-w-0 items-center gap-2">
                        {RECORD_KIND_STYLE[record.kind].icon}
                        <span className="min-w-0 truncate">{nameOf(record)}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span className="hidden text-xs text-muted-foreground sm:inline">{dateOf(record.mtimeMs)}</span>
                        <Badge variant="secondary">{RECORD_KIND_STYLE[record.kind].label}</Badge>
                      </span>
                    </Choice>
                  </li>
                ))}
              </ul>
            )}
            {opened !== null && <OpenedRecord key={opened.attempt} record={opened.record} onClose={() => setOpened(null)} onFail={setFailed} />}
          </div>
        )
      }
    </Loads>
  );
}

/** The project's house rules, read and saved through `roadmap.rules`; a project imported from v2 says when. */
function HouseRules({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const rules = useRemote(() => socket.call('roadmap.rules', { op: 'get' }, projectId));
  const [content, setContent] = useDraft(rules.value?.content ?? '');
  const importedAt = rules.value?.importedFromV2At ?? null;
  return (
    <div className="mx-auto w-full max-w-3xl overflow-auto px-3 py-4 md:p-6">
      <Panel title="House rules" aside={<Saving dirty={rules.value !== null && content !== rules.value.content} busy={rules.busy} onSave={() => void rules.run(() => socket.call('roadmap.rules', { op: 'set', content }, projectId))} />}>
        <div className="border-t px-3.5 py-3 sm:px-5">
          {rules.value === null ? waiting(rules) : (
            <Textarea aria-label="House rules" rows={14} className="field-sizing-fixed resize-y font-mono text-xs md:text-xs" value={content} onChange={(event) => setContent(event.currentTarget.value)} />
          )}
          {importedAt !== null && <p className="pt-2 text-xs text-muted-foreground">Imported from v2 on {new Date(importedAt).toLocaleDateString()}</p>}
        </div>
        <Failure text={rules.error} />
      </Panel>
    </div>
  );
}
