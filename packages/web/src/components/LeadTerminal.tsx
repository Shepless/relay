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
import { OwnerSurface } from './relay/OwnerSurface';
import { renderSurface, type RenderedSurface } from '@relay-v3/contract';
import { describeSurface } from '../transport/error';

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
  error(value: RenderedSurface | null): void;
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
  const term = new Terminal({ theme: theme(), scrollback: 10000, fontSize: 13, disableStdin: true });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const input = term.textarea;
  if (input) {
    input.disabled = true;
    input.dataset.relayTerminalInput = '';
  }
  const colors = new MutationObserver(() => { term.options.theme = theme(); });
  colors.observe(document.documentElement, { attributeFilter: ['data-tint', 'data-accent', 'style'] });
  term.parser.registerOscHandler(7, value => {
    if (value.startsWith('file://') && value.length <= 4096 && URL.canParse(value)) {
      display.directory(new URL(value).pathname);
    }
    return false;
  });

  let disposed = false;
  let attached = false;
  let focusOnReady = true;
  let feed: TerminalFeed | undefined;
  const report = (error: unknown) => {
    if (!disposed) display.error(describeSurface(error));
  };
  const size = () => ({ cols: term.cols, rows: term.rows });
  // An existing PTY ignores open dimensions, so also sync on attachment.
  const resize = () => {
    if (!term.options.disableStdin) void socket.call('terminal.resize', size(), projectId).catch(report);
  };
  term.onResize(resize);
  const observer = new ResizeObserver(() => fit.fit());
  observer.observe(host);
  fit.fit();
  term.onData(data => {
    if (!term.options.disableStdin && data) void socket.call('terminal.input', { data }, projectId).catch(report);
  });

  function enableInput(enabled: boolean) {
    if (term.options.disableStdin === !enabled) return;
    term.options.disableStdin = !enabled;
    if (input) {
      if (!enabled && document.activeElement === input) focusOnReady = true;
      input.disabled = !enabled;
    }
  }

  function unfollow() {
    const previous = feed;
    feed = undefined;
    previous?.unsubscribe?.();
    enableInput(false);
  }

  function disconnect(reason: unknown) {
    if (disposed) return;
    attached = false;
    unfollow();
    display.status('Disconnected');
    display.error(describeSurface(reason));
  }

  function syncInput(current: TerminalFeed) {
    // A write callback may finish after a hide, restart or unmount.
    if (feed !== current) return;
    const replaying = current.replays > 0;
    const ready = current.running === true && !replaying;
    const started = ready && term.options.disableStdin;
    enableInput(ready);
    display.status(replaying || current.running === null ? 'Connecting' : ready ? 'Running' : 'Stopped');
    if (!started) return;
    resize();
    if (focusOnReady) {
      focusOnReady = false;
      term.focus();
    }
  }

  function write(current: TerminalFeed, base64: string, snapshot: boolean) {
    const data = bytes(base64);
    if (!snapshot) {
      term.write(data);
      return;
    }
    // Queue the reset behind prior output. Historical queries must not send replies to the shell.
    current.replays++;
    syncInput(current);
    term.write('\x1bc');
    display.directory('');
    term.write(data, () => {
      current.replays--;
      syncInput(current);
    });
  }

  function follow() {
    const current: TerminalFeed = { running: null, replays: 0 };
    feed = current;
    current.unsubscribe = socket.subscribeStream({ name: 'terminal', projectId }, {
      onEnd: disconnect,
      onChunks(chunks) {
        for (const { stream } of chunks) {
          if (stream.name !== 'terminal') continue;
          const { snapshot, base64, running: live } = stream.chunk;
          if (!snapshot && current.running === null) continue;
          current.running = live;
          try {
            write(current, base64, snapshot);
          } catch (error) {
            disconnect(error);
            return;
          }
        }
        syncInput(current);
      },
    });
  }

  function syncVisibility() {
    if (!attached) return;
    if (document.hidden) {
      // Dropping the subscription also cancels queued frames while animation frames are suspended.
      unfollow();
      display.status('Connecting');
    } else if (!feed) follow();
  }

  function connect(method: 'terminal.open' | 'terminal.restart') {
    attached = false;
    unfollow();
    focusOnReady = true;
    display.status('Connecting');
    display.error(null);
    void socket.call(method, size(), projectId).then(() => {
      if (disposed) return;
      attached = true;
      syncVisibility();
    }).catch(disconnect);
  }
  document.addEventListener('visibilitychange', syncVisibility);
  connect('terminal.open');
  return {
    clear() {
      term.clear();
      if (!term.options.disableStdin) term.focus();
    },
    restart() { connect('terminal.restart'); },
    dispose() {
      disposed = true;
      document.removeEventListener('visibilitychange', syncVisibility);
      unfollow();
      colors.disconnect();
      observer.disconnect();
      term.dispose();
    },
  };
}

interface TerminalFeed {
  running: boolean | null;
  replays: number;
  unsubscribe?: () => void;
}

const isOpen = (status: string) => status === 'open';

export default function LeadTerminal({ projectId }: { projectId: string }) {
  const socket = useTransport();
  const online = useStore(socket.connection, isOpen);
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find(item => item.projectId === projectId);
  const host = useRef<HTMLDivElement>(null);
  const shell = useRef<ReturnType<typeof mountShell> | null>(null);
  const [status, setStatus] = useState<Status>('Connecting');
  const [error, setError] = useState<RenderedSurface | null>(null);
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
  const connecting = state === 'Connecting';
  const controlsDisabled = !online || connecting;
  const problem = online ? error : renderSurface({ code: 'problem.relay_unreachable' });
  return (
    <section aria-label="Terminal" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background tabular-nums">
      <div className="flex items-center gap-1.5 pb-1 text-xs text-muted-foreground">
        <StatusDot tone={tones[state]} label={state} />
        <span className="min-w-0 flex-1 truncate" title={path}>
          {connecting ? 'Connecting terminal…' : <>Shell{path && ` · ${path}`}</>}
        </span>
        <IconButton variant="toolbar" size="sm" icon="eraser" label="Clear" disabled={controlsDisabled} onClick={() => shell.current?.clear()} />
        <IconButton variant="toolbar" size="sm" icon="refresh-cw" label="Restart" disabled={controlsDisabled} onClick={() => shell.current?.restart()} />
      </div>
      {connecting && <Skeleton className="h-4 w-1/2" />}
      {problem && <OwnerSurface variant="inline" className="mb-1" surface={problem} />}
      <div ref={host} className="min-h-0 flex-1 overflow-hidden [&_textarea]:text-base" />
    </section>
  );
}
