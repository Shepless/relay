import type { RecordKind, RpcOutput } from '@relay-v3/contract';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChatMarkdown } from '../components/ChatMarkdown';
import { listRecords, OpenedRecord, RECORD_KIND_STYLE, type RecordFile } from '../components/records';
import { Badge } from '../components/relay/Badge';
import { Button } from '../components/relay/Button';
import { Banner, Callout, Pills, Skeleton } from '../components/relay/Extras';
import { Input, Textarea } from '../components/relay/Form';
import { Icon } from '../components/relay/Icon';
import { Row, Text } from '../components/relay/Layout';
import { DrillPage, MobileBody, MobileFooter } from '../components/relay/Mobile';
import { EmptyState, Panel, PanelRow, StatusRow } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader, Toolbar } from '../components/relay/Shell';
import { StatusBadge, type StatusTone } from '../components/relay/Status';
import { Tabs } from '../components/relay/Tabs';
import { MasterDetail, Page, Rail, RailItem } from '../components/relay/Templates';
import { useDraft, useRemote, type Remote } from '../components/SettingsPanel';
import { ago } from '../components/WorkBoard';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const TABS = [
  { value: 'files', label: 'Files', short: 'Files' },
  { value: 'packs', label: 'Knowledge packs', short: 'Packs' },
  { value: 'rules', label: 'House rules', short: 'House rules' },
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
  if (tab === 'packs') return <KnowledgePacks key={projectId} projectId={projectId} />;
  if (tab === 'rules') return <HouseRules key={projectId} projectId={projectId} />;
  return <Files key={projectId} projectId={projectId} />;
}

interface DocumentsHeaderProps {
  readonly projectId: string;
  readonly tab: Tab;
  /** The desktop page action (House rules' Save); a phone has its sticky footer instead. */
  readonly actions?: ReactNode;
}

/** The title and the three tabs: in the top bar on a desktop, the tabs sharing a row under it on a phone. */
function DocumentsHeader({ projectId, tab, actions }: DocumentsHeaderProps) {
  const phone = useMediaQuery(BELOW_MD);
  const tabs = (
    <Tabs
      variant={phone ? 'equal' : 'bar'}
      items={TABS.map((each) => ({ value: each.value, label: phone ? each.short : each.label }))}
      value={tab}
      onValueChange={(next) => navigate(projectHref(projectId, 'documents', { tab: next }))}
    />
  );
  if (phone) return <><PageHeader title="Documents" />{tabs}</>;
  return <PageHeader title="Documents" tabs={tabs} actions={actions} />;
}

/** A line of what is happening or what went wrong with a read. */
function Said({ alert = false, children }: { readonly alert?: boolean; readonly children: ReactNode }) {
  return (
    <p role={alert ? 'alert' : 'status'} className={cn('small m-0 break-words', alert ? 'text-destructive' : 'text-muted-foreground')}>
      {children}
    </p>
  );
}

/** A read's value once it is in, with why its latest read failed; until then, that it is being read. */
function Loads<T>({ state, what, children }: { readonly state: Remote<T>; readonly what: string; readonly children: (value: T) => ReactNode }) {
  const failed = state.error !== null && <Said alert>{state.error}</Said>;
  // A failed re-read keeps the last value shown, so its error is said beside it rather than hidden.
  if (state.value !== null) return <>{failed && <div className="shrink-0 px-4 pt-3 md:px-6">{failed}</div>}{children(state.value)}</>;
  return (
    <Page>
      {failed || (
        <div role="status" aria-label={`Reading the ${what}`} className="flex flex-col gap-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      )}
    </Page>
  );
}

type Pack = RpcOutput<'knowledge.list'>['packs'][number];
type Proposal = RpcOutput<'knowledge.proposals'>['proposals'][number];

/** The packs, with a banner above them while proposals wait on the owner. */
function KnowledgePacks({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const requested = useLocation().params.get('pack');
  const readPacks = () => socket.call('knowledge.list', {}, projectId).then((out) => out.packs);
  const readProposals = () => socket.call('knowledge.proposals', {}, projectId).then((out) => out.proposals);
  const packs = useRemote(readPacks);
  const proposals = useRemote(readProposals);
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
      await Promise.all([proposals.run(readProposals, 'Could not read'), accept && packs.run(readPacks, 'Could not read')]); // an accepted proposal may add a pack or a file
    } catch (failure) {
      if (live.current) setError(messageOf(failure));
    } finally {
      if (live.current) setBusy(null);
    }
  };

  // On a phone an opened pack is a page of its own, under its own header
  const opened = phone ? packs.value?.find((each) => each.pack === requested) : undefined;
  if (opened !== undefined) return <PackPage projectId={projectId} pack={opened} />;
  const waiting = proposals.value ?? [];
  const notices = (proposals.error !== null || waiting.length > 0 || error !== null) && (
    <Proposals proposals={waiting} readError={proposals.error} busy={busy} error={error} phone={phone} onResolve={(id, accept) => void resolve(id, accept)} />
  );
  return (
    <>
      <DocumentsHeader projectId={projectId} tab="packs" />
      <Loads state={packs} what="packs">{(list) => <Packs projectId={projectId} packs={list} requested={requested} phone={phone} notices={notices} />}</Loads>
    </>
  );
}

/** A pack's standing, in the one colour it has everywhere: a pack with content but no commit is calmly unverified, not missing. */
const STANDING: Readonly<Record<Pack['standing'], { readonly tone: StatusTone | null; readonly label: string }>> = {
  fresh: { tone: 'completed', label: 'Fresh' },
  stale: { tone: 'needs_user', label: 'Stale' },
  unverified: { tone: null, label: 'Unverified' },
  orphaned: { tone: 'needs_user', label: 'Orphaned' },
};

function Standing({ value }: { readonly value: Pack['standing'] }) {
  const { tone, label } = STANDING[value];
  return tone === null ? <Badge>{label}</Badge> : <StatusBadge tone={tone} icon={false}>{label}</StatusBadge>;
}

const filesText = (pack: Pack): string => `${pack.files.length} ${pack.files.length === 1 ? 'file' : 'files'}`;

interface PacksProps {
  readonly projectId: string;
  readonly packs: readonly Pack[];
  readonly requested: string | null;
  readonly phone: boolean;
  /** The proposals waiting on the owner (and any read or resolve error); absent when none. */
  readonly notices: ReactNode;
}

/** The pack list; on a desktop beside the chosen pack's files and the chosen file, rendered; on a phone a list that opens each pack. */
function Packs({ projectId, packs, requested, phone, notices }: PacksProps) {
  const open = (pack: string) => navigate(projectHref(projectId, 'documents', { tab: 'packs', pack }), { replace: !phone });
  if (packs.length === 0) return <Page>{notices}<EmptyState size="panel" icon="book-open" description="This project has no knowledge packs yet." /></Page>;
  if (phone) {
    return (
      <Page>
        {notices}
        <Panel>
          {packs.map((each) => <StatusRow key={each.pack} layout="stacked" icon="book-open" title={each.title} badge={<Standing value={each.standing} />} meta={filesText(each)} onClick={() => open(each.pack)} />)}
        </Panel>
      </Page>
    );
  }
  const pack = packs.find((each) => each.pack === requested) ?? packs[0];
  if (pack === undefined) return null;
  const rail = (
    <Rail label="Packs" count={packs.length}>
      {packs.map((each) => (
        <RailItem key={each.pack} selected={each.pack === pack.pack} onClick={() => open(each.pack)}>
          <Icon name="book-open" className="mt-0.5 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col">
            <Row justify="between">
              <Text variant="label" truncate>{each.title}</Text>
              <Standing value={each.standing} />
            </Row>
            <Text variant="small" muted truncate>{filesText(each)}</Text>
          </span>
        </RailItem>
      ))}
    </Rail>
  );
  return <PackReader key={pack.pack} projectId={projectId} pack={pack} rail={rail} notices={notices} />;
}

/** The chosen file within a pack: the pack's first until one is picked. */
function useChosenFile(pack: Pack): readonly [string | undefined, (file: string) => void] {
  const [picked, setPicked] = useState<string | null>(null);
  return [picked !== null && pack.files.includes(picked) ? picked : pack.files[0], setPicked];
}

/** The pack's files to pick from, as buttons. */
function PackFiles({ pack, file, onPick }: { readonly pack: Pack; readonly file: string | undefined; readonly onPick: (file: string) => void }) {
  return (
    <div role="toolbar" aria-label="Files" className="flex min-w-0 flex-wrap items-center gap-2">
      <Text variant="small" muted>Files</Text>
      {pack.files.map((each) => (
        <Button key={each} size="sm" variant="ghost" icon="file-text" aria-pressed={each === file} className={cn('font-mono', each === file && 'bg-secondary text-foreground')} onClick={() => onPick(each)}>
          {each}
        </Button>
      ))}
    </div>
  );
}

/** A desktop's pack: its name, standing and files in the detail header, its chosen file below, the rail and proposals around it. */
function PackReader({ projectId, pack, rail, notices }: { readonly projectId: string; readonly pack: Pack; readonly rail: ReactNode; readonly notices: ReactNode }) {
  const [file, pick] = useChosenFile(pack);
  return (
    <MasterDetail
      rail={rail}
      toolbar={notices}
      detailHeader={
        <>
          <Row gap={3}>
            <Text as="h2" variant="title" truncate>{pack.title}</Text>
            <Standing value={pack.standing} />
          </Row>
          <PackFiles pack={pack} file={file} onPick={pick} />
        </>
      }
    >
      <PackFile key={`${pack.pack}/${file ?? ''}`} projectId={projectId} pack={pack.pack} file={file} />
    </MasterDetail>
  );
}

/** A phone's pack: a page under a back bar that returns to the list, never a sheet. */
function PackPage({ projectId, pack }: { readonly projectId: string; readonly pack: Pack }) {
  const [file, pick] = useChosenFile(pack);
  return (
    <DrillPage title={pack.title} backLabel="Packs" backTo={projectHref(projectId, 'documents', { tab: 'packs' })} meta={<Standing value={pack.standing} />}>
      <PackFiles pack={pack} file={file} onPick={pick} />
      <PackFile key={`${pack.pack}/${file ?? ''}`} projectId={projectId} pack={pack.pack} file={file} />
    </DrillPage>
  );
}

function PackFile({ projectId, pack, file }: { readonly projectId: string; readonly pack: string; readonly file: string | undefined }) {
  const socket = useTransport();
  const read = useRemote(() => socket.call('knowledge.read', { pack, ...(file === undefined ? {} : { file }) }, projectId).then((out) => out.text));
  if (read.value !== null) return <ChatMarkdown text={read.value} streaming={false} renderCard={() => null} />;
  if (read.error !== null) return <Said alert>{read.error}</Said>;
  return <div role="status" aria-label="Reading the file" className="flex flex-col gap-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-full" /></div>;
}

interface ProposalsProps {
  readonly proposals: readonly Proposal[];
  readonly readError: string | null;
  readonly busy: string | null;
  readonly error: string | null;
  readonly phone: boolean;
  readonly onResolve: (id: string, accept: boolean) => void;
}

/** The owner's pending proposals: one banner row each above the packs on a desktop, a stacked callout each on a phone. */
function Proposals({ proposals, readError, busy, error, phone, onResolve }: ProposalsProps) {
  return (
    <section aria-label="Pending proposals" className="flex shrink-0 flex-col gap-2 md:max-h-33 md:gap-0 md:overflow-y-auto">
      {readError !== null && <Said alert>{readError}</Said>}
      {error !== null && <Said alert>{error}</Said>}
      {proposals.map((proposal) => {
        const accept = <Button variant="primary" size={phone ? 'touch' : 'sm'} disabled={busy !== null} onClick={() => onResolve(proposal.id, true)}>Accept</Button>;
        const dismiss = <Button size={phone ? 'touch' : 'sm'} disabled={busy !== null} onClick={() => onResolve(proposal.id, false)}>Dismiss</Button>;
        const actions = <>{accept}{dismiss}</>;
        return phone ? (
          <Callout key={proposal.id} stacked tone="neutral" icon="lightbulb" title={`Pending proposal · ${proposal.pack}`} description={proposal.summary} actions={actions} />
        ) : (
          <Banner key={proposal.id} actions={actions}>
            <span title={new Date(proposal.at).toLocaleString()}>Pending proposal · {proposal.pack}: {proposal.summary}</span>
          </Banner>
        );
      })}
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

interface FilesFilter {
  readonly query: string;
  readonly kind: KindFilter;
  readonly onQuery: (query: string) => void;
  readonly onKind: (kind: KindFilter) => void;
}

/** Search by name and the kind filter: one Toolbar on a desktop, a touch search above Pills on a phone. */
function FileFilters({ filter, phone, shown }: { readonly filter: FilesFilter; readonly phone: boolean; readonly shown: number }) {
  const search = <Input icon="search" size={phone ? 'touch' : 'sm'} aria-label="Search files" type="search" placeholder="Search files by name" value={filter.query} onChange={(event) => filter.onQuery(event.currentTarget.value)} className={phone ? undefined : 'w-72'} />;
  if (phone) return <>{search}<Pills aria-label="Kind" items={KIND_FILTERS} value={filter.kind} onValueChange={(kind) => filter.onKind(kind as KindFilter)} /></>;
  return (
    <Toolbar result={`${shown} ${shown === 1 ? 'file' : 'files'} · newest first`}>
      {search}
      <SegmentedControl size="sm" aria-label="Kind" items={KIND_FILTERS} value={filter.kind} onValueChange={(kind) => filter.onKind(kind as KindFilter)} />
    </Toolbar>
  );
}

function Files({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const records = useRemote(() => listRecords(projectId));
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
    () => (records.value ?? []).filter((record) => (kind === 'all' || record.kind === kind) && nameOf(record).toLowerCase().includes(needle)),
    [records.value, kind, needle],
  );
  const filter: FilesFilter = { query, kind, onQuery: setQuery, onKind: setKind };
  return (
    <>
      <DocumentsHeader projectId={projectId} tab="files" />
      <Loads state={records} what="files">
        {(list) =>
          list.length === 0 ? (
            <Page><EmptyState size="panel" icon="file-text" description="No reports, designs or screenshots have been kept yet." /></Page>
          ) : (
            <Page toolbar={phone ? undefined : <FileFilters filter={filter} phone={false} shown={shown.length} />}>
              {phone && <FileFilters filter={filter} phone shown={shown.length} />}
              {failed !== null && <Said alert>{failed}</Said>}
              {shown.length === 0 ? (
                <EmptyState size="inline" description="No files match." />
              ) : (
                <Panel>
                  {shown.map((record) => <FileRow key={record.path} record={record} phone={phone} onOpen={() => open(record)} />)}
                </Panel>
              )}
            </Page>
          )
        }
      </Loads>
      {opened !== null && <OpenedRecord key={opened.attempt} record={opened.record} onClose={() => setOpened(null)} onFail={setFailed} />}
    </>
  );
}

/** A kept file: its glyph, name, kind and how long ago it was kept; a phone stacks the kind and time under the name. */
function FileRow({ record, phone, onOpen }: { readonly record: RecordFile; readonly phone: boolean; readonly onOpen: () => void }) {
  const style = RECORD_KIND_STYLE[record.kind];
  const name = <Text variant="code" truncate>{nameOf(record)}</Text>;
  if (phone) return <StatusRow layout="stacked" icon={style.iconName} title={name} meta={`${style.label} · ${ago(record.mtimeMs)}`} onClick={onOpen} />;
  return <StatusRow icon={style.iconName} title={name} badge={<Badge>{style.label}</Badge>} actions={<span className="caption tabular-nums text-muted-foreground">{ago(record.mtimeMs)}</span>} onClick={onOpen} />;
}

type Rules = Remote<RpcOutput<'roadmap.rules'>>;

interface RulesEditorProps {
  readonly rules: Rules;
  readonly content: string;
  readonly phone: boolean;
  readonly onChange: (content: string) => void;
}

/** The rules text (a phone's fills the screen), when the project was imported from v2, and why a read or save failed. */
function RulesEditor({ rules, content, phone, onChange }: RulesEditorProps) {
  const importedAt = rules.value?.importedFromV2At ?? null;
  return (
    <>
      {rules.value !== null ? (
        <Textarea code aria-label="House rules" rows={phone ? undefined : 14} className={cn('field-sizing-fixed', phone ? 'min-h-80 flex-1 resize-none' : 'resize-y')} value={content} onChange={(event) => onChange(event.currentTarget.value)} />
      ) : (
        rules.error === null && <Skeleton className="h-40 w-full" />
      )}
      {importedAt !== null && <Text variant="small" muted>Imported from v2 on {new Date(importedAt).toLocaleDateString()}</Text>}
      {rules.error !== null && <Said alert>{rules.error}</Said>}
    </>
  );
}

/** The project's house rules, read and saved through `roadmap.rules`; Save is the page action on a desktop, a sticky footer on a phone. */
function HouseRules({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const rules = useRemote(() => socket.call('roadmap.rules', { op: 'get' }, projectId));
  const [content, setContent] = useDraft(rules.value?.content ?? '');
  const save = (
    <Button variant="primary" size={phone ? 'touch' : 'md'} disabled={rules.value === null || content === rules.value.content} loading={rules.busy} onClick={() => void rules.run(() => socket.call('roadmap.rules', { op: 'set', content }, projectId))}>
      {rules.busy ? 'Saving…' : 'Save'}
    </Button>
  );
  const editor = <RulesEditor rules={rules} content={content} phone={phone} onChange={setContent} />;
  if (phone) {
    return (
      <>
        <DocumentsHeader projectId={projectId} tab="rules" />
        <MobileBody>{editor}</MobileBody>
        <MobileFooter>{save}</MobileFooter>
      </>
    );
  }
  return (
    <>
      <DocumentsHeader projectId={projectId} tab="rules" actions={save} />
      <Page width="narrow">
        <Panel title="House rules">
          <PanelRow top>
            <div className="flex min-w-0 flex-1 flex-col gap-2">{editor}</div>
          </PanelRow>
        </Panel>
      </Page>
    </>
  );
}
