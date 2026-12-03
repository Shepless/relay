import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../Button';
import { Bar, Chip, Code, Setting, Settings, Spinner, Switch } from '../kit';
import type { MovePreflightView, MoveProgressView, MoveResultView, MoveToServerApi } from '../projects';

function formatBytes(bytes: number): string {
  if (bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

type Stage = 'loading' | 'review' | 'running' | 'done' | 'error';

export function MoveToServerModal({
  projectId,
  api,
  onClose,
}: {
  projectId: string;
  api: MoveToServerApi;
  onClose(): void;
}) {
  const [stage, setStage] = useState<Stage>('loading');
  const [preflight, setPreflight] = useState<MovePreflightView | null>(null);
  const [serverUrl, setServerUrl] = useState('https://relay.shepless.uk');
  const [pushCommits, setPushCommits] = useState(true);
  const [includeBlobs, setIncludeBlobs] = useState(true);
  const [includeEnvFiles, setIncludeEnvFiles] = useState(true);
  const [removeLocalAfter, setRemoveLocalAfter] = useState(true);
  const [progress, setProgress] = useState<MoveProgressView>({
    phase: 'push',
    label: 'Preparing handover…',
    percent: 2,
  });
  const [canceling, setCanceling] = useState(false);
  const [result, setResult] = useState<MoveResultView | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .preflight(projectId)
      .then((info) => {
        if (!active) {
          return;
        }
        setPreflight(info);
        setServerUrl(info.defaultServerUrl || 'https://relay.shepless.uk');
        setPushCommits(info.unpushedCount > 0);
        setIncludeBlobs(info.sizes.blobsBytes > 0);
        setIncludeEnvFiles(info.envFiles.length > 0);
        setStage('review');
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        setResult({ ok: false, message: err instanceof Error ? err.message : 'Preflight check failed.' });
        setStage('error');
      });
    return () => {
      active = false;
    };
  }, [api, projectId]);

  useEffect(() => {
    return api.onProgress((ev) => setProgress(ev));
  }, [api]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && stage !== 'running') {
        event.preventDefault();
        event.stopPropagation();
        if (stage === 'done' && result?.removedLocal) {
          api.finishReload();
        }
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [api, onClose, result?.removedLocal, stage]);

  const startMove = () => {
    if (!serverUrl.trim()) {
      return;
    }
    setCanceling(false);
    setProgress({ phase: 'push', label: 'Starting handover…', percent: 2 });
    setStage('running');
    void api
      .start(projectId, {
        serverUrl: serverUrl.trim(),
        pushCommits,
        includeEnvFiles,
        includeBlobs,
        removeLocalAfter,
      })
      .then((res) => {
        setResult(res);
        setStage(res.ok ? 'done' : 'error');
      })
      .catch((err: unknown) => {
        setResult({ ok: false, message: err instanceof Error ? err.message : 'Move to server failed.' });
        setStage('error');
      });
  };

  const handleCancelRunning = () => {
    if (canceling) {
      return;
    }
    setCanceling(true);
    setProgress((cur) => ({ ...cur, label: 'Canceling and restarting local engine…' }));
    api.cancel();
  };

  const finishClose = (openRemote = false) => {
    if (openRemote && result?.serverProjectUrl) {
      api.openUrl(result.serverProjectUrl);
    }
    if (result?.removedLocal) {
      api.finishReload();
    }
    onClose();
  };

  const canStart = Boolean(preflight?.ok && !preflight.busy && serverUrl.trim());
  const totalBytes = preflight
    ? preflight.sizes.dbBytes + preflight.sizes.recordsBytes + (includeBlobs ? preflight.sizes.blobsBytes : 0)
    : 0;

  const modal = (
    <div
      className="k-dialog-back"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && stage !== 'running') {
          finishClose(false);
        }
      }}
    >
      <div className="k-dialog k-dialog-wide" role="dialog" aria-modal="true" aria-label="Move project to Relay Server">
        <h2 className="k-dialog-title">
          {preflight ? `Move ${preflight.projectName} to Server` : 'Move project to Server'}
        </h2>

        {stage === 'loading' ? (
          <div className="k-line">
            <Spinner />
            <span className="rl-muted">Inspecting git status, database, records, and LAN servers…</span>
          </div>
        ) : null}

        {stage === 'review' && preflight ? (
          <div className="k-stack">
            {preflight.busy ? (
              <div className="k-box k-box-bad">
                <b>An agent is currently mid-step in {preflight.projectName}</b>
                <span className="rl-muted">Wait for it to finish before moving so nothing is cut off.</span>
              </div>
            ) : null}

            {!preflight.ok ? (
              <div className="k-box k-box-bad">
                <b>Cannot move this project yet</b>
                <span className="rl-muted">{preflight.error ?? 'Push this repository to GitHub first.'}</span>
              </div>
            ) : null}

            {preflight.ok && preflight.uncommittedCount > 0 ? (
              <div className="k-box">
                <b>
                  {preflight.uncommittedCount} uncommitted change{preflight.uncommittedCount === 1 ? '' : 's'} on this Mac
                </b>
                <span className="rl-muted">
                  Only committed and pushed git history is cloned on the server. Commit and push first if you need those edits there.
                </span>
              </div>
            ) : null}

            <div className="k-stack">
              <span className="k-label">Relay Server URL</span>
              <input
                className="k-input"
                type="url"
                aria-label="Relay Server URL"
                placeholder="https://relay.shepless.uk"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canStart) {
                    e.preventDefault();
                    startMove();
                  }
                }}
              />
              {preflight.discoveredServers.length > 0 ? (
                <div className="k-line">
                  <span className="rl-muted">Found on LAN:</span>
                  {preflight.discoveredServers.map((s) => (
                    <Button key={s.url} size="sm" variant="quiet" onClick={() => setServerUrl(s.url)}>
                      {s.name}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>

            {preflight.ok ? (
              <div className="k-box">
                <div className="k-line">
                  <b>What transfers</b>
                  <Chip>{formatBytes(totalBytes)} raw</Chip>
                  {preflight.branch ? <Code>{preflight.branch}</Code> : null}
                </div>
                <span className="rl-muted">
                  Database ({formatBytes(preflight.sizes.dbBytes)}) · Roadmap, slices, knowledge &amp; settings ({formatBytes(preflight.sizes.recordsBytes)})
                  {preflight.sizes.blobsBytes > 0 ? ` · Attachments (${formatBytes(preflight.sizes.blobsBytes)})` : ''}
                  {' · '}Paths inside SQLite are remapped automatically for Linux.
                </span>
              </div>
            ) : null}

            {preflight.ok ? (
              <Settings>
                {preflight.unpushedCount > 0 ? (
                  <Setting
                    name={`Push ${preflight.unpushedCount} local commit${preflight.unpushedCount === 1 ? '' : 's'} to GitHub first`}
                    help="Ensures the server clones your latest code before importing chats and roadmap."
                  >
                    <Switch label="Push commits" on={pushCommits} onChange={setPushCommits} />
                  </Setting>
                ) : null}
                {preflight.sizes.blobsBytes > 0 ? (
                  <Setting
                    name={`Include chat attachments (${formatBytes(preflight.sizes.blobsBytes)})`}
                    help="Transfers screenshots and media blobs in 16 MB chunks. Turn off for a faster transfer of text, roadmap, and chats only."
                  >
                    <Switch label="Include attachments" on={includeBlobs} onChange={setIncludeBlobs} />
                  </Setting>
                ) : null}
                {preflight.envFiles.length > 0 ? (
                  <Setting
                    name={`Copy ${preflight.envFiles.join(' and ')} to server`}
                    help="Written with 0600 permissions so tests and dev servers work immediately."
                  >
                    <Switch label="Copy .env files" on={includeEnvFiles} onChange={setIncludeEnvFiles} />
                  </Setting>
                ) : null}
                <Setting
                  name="Remove from this Mac after move"
                  help="Prevents two agents from working on the same repo at once. Your local folder and backup data on disk are never deleted."
                >
                  <Switch label="Remove from local Mac" on={removeLocalAfter} onChange={setRemoveLocalAfter} />
                </Setting>
              </Settings>
            ) : null}

            <div className="k-dialog-actions">
              <Button onClick={onClose}>Cancel</Button>
              <Button variant="primary" disabled={!canStart} onClick={startMove}>
                Move to Server
              </Button>
            </div>
          </div>
        ) : null}

        {stage === 'running' ? (
          <div className="k-stack">
            <div className="k-line">
              <Spinner />
              <b>{progress.label}</b>
            </div>
            {progress.detail ? <span className="rl-muted">{progress.detail}</span> : null}
            <Bar value={progress.percent} of={100} says={`${progress.percent}%`} />
            <p className="k-dialog-text">
              Your local folder and backup data stay untouched on this Mac. If anything fails or you cancel, your local engine restarts automatically.
            </p>
            <div className="k-dialog-actions">
              <Button disabled={canceling} onClick={handleCancelRunning}>
                {canceling ? 'Canceling…' : 'Cancel'}
              </Button>
            </div>
          </div>
        ) : null}

        {stage === 'done' && result ? (
          <div className="k-stack">
            <div className="k-box">
              <b>{result.message}</b>
              <span className="rl-muted">
                Roadmap, slices, proven test baseline, run config, chats, and records are ready on your server.
                {result.removedLocal ? ' Removed from local Relay (your Mac folder was kept intact).' : ' Local copy was kept and restarted.'}
              </span>
            </div>
            {result.serverProjectUrl ? <Code>{result.serverProjectUrl}</Code> : null}
            <div className="k-dialog-actions">
              <Button onClick={() => finishClose(false)}>Done</Button>
              {result.serverProjectUrl ? (
                <Button variant="primary" onClick={() => finishClose(true)}>
                  Open on Server
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {stage === 'error' && result ? (
          <div className="k-stack">
            <div className="k-box k-box-bad">
              <b>{result.canceled ? 'Handover canceled' : 'Could not complete move to server'}</b>
              <span className="rl-muted">{result.message}</span>
            </div>
            <div className="k-dialog-actions">
              <Button onClick={onClose}>Close</Button>
              {preflight?.ok ? (
                <Button variant="primary" onClick={() => setStage('review')}>
                  Back to Options
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
