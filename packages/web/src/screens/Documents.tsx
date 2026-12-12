import type { RecordKind, RpcOutput } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { listRecords, OpenedRecord, RECORD_KIND_STYLE, type RecordFile } from '../components/records';
import { Badge } from '../components/relay/Badge';
import { Button } from '../components/relay/Button';
import { Pills, Skeleton } from '../components/relay/Extras';
import { Input, Textarea } from '../components/relay/Form';
import { Text } from '../components/relay/Layout';
import { MobileBody, MobileFooter } from '../components/relay/Mobile';
import { EmptyState, Panel, PanelRow, StatusRow } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader, Toolbar } from '../components/relay/Shell';
import { Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { useDraft, useRemote, type Remote } from '../components/SettingsPanel';
import { ago } from '../components/WorkBoard';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const TABS = [
  { value: 'files', label: 'Files', short: 'Files' },
  { value: 'rules', label: 'House rules', short: 'House rules' },
] as const;
type Tab = (typeof TABS)[number]['value'];

const isTab = (value: string | null): value is Tab => TABS.some((tab) => tab.value === value);

/**
 * Documents (`#/p/<id>/documents?tab=files|rules`): the reports, designs and Visual QA screenshots agents kept, and
 * the project's house rules. The tab lives in the URL, so Back, Forward and bookmarks restore it (a retired
 * `?tab=packs` link opens Files). A design only ever runs inside the file viewer's sandboxed frame.
 */
export function Documents({ projectId }: { readonly projectId: string }) {
  const requested = useLocation().params.get('tab');
  const tab = isTab(requested) ? requested : 'files';
  if (tab === 'rules') return <HouseRules key={projectId} projectId={projectId} />;
  return <Files key={projectId} projectId={projectId} />;
}

interface DocumentsHeaderProps {
  readonly projectId: string;
  readonly tab: Tab;
  /** The desktop page action (House rules' Save); a phone has its sticky footer instead. */
  readonly actions?: ReactNode;
}

/** The title and the two tabs: in the top bar on a desktop, the tabs sharing a row under it on a phone. */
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
