import { useCallback, useEffect, useState } from 'react';
import { Button, IconButton, Spinner } from '../kit';

interface BrowseEntry {
  name: string;
  relPath: string;
  fullPath: string;
  isGit: boolean;
  added: boolean;
}

interface BrowsePayload {
  ok: boolean;
  root?: string;
  currentRel?: string;
  currentPath?: string;
  parentRel?: string | null;
  entries?: BrowseEntry[];
  error?: string;
}

function guessRepoFolder(input: string): string {
  const raw = input.trim().replace(/\/+$/, '');
  if (!raw) {
    return '';
  }
  const part = raw.split(/[/:]/).filter(Boolean).pop() ?? '';
  return part.replace(/\.git$/i, '');
}

/**
 * Web-mode Add Project modal:
 * 1. Clone from GitHub directly into `~/Development/<folder>` using the server's authenticated git/gh.
 * 2. Browse folders strictly jailed inside `~/Development` (with optional New Folder creation).
 */
export function AddProjectModal({
  onClose,
  onSelectFolder,
  onCloned,
}: {
  onClose(): void;
  onSelectFolder(fullPath: string): void;
  onCloned(url: string): void;
}) {
  const [tab, setTab] = useState<'github' | 'browse'>('github');

  // GitHub clone state
  const [repoUrl, setRepoUrl] = useState('');
  const [folderName, setFolderName] = useState('');
  const [folderTouched, setFolderTouched] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);

  // Browse ~/Development state
  const [rel, setRel] = useState('');
  const [browse, setBrowse] = useState<BrowsePayload | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [makingDir, setMakingDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const [mkdirBusy, setMkdirBusy] = useState(false);

  const loadDir = useCallback(async (targetRel: string) => {
    setBrowseLoading(true);
    setBrowseError(null);
    try {
      const qs = targetRel ? `?path=${encodeURIComponent(targetRel)}` : '';
      const res = await fetch(`/api/projects/browse${qs}`, { cache: 'no-store' });
      const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as BrowsePayload;
      if (!res.ok || !data.ok) {
        setBrowseError(data.error || 'Could not list folders.');
        return;
      }
      setBrowse(data);
      setRel(data.currentRel ?? '');
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : 'Could not reach server.');
    } finally {
      setBrowseLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'browse' && !browse) {
      void loadDir('');
    }
  }, [tab, browse, loadDir]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !cloning) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cloning, onClose]);

  const effectiveFolder = folderTouched ? folderName.trim() : guessRepoFolder(repoUrl);

  const handleClone = async (event: React.FormEvent) => {
    event.preventDefault();
    if (cloning) {
      return;
    }
    setCloneError(null);
    setCloning(true);
    try {
      const res = await fetch('/api/projects/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ url: repoUrl.trim(), folderName: effectiveFolder || undefined }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
      if (!res.ok || !data.ok || !data.url) {
        setCloneError(data.error || `Clone failed (HTTP ${res.status}).`);
        return;
      }
      onCloned(data.url);
    } catch (err) {
      setCloneError(err instanceof Error ? err.message : 'Could not reach server.');
    } finally {
      setCloning(false);
    }
  };

  const handleMkdir = async (event: React.FormEvent) => {
    event.preventDefault();
    const clean = newDirName.trim();
    if (!clean || mkdirBusy) {
      return;
    }
    setMkdirBusy(true);
    setBrowseError(null);
    try {
      const res = await fetch('/api/projects/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ parentRel: rel, name: clean }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; relPath?: string; error?: string };
      if (!res.ok || !data.ok) {
        setBrowseError(data.error || `Could not create folder (HTTP ${res.status}).`);
        return;
      }
      setNewDirName('');
      setMakingDir(false);
      await loadDir(rel);
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : 'Could not reach server.');
    } finally {
      setMkdirBusy(false);
    }
  };

  const crumbs = rel ? rel.split('/').filter(Boolean) : [];

  return (
    <div
      className="rl-addm-back"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !cloning) {
          onClose();
        }
      }}
    >
      <div className="k-dialog rl-addm" role="dialog" aria-modal="true" aria-label="Add a project">
        <header className="rl-addm-head">
          <h2>Add a project</h2>
          <IconButton icon="close" label="Close" disabled={cloning} onClick={onClose} />
        </header>

        <div className="k-tabs" role="tablist">
          <button type="button" role="tab" className="k-tab" aria-selected={tab === 'github'} disabled={cloning} onClick={() => setTab('github')}>
            Clone from GitHub
          </button>
          <button type="button" role="tab" className="k-tab" aria-selected={tab === 'browse'} disabled={cloning} onClick={() => setTab('browse')}>
            Browse ~/Development
          </button>
        </div>

        {tab === 'github' ? (
          <form className="k-stack rl-addm-body" onSubmit={(e) => void handleClone(e)}>
            <label className="rl-addm-field">
              <span>GitHub repository</span>
              <input
                className="k-input"
                type="text"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                disabled={cloning}
                placeholder="https://github.com/owner/repo or owner/repo"
                value={repoUrl}
                onChange={(e) => {
                  setRepoUrl(e.target.value);
                  setCloneError(null);
                }}
              />
            </label>
            <label className="rl-addm-field">
              <span>Folder name in ~/Development</span>
              <input
                className="k-input"
                type="text"
                autoComplete="off"
                spellCheck={false}
                disabled={cloning}
                placeholder={guessRepoFolder(repoUrl) || 'my-app'}
                value={folderTouched ? folderName : guessRepoFolder(repoUrl)}
                onChange={(e) => {
                  setFolderTouched(true);
                  setFolderName(e.target.value);
                  setCloneError(null);
                }}
              />
              <small className="rl-muted">Clones into ~/Development/{effectiveFolder || '<repo>'}</small>
            </label>
            {cloneError ? <div className="k-box k-box-bad">{cloneError}</div> : null}
            <footer className="rl-addm-foot">
              {cloning ? (
                <span className="k-line rl-muted">
                  <Spinner label="Cloning" />
                  <span>Cloning into ~/Development/{effectiveFolder || 'repo'}…</span>
                </span>
              ) : (
                <span className="k-grow" />
              )}
              <Button disabled={cloning} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={cloning || !repoUrl.trim()}>
                {cloning ? 'Cloning…' : 'Clone & add'}
              </Button>
            </footer>
          </form>
        ) : (
          <div className="k-stack rl-addm-body">
            <div className="rl-addm-crumb">
              <button type="button" className="rl-addm-crumb-btn" disabled={!rel || browseLoading} onClick={() => void loadDir('')}>
                ~/Development
              </button>
              {crumbs.map((seg, i) => {
                const target = crumbs.slice(0, i + 1).join('/');
                return (
                  <span key={target} className="rl-addm-crumb-seg">
                    <span aria-hidden="true">/</span>
                    <button type="button" className="rl-addm-crumb-btn" disabled={i === crumbs.length - 1 || browseLoading} onClick={() => void loadDir(target)}>
                      {seg}
                    </button>
                  </span>
                );
              })}
              <span className="k-grow" />
              {browse?.parentRel !== null && browse?.parentRel !== undefined ? (
                <Button disabled={browseLoading} onClick={() => void loadDir(browse.parentRel ?? '')}>
                  Up
                </Button>
              ) : null}
              <Button disabled={browseLoading} onClick={() => setMakingDir((v) => !v)}>
                {makingDir ? 'Cancel' : 'New folder'}
              </Button>
            </div>

            {makingDir ? (
              <form className="k-line" onSubmit={(e) => void handleMkdir(e)}>
                <input
                  className="k-input"
                  type="text"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="new-project"
                  value={newDirName}
                  onChange={(e) => setNewDirName(e.target.value)}
                />
                <Button type="submit" variant="primary" disabled={mkdirBusy || !newDirName.trim()}>
                  {mkdirBusy ? 'Creating…' : 'Create'}
                </Button>
              </form>
            ) : null}

            {browseError ? <div className="k-box k-box-bad">{browseError}</div> : null}

            <div className="rl-addm-list">
              {browseLoading && !browse ? (
                <p className="rl-muted" style={{ padding: 12 }}>
                  Loading folders…
                </p>
              ) : browse?.entries?.length ? (
                browse.entries.map((entry) => (
                  <div key={entry.relPath} className="rl-addm-row">
                    <button type="button" className="rl-addm-dir" onClick={() => void loadDir(entry.relPath)}>
                      <span className="rl-addm-name">{entry.name}</span>
                      {entry.isGit ? <span className="rl-addm-badge">git</span> : null}
                      {entry.added ? <span className="rl-addm-badge rl-addm-badge-on">Added</span> : null}
                    </button>
                    <Button variant={entry.added ? 'secondary' : 'primary'} onClick={() => onSelectFolder(entry.fullPath)}>
                      {entry.added ? 'Open' : 'Add'}
                    </Button>
                  </div>
                ))
              ) : (
                <p className="rl-muted" style={{ padding: 12 }}>
                  No subfolders here yet. Create a folder above or clone from GitHub.
                </p>
              )}
            </div>

            <footer className="rl-addm-foot">
              <span className="rl-muted" style={{ fontSize: 'var(--k-t-xs)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {rel ? `~/Development/${rel}` : '~/Development'}
              </span>
              <span className="k-grow" />
              <Button onClick={onClose}>Cancel</Button>
              {rel && browse?.currentPath ? (
                <Button variant="primary" onClick={() => onSelectFolder(browse.currentPath!)}>
                  Add this folder
                </Button>
              ) : null}
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
