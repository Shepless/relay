import { useCallback, useEffect, useState } from 'react';
import { Button, Chip, Disclosure } from '../kit';
import { FieldRow, FieldRows } from './FieldRow';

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
 * Settings › Server (web server mode only), Approach B: backups, the AI tools' sign-ins and the project engines as
 * hairline rows; earlier backups, each engine's process detail and the rare Docker clean-up behind disclosures.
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
  const backups = data?.coldBackups ?? [];
  const clis = data?.cliHealth ?? [];
  const engines = data?.engines ?? [];
  const cliTrouble = clis.filter((cli) => !cli.ok).length;
  const enginesUp = engines.filter((eng) => eng.up).length;
  const busy = busyAction !== null;

  return (
    <div className="k-stack gs-ops">
      <div className="k-line">
        <b>Server operations & CLI health</b>
        <span className="k-grow" />
        <Button variant="link" disabled={loading || busy} onClick={() => void load(true)}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {note ? <p className="rl-muted">{note}</p> : null}

      <FieldRows>
        <FieldRow
          name="Backups"
          help={latestBackup ? `Latest ${latestBackup.stamp} · ${formatBytes(latestBackup.totalBytes)} · ${backups.length} kept` : 'No backups recorded yet.'}
        >
          <div className="ps-ctl">
            <Button variant="secondary" disabled={busy} onClick={() => void runAction('backup', '/api/server/backup')}>
              {busyAction === 'backup' ? 'Backing up…' : 'Back up now'}
            </Button>
            {backups.length ? (
              <Disclosure label="Earlier backups">
                <div className="ps-list">
                  {backups.map((backup) => (
                    <span key={backup.dir} className="ps-item">
                      {backup.stamp} · {backup.files} file{backup.files === 1 ? '' : 's'} · {formatBytes(backup.totalBytes)}
                    </span>
                  ))}
                </div>
              </Disclosure>
            ) : null}
          </div>
        </FieldRow>

        {clis.length ? (
          <FieldRow name="AI tools" help={cliTrouble ? `${cliTrouble} of ${clis.length} need a look` : `All ${clis.length} signed in`}>
            <div className="ps-ctl">
              <div className="ps-list">
                {clis.map((cli) => (
                  <span key={cli.id} className="ps-item gs-ops-item">
                    <span className="gs-ops-n">{cli.label}</span>
                    <Chip tone={cli.ok ? 'done' : 'needs'}>{cli.ok ? 'OK' : 'Check'}</Chip>
                  </span>
                ))}
              </div>
              <Disclosure label="Details">
                <div className="ps-more">
                  {clis.map((cli) => (
                    <p key={cli.id}>
                      {cli.label}: {cli.detail}
                    </p>
                  ))}
                </div>
              </Disclosure>
            </div>
          </FieldRow>
        ) : null}

        {engines.length ? (
          <FieldRow name="Project engines" help={`${enginesUp} of ${engines.length} running`}>
            <div className="ps-ctl">
              <div className="ps-list">
                {engines.map((eng) => {
                  const key = `eng:${eng.id}`;
                  return (
                    <span key={eng.id} className="ps-item gs-ops-item">
                      <span className="gs-ops-n">{eng.name}</span>
                      <Chip tone={eng.problem ? 'bad' : eng.up ? 'done' : 'work'}>{eng.problem ? 'Failed' : eng.up ? 'Up' : 'Starting'}</Chip>
                      <Button variant="quiet" disabled={busy} onClick={() => void runAction(key, '/api/projects/restart-engine', { projectId: eng.id })}>
                        {busyAction === key ? 'Restarting…' : 'Restart'}
                      </Button>
                    </span>
                  );
                })}
              </div>
              <Disclosure label="Engine details">
                <div className="ps-more">
                  {engines.map((eng) => (
                    <p key={eng.id}>
                      {eng.name}:{' '}
                      {[
                        eng.up ? 'Running' : eng.problem ? eng.problem : eng.startingPhase || 'Starting',
                        eng.pid ? `PID ${eng.pid}` : null,
                        eng.rssBytes !== null ? formatBytes(eng.rssBytes) : null,
                        eng.working > 0 ? `${eng.working} working` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  ))}
                </div>
              </Disclosure>
            </div>
          </FieldRow>
        ) : null}

        <FieldRow name="More actions">
          <Disclosure label="Show">
            <div className="ps-more">
              <p>Docker build cache: prunes unused build cache older than 24 hours. Never removes container images or rollback snapshots.</p>
              <div className="k-line">
                <Button variant="quiet" disabled={busy} onClick={() => void runAction('prune', '/api/server/docker-prune')}>
                  {busyAction === 'prune' ? 'Pruning…' : 'Prune build cache'}
                </Button>
              </div>
            </div>
          </Disclosure>
        </FieldRow>
      </FieldRows>
    </div>
  );
}
