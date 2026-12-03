import { useCallback, useEffect, useState } from 'react';
import { Button, Chip, Setting, Settings } from '../kit';

interface EngineStat {
  id: string;
  name: string;
  up: boolean;
  pid: number | null;
  rssBytes: number | null;
  working: number;
  needs: number | null;
  problem: string | null;
  startingPhase: string | null;
}

interface ColdBackupEntry {
  stamp: string;
  dir: string;
  files: number;
  totalBytes: number;
  at: number;
}

interface CliAuthStatus {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

interface ServerOpsData {
  engines: EngineStat[];
  coldBackups: ColdBackupEntry[];
  cliHealth: CliAuthStatus[];
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }
  if (bytes >= 1024 ** 2) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

/**
 * Expanded Server Ops & CLI Health panel rendered under Settings › Server (web server mode only).
 * Uses only Relay kit primitives (`Settings`, `Setting`, `Button`, `Chip`) for 100% design-system consistency.
 */
export function ServerOpsPanel() {
  const [data, setData] = useState<ServerOpsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/server/ops${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
      const body = (await res.json().catch(() => null)) as (ServerOpsData & { ok?: boolean }) | null;
      if (res.ok && body?.ok) {
        setData({ engines: body.engines ?? [], coldBackups: body.coldBackups ?? [], cliHealth: body.cliHealth ?? [] });
      }
    } catch {
      // keep previous snapshot
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const runAction = async (key: string, endpoint: string, body?: Record<string, unknown>) => {
    if (busyAction) {
      return;
    }
    setBusyAction(key);
    setNote(null);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'X-Relay-Action': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      setNote(json.message || (res.ok ? 'Done.' : `Action failed (HTTP ${res.status}).`));
      await load(true);
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setBusyAction(null);
    }
  };

  if (loading && !data) {
    return <p className="k-empty">Reading server diagnostics…</p>;
  }

  const latestBackup = data?.coldBackups[0];

  return (
    <div className="k-stack">
      <div className="k-line">
        <b>Server operations & CLI health</b>
        <span className="k-grow" />
        <Button variant="link" disabled={loading || busyAction !== null} onClick={() => void load(true)}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {note ? <p className="rl-muted">{note}</p> : null}

      <Settings>
        <Setting
          name="SQLite cold backups (ZFS)"
          help={
            latestBackup
              ? `Latest: ${latestBackup.stamp} (${latestBackup.files} file${latestBackup.files === 1 ? '' : 's'}, ${formatBytes(latestBackup.totalBytes)}) · ${data?.coldBackups.length ?? 0} kept`
              : 'No cold backups recorded yet.'
          }
        >
          <Button variant="secondary" disabled={busyAction !== null} onClick={() => void runAction('backup', '/api/server/backup')}>
            {busyAction === 'backup' ? 'Backing up…' : 'Backup now'}
          </Button>
        </Setting>

        <Setting
          name="Docker build cache"
          help="Safely prunes unused build cache older than 24 hours. Never removes container images or rollback snapshots."
        >
          <Button variant="quiet" disabled={busyAction !== null} onClick={() => void runAction('prune', '/api/server/docker-prune')}>
            {busyAction === 'prune' ? 'Pruning…' : 'Prune build cache'}
          </Button>
        </Setting>

        {(data?.cliHealth ?? []).map((cli) => (
          <Setting key={cli.id} name={cli.label} help={cli.detail}>
            <Chip tone={cli.ok ? 'done' : 'needs'}>{cli.ok ? 'OK' : 'Check'}</Chip>
          </Setting>
        ))}

        {(data?.engines ?? []).map((eng) => {
          const detail = [
            eng.up ? 'Running' : eng.problem ? eng.problem : eng.startingPhase || 'Starting',
            eng.pid ? `PID ${eng.pid}` : null,
            eng.rssBytes !== null ? formatBytes(eng.rssBytes) : null,
            eng.working > 0 ? `${eng.working} working` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          const key = `eng:${eng.id}`;
          return (
            <Setting key={eng.id} name={`Engine: ${eng.name}`} help={detail}>
              <div className="k-line">
                <Chip tone={eng.problem ? 'bad' : eng.up ? 'done' : 'work'}>{eng.problem ? 'Failed' : eng.up ? 'Up' : 'Starting'}</Chip>
                <Button variant="quiet" disabled={busyAction !== null} onClick={() => void runAction(key, '/api/projects/restart-engine', { projectId: eng.id })}>
                  {busyAction === key ? 'Restarting…' : 'Restart'}
                </Button>
              </div>
            </Setting>
          );
        })}
      </Settings>
    </div>
  );
}
