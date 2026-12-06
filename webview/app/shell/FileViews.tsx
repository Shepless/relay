import { useEffect, useState } from 'react';
import type { Bridge } from '../bridge';
import { useView } from '../views';
import { useQuery } from '../query';
import { Viewer } from '../viewer/Viewer';
import { Num } from './Slices';
import { BarActions, Delta, Hint, Row, Tabs } from '../kit';
import { hostCapabilities } from '../hostCapabilities';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { tagOf, type SliceEntry } from './model';
import type { FileHistoryRow } from '../../../src/shared/contracts/slices';
import { dayOf } from './AgentsLists';

/** A file, shown inside Relay: a slice's plan, a receipt, a file an agent names. A file it links to opens the same way. */
export function FileView({ bridge, path, cwd, sessionId, line, onFile }: { bridge: Bridge; path: string; cwd?: string; sessionId?: string; line?: number; onFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void }) {
  const found = useQuery(bridge, async () => {
    const answer = await bridge.host('host.viewer.inRelay', { path, ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
    return answer.ok ? answer.value : null;
  }, { key: [path, cwd, sessionId] }).value;
  if (found === undefined) {
    return <p className="rl-muted rl-mid">Opening {path}…</p>;
  }
  if (found === null) {
    return <p className="rl-muted rl-mid">{path} could not be opened.</p>;
  }
  if (found.page) {
    return <PageView bridge={bridge} file={found.file} page={found.page} sessionId={sessionId} />;
  }
  return (
    <div className="rl-embed rl-embed-fill">
      <Viewer bridge={bridge} file={found.file} src={found.src} line={line} sessionId={sessionId} pdfWorker={found.pdfWorker} onFile={onFile} />
    </div>
  );
}

/**
 * A file opened anywhere in Relay, over the whole window (signed off 2026-11-27, docs/design/mockups/
 * chat-files-options.html): its name and folder, ⋯ for the apps that suit it (a page in the browser, a picture or a
 * PDF in Preview, any file in VS Code or Finder, its path copied), and ✕. Escape, ✕ or a click outside it closes it.
 */
export function FileModal({ bridge, path, cwd, sessionId, line, onClose, onFile, at = 'file', onTab, entries = [], onSlice }: { bridge: Bridge; path: string; cwd?: string; sessionId?: string; line?: number; onClose(): void; onFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void; /** Which of its tabs it opens at: the file, or its history. */ at?: 'file' | 'history'; /** Syncs tab changes with the URL `?file=...&tab=...`. */ onTab?(tab: 'file' | 'history'): void; /** The project's slices, to name the ones in its history. */ entries?: SliceEntry[]; /** A slice in its history is picked. */ onSlice?(specPath: string): void }) {
  const found = useQuery(bridge, async () => {
    const answer = await bridge.host('host.viewer.inRelay', { path, ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
    return answer.ok ? answer.value : null;
  }, { key: [path, cwd, sessionId] }).value;
  const [menu, setMenu] = useState(false);
  // Its history: which slices and agents changed it, when and why (fileHistory, the one rule); a tab only when it has one
  const history = useView<FileHistoryRow[]>(bridge, `fileHistory:${path}`);
  const [tab, setTab] = useState<'file' | 'history'>(at);
  useEffect(() => {
    setTab(at);
  }, [at]);
  const tabbed = !!history?.length || tab === 'history';
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('.cmd-wrap, .k-sheet, .k-dialog')) {
          return;
        }
        event.stopPropagation();
        if (menu) {
          setMenu(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [menu, onClose]);
  const file = found?.file ?? path;
  const name = file.split(/[\\/]/).pop() ?? file;
  const folder = folderOf(file, cwd ?? null);
  const act = (action: 'edit' | 'open' | 'reveal' | 'browser') => (setMenu(false), void bridge.host('host.viewer.act', { file, action, ...(sessionId ? { sessionId } : {}) }));
  const isWeb = hostCapabilities().isWeb;
  const page = !!found?.page || /\.html?$/i.test(name);
  const picture = /\.(png|jpe?g|gif|webp|svg|pdf)$/i.test(name);
  const offered: ({ label: string; run(): void } | null)[] = [
    page ? { label: 'Open in your browser', run: () => act('browser') } : null,
    !isWeb && picture ? { label: 'Open in Preview', run: () => act('open') } : null,
    !isWeb ? { label: 'Open in VS Code', run: () => act('edit') } : null,
    !isWeb ? { label: 'Show in Finder', run: () => act('reveal') } : null,
  ];
  const items = offered.filter((item): item is { label: string; run(): void } => !!item);
  return (
    <div className="k-fmodal" onClick={(event) => (event.target === event.currentTarget ? onClose() : undefined)}>
      <div className="k-fbox" role="dialog" aria-label={name}>
        <div className="k-slide-grab" aria-hidden="true" />
        <header className="k-fbar">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 2.5h5l3 3v8H4z M9 2.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
          <b>{name}</b>
          <span className="k-fpath" title={file}>
            {folder}
          </span>
          <span className="k-grow" />
          <span className="k-fmenu">
            <button type="button" className="k-ficon" aria-haspopup="menu" aria-expanded={menu} title="Open it elsewhere" onClick={() => setMenu(!menu)}>
              ⋯
            </button>
            {menu ? (
              <div className="k-fmenu-list" role="menu">
                {items.map((item) => (
                  <button key={item.label} type="button" role="menuitem" onClick={item.run}>
                    {item.label}
                  </button>
                ))}
                {items.length ? <hr /> : null}
                <button type="button" role="menuitem" onClick={() => (setMenu(false), void navigator.clipboard?.writeText(file))}>
                  Copy its path
                </button>
              </div>
            ) : null}
          </span>
          <button type="button" className="k-ficon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="k-fbody" onClick={() => (menu ? setMenu(false) : undefined)}>
          {tabbed ? (
            <div className="k-stack k-fbody-tabs">
              <Tabs
                tabs={[
                  { id: 'file', label: 'The file' },
                  { id: 'history', label: 'History', ...(history ? { n: history.length } : {}) },
                ]}
                value={tab}
                onChange={(id) => {
                  const next = id === 'history' ? 'history' : 'file';
                  setTab(next);
                  onTab?.(next);
                }}
                label={path}
              />
            </div>
          ) : null}
          {tab === 'history' ? (
            <div className="k-stack k-fbody-list">
              <FileHistory rows={history} entries={entries} onSlice={onSlice} />
            </div>
          ) : (
            // (the file's own page bar is the modal's header: nothing it would put there is drawn twice)
            <InsideRelay.Provider value={{ actions: null, title: null, openFile: (other) => onFile(other, { cwd, sessionId }) }}>
              {found === undefined ? (
                <p className="rl-muted rl-mid">Opening {name}…</p>
              ) : found === null ? (
                <p className="rl-muted rl-mid">{path} could not be opened.</p>
              ) : found.page ? (
                <iframe className="rl-page" title={name} sandbox="allow-scripts allow-modals" src={found.page} />
              ) : (
                <div className="rl-embed rl-embed-fill">
                  <Viewer bridge={bridge} file={found.file} src={found.src} line={line} sessionId={sessionId} pdfWorker={found.pdfWorker} onFile={onFile} />
                </div>
              )}
            </InsideRelay.Provider>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A file's history (stage 3, the signed-off mock-up's C): each change an agent made to it for a slice, newest first,
 * as a row that opens its slice: the slice's number and title, when, and under it where it belongs, who, which try,
 * its lines and the reason given.
 */
export function FileHistory({ rows, entries, onSlice, now = Date.now() }: { rows: FileHistoryRow[] | undefined; entries: SliceEntry[]; onSlice?(specPath: string): void; now?: number }) {
  if (rows === undefined) {
    return <p className="k-empty">Reading its history…</p>;
  }
  if (!rows.length) {
    return <p className="k-empty">No agent has changed it in a slice since Relay kept a record of the work.</p>;
  }
  const slices = new Set(rows.map((row) => row.specPath ?? row.runId)).size;
  return (
    <>
      <Hint>
        Changed by {slices} slice{slices === 1 ? '' : 's'}, newest first.{onSlice ? ' Each opens its slice.' : ''}
      </Hint>
      {rows.map((row) => {
        const entry = entries.find((one) => one.slice.specPath === row.specPath);
        return (
          <Row
            key={`${row.runId}:${row.at}`}
            lead={<Num>{entry?.n ?? '·'}</Num>}
            title={entry?.slice.title ?? row.specPath ?? 'A job outside the roadmap'}
            when={dayOf(row.at, now)}
            onClick={entry && onSlice ? () => onSlice(entry.slice.specPath) : undefined}
            sub={
              <>
                <span>{[entry ? tagOf(entry.milestone) : '', row.agent, row.try > 1 ? `try ${row.try}` : ''].filter(Boolean).join(' · ')}</span>
                <Delta added={row.added} removed={row.removed} />
                {row.why ? <span>{row.why}</span> : <span className="rl-muted">no reason given</span>}
              </>
            }
          />
        );
      })}
    </>
  );
}

/** A file's folder as Relay says it: inside the project, from there; else as it is, home written as ~. */
function folderOf(path: string, cwd: string | null): string {
  const folder = path.replace(/[\\/][^\\/]*$/, '');
  const base = cwd?.replace(/\/+$/, '');
  return base && (folder === base || folder.startsWith(`${base}/`)) ? folder.slice(base.length + 1) : folder.replace(/^\/Users\/[^/]+/, '~');
}

/**
 * A web page an agent made (a mock-up), shown live in the middle of Relay: in a sealed frame, its own scripts
 * running, with nothing from the network. Reload reads it again as it is now.
 */
function PageView({ bridge, file, page, sessionId }: { bridge: Bridge; file: string; page: string; sessionId?: string }) {
  const [again, setAgain] = useState(0);
  const name = file.split('/').pop() ?? file;
  return (
    <>
      <PageTitle>{name}</PageTitle>
      <ActionBar>
        <BarActions
          actions={[
            { label: 'Reload', icon: 'refresh', title: 'Reads the page again, as it is now', run: () => setAgain((n) => n + 1) },
            { label: 'Open in browser', icon: 'link-external', title: 'Opens it in your web browser', run: () => void bridge.host('host.viewer.act', { file, action: 'browser', ...(sessionId ? { sessionId } : {}) }) },
          ]}
        />
      </ActionBar>
      <iframe key={again} className="rl-page" title={name} sandbox="allow-scripts allow-modals" src={`${page}&r=${again}`} />
    </>
  );
}

/** What starting the product printed, read again every few seconds while it is looked at. */
export function LogView({ bridge }: { bridge: Bridge }) {
  const log = useQuery(bridge, async () => {
    const answer = await bridge.host('host.run.logText', {});
    return answer.ok ? answer.value.log : undefined;
  }, { tables: ['product_runs'], everyMs: 2000 }).value;
  return (
    <>
      <PageTitle>The log of the running product</PageTitle>
      <pre className="rl-log" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%', overflowX: 'hidden' }}>
        {log ?? 'Reading it…'}
      </pre>
    </>
  );
}
