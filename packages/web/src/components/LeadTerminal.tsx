import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { useStore } from '../transport/store';
import type { RelaySocket } from '../transport/ws';
import { IconButton } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { StatusDot } from './relay/Status';

function theme() {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim();
  return {
    background: token('--background'), foreground: token('--foreground'),
    cursor: token('--primary'), cursorAccent: token('--background'),
    selectionBackground: token('--selected'),
  };
}

type Status = 'Connecting' | 'Running' | 'Stopped' | 'Disconnected';
const tones = { Connecting: 'queued', Running: 'completed', Stopped: 'planned', Disconnected: 'failed' } as const;

interface Display {
  status(value: Status): void;
  error(value: string): void;
  directory(value: string): void;
}

// Keep split UTF-8 sequences intact for xterm's streaming decoder.
function bytes(base64: string) {
  const raw = atob(base64);
  const data = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
  return data;
}

function mountShell(host: HTMLElement, socket: RelaySocket, projectId: string, display: Display) {
  const term = new Terminal({ theme: theme(), scrollback: 10000, fontSize: 13 });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const colors = new MutationObserver(() => { term.options.theme = theme(); });
  colors.observe(document.documentElement, { attributeFilter: ['data-tint', 'data-accent', 'style'] });
  term.parser.registerOscHandler(7, value => {
    if (value.startsWith('file://') && value.length <= 4096 && URL.canParse(value)) {
      display.directory(new URL(value).pathname);
    }
    return false;
  });

  let disposed = false;
  let running = false;
  let replay = 0;
  let unsubscribe: (() => void) | undefined;
  const report = (error: unknown) => {
    if (!disposed) display.error(error instanceof Error ? error.message : String(error));
  };
  const size = () => ({ cols: term.cols, rows: term.rows });
  // An existing PTY ignores open dimensions, so also sync on attachment.
  const resize = () => {
    if (running) void socket.call('terminal.resize', size(), projectId).catch(report);
  };
  term.onResize(resize);
  const observer = new ResizeObserver(() => fit.fit());
  observer.observe(host);
  fit.fit();
  term.onData(data => {
    if (running && !replay && data) void socket.call('terminal.input', { data }, projectId).catch(report);
  });

  function disconnect(reason: string) {
    if (disposed) return;
    running = false;
    display.status('Disconnected');
    display.error(reason);
  }

  function write(base64: string, snapshot: boolean) {
    const data = bytes(base64);
    if (snapshot) {
      // Queue the reset behind prior output. Historical queries must not send replies to the shell.
      replay++;
      term.write('\x1bc');
      display.directory('');
    }
    term.write(data, snapshot ? () => { replay--; } : undefined);
  }

  function follow() {
    unsubscribe = socket.subscribeStream({ name: 'terminal', projectId }, {
      onEnd: disconnect,
      onChunks(chunks) {
        for (const { stream } of chunks) {
          if (stream.name !== 'terminal') continue;
          const { snapshot, base64, running: live } = stream.chunk;
          try {
            write(base64, snapshot);
          } catch (error) {
            unsubscribe?.();
            disconnect(String(error));
            return;
          }
          const started = live && !running;
          running = live;
          if (started) resize();
          if (snapshot || started || !live) display.status(live ? 'Running' : 'Stopped');
        }
      },
    });
  }

  function connect(method: 'terminal.open' | 'terminal.restart') {
    unsubscribe?.();
    running = false;
    display.status('Connecting');
    display.error('');
    void socket.call(method, size(), projectId).then(() => {
      if (disposed) return;
      follow();
      term.focus();
    }).catch(error => disconnect(String(error)));
  }
  connect('terminal.open');
  return {
    clear() { term.clear(); term.focus(); },
    restart() { connect('terminal.restart'); },
    dispose() {
      disposed = true;
      unsubscribe?.();
      colors.disconnect();
      observer.disconnect();
      term.dispose();
    },
  };
}

const isOpen = (status: string) => status === 'open';

export default function LeadTerminal({ projectId }: { projectId: string }) {
  const socket = useTransport();
  const online = useStore(socket.connection, isOpen);
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find(item => item.projectId === projectId);
  const host = useRef<HTMLDivElement>(null);
  const shell = useRef<ReturnType<typeof mountShell> | null>(null);
  const [status, setStatus] = useState<Status>('Connecting');
  const [error, setError] = useState('');
  const [directory, setDirectory] = useState('');
  useEffect(() => {
    if (!online || !host.current) return;
    const session = mountShell(host.current, socket, projectId, { status: setStatus, error: setError, directory: setDirectory });
    shell.current = session;
    return () => {
      shell.current = null;
      session.dispose();
    };
  }, [online, projectId, socket]);

  const state = online ? status : 'Disconnected';
  const path = directory || project?.path;
  return (
    <section aria-label="Terminal" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background tabular-nums">
      <div className="flex items-center gap-1.5 pb-1 text-xs text-muted-foreground">
        <StatusDot tone={tones[state]} label={state} />
        <span className="min-w-0 flex-1 truncate" title={path}>Shell{path && ` · ${path}`}</span>
        <IconButton variant="toolbar" size="sm" icon="eraser" label="Clear" disabled={!online || state === 'Connecting'} onClick={() => shell.current?.clear()} />
        <IconButton variant="toolbar" size="sm" icon="refresh-cw" label="Restart" disabled={!online || state === 'Connecting'} onClick={() => shell.current?.restart()} />
      </div>
      {state === 'Connecting' && <Skeleton className="h-4 w-1/2" />}
      {(!online || error) && <p role="alert" className="break-words text-xs text-destructive">{online ? error : 'Disconnected'}</p>}
      <div ref={host} className="min-h-0 flex-1 overflow-hidden [&_textarea]:text-base" />
    </section>
  );
}
