import { useCallback, useEffect, useRef, useState } from 'react';
import type { HealthReport } from '../../../../src/shared/contracts/health';
import { Button } from '../../Button';
import { Disclosure, Empty, Label, Switch } from '../../kit';
import { webUpdateController, type ServerStatusData, type WebServerUpdateSnapshot } from '../../webClient';
import { hostAdapter } from '../../hostAdapter';
import { FieldRow } from '../FieldRow';
import { StatusDot } from '../Slices';
import { agoOf } from '../model';
import { deleteStagedUpload, formatBytes, listStagedUploads, type StagedUploadInfo } from '../../uploads';
export function formatServerSummary(status: ServerStatusData, lastResult?: { ok?: boolean; message?: string; rolledBack?: boolean } | null): string {
  const parts: string[] = [`v${status.version}`];
  if (status.hostname) {
    parts.push(status.hostname);
  }
  const mins = Math.floor(status.uptimeSec / 60);
  const hrs = Math.floor(mins / 60);
  parts.push(hrs > 0 ? `up ${hrs}h ${mins % 60}m` : `up ${mins}m`);
  parts.push(`${status.enginesUp}/${status.projects} engines`);
  if (Array.isArray(status.loadAvg) && typeof status.loadAvg[0] === 'number') {
    const cores = typeof status.cpuCount === 'number' && status.cpuCount > 0 ? ` (${status.cpuCount}c)` : '';
    parts.push(`CPU ${status.loadAvg[0].toFixed(2)}${cores}`);
  }
  if (status.memory && status.memory.totalSystem > 0) {
    const avail = typeof status.memory.availableSystem === 'number' ? status.memory.availableSystem : status.memory.freeSystem;
    const usedGb = Math.max(0, status.memory.totalSystem - avail) / 1024 ** 3;
    const totalGb = status.memory.totalSystem / 1024 ** 3;
    parts.push(`RAM ${usedGb.toFixed(1)}/${totalGb.toFixed(0)} GB`);
  }
  const freeDisk = status.disk?.freeBytes ?? status.freeDiskBytes;
  const totalDisk = status.disk?.totalBytes;
  if (typeof freeDisk === 'number' && Number.isFinite(freeDisk)) {
    const freeGb = (freeDisk / 1024 ** 3).toFixed(1);
    parts.push(typeof totalDisk === 'number' && totalDisk > 0 ? `Disk ${freeGb}/${(totalDisk / 1024 ** 3).toFixed(0)} GB free` : `${freeGb} GB free`);
  }
  if (status.updateAvailable) {
    parts.push(status.latestTag ? `Update available (${status.latestTag})` : 'Update available');
  } else {
    const lr = lastResult ?? status.updater?.lastResult;
    if (lr && lr.ok === false && lr.message) {
      parts.push(`Last update: ${lr.message}`);
    }
  }
  return parts.join(' · ');
}

export function useServerStatus(enabled: boolean) {
  const ctrl = enabled ? webUpdateController() : undefined;
  const [snap, setSnap] = useState<WebServerUpdateSnapshot>(() => ctrl?.status() ?? { status: null, checking: false, updating: false, restarting: false, lastResult: null });
  const [confirmRestart, setConfirmRestart] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) {
      return () => {
        mounted.current = false;
      };
    }
    const off = ctrl?.onStatus((next) => {
      if (mounted.current) {
        setSnap(next);
      }
    });
    if (ctrl) {
      setSnap(ctrl.status());
      void ctrl.check();
    }
    return () => {
      mounted.current = false;
      off?.();
    };
  }, [ctrl, enabled]);

  const checkNow = () => {
    void ctrl?.check();
  };

  const applyUpdate = () => {
    setConfirmRestart(false);
    void ctrl?.install();
  };

  const restartNow = () => {
    setConfirmRestart(false);
    void ctrl?.restart();
  };

  return { snap, confirmRestart, setConfirmRestart, checkNow, applyUpdate, restartNow };
}

export function ServerStatusRows({ state }: { state: ReturnType<typeof useServerStatus> }) {
  const { snap, confirmRestart, setConfirmRestart, checkNow, applyUpdate, restartNow } = state;
  const status = snap.status;
  if (!status) {
    return null;
  }
  // (Approach B: the version and whether an update waits are said; uptime, load, memory and disk are behind "Server details")
  const head = status.updateAvailable ? `v${status.version} · ${status.latestTag ? `Update ready: ${status.latestTag}` : 'Update available'}` : `v${status.version}`;
  const help = snap.note ? `${head} — ${snap.note}` : head;
  const busy = snap.updating || snap.restarting || snap.checking;
  return (
    <FieldRow name="Relay server" help={help}>
      <div className="ps-ctl">
        <div className="k-line">
          {status.updateAvailable ? (
            <Button variant="primary" disabled={snap.updating || snap.restarting} onClick={applyUpdate}>
              {snap.updating ? 'Updating…' : status.latestTag ? `Update to ${status.latestTag}` : 'Update available'}
            </Button>
          ) : null}
          <Button variant="link" disabled={busy || confirmRestart} onClick={checkNow}>
            {snap.checking ? 'Checking…' : 'Check for updates'}
          </Button>
        </div>
        <Disclosure label="Server details">
          <div className="ps-more">
            <p>{formatServerSummary(status, snap.lastResult)}</p>
            <div className="k-line">
              {confirmRestart ? (
                <>
                  <Button variant="danger" disabled={snap.updating || snap.restarting} onClick={restartNow}>
                    {snap.restarting ? 'Restarting…' : 'Confirm restart'}
                  </Button>
                  <Button variant="quiet" disabled={snap.restarting} onClick={() => setConfirmRestart(false)}>
                    Cancel
                  </Button>
                </>
              ) : (
                <Button variant="quiet" disabled={busy} onClick={() => setConfirmRestart(true)}>
                  {snap.restarting ? 'Restarting…' : 'Restart the server'}
                </Button>
              )}
            </div>
          </div>
        </Disclosure>
      </div>
    </FieldRow>
  );
}

export function ServerStatusRow() {
  const state = useServerStatus(true);
  return <ServerStatusRows state={state} />;
}

export function ServerLogsTab({ projectId, fixedSource }: { projectId?: string; fixedSource?: 'server' | 'project' }) {
  const [pickedSource, setSource] = useState<'server' | 'project'>(fixedSource ?? 'server');
  const source = fixedSource ?? pickedSource;
  const [lines, setLines] = useState<string[]>([]);
  const [label, setLabel] = useState<string>(() => (source === 'server' ? 'relay-server' : 'project · relay.log'));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const qs = new URLSearchParams({ source, lines: '250' });
      if (source === 'project' && projectId) {
        qs.set('projectId', projectId);
      }
      const res = await fetch(`/api/logs?${qs.toString()}`, { cache: 'no-store' });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; lines?: string[]; projectName?: string; error?: string };
      if (seq !== loadSeqRef.current) {
        return;
      }
      if (!res.ok || !data.ok) {
        setError(data.error || `Failed to load logs (HTTP ${res.status})`);
        return;
      }
      setError(null);
      setLines(Array.isArray(data.lines) ? data.lines : []);
      setLabel(source === 'server' ? 'relay-server' : `${data.projectName ?? 'project'} · relay.log`);
    } catch (err) {
      if (seq === loadSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Could not reach server.');
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [source, projectId]);

  const [filterWarn, setFilterWarn] = useState(false);

  useEffect(() => {
    setLoading(true);
    setLabel(source === 'server' ? 'relay-server (live)' : 'project · relay.log');
    const sub = live ? hostAdapter().subscribeLogs : undefined;
    if (sub) {
      setError(null);
      const off = sub({ source, projectId, lines: 250 }, (chunk) => {
        setLoading(false);
        if (chunk.kind === 'snapshot') {
          setLines(chunk.lines);
        } else if (chunk.lines.length) {
          setLines((prev) => [...prev, ...chunk.lines].slice(-500));
        }
      });
      return () => {
        loadSeqRef.current += 1;
        off?.();
      };
    }
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [live, source, projectId, load]);

  useEffect(() => {
    if (preRef.current && live) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [lines, live]);

  const shownLines = filterWarn ? lines.filter((l) => /\[warn\]|\[error\]|\berror\b|\bfail/i.test(l)) : lines;

  const copy = () => {
    const text = shownLines.join('\n');
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      });
    }
  };

  // (Approach B: what to show and how on one bar that wraps, the log below it with nothing sideways, then which log it is)
  return (
    <div className="k-stack rl-logs-wrap gs-logs">
      <div className="k-line rl-logs-bar">
        {!fixedSource ? (
          <div className="k-seg" role="group" aria-label="Log source">
            <button type="button" className="k-seg-b" aria-pressed={source === 'server'} onClick={() => setSource('server')}>
              Server
            </button>
            <button type="button" className="k-seg-b" aria-pressed={source === 'project'} onClick={() => setSource('project')}>
              Project engine
            </button>
          </div>
        ) : null}
        <div className="k-seg" role="group" aria-label="Log level filter">
          <button type="button" className="k-seg-b" aria-pressed={!filterWarn} onClick={() => setFilterWarn(false)}>
            Everything
          </button>
          <button type="button" className="k-seg-b" aria-pressed={filterWarn} onClick={() => setFilterWarn(true)}>
            Warnings and errors
          </button>
        </div>
        <span className="k-grow" />
        <label className="k-line gs-live">
          <Switch label="Live" on={live} onChange={setLive} />
          <span>Live</span>
        </label>
        <Button onClick={() => void load()}>Refresh</Button>
        <Button disabled={!shownLines.length} onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {error ? <p className="k-box k-box-bad">{error}</p> : null}
      <pre ref={preRef} className="rl-srv-logs">
        {loading && !shownLines.length ? 'Loading logs…' : shownLines.length ? shownLines.join('\n') : 'No matching log lines.'}
      </pre>
      <span className="gs-logs-src">
        {label} · {shownLines.length} {shownLines.length === 1 ? 'line' : 'lines'}
      </span>
    </div>
  );
}

export function StagedUploadsRow({ projectId, now }: { projectId: string; now: number }) {
  const [files, setFiles] = useState<StagedUploadInfo[] | null>(null);
  const [totalBytes, setTotalBytes] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    const res = await listStagedUploads(projectId);
    if (mountedRef.current && res.ok) {
      setFiles(res.files);
      setTotalBytes(res.totalBytes);
    }
  }, [projectId]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  const removeOne = async (uploadId: string) => {
    setBusyId(uploadId);
    await deleteStagedUpload(projectId, uploadId);
    await load();
    setBusyId(null);
  };

  const clearAll = async () => {
    if (!files?.length) {
      return;
    }
    setBusyId('*');
    for (const file of files) {
      await deleteStagedUpload(projectId, file.uploadId);
    }
    await load();
    setBusyId(null);
  };

  const count = files?.length ?? 0;
  const help =
    files === null
      ? 'Checking staged uploads…'
      : count === 0
        ? 'No uploaded files staged for this project. Uploads are kept for 14 days so agents can inspect or copy them.'
        : `${count} staged file${count === 1 ? '' : 's'} (${formatBytes(totalBytes)}). Kept for 14 days or until deleted.`;

  return (
    <FieldRow name="Staged uploads" help={help}>
      <div className="ps-ctl">
        <div className="k-line">
          {count > 0 ? (
            <>
              <Button variant="quiet" size="sm" onClick={() => setExpanded((open) => !open)}>
                {expanded ? 'Hide files' : 'Manage'}
              </Button>
              <Button variant="quiet" size="sm" disabled={busyId !== null} onClick={() => void clearAll()}>
                {busyId === '*' ? 'Clearing…' : 'Clear all'}
              </Button>
            </>
          ) : null}
        </div>
        {expanded && files && files.length > 0 ? (
          <div className="rl-up-mgr">
            {files.map((file) => (
              <div key={file.uploadId} className="rl-up-mgr-row">
                <span className="rl-up-name" title={file.path}>
                  {file.name}
                </span>
                <span className="k-grow" />
                <span className="rl-muted rl-up-mgr-meta">
                  {formatBytes(file.size)} · {agoOf(file.createdAt, now)}
                </span>
                <Button variant="quiet" size="sm" disabled={busyId !== null} onClick={() => void removeOne(file.uploadId)}>
                  {busyId === file.uploadId ? 'Deleting…' : 'Delete'}
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </FieldRow>
  );
}

export function HealthFindings({ health, onCopyHealth, onClearHealth, emptyWhenNone }: { health: HealthReport | undefined; onCopyHealth(): void; onClearHealth(): void; emptyWhenNone?: boolean }) {
  if (!health?.now.length) {
    if (!emptyWhenNone) {
      return null;
    }
    return <Empty>{health === undefined ? 'Reading…' : 'Nothing noticed — Relay looks healthy.'}</Empty>;
  }
  // (Approach B: one hairline row a finding, said in words; where it was seen is behind "Details")
  return (
    <>
      <Label end={<b>{health.now.length}</b>}>Relay noticed about itself</Label>
      <div className="ps-list gs-health">
        {health.now.map((finding) => (
          <div key={`${finding.kind}:${finding.ids.join(',')}`} className="gs-finding">
            <StatusDot tone={finding.severity === 'problem' ? 'bad' : 'needs'} />
            <div className="gs-finding-b">
              <b>{finding.what}</b>
              <span>{finding.count > 1 ? `${finding.count} times · kept on this computer only` : 'Kept on this computer only'}</span>
              {finding.ids.length ? (
                <Disclosure label="Details">
                  <p className="ps-more">{finding.ids.join(', ')}</p>
                </Disclosure>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      <div className="k-line gs-actions">
        <Button onClick={onCopyHealth}>Copy report</Button>
        <Button variant="link" onClick={onClearHealth}>
          Dismiss
        </Button>
      </div>
    </>
  );
}
