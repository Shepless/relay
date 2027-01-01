import type { SessionId } from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../../ui/cn';
import type { ViewValue } from '../../transport/ws';
import { stripAnsi } from '../ansi';
import { CopyButton } from '../CodeBlock';
import { Button, IconButton } from '../relay/Button';
import { SegmentedControl } from '../relay/SegmentedControl';
import { Sheet } from '../relay/Templates';
import { usePreviewLog } from './usePreviewLog';

/** The most log lines kept on screen: a long-running preview's log grows without end, what is shown does not. */
const KEEP_LINES = 1000;
const ALL = '#all';
const BROWSER = '#browser';

/** One console error or failed request the Dev Bridge saw in the page shown. */
export interface BrowserEntry {
  readonly at: number;
  readonly text: string;
}

interface Row {
  readonly key: string;
  readonly source: string | null;
  readonly text: string;
  readonly at: number | null;
  readonly failure: boolean;
}

/** What the filter shows: the stream's lines (one service's, or all) and, for All and Browser console, the page's own errors. */
function rowsOf(filter: string, lines: readonly string[], offset: number, browser: readonly BrowserEntry[]): readonly Row[] {
  const service = filter === ALL || filter === BROWSER ? null : filter;
  const server: readonly Row[] = filter === BROWSER ? [] : lines.map((text, index) => ({ key: `s${offset + index}`, source: service, text: stripAnsi(text), at: null, failure: false }));
  const page: readonly Row[] = service === null ? browser.map((entry, index) => ({ key: `b${index}`, source: 'browser', text: entry.text, at: entry.at, failure: true })) : [];
  return [...server, ...page];
}

const captionOf = (paused: boolean, branch: string | null): string => `${paused ? 'Paused' : 'Streaming'}${branch === null ? '' : ` · ${branch}`}`;

/** What Copy takes: the rows as shown, plain text (ANSI is already stripped), each with its source. */
const copyText = (rows: readonly Row[]): string => rows.map((row) => `${row.source === null ? '' : `[${row.source}] `}${row.text}`).join('\n');

function LogRows({ rows, showSource }: { readonly rows: readonly Row[]; readonly showSource: boolean }) {
  return (
    <div role="log" aria-live="polite" className="code min-h-24 flex-1 bg-background px-4 py-2.5 text-xs leading-[18px] md:px-6">
      {rows.length === 0 ? <span className="text-muted-foreground">No log lines yet.</span> : rows.map((row) => (
        <div key={row.key} className={cn('flex gap-2 whitespace-pre-wrap break-all', row.failure && 'text-destructive')}>
          {row.at === null ? null : <span className="hidden shrink-0 text-muted-foreground md:inline">{clock(row.at)}</span>}
          {row.source !== null && showSource ? <span className="shrink-0 text-muted-foreground">[{row.source}]</span> : null}
          <span className="min-w-0">{row.text}</span>
        </div>
      ))}
    </div>
  );
}

const clock = (at: number): string => new Date(at).toISOString().slice(11, 19);

interface LogsSheetProps {
  readonly sessionId?: SessionId | undefined;
  readonly projectId: string;
  readonly services: ViewValue<'preview'>['services'];
  /** What the Dev Bridge reported in the page; `count` is how many it saw in all (the list keeps the newest). */
  readonly browser: readonly BrowserEntry[];
  readonly count: number;
  readonly branch: string | null;
  readonly onClose: () => void;
}

/** The preview's log, live: All, one service, or the page's own console errors. Mount it while open: the stream follows only that long. */
export function LogsSheet({ projectId, sessionId, services, browser, count, branch, onClose }: LogsSheetProps) {
  const [filter, setFilter] = useState(ALL);
  const [frozen, setFrozen] = useState<readonly Row[] | null>(null);
  // a picked service that has since left the preview falls back to All, so stream, rows and pill always agree
  const active = filter === ALL || filter === BROWSER || services.some((service) => service.name === filter) ? filter : ALL;
  const log = usePreviewLog(projectId, KEEP_LINES, active === ALL || active === BROWSER ? undefined : active, sessionId);
  const live = rowsOf(active, log.lines, log.offset, browser);
  const rows = frozen ?? live;
  const pick = (next: string) => {
    setFilter(next);
    setFrozen(null);
  };
  const filters = [
    { value: ALL, label: 'All' },
    ...services.map((service) => ({ value: service.name, label: service.name })),
    { value: BROWSER, label: 'Browser console', count },
  ];
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="inspector"
      title="Preview logs"
      badges={<span className="caption text-muted-foreground">{captionOf(frozen !== null, branch)}</span>}
      below={
        <div className="flex shrink-0 items-center gap-1 border-b border-hairline pr-2 pb-2.5 pl-4 max-md:pt-0.5 md:pr-4 md:pl-6">
          <div className="min-w-0 flex-1 overflow-x-auto scrollbar-none [mask-image:linear-gradient(90deg,black_85%,transparent)]">
            <SegmentedControl aria-label="Filter by source" size="sm" items={filters} value={active} onValueChange={pick} />
          </div>
          <IconButton icon={frozen === null ? 'pause' : 'play'} label={frozen === null ? 'Pause stream' : 'Resume stream'} onClick={() => setFrozen(frozen === null ? live : null)} />
          <CopyButton label="Copy logs" text={copyText(rows)} />
        </div>
      }
    >
      <div className="flex min-h-full min-w-0 flex-col">
        <LogRows rows={rows} showSource={active === ALL} />
        {log.ended !== null && (
          <div role="alert" className="small flex items-center justify-between gap-2 border-t border-hairline bg-card px-4 py-2 text-destructive md:px-6">
            <span className="min-w-0">{log.ended}</span>
            <Button size="sm" icon="rotate-cw" onClick={log.retry}>Reconnect</Button>
          </div>
        )}
      </div>
    </Sheet>
  );
}
