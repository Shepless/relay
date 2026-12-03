import { useCallback, useEffect, useState } from 'react';
import { ActionBar, PageTitle } from '../inside';
import { Button, Spinner } from '../kit';

interface TerminalHealth {
  ok: boolean;
  host?: string;
  session?: string;
  error?: string;
  configured?: boolean;
}

/**
 * Global raw-host terminal view (web server mode only).
 * Traffic to `/terminal/*` is routed directly by Cloudflare Tunnel to the isolated host-side
 * terminal proxy on homeserver (bypassing relay-dev VM completely so VM agents never gain host access).
 */
export function HostTerminalPage() {
  const [health, setHealth] = useState<TerminalHealth | null>(null);
  const [checking, setChecking] = useState(true);
  const [frameKey, setFrameKey] = useState(0);

  const probe = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch('/terminal/health', { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as TerminalHealth | null;
      if (res.ok && data?.ok) {
        setHealth(data);
      } else {
        setHealth({
          ok: false,
          configured: data?.configured,
          error: data?.error || (res.status === 503 ? 'Host terminal service is not connected.' : `Terminal check failed (HTTP ${res.status}).`),
        });
      }
    } catch (err) {
      setHealth({
        ok: false,
        error: err instanceof Error ? err.message : 'Could not reach /terminal/health.',
      });
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void probe();
  }, [probe]);

  const reconnect = () => {
    setFrameKey((n) => n + 1);
    void probe();
  };

  const subtitle = health?.ok ? `${health.host ?? 'homeserver'} · tmux:${health.session ?? 'host'}` : 'homeserver host shell';

  return (
    <div className="rl-term-wrap">
      <PageTitle after={<span className="rl-muted">{subtitle}</span>}>Terminal</PageTitle>
      <ActionBar>
        <Button variant="quiet" disabled={checking} onClick={reconnect}>
          {checking ? 'Checking…' : 'Reconnect'}
        </Button>
        {health?.ok ? (
          <Button variant="link" onClick={() => window.open('/terminal/', '_blank', 'noopener')}>
            Pop out
          </Button>
        ) : null}
      </ActionBar>

      {checking && !health ? (
        <div className="rl-starting">
          <div className="k-line">
            <Spinner label="Connecting" />
            <b>Connecting to host terminal…</b>
          </div>
        </div>
      ) : health?.ok ? (
        <iframe key={frameKey} src="/terminal/" title="Homeserver raw-host terminal" className="rl-term-frame" />
      ) : (
        <div className="rl-term-setup">
          <section className="k-box">
            <h3>Host terminal is not active yet</h3>
            <p className="rl-muted">{health?.error || 'Could not reach the raw-host terminal proxy on homeserver.'}</p>
            <p className="rl-muted">
              For security, the raw-host terminal runs directly on <b>homeserver</b> (never inside the <code>relay-dev</code> VM) and is routed via Cloudflare Tunnel at <code>/terminal</code>.
            </p>
            <div className="k-line">
              <Button variant="primary" disabled={checking} onClick={() => void probe()}>
                {checking ? 'Checking…' : 'Retry connection'}
              </Button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
