import type { RpcOutput } from '@relay-v3/contract';
import { FileText, Globe, Image } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChatMarkdown } from '../components/ChatMarkdown';
import { useFileMeta } from '../components/FileCard';
import { FileViewerModal } from '../components/FileViewerModal';
import { useTransport } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';

/**
 * Knowledge & Records (`#/knowledge`): the project's knowledge packs, the proposals waiting on the owner, and the
 * reports, designs and Visual QA screenshots agents kept, newest first. A design only ever runs inside the file viewer's sandboxed frame.
 */
export function Knowledge({ projectId }: { readonly projectId: string | null }) {
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Knowledge</CardTitle>
            <CardDescription>Choose a project in the sidebar to see its knowledge and records.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return <ProjectKnowledge key={projectId} projectId={projectId} />;
}

type Tab = 'packs' | 'proposals' | 'records';
type Pack = RpcOutput<'knowledge.list'>['packs'][number];
type Proposal = RpcOutput<'knowledge.proposals'>['proposals'][number];
type Loaded<T> = { readonly status: 'loading' } | { readonly status: 'ready'; readonly value: T } | { readonly status: 'failed'; readonly error: string };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

function ProjectKnowledge({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const [tab, setTab] = useState<Tab>('packs');
  const [packs, reloadPacks] = useLoaded(useCallback(() => socket.call('knowledge.list', {}, projectId).then((out) => out.packs), [socket, projectId]));
  const [proposals, reloadProposals] = useLoaded(useCallback(() => socket.call('knowledge.proposals', {}, projectId).then((out) => out.proposals), [socket, projectId]));
  const [rules] = useLoaded(useCallback(() => socket.call('roadmap.rules', { op: 'get' }, projectId), [socket, projectId]));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** When the project was imported from v2, if it was; a failed read leaves it out, as it adds nothing to act on. */
  const importedAt = rules.status === 'ready' ? (rules.value.importedFromV2At ?? null) : null;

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

  const waiting = proposals.status === 'ready' ? proposals.value.length : 0;
  const tabs = [
    { value: 'packs' as const, label: 'Packs' },
    { value: 'proposals' as const, label: waiting > 0 ? `Proposals ${waiting}` : 'Proposals' },
    { value: 'records' as const, label: 'Reports & Designs' },
  ];
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2">
        <ButtonGroup label="Knowledge" size="lg" options={tabs} value={tab} onChange={setTab} className="[&>button]:cursor-pointer" />
        {importedAt !== null && <span className="text-xs text-muted-foreground">Imported from v2 on {new Date(importedAt).toLocaleDateString()}</span>}
      </div>
      {tab === 'packs' && <Loads state={packs} what="packs">{(list) => <Packs projectId={projectId} packs={list} />}</Loads>}
      {tab === 'proposals' && (
        <Loads state={proposals} what="proposals">
          {(list) => <Proposals proposals={list} busy={busy} error={error} onResolve={(id, accept) => void resolve(id, accept)} />}
        </Loads>
      )}
      {tab === 'records' && <Records projectId={projectId} />}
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

function Proposals({ proposals, busy, error, onResolve }: { readonly proposals: readonly Proposal[]; readonly busy: string | null; readonly error: string | null; readonly onResolve: (id: string, accept: boolean) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto">
      {error !== null && <Said alert>{error}</Said>}
      {proposals.length === 0 ? (
        <Said>No proposals are waiting.</Said>
      ) : (
        <ul aria-label="Proposals" className="flex flex-col divide-y">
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
      )}
    </div>
  );
}

type RecordKind = 'report' | 'design' | 'screenshot';

/** A file in the records folder: `reports/<name>`, `designs/<name>` or `qa/<name>` (a Visual QA screenshot). */
interface RecordFile {
  readonly path: string;
  readonly url: string;
  readonly kind: RecordKind;
  readonly mtimeMs: number;
}

const RECORD_FOLDERS = ['reports', 'designs', 'qa'] as const;
const FOLDER_KIND: Readonly<Record<(typeof RECORD_FOLDERS)[number], RecordKind>> = { reports: 'report', designs: 'design', qa: 'screenshot' };
const KIND_STYLE: Readonly<Record<RecordKind, { readonly icon: ReactNode; readonly label: string }>> = {
  report: { icon: <FileText className="size-4 shrink-0" />, label: 'Report' },
  design: { icon: <Globe className="size-4 shrink-0" />, label: 'Design' },
  screenshot: { icon: <Image className="size-4 shrink-0" />, label: 'Screenshot' },
};
type Listed = { readonly entries: readonly { readonly name: string; readonly isDir: boolean; readonly mtimeMs: number }[] };

/** One records folder's files; a folder nothing was kept in yet does not exist, and reads as empty. */
async function listFolder(projectId: string, folder: (typeof RECORD_FOLDERS)[number]): Promise<RecordFile[]> {
  const base = `/api/file/${encodeURIComponent(projectId)}@records/${folder}/`;
  const response = await fetch(base);
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`The ${folder} could not be listed (${response.status}).`);
  const { entries } = (await response.json()) as Listed;
  return entries.filter((entry) => !entry.isDir).map((entry) => ({ path: `${folder}/${entry.name}`, url: `${base}${encodeURIComponent(entry.name)}`, kind: FOLDER_KIND[folder], mtimeMs: entry.mtimeMs }));
}

/** Reports, designs and screenshots together, newest first (by name between equals, so the order is the same on every read). */
async function listRecords(projectId: string): Promise<RecordFile[]> {
  const folders = await Promise.all(RECORD_FOLDERS.map((folder) => listFolder(projectId, folder)));
  return folders.flat().sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

function Records({ projectId }: { readonly projectId: string }) {
  const [records] = useLoaded(useCallback(() => listRecords(projectId), [projectId]));
  /** The record last clicked, and which click it was: clicking it again reads its type again. */
  const [opened, setOpened] = useState<{ readonly record: RecordFile; readonly attempt: number } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const open = (record: RecordFile) => {
    setFailed(null);
    setOpened((last) => ({ record, attempt: (last?.attempt ?? 0) + 1 }));
  };
  const close = () => setOpened(null);
  return (
    <Loads state={records} what="records">
      {(list) =>
        list.length === 0 ? (
          <Said>No reports, designs or screenshots have been kept yet.</Said>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2">
            {failed !== null && <Said alert>{failed}</Said>}
            <ul aria-label="Reports, designs and screenshots" className="flex flex-col gap-0.5">
              {list.map((record) => (
                <li key={record.path}>
                  <Choice chosen={false} onClick={() => open(record)}>
                    <span className="flex min-w-0 items-center gap-2">
                      {KIND_STYLE[record.kind].icon}
                      <span className="min-w-0 truncate">{record.path.slice(record.path.indexOf('/') + 1)}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="hidden text-xs text-muted-foreground sm:inline">{dateOf(record.mtimeMs)}</span>
                      <Badge variant="secondary">{KIND_STYLE[record.kind].label}</Badge>
                    </span>
                  </Choice>
                </li>
              ))}
            </ul>
            {opened !== null && <OpenedRecord key={opened.attempt} record={opened.record} onClose={close} onFail={setFailed} />}
          </div>
        )
      }
    </Loads>
  );
}

/**
 * The viewer for an opened record: its type read by one `HEAD`, so a report renders as Markdown and a design in the
 * sandboxed frame. A failed read is handed to `onFail` (shown above the list) and closes the viewer.
 */
function OpenedRecord({ record, onClose, onFail }: { readonly record: RecordFile; readonly onClose: () => void; readonly onFail: (error: string) => void }) {
  const state = useFileMeta(record.url);
  const failure = state.status === 'failed' ? `${record.path}: ${state.error}` : null;
  useEffect(() => {
    if (failure === null) return;
    onFail(failure);
    onClose();
  }, [failure, onFail, onClose]);
  if (state.status !== 'ready') return null;
  return <FileViewerModal open onOpenChange={(open) => !open && onClose()} path={record.path} url={record.url} meta={state.meta} line={null} />;
}
