import type { Bridge } from '../../bridge';
import { Button, Label } from '../../kit';
import { useQuery } from '../../query';

/** Framed browser preview card on Overview: shows host address and a calm schematic when live or idle. */
export function LivePreviewFrame({ address, up, onOpen }: { address: string; up: boolean; onOpen?(): void }) {
  const barStyle = { width: '100%', height: 7, borderRadius: 4, background: 'var(--k-line)' };
  return (
    <section
      aria-label="Live preview"
      style={{
        border: '1px solid var(--k-line)',
        borderRadius: 'var(--k-r-lg)',
        background: 'var(--k-card)',
        overflow: 'hidden',
        marginTop: 12,
        marginBottom: 8,
        maxWidth: '100%',
      }}
    >
      <div
        style={{
          height: 30,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 10px',
          background: 'var(--k-head)',
          borderBottom: '1px solid var(--k-line)',
          fontFamily: 'var(--r-mono)',
          fontSize: '11px',
          color: 'var(--k-faint)',
          minWidth: 0,
        }}
      >
        <span style={{ display: 'inline-flex', gap: 5, flex: 'none' }} aria-hidden="true">
          <i style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--k-line-strong)', display: 'block' }} />
          <i style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--k-line-strong)', display: 'block' }} />
          <i style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--k-line-strong)', display: 'block' }} />
        </span>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{address}</span>
        {up && onOpen ? (
          <Button variant="quiet" size="sm" icon="link-external" onClick={onOpen}>
            Open
          </Button>
        ) : null}
      </div>
      <div
        style={{
          padding: 14,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))',
          gap: 10,
          background: up ? 'var(--r-bg)' : 'var(--k-card)',
          opacity: up ? 1 : 0.6,
        }}
      >
        {[60, 75, 50].map((pct, index) => (
          <div
            key={index}
            style={{
              border: '1px solid var(--k-line)',
              borderRadius: 'var(--k-r-md)',
              background: 'var(--k-card)',
              padding: 10,
              display: 'flex',
              flexDirection: 'column',
              gap: 7,
              minHeight: 54,
            }}
          >
            <i style={{ ...barStyle, width: `${pct}%`, background: index === 0 && up ? 'var(--accent)' : 'var(--k-line-strong)' }} />
            <i style={{ ...barStyle, width: '85%' }} />
          </div>
        ))}
      </div>
    </section>
  );
}

/** Monospace run log output with line wrapping (`pre-wrap`) so nothing scrolls sideways. */
export function ProductLogs({ bridge }: { bridge: Bridge }) {
  const log = useQuery(bridge, async () => {
    const answer = await bridge.host('host.run.logText', {});
    return answer.ok ? answer.value.log : undefined;
  }, { tables: ['product_runs'], everyMs: 2000 }).value;
  return (
    <div className="k-stack" style={{ marginTop: 14, minWidth: 0 }}>
      <Label>Log · newest last</Label>
      <pre
        className="rl-log"
        aria-label="Logs"
        style={{
          fontFamily: 'var(--k-mono)',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          wordBreak: 'break-word',
          maxWidth: '100%',
          overflowX: 'hidden',
          margin: 0,
        }}
      >
        {log === undefined ? 'Reading the log…' : log.trim() || 'Nothing has been printed yet.'}
      </pre>
    </div>
  );
}
